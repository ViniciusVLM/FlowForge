import { z } from "zod";
import { HttpMethodSchema, IdentifierSchema, PositionSchema } from "./common.js";

/** Tipos de nó do MVP (v1). */
export const NODE_TYPES = [
  "trigger.manual",
  "trigger.webhook",
  "trigger.cron",
  "action.http",
  "logic.condition",
  "transform.json",
  "ai.llm",
  "utility.wait",
] as const;

export const NodeTypeSchema = z.enum(NODE_TYPES);
export type NodeType = z.infer<typeof NodeTypeSchema>;

export const TRIGGER_NODE_TYPES = ["trigger.manual", "trigger.webhook", "trigger.cron"] as const satisfies readonly NodeType[];
export type TriggerNodeType = (typeof TRIGGER_NODE_TYPES)[number];

export const isTriggerType = (type: NodeType): type is TriggerNodeType =>
  (TRIGGER_NODE_TYPES as readonly NodeType[]).includes(type);

// ---------------------------------------------------------------------------
// Configurações específicas por tipo de nó
// ---------------------------------------------------------------------------

export const ManualTriggerConfigSchema = z.strictObject({});

export const WebhookTriggerConfigSchema = z.strictObject({
  path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/, { message: "O path do webhook deve começar com '/'" }),
  method: HttpMethodSchema.default("POST"),
});

/** Validação estrutural de cron (5 ou 6 campos). A semântica é validada pelo agendador (Fase 2). */
export const CronTriggerConfigSchema = z.strictObject({
  expression: z
    .string()
    .trim()
    .refine((value) => [5, 6].includes(value.split(/\s+/).length), {
      message: "Expressão cron deve ter 5 ou 6 campos",
    }),
  timezone: z.string().min(1).optional(),
});

export const HttpActionConfigSchema = z.strictObject({
  method: HttpMethodSchema.default("GET"),
  /** Pode conter interpolação, por isso não é validada como URL absoluta aqui. */
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  query: z.record(z.string(), z.string()).default({}),
  body: z.unknown().optional(),
  timeoutMs: z.number().int().min(1).max(300_000).default(30_000),
});

export const ConditionConfigSchema = z.strictObject({
  /** Expressão booleana, ex.: `{{fetch_price.data.price}} > 100`. Avaliada pelo runner (Fase 2). */
  expression: z.string().trim().min(1),
});

export const TransformJsonConfigSchema = z.strictObject({
  /** Mapeamento do payload de saída: cada valor pode conter interpolação. */
  mapping: z.record(z.string(), z.unknown()),
});

export const LlmConfigSchema = z.strictObject({
  model: z.string().min(1),
  prompt: z.string().min(1),
  systemPrompt: z.string().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  /** JSON Schema da saída estruturada esperada. */
  outputSchema: z.record(z.string(), z.unknown()).optional(),
});

/** Pausa a ramificação por um tempo fixo (útil para rate limiting e demonstrações de paralelismo). */
export const WaitConfigSchema = z.strictObject({
  durationMs: z.number().int().min(0).max(3_600_000),
});

// ---------------------------------------------------------------------------
// Nó (união discriminada por `type`)
// ---------------------------------------------------------------------------

const baseNodeShape = {
  id: IdentifierSchema,
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
};

const nodeVariant = <TType extends NodeType, TConfig extends z.ZodType>(type: TType, config: TConfig) =>
  z.object({ ...baseNodeShape, type: z.literal(type), config });

export const ManualTriggerNodeSchema = nodeVariant("trigger.manual", ManualTriggerConfigSchema.default({}));
export const WebhookTriggerNodeSchema = nodeVariant("trigger.webhook", WebhookTriggerConfigSchema);
export const CronTriggerNodeSchema = nodeVariant("trigger.cron", CronTriggerConfigSchema);
export const HttpActionNodeSchema = nodeVariant("action.http", HttpActionConfigSchema);
export const ConditionNodeSchema = nodeVariant("logic.condition", ConditionConfigSchema);
export const TransformJsonNodeSchema = nodeVariant("transform.json", TransformJsonConfigSchema);
export const LlmNodeSchema = nodeVariant("ai.llm", LlmConfigSchema);
export const WaitNodeSchema = nodeVariant("utility.wait", WaitConfigSchema);

export const NodeSchema = z.discriminatedUnion("type", [
  ManualTriggerNodeSchema,
  WebhookTriggerNodeSchema,
  CronTriggerNodeSchema,
  HttpActionNodeSchema,
  ConditionNodeSchema,
  TransformJsonNodeSchema,
  LlmNodeSchema,
  WaitNodeSchema,
]);

/** Nó já validado (defaults aplicados). */
export type WorkflowNode = z.infer<typeof NodeSchema>;
/** Nó como pode ser enviado pelo cliente (antes dos defaults). */
export type WorkflowNodeInput = z.input<typeof NodeSchema>;
export type NodeOfType<T extends NodeType> = Extract<WorkflowNode, { type: T }>;
