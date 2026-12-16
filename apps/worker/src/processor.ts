import { UnrecoverableError } from "bullmq";
import {
  executeWorkflow,
  RunConfigurationError,
  validateWorkflow,
  type ExecutorRegistry,
  type RunEvent,
  type RunResult,
} from "@flowforge/core";
import { traceAttempt, type AttemptOutcome, type AttemptSpan, type RunMetrics } from "@flowforge/observability";
import { checkpointOf, type DeadLetterQueue, type RunStore, type WorkflowStore } from "@flowforge/queue";
import {
  RunJobDataSchema,
  type DeadLetterReason,
  type NodeState,
  type RunError,
  type RunJobData,
  type RunMeta,
  type Workflow,
} from "@flowforge/shared";

/** O mínimo de um job BullMQ de que o processador precisa (facilita testar sem Redis). */
export interface RunJob {
  readonly id?: string | undefined;
  readonly data: unknown;
  /** Falhas já registradas antes desta tentativa. */
  readonly attemptsMade: number;
  readonly opts: { readonly attempts?: number | undefined };
}

export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface ProcessorDeps {
  readonly runs: RunStore;
  readonly workflows: WorkflowStore;
  readonly deadLetters: DeadLetterQueue;
  readonly executors?: ExecutorRegistry;
  /** Limite de nós em paralelo DENTRO de uma execução. */
  readonly maxNodeConcurrency?: number;
  readonly now?: () => Date;
  readonly logger?: Logger;
  readonly metrics?: RunMetrics;
  /** Repassa eventos do runner (base para os WebSockets do canvas na Fase 4). */
  readonly onEvent?: (runId: string, event: RunEvent, workflowId: string) => void;
}

export interface RunOutcome {
  readonly runId: string;
  readonly status: "succeeded";
  readonly attempt: number;
  readonly durationMs: number;
}

/** Falha transitória: o BullMQ reagenda o job com backoff exponencial. */
export class RetryableRunError extends Error {
  override readonly name = "RetryableRunError";

