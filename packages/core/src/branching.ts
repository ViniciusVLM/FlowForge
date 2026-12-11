import { isTriggerType } from "@flowforge/shared";
import type { ExecutionPlan } from "./validate.js";

export interface BranchResolutionInput {
  /** Resultado de cada `logic.condition` já avaliada (id do nó → true/false). */
  readonly decisions: ReadonlyMap<string, boolean>;
  /** Gatilho que iniciou a execução. Os demais gatilhos (e o que só deles depende) são pulados. */
  readonly triggerId?: string;
}

/**
 * Calcula quais nós devem ser PULADOS dadas as decisões das condições.
 *
 * Semântica (junção do tipo OR):
 * - Uma aresta está inativa se a origem foi pulada, ou se a origem é uma condição
 *   já decidida cuja saída (`sourceHandle`) não corresponde ao resultado.
 * - Um nó é pulado quando TODAS as suas arestas de entrada estão inativas.
 *   Assim, um nó de convergência após IF/ELSE executa se qualquer ramo chegar nele.
 * - Condições ainda não decididas mantêm suas arestas ativas (pendentes), o que
 *   permite chamar esta função incrementalmente durante a execução.
 */
export const resolveSkippedNodes = (plan: ExecutionPlan, input: BranchResolutionInput): Set<string> => {
  const skipped = new Set<string>();
  const { graph } = plan;

  for (const nodeId of plan.order) {
    const node = graph.nodes.get(nodeId);
    if (!node) continue;

    if (isTriggerType(node.type)) {
      if (input.triggerId !== undefined && input.triggerId !== nodeId) skipped.add(nodeId);
      continue;
    }

    const incoming = graph.incoming.get(nodeId) ?? [];
    if (incoming.length === 0) continue;

    const allInactive = incoming.every((edge) => {
      if (skipped.has(edge.source)) return true;
      const source = graph.nodes.get(edge.source);
      if (source?.type !== "logic.condition") return false;
      const decision = input.decisions.get(source.id);
      return decision !== undefined && edge.sourceHandle !== String(decision);
    });

    if (allInactive) skipped.add(nodeId);
  }

  return skipped;
};
