import { IdentifierSchema, RunIdSchema, WorkflowSchema } from "@flowforge/shared";
import { z } from "zod";
import * as contract from "./contract.js";

export type DocumentedMethod = "get" | "post" | "put" | "patch" | "delete";

export interface Operation {
  readonly methods: readonly DocumentedMethod[];
  /** No formato do Fastify (`/runs/:id`). */
  readonly path: string;
  readonly tag: string;
  readonly summary: string;
  readonly description?: string;
  readonly params?: Readonly<Record<string, z.ZodType>>;
  readonly query?: z.ZodObject;
  /** Nome do componente + schema. */
  readonly body?: { readonly name: string; readonly schema: z.ZodType; readonly required: boolean };
  readonly responses: Readonly<
    Record<number, { readonly description: string; readonly name?: string; readonly schema?: z.ZodType; readonly contentType?: string }>
  >;
  /** Códigos estáveis de erro (`error.code`), por status. */
  readonly errors?: Readonly<Record<number, readonly string[]>>;
}

const workflowId = { id: IdentifierSchema };
const runId = { id: RunIdSchema };
const accepted = { description: "Execução enfileirada", name: "AcceptedRun", schema: contract.AcceptedRunResponseSchema };
const saveErrors = {
  400: ["INVALID_SCHEMA"],
  409: ["WEBHOOK_CONFLICT"],
  422: ["INVALID_WORKFLOW", "INVALID_CRON"],
};

