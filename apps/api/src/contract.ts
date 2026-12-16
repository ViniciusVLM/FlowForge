import {
  DeadLetterEntrySchema,
  HttpMethodSchema,
  IdentifierSchema,
  NodeExecutionSchema,
  RunIdSchema,
  RunMetaSchema,
  RunRecordSchema,
  RunStatusSchema,
  WorkflowSchema,
} from "@flowforge/shared";
import { z } from "zod";

/*
 * Contrato HTTP da API. Os schemas de requisição são os MESMOS que validam as rotas;
 * os de resposta são conferidos contra respostas reais em `test/openapi.test.ts`.
 * O documento OpenAPI (`openapi.ts`) é gerado daqui.
 */

// ---------------------------------------------------------------------------
// Requisições
// ---------------------------------------------------------------------------

export const GenerateRequestSchema = z.object({
  prompt: z.string().trim().min(3, { message: "Descreva o workflow (mínimo de 3 caracteres)" }).max(4000),
  model: z.string().trim().min(1).max(100).optional(),
});

export const RunRequestSchema = z
  .object({
    triggerId: IdentifierSchema.optional(),
    payload: z.unknown().optional(),
  })
  .default({});

export const ReplayRequestSchema = z.object({
  fromNodeId: IdentifierSchema,
  /** Versão do workflow a usar: "latest" (padrão, a corrigida) ou um número específico. */
  version: z.union([z.literal("latest"), z.number().int().positive()]).default("latest"),
});

export const RollbackRequestSchema = z.object({ version: z.number().int().positive() });

export const MetricsQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(7) });

export const ExecutionsQuerySchema = z.object({ nodeId: IdentifierSchema.optional() });

export const LimitQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  workflowId: IdentifierSchema.optional(),
});

export const VersionParamSchema = z.coerce.number().int().positive();

// ---------------------------------------------------------------------------
// Respostas
// ---------------------------------------------------------------------------

export const ErrorResponseSchema = z.object({
  error: z.object({
    /** Estável: decida por ele, não pela mensagem. */
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

const HealthStatusSchema = z.enum(["ok", "degraded"]);
export const HealthResponseSchema = z.object({ status: HealthStatusSchema });
export const ReadinessResponseSchema = z.object({
  status: HealthStatusSchema,
  checks: z.record(z.string(), z.object({ status: z.enum(["ok", "error"]), durationMs: z.number() })),
});

export const ScheduleSchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  triggerId: z.string(),
  expression: z.string(),
  timezone: z.string().optional(),
  /** Próximo disparo (epoch em ms). */
  next: z.number().optional(),
});

const PlanSchema = z.object({
  /** Nós da mesma camada podem rodar em paralelo. */
  layers: z.array(z.array(z.string())),
  triggers: z.array(z.string()),
});

export const SavedWorkflowResponseSchema = z.object({
  workflow: WorkflowSchema,
  plan: PlanSchema,
  webhooks: z.array(z.object({ method: HttpMethodSchema, path: z.string(), triggerId: z.string() })),
  schedules: z.array(ScheduleSchema),
});
export const RollbackResponseSchema = SavedWorkflowResponseSchema.extend({ rolledBackFrom: z.number().int() });

export const WorkflowResponseSchema = z.object({ workflow: WorkflowSchema });
export const WorkflowListResponseSchema = z.object({ workflows: z.array(WorkflowSchema) });
export const VersionListResponseSchema = z.object({
  versions: z.array(
    z.object({
      workflowId: z.string(),
      version: z.number().int(),
      name: z.string(),
      message: z.string().optional(),
      createdAt: z.iso.datetime(),
    }),
  ),
});

export const WorkflowMetricsResponseSchema = z.object({
  metrics: z.object({
    workflowId: z.string(),
    since: z.iso.datetime(),
    runs: z.object({
      total: z.number().int(),
      byStatus: z.record(z.string(), z.number().int()),
      /** Fração das execuções encerradas que falharam (0 a 1). */
      failureRate: z.number(),
    }),
    durationMs: z.object({ avg: z.number().nullable(), p50: z.number().nullable(), p95: z.number().nullable() }),
    nodes: z.array(
      z.object({ nodeId: z.string(), executions: z.number().int(), failures: z.number().int(), avgMs: z.number(), p95Ms: z.number() }),
    ),
  }),
});

export const AcceptedRunResponseSchema = z.object({
  runId: RunIdSchema,
  status: RunStatusSchema,
  links: z.object({ run: z.string() }),
});
export const ReplayResponseSchema = AcceptedRunResponseSchema.extend({
  replayOf: RunIdSchema,
  fromNodeId: z.string(),
  workflowVersion: z.number().int(),
  reused: z.array(z.string()),
  rerun: z.array(z.string()),
});

export const RunListResponseSchema = z.object({ runs: z.array(RunMetaSchema) });
export const RunResponseSchema = z.object({ run: RunRecordSchema });
export const ExecutionListResponseSchema = z.object({ executions: z.array(NodeExecutionSchema) });
export const ScheduleListResponseSchema = z.object({ schedules: z.array(ScheduleSchema) });
export const DeadLetterListResponseSchema = z.object({ entries: z.array(DeadLetterEntrySchema) });

export const AiStatusResponseSchema = z.object({ enabled: z.boolean(), provider: z.string().nullable(), model: z.string().nullable() });

export const GeneratedWorkflowResponseSchema = z.object({
  workflow: WorkflowSchema,
  plan: PlanSchema,
  attempts: z.number().int(),
  /** Problemas que o modelo corrigiu antes da resposta final. */
  corrections: z.array(
    z.object({
      kind: z.enum(["INVALID_JSON", "INVALID_SCHEMA", "INVALID_WORKFLOW"]),
      issues: z.array(z.object({ code: z.string(), path: z.string().optional(), message: z.string() })),
    }),
  ),
  model: z.string(),
  usage: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() }),
  warnings: z.array(z.string()).optional(),
});