  constructor(
    message: string,
    readonly runId: string,
    readonly nodeId?: string,
  ) {
    super(message);
  }
}

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** Jobs do agendador não carregam `runId`: deriva um id estável do id do job (o mesmo em todas as tentativas). */
export const runIdForJob = (data: RunJobData, jobId: string | undefined): string => {
  if (data.runId !== undefined) return data.runId;
  if (jobId === undefined) throw new UnrecoverableError("Job sem id e sem runId");
  return `${data.triggerKind}-${jobId.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 128);
};

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Processa um job da fila de execuções.
 *
 * Garantias:
 * - **Sem perda de dados:** cada transição de nó é gravada no RunStore. Numa nova
 *   tentativa, os nós já concluídos são restaurados do checkpoint, não reexecutados.
 * - **Retry seletivo:** só falhas `retryable` (rede, timeout, 5xx, 429) voltam para a
 *   fila com backoff. Erros definitivos (4xx, interpolação, workflow inválido) vão
 *   direto para a DLQ, sem gastar tentativas.
 * - **DLQ:** falhas definitivas e tentativas esgotadas viram uma entrada na Dead
 *   Letter Queue com o motivo, e a execução fica `failed` (reprocessável pela API).
 * - **Idempotência:** um job entregue de novo para uma execução já concluída não reexecuta nada.
 */
export const processRunJob = (job: RunJob, deps: ProcessorDeps, signal?: AbortSignal): Promise<RunOutcome> => {
  const startedAt = performance.now();
  const traceparent = RunJobDataSchema.safeParse(job.data).data?.traceparent;
  return traceAttempt(traceparent, { "flowforge.attempt": job.attemptsMade + 1 }, async (span) => {
    const report = (result: AttemptOutcome): void => {
      deps.metrics?.attemptFinished(result, performance.now() - startedAt);
      span.setAttributes({ "flowforge.outcome": result });
    };
    try {
      const outcome = await runAttempt(job, deps, span, signal);
      report("succeeded");
      return outcome;
    } catch (error) {
      if (error instanceof UnrecoverableError) report("dead_lettered");
      else report(error instanceof RetryableRunError && job.attemptsMade + 1 < (job.opts.attempts ?? 1) ? "retrying" : "error");
      throw error;
    }
  });
};

const runAttempt = async (job: RunJob, deps: ProcessorDeps, span: AttemptSpan, signal?: AbortSignal): Promise<RunOutcome> => {
  const now = deps.now ?? (() => new Date());
  const logger = deps.logger ?? silentLogger;
  const attempt = job.attemptsMade + 1;
  const maxAttempts = Math.max(1, job.opts.attempts ?? 1);
  const isLastAttempt = attempt >= maxAttempts;

  const parsed = RunJobDataSchema.safeParse(job.data);
  if (!parsed.success) {
    const runId = `invalid-${job.id ?? "sem-id"}`.replace(/[^A-Za-z0-9_-]/g, "-");
    await deps.deadLetters.add({
      runId,
      workflowId: "desconhecido",
      triggerId: "desconhecido",
      reason: "INVALID_JOB",
      error: { message: `Dados do job inválidos: ${parsed.error.message}` },
      attempts: attempt,
      failedAt: now().toISOString(),
    });
    deps.metrics?.deadLettered("INVALID_JOB");
    logger.error({ jobId: job.id, runId, reason: "INVALID_JOB" }, "job inválido enviado para a DLQ");
    throw new UnrecoverableError(`Job ${job.id ?? "?"} com dados inválidos`);
  }
  const data = parsed.data;
  const runId = runIdForJob(data, job.id);
  span.setAttributes({ "flowforge.run_id": runId, "flowforge.workflow_id": data.workflowId, "flowforge.trigger_kind": data.triggerKind });
  /** Contexto de toda linha de log desta tentativa; `requestId` liga à requisição HTTP de origem. */
  const log = {
    ...(data.requestId === undefined ? {} : { requestId: data.requestId }),
    jobId: job.id,
    runId,
    workflowId: data.workflowId,
    attempt,
    maxAttempts,
  };

  const deadLetter = async (reason: DeadLetterReason, error: RunError, meta?: RunMeta): Promise<never> => {
    await deps.deadLetters.add({
      runId,
      workflowId: data.workflowId,
      triggerId: data.triggerId,
      triggerKind: data.triggerKind,
      reason,
      error,
      attempts: attempt,
      failedAt: now().toISOString(),
    });
    if (meta) {
      await deps.runs.updateMeta(runId, { status: "failed", error, deadLettered: true, finishedAt: now().toISOString() });
    }
    deps.metrics?.deadLettered(reason);
    deps.metrics?.runFinished("failed", data.triggerKind);
    logger.error({ ...log, reason, error }, "execução enviada para a DLQ");
    throw new UnrecoverableError(`[${reason}] ${error.message}`);
  };

  // 1. Registro da execução (criado pela API; jobs do Cron são registrados aqui).
  let record = await deps.runs.get(runId);
  if (!record) {
    const workflow = await deps.workflows.get(data.workflowId);
    if (!workflow) return deadLetter("WORKFLOW_NOT_FOUND", { message: `Workflow "${data.workflowId}" não existe` });
    const createdAt = now().toISOString();
    await deps.runs.create(
      {
        id: runId,
        workflowId: workflow.id,
        workflowVersion: workflow.version,
        triggerId: data.triggerId,
        triggerKind: data.triggerKind,
        status: "queued",
        ...(data.payload === undefined ? {} : { payload: data.payload }),
        attempts: 0,
        maxAttempts,
        deadLettered: false,
        createdAt,
        updatedAt: createdAt,
      },
      workflow,
    );
    record = await deps.runs.get(runId);
    /* c8 ignore next -- acabou de ser criado. */
    if (!record) throw new Error(`Execução ${runId} sumiu logo após ser criada`);
  }

  if (record.status === "succeeded") {
    logger.warn(log, "job duplicado para execução já concluída: ignorado");
    return { runId, status: "succeeded", attempt, durationMs: 0 };
  }

  // 2. Snapshot do workflow e plano de execução.
  const workflow: Workflow | undefined = await deps.runs.getWorkflow(runId);
  if (!workflow) return deadLetter("WORKFLOW_NOT_FOUND", { message: `Snapshot do workflow da execução ${runId} não encontrado` }, record);
  const plan = validateWorkflow(workflow);
  if (!plan.ok) {
    return deadLetter(
      "INVALID_WORKFLOW",
      { message: plan.error.map((issue) => `[${issue.code}] ${issue.message}`).join("; "), code: "INVALID_WORKFLOW" },
      record,
    );
  }

  // 3. Início da tentativa: restaura o checkpoint e zera o estado dos demais nós.
  const checkpoint = checkpointOf(record);
  const startedAt = now().toISOString();
  await deps.runs.updateMeta(runId, {
    status: "running",
    attempts: attempt,
    maxAttempts,
    startedAt: record.startedAt ?? startedAt,
    finishedAt: undefined,
  });
  if (record.startedAt === undefined) deps.metrics?.queueWait(Date.parse(startedAt) - Date.parse(record.createdAt));
  const resetStates: Record<string, NodeState> = {};
  for (const nodeId of plan.value.order) if (!Object.hasOwn(checkpoint, nodeId)) resetStates[nodeId] = { status: "pending" };
  await deps.runs.putNodes(runId, resetStates);
  logger.info({ ...log, restored: Object.keys(checkpoint) }, "tentativa iniciada");

  // 4. Execução: cada evento de nó é persistido em ordem (cadeia de promessas).
  //    Estado atual em `run_nodes` + log imutável da tentativa em `node_executions`.
  let persistence: Promise<void> = Promise.resolve();
  let persistenceError: unknown;
  const enqueueWrite = (write: () => Promise<void>): void => {
    persistence = persistence.then(write).catch((error: unknown) => {
      persistenceError ??= error;
    });
  };
  const nodeTypeOf = (nodeId: string): string => plan.value.graph.nodes.get(nodeId)?.type ?? "desconhecido";
  const started = new Map<string, { input: unknown; at: number }>();
  const finish = (nodeId: string, at: number, durationMs: number, result: { output?: unknown; error?: NodeState["error"] }): void => {
    const begin = started.get(nodeId);
    const status = result.error === undefined ? "succeeded" : "failed";
    const nodeType = nodeTypeOf(nodeId);
    deps.metrics?.nodeFinished(nodeType, status, durationMs);
    // Entradas e saídas ficam no banco (GET /runs/:id/executions), nunca no log.
    if (result.error === undefined) logger.debug({ ...log, nodeId, nodeType, durationMs }, "nó concluído");
    else logger.warn({ ...log, nodeId, nodeType, durationMs, error: result.error }, "nó falhou");
    const state: NodeState = {
      status,
      attempt,
      startedAt: begin?.at ?? at - durationMs,
      finishedAt: at,
      durationMs,
      ...(begin === undefined ? {} : { input: begin.input }),
      ...(result.output === undefined ? {} : { output: result.output }),
      ...(result.error === undefined ? {} : { error: result.error }),
    };
    enqueueWrite(async () => {
      await deps.runs.putNodes(runId, { [nodeId]: state });
      await deps.runs.appendNodeExecution({
        runId,
        nodeId,
        attempt,
        status,
        startedAt: state.startedAt as number,
        finishedAt: at,
        durationMs,
        ...(begin === undefined ? {} : { input: begin.input }),
        ...(result.output === undefined ? {} : { output: result.output }),
        ...(result.error === undefined ? {} : { error: result.error }),
      });
    });
  };
  const onEvent = (event: RunEvent): void => {
    deps.onEvent?.(runId, event, record.workflowId);
    switch (event.type) {
      case "node.started":
        started.set(event.nodeId, { input: event.input, at: event.at });
        span.nodeStarted({ id: event.nodeId, type: nodeTypeOf(event.nodeId) }, event.at);
        enqueueWrite(() =>
          deps.runs.putNodes(runId, { [event.nodeId]: { status: "running", startedAt: event.at, input: event.input, attempt } }),
        );
        break;
      case "node.succeeded":
        span.nodeFinished(event.nodeId, event.at);
        finish(event.nodeId, event.at, event.durationMs, { output: event.output });
        break;
      case "node.failed":
        span.nodeFinished(event.nodeId, event.at, event.error);
        finish(event.nodeId, event.at, event.durationMs, { error: event.error });
        break;
      default:
        break; // estados finais de pulados/cancelados são gravados no fim, a partir do RunResult.
    }
  };

  let result: RunResult;
  try {
    result = await executeWorkflow(plan.value, {
      triggerId: record.triggerId,
      triggerPayload: record.payload,
      checkpoint,
      onEvent,
      ...(deps.executors === undefined ? {} : { executors: deps.executors }),
      ...(deps.maxNodeConcurrency === undefined ? {} : { maxConcurrency: deps.maxNodeConcurrency }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    await persistence;
    if (error instanceof RunConfigurationError) {
      return deadLetter("INVALID_WORKFLOW", { message: error.message, code: error.code }, record);
    }
    throw error;
  }

  await persistence;
  if (persistenceError !== undefined) {
    // O resultado não foi gravado com segurança: tenta de novo (o checkpoint parcial é aproveitado).
    throw new RetryableRunError(`Falha ao persistir o estado da execução: ${errorMessage(persistenceError)}`, runId);
  }
  // Snapshot final e consistente dos nós desta tentativa (pulados, cancelados…). Os restaurados
  // mantêm o registro original (entrada, duração, tentativa) e ganham a marca `restored`.
  const finalStates: Record<string, NodeState> = {};
  for (const [nodeId, state] of Object.entries(result.nodes)) {
    if (state.restored === true) {
      const original = record.nodes[nodeId];
      if (original && original.restored !== true) finalStates[nodeId] = { ...original, restored: true };
      continue;
    }
    finalStates[nodeId] = { ...(state as NodeState), ...(state.status === "skipped" || state.status === "pending" ? {} : { attempt }) };
  }
  await deps.runs.putNodes(runId, finalStates);

  if (result.status === "succeeded") {
    await deps.runs.updateMeta(runId, { status: "succeeded", error: undefined, finishedAt: now().toISOString() });
    deps.metrics?.runFinished("succeeded", data.triggerKind);
    logger.info({ ...log, durationMs: result.durationMs }, "execução concluída");
    return { runId, status: "succeeded", attempt, durationMs: result.durationMs };
  }

  if (result.status === "cancelled") {
    // Worker desligando: a execução volta para a fila e retoma do checkpoint em outro worker.
    await deps.runs.updateMeta(runId, { status: "retrying", error: { message: "Execução interrompida (worker encerrando)" } });
    throw new RetryableRunError("Execução interrompida: será retomada", runId);
  }

  const failedNodeId = result.failedNodeId as string;
  const nodeError = result.nodes[failedNodeId]?.error;
  const error: RunError = {
    message: nodeError?.message ?? "Falha desconhecida",
    nodeId: failedNodeId,
    ...(nodeError?.code === undefined ? {} : { code: nodeError.code }),
    retryable: nodeError?.retryable === true,
  };

  if (error.retryable === true && !isLastAttempt) {
    await deps.runs.updateMeta(runId, { status: "retrying", error });
    logger.warn({ ...log, nodeId: failedNodeId, error }, "falha transitória: nova tentativa com backoff");
    throw new RetryableRunError(`Nó "${failedNodeId}" falhou (tentativa ${attempt}/${maxAttempts}): ${error.message}`, runId, failedNodeId);
  }

  return deadLetter(error.retryable === true ? "RETRIES_EXHAUSTED" : "NON_RETRYABLE", error, record);
};

/**
 * Rede de segurança para falhas que não passaram pelo processador (job travado
 * além do limite, Redis caiu durante a gravação…): na falha DEFINITIVA do job,
 * garante a entrada na DLQ e o status `failed`. Idempotente.
 */
export const handleFailedJob = async (job: RunJob, error: Error, deps: Pick<ProcessorDeps, "runs" | "deadLetters" | "now" | "logger" | "metrics">): Promise<void> => {
  const now = deps.now ?? (() => new Date());
  const maxAttempts = Math.max(1, job.opts.attempts ?? 1);
  const final = error instanceof UnrecoverableError || error.name === "UnrecoverableError" || job.attemptsMade >= maxAttempts;
  if (!final) return;

  const parsed = RunJobDataSchema.safeParse(job.data);
  if (!parsed.success) return; // já tratado no processador (INVALID_JOB)
  const runId = runIdForJob(parsed.data, job.id);
  const record = await deps.runs.get(runId);
  if (record?.deadLettered === true || record?.status === "succeeded") return;
  if ((await deps.deadLetters.get(runId)) !== undefined) return;

  const runError: RunError = { message: error.message, code: "WORKER_ERROR" };
  await deps.deadLetters.add({
    runId,
    workflowId: parsed.data.workflowId,
    triggerId: parsed.data.triggerId,
    triggerKind: parsed.data.triggerKind,
    reason: "WORKER_ERROR",
    error: runError,
    attempts: job.attemptsMade,
    failedAt: now().toISOString(),
  });
  if (record) {
    await deps.runs.updateMeta(runId, { status: "failed", error: runError, deadLettered: true, finishedAt: now().toISOString() });
  }
  deps.metrics?.deadLettered("WORKER_ERROR");
  deps.metrics?.runFinished("failed", parsed.data.triggerKind);
  const { requestId, workflowId } = parsed.data;
  deps.logger?.error(
    { ...(requestId === undefined ? {} : { requestId }), jobId: job.id, runId, workflowId, error: runError },
    "falha de infraestrutura: execução enviada para a DLQ",
  );
};