/** Todas as rotas públicas. Um teste garante que nenhuma rota registrada fique de fora, nem sobre aqui. */
export const OPERATIONS: readonly Operation[] = [
  {
    methods: ["get"],
    path: "/workflows",
    tag: "Workflows",
    summary: "Lista os workflows",
    responses: { 200: { description: "Versão atual de cada workflow", name: "WorkflowList", schema: contract.WorkflowListResponseSchema } },
  },
  {
    methods: ["post"],
    path: "/workflows",
    tag: "Workflows",
    summary: "Cria um workflow",
    description: "Valida forma, grafo, cron e rotas de webhook. O número da versão é atribuído pelo servidor.",
    body: { name: "WorkflowInput", schema: WorkflowSchema, required: true },
    responses: { 201: { description: "Criado", name: "SavedWorkflow", schema: contract.SavedWorkflowResponseSchema } },
    errors: { ...saveErrors, 409: ["WORKFLOW_EXISTS", "WEBHOOK_CONFLICT"] },
  },
  {
    methods: ["get"],
    path: "/workflows/:id",
    tag: "Workflows",
    summary: "Versão atual de um workflow",
    params: workflowId,
    responses: { 200: { description: "Workflow", name: "WorkflowEnvelope", schema: contract.WorkflowResponseSchema } },
    errors: { 400: ["INVALID_PARAMETER"], 404: ["WORKFLOW_NOT_FOUND"] },
  },
  {
    methods: ["put"],
    path: "/workflows/:id",
    tag: "Workflows",
    summary: "Salva uma nova versão (ou cria)",
    params: workflowId,
    body: { name: "WorkflowInput", schema: WorkflowSchema, required: true },
    responses: {
      200: { description: "Nova versão salva", name: "SavedWorkflow", schema: contract.SavedWorkflowResponseSchema },
      201: { description: "Criado", name: "SavedWorkflow", schema: contract.SavedWorkflowResponseSchema },
    },
    errors: { ...saveErrors, 400: ["INVALID_SCHEMA", "INVALID_PARAMETER", "ID_MISMATCH"] },
  },
  {
    methods: ["delete"],
    path: "/workflows/:id",
    tag: "Workflows",
    summary: "Exclui um workflow",
    description: "Exclusão lógica: libera webhooks e agendamentos; versões e execuções continuam consultáveis.",
    params: workflowId,
    responses: { 204: { description: "Excluído" } },
    errors: { 400: ["INVALID_PARAMETER"], 404: ["WORKFLOW_NOT_FOUND"] },
  },
  {
    methods: ["get"],
    path: "/workflows/:id/versions",
    tag: "Workflows",
    summary: "Histórico de versões",
    params: workflowId,
    responses: { 200: { description: "Da mais nova para a mais antiga", name: "VersionList", schema: contract.VersionListResponseSchema } },
    errors: { 400: ["INVALID_PARAMETER"], 404: ["WORKFLOW_NOT_FOUND"] },
  },
  {
    methods: ["get"],
    path: "/workflows/:id/versions/:version",
    tag: "Workflows",
    summary: "Conteúdo de uma versão",
    params: { ...workflowId, version: contract.VersionParamSchema },
    responses: { 200: { description: "Workflow", name: "WorkflowEnvelope", schema: contract.WorkflowResponseSchema } },
    errors: { 400: ["INVALID_PARAMETER"], 404: ["VERSION_NOT_FOUND"] },
  },
  {
    methods: ["post"],
    path: "/workflows/:id/rollback",
    tag: "Workflows",
    summary: "Restaura uma versão antiga como versão nova",
    params: workflowId,
    body: { name: "RollbackRequest", schema: contract.RollbackRequestSchema, required: true },
    responses: { 200: { description: "Nova versão com o conteúdo antigo", name: "RolledBackWorkflow", schema: contract.RollbackResponseSchema } },
    errors: { ...saveErrors, 400: ["INVALID_PARAMETER", "INVALID_BODY"], 404: ["VERSION_NOT_FOUND"] },
  },
  {
    methods: ["get"],
    path: "/workflows/:id/metrics",
    tag: "Workflows",
    summary: "Execuções, falhas e latência por nó",
    params: workflowId,
    query: contract.MetricsQuerySchema,
    responses: { 200: { description: "Métricas do período", name: "WorkflowMetrics", schema: contract.WorkflowMetricsResponseSchema } },
    errors: { 400: ["INVALID_PARAMETER", "INVALID_BODY"], 404: ["WORKFLOW_NOT_FOUND"] },
  },
  {
    methods: ["post"],
    path: "/workflows/:id/runs",
    tag: "Execuções",
    summary: "Executa um workflow",
    description: "Responde assim que a execução entra na fila. `triggerId` só é obrigatório quando há mais de um gatilho possível.",
    params: workflowId,
    body: { name: "RunRequest", schema: contract.RunRequestSchema, required: false },
    responses: { 202: accepted },
    errors: {
      400: ["INVALID_PARAMETER", "INVALID_BODY", "UNKNOWN_TRIGGER", "TRIGGER_REQUIRED"],
      404: ["WORKFLOW_NOT_FOUND"],
      503: ["QUEUE_UNAVAILABLE"],
    },
  },
  {
    methods: ["get"],
    path: "/runs",
    tag: "Execuções",
    summary: "Lista execuções, das mais recentes para as mais antigas",
    query: contract.LimitQuerySchema,
    responses: { 200: { description: "Execuções, sem o estado por nó", name: "RunList", schema: contract.RunListResponseSchema } },
    errors: { 400: ["INVALID_BODY"] },
  },
  {
    methods: ["get"],
    path: "/runs/:id",
    tag: "Execuções",
    summary: "Estado de uma execução e de cada nó",
    params: runId,
    responses: { 200: { description: "Execução", name: "RunEnvelope", schema: contract.RunResponseSchema } },
    errors: { 400: ["INVALID_PARAMETER"], 404: ["RUN_NOT_FOUND"] },
  },
  {
    methods: ["get"],
    path: "/runs/:id/executions",
    tag: "Execuções",
    summary: "Entrada e saída de cada tentativa de cada nó",
    params: runId,
    query: contract.ExecutionsQuerySchema,
    responses: { 200: { description: "Em ordem cronológica", name: "ExecutionList", schema: contract.ExecutionListResponseSchema } },
    errors: { 400: ["INVALID_PARAMETER", "INVALID_BODY"], 404: ["RUN_NOT_FOUND"] },
  },
  {
    methods: ["post"],
    path: "/runs/:id/replay",
    tag: "Execuções",
    summary: "Time-Travel Replay a partir de um nó",
    description: "Cria uma nova execução que reaproveita as saídas anteriores e reexecuta o nó escolhido e seus descendentes.",
    params: runId,
    body: { name: "ReplayRequest", schema: contract.ReplayRequestSchema, required: true },
    responses: { 202: { description: "Replay enfileirado", name: "AcceptedReplay", schema: contract.ReplayResponseSchema } },
    errors: {
      400: ["INVALID_PARAMETER", "INVALID_BODY"],
      404: ["RUN_NOT_FOUND", "VERSION_NOT_FOUND"],
      409: ["RUN_IN_PROGRESS"],
      422: ["INVALID_WORKFLOW", "MISSING_UPSTREAM_DATA", "UNKNOWN_NODE", "UNKNOWN_TRIGGER"],
      503: ["QUEUE_UNAVAILABLE"],
    },
  },
  {
    methods: ["get", "post", "put", "patch", "delete"],
    path: "/webhooks/*",
    tag: "Gatilhos",
    summary: "Dispara o workflow que escuta este método e caminho",
    description: "Aceita qualquer corpo. O fluxo recebe `{ body, query, headers }`, sem os cabeçalhos de credenciais.",
    responses: { 202: accepted },
    errors: { 404: ["WEBHOOK_NOT_FOUND"], 503: ["QUEUE_UNAVAILABLE"] },
  },
  {
    methods: ["get"],
    path: "/schedules",
    tag: "Gatilhos",
    summary: "Agendamentos Cron ativos",
    responses: { 200: { description: "Agendamentos", name: "ScheduleList", schema: contract.ScheduleListResponseSchema } },
  },
  {
    methods: ["get"],
    path: "/dlq",
    tag: "Dead Letter Queue",
    summary: "Execuções que falharam em definitivo",
    query: contract.LimitQuerySchema.pick({ limit: true }),
    responses: { 200: { description: "Entradas da DLQ", name: "DeadLetterList", schema: contract.DeadLetterListResponseSchema } },
    errors: { 400: ["INVALID_BODY"] },
  },
  {
    methods: ["post"],
    path: "/dlq/:runId/retry",
    tag: "Dead Letter Queue",
    summary: "Reprocessa a partir do nó que falhou",
    params: { runId: RunIdSchema },
    responses: { 202: accepted },
    errors: { 400: ["INVALID_PARAMETER"], 404: ["DLQ_ENTRY_NOT_FOUND"], 409: ["RUN_EXPIRED"], 503: ["QUEUE_UNAVAILABLE"] },
  },
  {
    methods: ["delete"],
    path: "/dlq/:runId",
    tag: "Dead Letter Queue",
    summary: "Descarta uma entrada",
    params: { runId: RunIdSchema },
    responses: { 204: { description: "Descartada" } },
    errors: { 400: ["INVALID_PARAMETER"], 404: ["DLQ_ENTRY_NOT_FOUND"] },
  },
  {
    methods: ["get"],
    path: "/ai/status",
    tag: "IA",
    summary: "Diz se a camada de IA está ativa",
    responses: { 200: { description: "Estado da IA", name: "AiStatus", schema: contract.AiStatusResponseSchema } },
  },
  {
    methods: ["post"],
    path: "/ai/workflows/generate",
    tag: "IA",
    summary: "Prompt-to-Workflow: gera um workflow a partir de texto",
    description: "O resultado já foi validado, mas não é salvo: revise e envie para `POST /workflows`.",
    body: { name: "GenerateRequest", schema: contract.GenerateRequestSchema, required: true },
    responses: { 200: { description: "Rascunho validado", name: "GeneratedWorkflow", schema: contract.GeneratedWorkflowResponseSchema } },
    errors: {
      400: ["INVALID_BODY"],
      422: ["GENERATION_FAILED", "AI_PROVIDER_ERROR"],
      429: ["AI_PROVIDER_ERROR"],
      502: ["AI_PROVIDER_ERROR"],
      503: ["AI_NOT_CONFIGURED", "AI_PROVIDER_ERROR"],
      504: ["AI_PROVIDER_ERROR"],
    },
  },
  {
    methods: ["get"],
    path: "/ws",
    tag: "Tempo real",
    summary: "WebSocket com os eventos das execuções",
    description:
      'Depois de conectar, envie `{"type":"subscribe","channel":"workflow:<id>"}`, `run:<id>` ou `*`. O servidor envia `run.updated` e `run.event`.',
    responses: { 101: { description: "Conexão promovida a WebSocket" } },
  },
  {
    methods: ["get"],
    path: "/health",
    tag: "Operação",
    summary: "Saúde, em versão resumida",
    responses: {
      200: { description: "Tudo ok", name: "Health", schema: contract.HealthResponseSchema },
      503: { description: "Alguma dependência falhou", name: "Health", schema: contract.HealthResponseSchema },
    },
  },
  {
    methods: ["get"],
    path: "/health/live",
    tag: "Operação",
    summary: "O processo responde",
    responses: { 200: { description: "No ar", name: "Health", schema: contract.HealthResponseSchema } },
  },
  {
    methods: ["get"],
    path: "/health/ready",
    tag: "Operação",
    summary: "Pronta para receber tráfego, com cada dependência",
    responses: {
      200: { description: "Tudo ok", name: "Readiness", schema: contract.ReadinessResponseSchema },
      503: { description: "Alguma dependência falhou", name: "Readiness", schema: contract.ReadinessResponseSchema },
    },
  },
  {
    methods: ["get"],
    path: "/metrics",
    tag: "Operação",
    summary: "Métricas no formato Prometheus",
    responses: { 200: { description: "Texto do Prometheus", contentType: "text/plain" } },
  },
];

