import { err, isTriggerType, ok, type Result } from "@flowforge/shared";
import { ancestorsOf, descendantsOf } from "./graph.js";
import type { ExecutionPlan } from "./validate.js";

/** Estado mínimo de um nó numa execução anterior. */
export interface PreviousNodeState {
  readonly status: string;
  readonly output?: unknown;
}

export interface ReplayPlan {
  /** Saídas reaproveitadas da execução de origem (nós que NÃO serão reexecutados). */
  readonly checkpoint: Readonly<Record<string, unknown>>;
  /** Nós reaproveitados, na ordem topológica. */
  readonly reused: readonly string[];
  /** Nós que voltam a executar: `fromNodeId` e tudo que depende dele (mais ramos que não tinham concluído). */
  readonly rerun: readonly string[];
}

export type ReplayIssue =
  | { readonly code: "UNKNOWN_NODE"; readonly nodeId: string; readonly message: string }
  | { readonly code: "UNKNOWN_TRIGGER"; readonly triggerId: string; readonly message: string }
  | { readonly code: "MISSING_UPSTREAM_DATA"; readonly nodeIds: readonly string[]; readonly message: string };

/**
 * Time-Travel Replay parcial: decide o que reaproveitar de uma execução anterior
 * para reexecutar a partir de `fromNodeId`.
 *
 * Regras:
 * - `fromNodeId` e todos os seus DESCENDENTES são reexecutados (é o trecho afetado pela correção).
 * - Todo nó que concluiu com sucesso na origem e não está nesse trecho é reaproveitado,
 *   inclusive ramos paralelos independentes e as decisões das condições.
 * - Os ANCESTRAIS de `fromNodeId` precisam ter dados na origem: concluídos (saída reaproveitada)
 *   ou pulados (ramo inativo, recalculado a partir das decisões). Se algum falhou ou nem
 *   rodou, não há dados para reaproveitar e o replay é recusado com os nós faltantes.
 * - Gatilhos que não iniciaram a execução nunca entram no checkpoint.
 *
 * O plano pode ser de uma versão MAIS NOVA do workflow (o usuário corrigiu o nó):
 * nós que não existem mais são ignorados.
 */
export const planReplay = (
  plan: ExecutionPlan,
  previous: Readonly<Record<string, PreviousNodeState>>,
  fromNodeId: string,
  triggerId: string,
): Result<ReplayPlan, ReplayIssue> => {
  if (!plan.graph.nodes.has(fromNodeId)) {
    return err({ code: "UNKNOWN_NODE", nodeId: fromNodeId, message: `O nó "${fromNodeId}" não existe nesta versão do workflow` });
  }
  if (!plan.triggerIds.includes(triggerId)) {
    return err({
      code: "UNKNOWN_TRIGGER",
      triggerId,
      message: `O gatilho "${triggerId}" da execução de origem não existe nesta versão do workflow`,
    });
  }

  const affected = descendantsOf(plan.graph, fromNodeId);
  affected.add(fromNodeId);

  const missing = [...ancestorsOf(plan.graph, fromNodeId)].filter((id) => {
    const node = plan.graph.nodes.get(id);
    if (node && isTriggerType(node.type) && id !== triggerId) return false; // gatilho alheio: sempre pulado
    const status = previous[id]?.status;
    return status !== "succeeded" && status !== "skipped";
  });
  if (missing.length > 0) {
    const ordered = plan.order.filter((id) => missing.includes(id));
    return err({
      code: "MISSING_UPSTREAM_DATA",
      nodeIds: ordered,
      message: `Não há dados da execução de origem para os nós anteriores a "${fromNodeId}": ${ordered.join(", ")}`,
    });
  }

  const checkpoint: Record<string, unknown> = {};
  const reused: string[] = [];
  const rerun: string[] = [];
  for (const id of plan.order) {
    const node = plan.graph.nodes.get(id);
    if (node && isTriggerType(node.type) && id !== triggerId) continue;
    const state = previous[id];
    if (!affected.has(id) && state?.status === "succeeded") {
      checkpoint[id] = state.output;
      reused.push(id);
    } else {
      rerun.push(id);
    }
  }
  return ok({ checkpoint, reused, rerun });
};
