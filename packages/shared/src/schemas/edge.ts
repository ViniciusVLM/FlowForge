import { z } from "zod";
import { IdentifierSchema } from "./common.js";

/** Handles de saída de um nó `logic.condition`. */
export const CONDITION_HANDLES = ["true", "false"] as const;
export type ConditionHandle = (typeof CONDITION_HANDLES)[number];

export const EdgeSchema = z.object({
  id: IdentifierSchema,
  source: IdentifierSchema,
  target: IdentifierSchema,
  /** Saída específica do nó de origem (ex.: "true"/"false" em `logic.condition`). */
  sourceHandle: z.string().min(1).optional(),
});

export type WorkflowEdge = z.infer<typeof EdgeSchema>;