type Json = Record<string, unknown>;

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });

/** `/runs/:id` → `/runs/{id}`; `/webhooks/*` → `/webhooks/{path}`. */
const openApiPath = (path: string): string => path.replace(/:(\w+)/g, "{$1}").replace("*", "{path}");

const inline = (schema: z.ZodType): Json => {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, { io: "input" });
  return json;
};

const components = (schemas: ReadonlyMap<string, z.ZodType>, io: "input" | "output"): Json => {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of schemas) registry.add(schema, { id });
  const generated = z.toJSONSchema(registry, { io, uri: (id) => `#/components/schemas/${id}` }).schemas;
  return Object.fromEntries(Object.entries(generated).map(([name, { $schema: _schema, $id: _id, ...json }]) => [name, json]));
};

/** Documento OpenAPI 3.1 gerado dos schemas Zod. */
export const buildOpenApiDocument = (): Json => {
  const inputs = new Map<string, z.ZodType>();
  const outputs = new Map<string, z.ZodType>([["Error", contract.ErrorResponseSchema]]);
  const paths: Record<string, Json> = {};

  for (const operation of OPERATIONS) {
    const path = openApiPath(operation.path);
    const responses: Json = {};
    for (const [status, response] of Object.entries(operation.responses)) {
      if (response.name !== undefined && response.schema !== undefined) outputs.set(response.name, response.schema);
      const schema = response.name === undefined ? (response.contentType === undefined ? undefined : { type: "string" }) : ref(response.name);
      responses[status] = {
        description: response.description,
        ...(schema === undefined ? {} : { content: { [response.contentType ?? "application/json"]: { schema } } }),
      };
    }
    for (const [status, codes] of Object.entries(operation.errors ?? {})) {
      responses[status] = { description: codes.map((code) => `\`${code}\``).join(" · "), content: { "application/json": { schema: ref("Error") } } };
    }
    if (operation.body !== undefined) inputs.set(operation.body.name, operation.body.schema);

    const query = operation.query === undefined ? undefined : (inline(operation.query) as { properties?: Json; required?: string[] });
    const parameters = [
      ...Object.entries(operation.params ?? {}).map(([name, schema]) => ({ name, in: "path", required: true, schema: inline(schema) })),
      ...(operation.path.endsWith("*") ? [{ name: "path", in: "path", required: true, schema: { type: "string" } }] : []),
      ...Object.entries(query?.properties ?? {}).map(([name, schema]) => ({ name, in: "query", required: query?.required?.includes(name) === true, schema })),
    ];

    for (const method of operation.methods) {
      paths[path] = {
        ...paths[path],
        [method]: {
          tags: [operation.tag],
          operationId: `${method}${path.replace(/[^A-Za-z]+(\w?)/g, (_match, letter: string) => letter.toUpperCase())}`,
          summary: operation.summary,
          ...(operation.description === undefined ? {} : { description: operation.description }),
          ...(parameters.length === 0 ? {} : { parameters }),
          ...(operation.body === undefined
            ? {}
            : { requestBody: { required: operation.body.required, content: { "application/json": { schema: ref(operation.body.name) } } } }),
          responses,
        },
      };
    }
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "FlowForge API",
      version: "0.1.0",
      description: "Orquestração e automação de workflows. Toda resposta traz `x-request-id`; envie o seu para correlacionar com os logs.",
    },
    tags: [...new Set(OPERATIONS.map((operation) => operation.tag))].map((name) => ({ name })),
    paths,
    components: { schemas: { ...components(inputs, "input"), ...components(outputs, "output") } },
  };
};
