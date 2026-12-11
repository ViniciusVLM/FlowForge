import { validateWorkflow, type ExecutionPlan } from "@flowforge/core";
import { parseWorkflow, type WorkflowInput } from "@flowforge/shared";

export interface DraftIssue {
  readonly code: string;
  readonly message: string;
  readonly nodeIds: readonly string[];
  readonly edgeIds: readonly string[];
}

export interface DraftReport {
  readonly ok: boolean;
  readonly issues: readonly DraftIssue[];
  readonly byNode: ReadonlyMap<string, readonly DraftIssue[]>;
  readonly byEdge: ReadonlySet<string>;
  /** Plano de execução (camadas paralelas) quando o grafo é válido. */
  readonly plan?: ExecutionPlan;
}

const FIELD_NAMES: Readonly<Record<string, string>> = {
  url: "URL",
  path: "Caminho",
  expression: "Expressão",
  mapping: "Objeto de saída",
  durationMs: "Duração",
  model: "Modelo",
  prompt: "Prompt",
  label: "Nome do passo",
  timeoutMs: "Tempo limite",
  method: "Método",
  name: "Nome do workflow",
  id: "Id",
};

/**
 * Valida o rascunho do canvas com as MESMAS regras do servidor: schema Zod compartilhado
 * e, se a forma estiver certa, as regras de grafo do motor (ciclos, órfãos, gatilhos…).
 */
export const validateDraft = (draft: WorkflowInput): DraftReport => {
  const issues: DraftIssue[] = [];
  const parsed = parseWorkflow(draft);
  let plan: ExecutionPlan | undefined;

  if (!parsed.ok) {
    for (const issue of parsed.error) {
      const [root, index, ...rest] = issue.path.split(".");
      const position = Number(index);
      const nodeId = root === "nodes" && Number.isInteger(position) ? draft.nodes[position]?.id : undefined;
      const edgeId = root === "edges" && Number.isInteger(position) ? draft.edges?.[position]?.id : undefined;
      const field = rest.at(-1) ?? root ?? "";
      const label = FIELD_NAMES[field];
      issues.push({
        code: "SCHEMA",
        message: label ? `${label}: ${issue.message}` : issue.message,
        nodeIds: nodeId ? [nodeId] : [],
        edgeIds: edgeId ? [edgeId] : [],
      });
    }
  } else {
    const result = validateWorkflow(parsed.value);
    if (result.ok) {
      plan = result.value;
    } else {
      for (const issue of result.error) {
        const nodeIds = "nodeIds" in issue ? [...issue.nodeIds] : "nodeId" in issue ? [issue.nodeId] : [];
        const edgeIds = "edgeIds" in issue ? [...issue.edgeIds] : "edgeId" in issue ? [issue.edgeId] : [];
        issues.push({ code: issue.code, message: issue.message, nodeIds, edgeIds });
      }
    }
  }

  const byNode = new Map<string, DraftIssue[]>();
  const byEdge = new Set<string>();
  for (const issue of issues) {
    for (const nodeId of issue.nodeIds) byNode.set(nodeId, [...(byNode.get(nodeId) ?? []), issue]);
    for (const edgeId of issue.edgeIds) byEdge.add(edgeId);
  }
  return { ok: issues.length === 0, issues, byNode, byEdge, ...(plan === undefined ? {} : { plan }) };
};
