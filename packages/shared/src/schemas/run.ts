import { z } from "zod";
import { IdentifierSchema } from "./common.js";

/**
 * Contratos de EXECUÇÃO (Fase 2) compartilhados entre API, worker e, depois, o canvas.
 * Tudo que atravessa o Redis (dados de job, estado da execução, DLQ) é validado
 * com estes schemas nas duas pontas.
 */

/** Id de execução: seguro para chaves Redis e URLs. */
export const RunIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, { message: "Id de execução inválido" });

export const TRIGGER_KINDS = ["manual", "webhook", "cron"] as const;
export const TriggerKindSchema = z.enum(TRIGGER_KINDS);
export type TriggerKind = z.infer<typeof TriggerKindSchema>;

/**
 * Id de correlação: nasce na requisição HTTP, viaja no job e aparece nos logs do worker.
 * O alfabeto restrito impede injeção em logs e cabeçalhos.
 */
export const RequestIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, { message: "Id de requisição inválido" });

/** Cabeçalho `traceparent` do W3C Trace Context. */
export const TraceparentSchema = z.string().regex(/^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);

/** Dados de um job na fila de execuções. */
export const RunJobDataSchema = z.object({
  /** Ausente em jobs criados pelo agendador Cron: o worker deriva o id do job. */
  runId: RunIdSchema.optional(),
  workflowId: IdentifierSchema,
  triggerId: IdentifierSchema,
  triggerKind: TriggerKindSchema,
  /** Requisição que originou a execução. Ausente em jobs do Cron. */
  requestId: RequestIdSchema.optional(),
  /** Contexto W3C do trace de origem, para o worker continuar o mesmo trace. */
  traceparent: TraceparentSchema.optional(),
  /** Usado só quando o worker precisa criar o registro da execução (jobs do Cron). */
  payload: z.unknown().optional(),
});
export type RunJobData = z.infer<typeof RunJobDataSchema>;

export const RUN_STATUSES = ["queued", "running", "retrying", "succeeded", "failed"] as const;
export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunRecordStatus = z.infer<typeof RunStatusSchema>;

export const NODE_STATUSES = ["pending", "running", "succeeded", "failed", "skipped", "cancelled"] as const;

export const SerializedErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.string().optional(),
  retryable: z.boolean().optional(),
});

export const NodeStateSchema = z.object({
  status: z.enum(NODE_STATUSES),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  durationMs: z.number().optional(),
  /** Entrada efetiva (config com variáveis resolvidas). */
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: SerializedErrorSchema.optional(),
  restored: z.boolean().optional(),
  /** Tentativa da execução em que o nó rodou. */
  attempt: z.number().int().positive().optional(),
});
export type NodeState = z.infer<typeof NodeStateSchema>;

/** Registro imutável de UMA execução de um nó (cada tentativa gera um). */
export const NodeExecutionSchema = z.object({
  runId: RunIdSchema,
  nodeId: z.string(),
  attempt: z.number().int().positive(),
  status: z.enum(["succeeded", "failed"]),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: SerializedErrorSchema.optional(),
  startedAt: z.number(),
  finishedAt: z.number(),
  durationMs: z.number(),
});
export type NodeExecution = z.infer<typeof NodeExecutionSchema>;

export const RunErrorSchema = z.object({
  message: z.string(),
  code: z.string().optional(),
  nodeId: z.string().optional(),
  retryable: z.boolean().optional(),
});
export type RunError = z.infer<typeof RunErrorSchema>;

/** Metadados de uma execução (sem estado por nó). */
export const RunMetaSchema = z.object({
  id: RunIdSchema,
  workflowId: IdentifierSchema,
  workflowVersion: z.number().int().positive(),
  triggerId: IdentifierSchema,
  triggerKind: TriggerKindSchema,
  status: RunStatusSchema,
  payload: z.unknown().optional(),
  /** Tentativas iniciadas pelo worker (1 = primeira execução). */
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  error: RunErrorSchema.optional(),
  deadLettered: z.boolean(),
  /** Replay parcial: execução de origem e nó a partir do qual se reexecutou. */
  replayOf: RunIdSchema.optional(),
  replayFromNodeId: z.string().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  finishedAt: z.iso.datetime().optional(),
});
export type RunMeta = z.infer<typeof RunMetaSchema>;

export const RunRecordSchema = RunMetaSchema.extend({
  nodes: z.record(z.string(), NodeStateSchema),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

/** Por que uma execução foi parar na Dead Letter Queue. */
export const DEAD_LETTER_REASONS = [
  /** Falha transitória (rede, 5xx, 429…) que persistiu após todas as tentativas. */
  "RETRIES_EXHAUSTED",
  /** Falha definitiva (4xx, erro de configuração/interpolação): repetir não adianta. */
  "NON_RETRYABLE",
  /** O snapshot do workflow não passou na validação do grafo. */
  "INVALID_WORKFLOW",
  /** O workflow foi removido antes da execução começar. */
  "WORKFLOW_NOT_FOUND",
  /** Job malformado na fila. */
  "INVALID_JOB",
  /** Falha de infraestrutura no worker (ex.: job travado além do limite, Redis indisponível). */
  "WORKER_ERROR",
] as const;
export const DeadLetterReasonSchema = z.enum(DEAD_LETTER_REASONS);
export type DeadLetterReason = z.infer<typeof DeadLetterReasonSchema>;

export const DeadLetterEntrySchema = z.object({
  runId: RunIdSchema,
  workflowId: z.string(),
  triggerId: z.string(),
  triggerKind: TriggerKindSchema.optional(),
  reason: DeadLetterReasonSchema,
  error: RunErrorSchema,
  attempts: z.number().int().nonnegative(),
  failedAt: z.iso.datetime(),
});
export type DeadLetterEntry = z.infer<typeof DeadLetterEntrySchema>;
