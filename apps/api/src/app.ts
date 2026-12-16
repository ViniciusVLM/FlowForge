import { randomUUID } from "node:crypto";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from "fastify";
import { generateWorkflow } from "@flowforge/ai";
import { LlmError, planReplay, validateWorkflow, type LlmErrorCode, type LlmProvider } from "@flowforge/core";
import {
  checkHealth,
  REQUEST_ID_HEADER,
  resolveRequestId,
  startRequestSpan,
  type ApiMetrics,
  type HealthChecks,
  type RequestSpan,
} from "@flowforge/observability";
import {
  normalizeWebhookPath,
  validateCronTriggers,
  WebhookConflictError,
  webhookRoutesOf,
  type CronScheduler,
  type DeadLetterQueue,
  type RunEventBus,
  type RunQueue,
  type RunStore,
  type WorkflowStore,
} from "@flowforge/queue";
import {
  IdentifierSchema,
  isTriggerType,
  parseWorkflow,
  RunIdSchema,
  type NodeState,
  type RunMeta,
  type TriggerKind,
  type Workflow,
  type WorkflowNode,
} from "@flowforge/shared";
import type { z } from "zod";
import {
  ExecutionsQuerySchema,
  GenerateRequestSchema,
  LimitQuerySchema,
  MetricsQuerySchema,
  ReplayRequestSchema,
  RollbackRequestSchema,
  RunRequestSchema,
  VersionParamSchema,
} from "./contract.js";
import { ApiError, errorBody } from "./errors.js";
import { registerLive, type LiveOptions } from "./live.js";
import { buildOpenApiDocument } from "./openapi.js";

export interface ApiDeps {
  readonly workflows: WorkflowStore;
  readonly runs: RunStore;
  readonly queue: RunQueue;
  readonly deadLetters: DeadLetterQueue;
  readonly scheduler: CronScheduler;
  /** Tentativas de cada execução (repassado ao registro; o BullMQ aplica no job). */
  readonly maxAttempts: number;
  readonly now?: () => Date;
  readonly newRunId?: () => string;
  /** Dependências verificadas em `/health/ready` (ex.: PING no Redis). */
  readonly healthChecks?: HealthChecks;
  /** Sem métricas, `/metrics` não existe. */
  readonly metrics?: ApiMetrics;
  readonly logger?: FastifyServerOptions["logger"];
  /** Documentação navegável em `/docs` (e o JSON em `/docs/json`). Padrão: desligada. */
  readonly docs?: boolean;
  /** Tempo real (WebSocket em `/ws`). Sem barramento, o endpoint existe mas não transmite eventos. */
  readonly events?: RunEventBus;
  readonly live?: LiveOptions;
  /** Camada de IA (Prompt-to-Workflow). Sem ela, as rotas `/ai/*` respondem 503. */
  readonly ai?: AiDeps;
}

export interface AiDeps {
  readonly provider: LlmProvider;
  /** `false` = sem credenciais ou desligada: `/ai/status` informa e a geração responde 503. */
  readonly configured: boolean;
  /** Modelo padrão do Prompt-to-Workflow. */
  readonly model: string;
  readonly maxAttempts?: number;
}

/** Status HTTP de cada falha do provedor de LLM (o código estável vai em `details.llmCode`). */
const LLM_ERROR_STATUS: Record<LlmErrorCode, number> = {
  NOT_CONFIGURED: 503,
  AUTHENTICATION: 502,
  PERMISSION_DENIED: 502,
  BAD_REQUEST: 502,
  NOT_FOUND: 502,
  RATE_LIMITED: 429,
  OVERLOADED: 503,
  SERVER_ERROR: 503,
  NETWORK: 503,
  TIMEOUT: 504,
  CANCELLED: 499,
  REFUSAL: 422,
  TRUNCATED: 422,
  INVALID_OUTPUT: 502,
};

/** Cabeçalhos que não devem vazar para o payload (e daí para logs e saídas de nós). */
const SENSITIVE_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);

