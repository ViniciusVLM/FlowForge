import { z } from "zod";
import { err, ok, type Result } from "../result.js";
import { IdentifierSchema } from "./common.js";
import { EdgeSchema } from "./edge.js";
import { NodeSchema } from "./node.js";

/**
 * Contrato base de um Workflow.
 *
 * O schema valida apenas a FORMA do documento. As regras de grafo
 * (ids duplicados, arestas órfãs, ciclos, handles de condição etc.)
 * são responsabilidade do `@flowforge/core`, que devolve erros tipados.
 */
export const WorkflowSchema = z.object({
  id: IdentifierSchema,
  name: z.string().trim().min(1).max(200),
  version: z.number().int().positive(),
  description: z.string().max(2000).optional(),
  nodes: z.array(NodeSchema).min(1, { message: "O workflow precisa de pelo menos um nó" }),
  edges: z.array(EdgeSchema).default([]),
});

export type Workflow = z.infer<typeof WorkflowSchema>;
export type WorkflowInput = z.input<typeof WorkflowSchema>;

export interface SchemaIssue {
  /** Caminho no documento, ex.: `nodes.2.config.url`. */
  readonly path: string;
  readonly message: string;
}

/** Faz o parse de um documento desconhecido sem lançar exceção. */
export const parseWorkflow = (input: unknown): Result<Workflow, SchemaIssue[]> => {
  const parsed = WorkflowSchema.safeParse(input);
  if (parsed.success) return ok(parsed.data);
  return err(
    parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  );
};