/** Sondas e coletas periódicas: só poluiriam os logs e diluiriam a latência das rotas de verdade. */
const isProbe = (route: string | undefined): boolean => route === "/metrics" || route === "/health" || route?.startsWith("/health/") === true;

const triggerKindOf = (node: WorkflowNode): TriggerKind => {
  switch (node.type) {
    case "trigger.webhook":
      return "webhook";
    case "trigger.cron":
      return "cron";
    default:
      return "manual";
  }
};

const parseParam = <T>(schema: z.ZodType<T>, value: unknown, what: string): T => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400, "INVALID_PARAMETER", `${what} inválido`);
  return parsed.data;
};

const parseBody = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "INVALID_BODY",
      "Corpo da requisição inválido",
      parsed.error.issues.map((issue) => ({ path: issue.path.map(String).join("."), message: issue.message })),
    );
  }
  return parsed.data;
};

/**
 * API REST do FlowForge. Não executa workflows: valida, registra e ENFILEIRA.
 * Responde 202 em milissegundos e o worker faz o trabalho pesado.
 */
export const buildApp = (deps: ApiDeps): FastifyInstance => {
  const now = deps.now ?? (() => new Date());
  const newRunId = deps.newRunId ?? randomUUID;
  const { metrics } = deps;
  const app = Fastify({
    logger: deps.logger ?? false,
    bodyLimit: 1024 * 1024,
    logController: new LogController({
      requestIdLogLabel: "requestId",
      disableRequestLogging: (request) => isProbe(request.routeOptions.url),
    }),
    genReqId: (request) => resolveRequestId(request.headers[REQUEST_ID_HEADER]),
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header(REQUEST_ID_HEADER, request.id);
  });

  // Um span por requisição. O `preHandler` ativa o contexto só depois da leitura do corpo,
  // que perderia o contexto assíncrono aberto antes dela.
  const spans = new WeakMap<FastifyRequest, RequestSpan>();
  app.addHook("onRequest", async (request) => {
    const route = request.is404 ? undefined : request.routeOptions.url;
    if (isProbe(route)) return;
    const { traceparent } = request.headers;
    spans.set(
      request,
      startRequestSpan({ method: request.method, route, requestId: request.id, traceparent: typeof traceparent === "string" ? traceparent : undefined }),
    );
  });
  app.addHook("preHandler", (request, _reply, done) => {
    const span = spans.get(request);
    if (span === undefined) done();
    else span.run(done);
  });
  app.addHook("onResponse", async (request, reply) => spans.get(request)?.end(reply.statusCode));

  /** Correlação que viaja no job: o worker repete o id nos logs e continua o trace. */
  const correlationOf = (request: FastifyRequest, runId: string) => {
    const span = spans.get(request);
    span?.setAttributes({ "flowforge.run_id": runId });
    return { requestId: request.id, ...(span?.traceparent === undefined ? {} : { traceparent: span.traceparent }) };
  };

  if (metrics !== undefined) {
    app.addHook("onResponse", async (request, reply) => {
      const route = request.is404 ? undefined : request.routeOptions.url;
      if (isProbe(route)) return;
      metrics.httpRequest({ method: request.method, route, statusCode: reply.statusCode, durationMs: reply.elapsedTime });
    });
  }

  // Webhooks aceitam qualquer content-type (texto puro, XML, form…): o corpo chega como string.
  app.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => done(null, body));

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.statusCode).send(errorBody(error.code, error.message, error.details));
    }
    const statusCode = (error as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send(errorBody("BAD_REQUEST", error instanceof Error ? error.message : String(error)));
    }
    request.log.error({ err: error }, "erro inesperado");
    return reply.status(500).send(errorBody("INTERNAL_ERROR", "Erro interno"));
  });

  registerLive(app, deps.events, deps.live);

  if (deps.docs === true) {
    // Os tipos do plugin só conhecem OpenAPI 3.0; o documento é 3.1.
    app.register(swagger, { mode: "static", specification: { document: buildOpenApiDocument() as never } });
    app.register(swaggerUi, { routePrefix: "/docs", uiConfig: { docExpansion: "list", defaultModelsExpandDepth: 0 } });
  }

  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send(errorBody("NOT_FOUND", `Rota não encontrada: ${request.method} ${request.url}`)),
  );

  // -------------------------------------------------------------------------
  // Helpers de domínio
  // -------------------------------------------------------------------------

  const getWorkflowOr404 = async (id: string): Promise<Workflow> => {
    const workflow = await deps.workflows.get(id);
    if (!workflow) throw new ApiError(404, "WORKFLOW_NOT_FOUND", `Workflow "${id}" não encontrado`);
    return workflow;
  };

  /** Validação completa antes de aceitar um workflow: forma (Zod) → grafo (core) → cron → rotas de webhook. */
  const admitWorkflow = async (input: unknown) => {
    // A versão é atribuída pelo servidor (atual + 1): o cliente pode omiti-la.
    const parsed = parseWorkflow(input !== null && typeof input === "object" && !Array.isArray(input) ? { version: 1, ...input } : input);
    if (!parsed.ok) throw new ApiError(400, "INVALID_SCHEMA", "O documento não segue o schema de workflow", parsed.error);
    const workflow = parsed.value;

    const plan = validateWorkflow(workflow);
    if (!plan.ok) throw new ApiError(422, "INVALID_WORKFLOW", "O grafo do workflow é inválido", plan.error);

    const cronIssues = validateCronTriggers(workflow);
    if (cronIssues.length > 0) throw new ApiError(422, "INVALID_CRON", "Gatilho cron inválido", cronIssues);

    const routes = webhookRoutesOf(workflow);
    const seen = new Set<string>();
    for (const route of routes) {
      const key = `${route.method} ${route.path}`;
      if (seen.has(key)) {
        throw new ApiError(409, "WEBHOOK_CONFLICT", `Dois gatilhos usam ${key} no mesmo workflow`, { route });
      }
      seen.add(key);
      const owner = await deps.workflows.findWebhook(route.method, route.path);
      if (owner && owner.workflowId !== workflow.id) {
        throw new ApiError(409, "WEBHOOK_CONFLICT", `${key} já pertence ao workflow "${owner.workflowId}"`, { route, owner });
      }
    }
    return { workflow, plan: plan.value, routes };
  };

  const saveWorkflow = async (input: unknown, mode: "create" | "replace", expectedId?: string, message?: string) => {
    const { workflow, plan, routes } = await admitWorkflow(input);
    if (expectedId !== undefined && workflow.id !== expectedId) {
      throw new ApiError(400, "ID_MISMATCH", `O id do corpo ("${workflow.id}") difere do id da URL ("${expectedId}")`);
    }
    const existed = (await deps.workflows.get(workflow.id)) !== undefined;
    if (mode === "create" && existed) {
      throw new ApiError(409, "WORKFLOW_EXISTS", `Workflow "${workflow.id}" já existe (use PUT /workflows/${workflow.id})`);
    }
    let saved: Workflow;
    try {
      saved = await deps.workflows.save(workflow, message === undefined ? {} : { message });
    } catch (error) {
      if (error instanceof WebhookConflictError) {
        throw new ApiError(409, "WEBHOOK_CONFLICT", error.message, { route: { method: error.method, path: error.path } });
      }
      throw error;
    }
    const schedules = await deps.scheduler.sync(saved);
    return {
      created: !existed,
      body: {
        workflow: saved,
        plan: { layers: plan.layers, triggers: plan.triggerIds },
        webhooks: routes.map((route) => ({ method: route.method, path: `/webhooks${route.path}`, triggerId: route.triggerId })),
        schedules,
      },
    };
  };

  interface StartRunOptions {
    /** Requisição de origem: o id vai no job para correlacionar os logs do worker. */
    readonly request: FastifyRequest;
    /** Replay: execução de origem, nó de partida e nós reaproveitados (já concluídos). */
    readonly replay?: { readonly of: string; readonly fromNodeId: string; readonly nodes: Readonly<Record<string, NodeState>> };
  }

  /** Registra a execução (status `queued`, com a versão exata do workflow) e a enfileira. */
  const startRun = async (
    workflow: Workflow,
    triggerId: string,
    triggerKind: TriggerKind,
    payload: unknown,
    options: StartRunOptions,
  ): Promise<RunMeta> => {
    const createdAt = now().toISOString();
    const meta: RunMeta = {
      id: newRunId(),
      workflowId: workflow.id,
      workflowVersion: workflow.version,
      triggerId,
      triggerKind,
      status: "queued",
      ...(payload === undefined ? {} : { payload }),
      attempts: 0,
      maxAttempts: deps.maxAttempts,
      deadLettered: false,
      ...(options.replay === undefined ? {} : { replayOf: options.replay.of, replayFromNodeId: options.replay.fromNodeId }),
      createdAt,
      updatedAt: createdAt,
    };
    await deps.runs.create(meta, workflow);
    if (options.replay !== undefined) await deps.runs.putNodes(meta.id, options.replay.nodes);
    try {
      await deps.queue.enqueue({ runId: meta.id, workflowId: workflow.id, triggerId, triggerKind, ...correlationOf(options.request, meta.id) });
    } catch (error) {
      await deps.runs.updateMeta(meta.id, {
        status: "failed",
        error: { message: `Não foi possível enfileirar: ${error instanceof Error ? error.message : String(error)}`, code: "QUEUE_UNAVAILABLE" },
        finishedAt: now().toISOString(),
      });
      throw new ApiError(503, "QUEUE_UNAVAILABLE", "Fila de execuções indisponível; tente novamente", { runId: meta.id });
    }
    metrics?.runEnqueued(triggerKind);
    options.request.log.info({ runId: meta.id, workflowId: workflow.id, triggerKind }, "execução enfileirada");
    return meta;
  };

  const accepted = (meta: RunMeta) => ({ runId: meta.id, status: meta.status, links: { run: `/runs/${meta.id}` } });

  // -------------------------------------------------------------------------
  // Rotas
  // -------------------------------------------------------------------------

  const readiness = (request: FastifyRequest) =>
    checkHealth(deps.healthChecks ?? {}, {
      onError: (check, error) => request.log.warn({ check, err: error }, "dependência indisponível"),
    });

  /** O processo responde. Não olha dependências: reiniciar a API não conserta um banco fora do ar. */
  app.get("/health/live", async () => ({ status: "ok" }));

  /** Pronta para receber tráfego, com o detalhe de cada dependência. */
  app.get("/health/ready", async (request, reply) => {
    const report = await readiness(request);
    return reply.status(report.status === "ok" ? 200 : 503).send(report);
  });

  /** Forma resumida de `/health/ready`, mantida por compatibilidade. */
  app.get("/health", async (request, reply) => {
    const { status } = await readiness(request);
    return reply.status(status === "ok" ? 200 : 503).send({ status });
  });

  if (metrics !== undefined) {
    app.get("/metrics", async (_request, reply) => reply.type(metrics.registry.contentType).send(await metrics.registry.metrics()));
  }

  app.post("/workflows", async (request, reply) => {
    const { body } = await saveWorkflow(request.body, "create");
    return reply.status(201).send(body);
  });

  app.put("/workflows/:id", async (request, reply) => {
    const id = parseParam(IdentifierSchema, (request.params as { id: string }).id, "Id do workflow");
    const { created, body } = await saveWorkflow(request.body, "replace", id);
    return reply.status(created ? 201 : 200).send(body);
  });

  app.get("/workflows", async () => ({ workflows: await deps.workflows.list() }));

  app.get("/workflows/:id/versions", async (request) => {
    const id = parseParam(IdentifierSchema, (request.params as { id: string }).id, "Id do workflow");
    const versions = await deps.workflows.listVersions(id);
    if (versions.length === 0) throw new ApiError(404, "WORKFLOW_NOT_FOUND", `Workflow "${id}" não encontrado`);
    return { versions };
  });

  app.get("/workflows/:id/versions/:version", async (request) => {
    const params = request.params as { id: string; version: string };
    const id = parseParam(IdentifierSchema, params.id, "Id do workflow");
    const version = parseParam(VersionParamSchema, params.version, "Versão");
    const workflow = await deps.workflows.getVersion(id, version);
    if (!workflow) throw new ApiError(404, "VERSION_NOT_FOUND", `Versão ${version} do workflow "${id}" não encontrada`);
    return { workflow };
  });

  /** Rollback de um clique: a versão antiga vira uma NOVA versão (o histórico é preservado). */
  app.post("/workflows/:id/rollback", async (request) => {
    const id = parseParam(IdentifierSchema, (request.params as { id: string }).id, "Id do workflow");
    const { version } = parseBody(RollbackRequestSchema, request.body);
    const target = await deps.workflows.getVersion(id, version);
    if (!target) throw new ApiError(404, "VERSION_NOT_FOUND", `Versão ${version} do workflow "${id}" não encontrada`);
    const { body } = await saveWorkflow(target, "replace", id, `rollback para v${version}`);
    return { ...body, rolledBackFrom: version };
  });

  app.get("/workflows/:id/metrics", async (request) => {
    const id = parseParam(IdentifierSchema, (request.params as { id: string }).id, "Id do workflow");
    const { days } = parseBody(MetricsQuerySchema, request.query);
    if ((await deps.workflows.listVersions(id)).length === 0) {
      throw new ApiError(404, "WORKFLOW_NOT_FOUND", `Workflow "${id}" não encontrado`);
    }
    const since = new Date(now().getTime() - days * 24 * 3600 * 1000);
    return { metrics: await deps.runs.metrics(id, since) };
  });

  app.get("/workflows/:id", async (request) => {
    const id = parseParam(IdentifierSchema, (request.params as { id: string }).id, "Id do workflow");
    return { workflow: await getWorkflowOr404(id) };
  });

  app.delete("/workflows/:id", async (request, reply) => {
    const id = parseParam(IdentifierSchema, (request.params as { id: string }).id, "Id do workflow");
    await getWorkflowOr404(id);
    await deps.scheduler.remove(id);
    await deps.workflows.delete(id);
    return reply.status(204).send();
  });

  app.post("/workflows/:id/runs", async (request, reply) => {
    const id = parseParam(IdentifierSchema, (request.params as { id: string }).id, "Id do workflow");
    const body = parseBody(RunRequestSchema, request.body ?? {});
    const workflow = await getWorkflowOr404(id);
    const triggers = workflow.nodes.filter((node) => isTriggerType(node.type));

    let trigger: WorkflowNode | undefined;
    if (body.triggerId !== undefined) {
      trigger = triggers.find((node) => node.id === body.triggerId);
      if (!trigger) throw new ApiError(400, "UNKNOWN_TRIGGER", `"${body.triggerId}" não é um gatilho do workflow "${id}"`);
    } else {
      const manual = triggers.filter((node) => node.type === "trigger.manual");
      trigger = manual.length === 1 ? manual[0] : triggers.length === 1 ? triggers[0] : undefined;
      if (!trigger) {
        throw new ApiError(400, "TRIGGER_REQUIRED", `Informe triggerId: o workflow tem os gatilhos ${triggers.map((t) => t.id).join(", ")}`);
      }
    }

    const meta = await startRun(workflow, trigger.id, triggerKindOf(trigger), body.payload, { request });
    return reply.status(202).send(accepted(meta));
  });

  app.get("/runs", async (request) => {
    const query = parseBody(LimitQuerySchema, request.query);
    return { runs: await deps.runs.list({ limit: query.limit, ...(query.workflowId === undefined ? {} : { workflowId: query.workflowId }) }) };
  });

  app.get("/runs/:id", async (request) => {
    const id = parseParam(RunIdSchema, (request.params as { id: string }).id, "Id da execução");
    const run = await deps.runs.get(id);
    if (!run) throw new ApiError(404, "RUN_NOT_FOUND", `Execução "${id}" não encontrada`);
    return { run };
  });

  app.get("/runs/:id/executions", async (request) => {
    const id = parseParam(RunIdSchema, (request.params as { id: string }).id, "Id da execução");
    const { nodeId } = parseBody(ExecutionsQuerySchema, request.query);
    if (!(await deps.runs.get(id))) throw new ApiError(404, "RUN_NOT_FOUND", `Execução "${id}" não encontrada`);
    return { executions: await deps.runs.listNodeExecutions(id, nodeId) };
  });

  /**
   * Time-Travel Replay parcial: cria uma NOVA execução que reaproveita as saídas da
   * execução de origem e reexecuta a partir de `fromNodeId` (por padrão na versão
   * mais nova do workflow, ou seja, com a correção que o usuário acabou de salvar).
   */
  app.post("/runs/:id/replay", async (request, reply) => {
    const id = parseParam(RunIdSchema, (request.params as { id: string }).id, "Id da execução");
    const body = parseBody(ReplayRequestSchema, request.body ?? {});
    const source = await deps.runs.get(id);
    if (!source) throw new ApiError(404, "RUN_NOT_FOUND", `Execução "${id}" não encontrada`);
    if (source.status === "queued" || source.status === "running" || source.status === "retrying") {
      throw new ApiError(409, "RUN_IN_PROGRESS", `A execução "${id}" ainda está em andamento (${source.status})`);
    }

    const target =
      body.version === "latest" ? await deps.workflows.get(source.workflowId) : await deps.workflows.getVersion(source.workflowId, body.version);
    if (!target) {
      throw new ApiError(404, "VERSION_NOT_FOUND", `Versão ${String(body.version)} do workflow "${source.workflowId}" não encontrada`);
    }
    const plan = validateWorkflow(target);
    if (!plan.ok) throw new ApiError(422, "INVALID_WORKFLOW", "O grafo do workflow é inválido", plan.error);

    const replay = planReplay(plan.value, source.nodes, body.fromNodeId, source.triggerId);
    if (!replay.ok) throw new ApiError(422, replay.error.code, replay.error.message, replay.error);

    const reusedNodes: Record<string, NodeState> = {};
    for (const nodeId of replay.value.reused) {
      const state = source.nodes[nodeId] as NodeState;
      reusedNodes[nodeId] = { ...state, status: "succeeded", restored: true };
    }
    const meta = await startRun(target, source.triggerId, source.triggerKind, source.payload, {
      request,
      replay: { of: source.id, fromNodeId: body.fromNodeId, nodes: reusedNodes },
    });
    return reply.status(202).send({
      ...accepted(meta),
      replayOf: source.id,
      fromNodeId: body.fromNodeId,
      workflowVersion: target.version,
      reused: replay.value.reused,
      rerun: replay.value.rerun,
    });
  });

  app.all("/webhooks/*", async (request, reply) => {
    const path = normalizeWebhookPath((request.params as { "*": string })["*"]);
    const route = await deps.workflows.findWebhook(request.method, path);
    if (!route) throw new ApiError(404, "WEBHOOK_NOT_FOUND", `Nenhum gatilho escuta ${request.method} ${path}`);
    const workflow = await getWorkflowOr404(route.workflowId);

    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !SENSITIVE_HEADERS.has(name.toLowerCase())));
    const payload = { body: request.body ?? null, query: request.query ?? {}, headers };
    const meta = await startRun(workflow, route.triggerId, "webhook", payload, { request });
    return reply.status(202).send(accepted(meta));
  });

  // -------------------------------------------------------------------------
  // IA: Prompt-to-Workflow
  // -------------------------------------------------------------------------

  app.get("/ai/status", async () => ({
    enabled: deps.ai?.configured === true,
    provider: deps.ai?.provider.name ?? null,
    model: deps.ai?.model ?? null,
  }));

  /** Evita colisão com um workflow existente: `pedidos` → `pedidos_2`, `pedidos_3`… */
  const freeWorkflowId = async (id: string): Promise<string> => {
    if ((await deps.workflows.get(id)) === undefined) return id;
    for (let suffix = 2; suffix < 1000; suffix += 1) {
      const candidate = `${id.slice(0, 60)}_${suffix}`;
      if ((await deps.workflows.get(candidate)) === undefined) return candidate;
    }
    return `${id.slice(0, 40)}_${newRunId().replaceAll("-", "").slice(0, 12)}`;
  };

  /**
   * Gera (sem salvar) um workflow a partir de linguagem natural. A resposta já passou
   * por Zod + validação do grafo; o editor abre o resultado no canvas para revisão.
   */
  app.post("/ai/workflows/generate", async (request, reply) => {
    const body = parseBody(GenerateRequestSchema, request.body ?? {});
    const ai = deps.ai;
    if (ai === undefined || !ai.configured) {
      throw new ApiError(503, "AI_NOT_CONFIGURED", "A camada de IA não está configurada: defina ANTHROPIC_API_KEY no .env da API");
    }
    // Se o cliente desistir (fechou a aba, cancelou), a chamada ao modelo é cancelada também.
    const abort = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) abort.abort();
    });
    let result: Awaited<ReturnType<typeof generateWorkflow>>;
    try {
      result = await generateWorkflow(ai.provider, body.prompt, {
        model: body.model ?? ai.model,
        signal: abort.signal,
        ...(ai.maxAttempts === undefined ? {} : { maxAttempts: ai.maxAttempts }),
      });
    } catch (error) {
      if (error instanceof LlmError) {
        throw new ApiError(LLM_ERROR_STATUS[error.code], error.code === "NOT_CONFIGURED" ? "AI_NOT_CONFIGURED" : "AI_PROVIDER_ERROR", error.message, {
          llmCode: error.code,
          retryable: error.retryable,
        });
      }
      throw error;
    }
    if (!result.ok) throw new ApiError(422, result.error.code, result.error.message, result.error);
    const generated = result.value;
    const id = await freeWorkflowId(generated.workflow.id);
    return { ...generated, workflow: { ...generated.workflow, id } };
  });

  app.get("/schedules", async () => ({ schedules: await deps.scheduler.list() }));

  app.get("/dlq", async (request) => {
    const query = parseBody(LimitQuerySchema, request.query);
    return { entries: await deps.deadLetters.list(query.limit) };
  });

  /**
   * Reprocessa uma execução da DLQ. Os nós que já tinham concluído NÃO rodam de
   * novo: o worker retoma do checkpoint, a partir do nó que falhou.
   */
  app.post("/dlq/:runId/retry", async (request, reply) => {
    const runId = parseParam(RunIdSchema, (request.params as { runId: string }).runId, "Id da execução");
    const entry = await deps.deadLetters.get(runId);
    if (!entry) throw new ApiError(404, "DLQ_ENTRY_NOT_FOUND", `Execução "${runId}" não está na DLQ`);
    const run = await deps.runs.get(runId);
    if (!run) throw new ApiError(409, "RUN_EXPIRED", `O estado da execução "${runId}" não existe mais (retenção expirada)`);

    await deps.runs.updateMeta(runId, { status: "queued", deadLettered: false, error: undefined, attempts: 0, finishedAt: undefined });
    try {
      await deps.queue.enqueue({ runId, workflowId: run.workflowId, triggerId: run.triggerId, triggerKind: run.triggerKind, ...correlationOf(request, runId) });
    } catch (error) {
      await deps.runs.updateMeta(runId, { status: "failed", deadLettered: true, error: run.error, attempts: run.attempts });
      throw new ApiError(503, "QUEUE_UNAVAILABLE", `Fila de execuções indisponível: ${error instanceof Error ? error.message : String(error)}`);
    }
    metrics?.runEnqueued(run.triggerKind);
    request.log.info({ runId, workflowId: run.workflowId }, "execução da DLQ reenfileirada");
    await deps.deadLetters.remove(runId);
    return reply.status(202).send(accepted({ ...run, status: "queued" }));
  });

  app.delete("/dlq/:runId", async (request, reply) => {
    const runId = parseParam(RunIdSchema, (request.params as { runId: string }).runId, "Id da execução");
    if (!(await deps.deadLetters.remove(runId))) {
      throw new ApiError(404, "DLQ_ENTRY_NOT_FOUND", `Execução "${runId}" não está na DLQ`);
    }
    return reply.status(204).send();
  });

  return app;
};
