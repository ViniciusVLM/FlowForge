import type { NodeExecution, RunMeta } from "@flowforge/shared";
import type { WorkflowMetrics } from "./ports.js";

/** Percentil contínuo (interpolação linear), mesma semântica do `percentile_cont` do PostgreSQL. */
export const percentileCont = (values: readonly number[], fraction: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] as number;
  const high = sorted[upper] as number;
  return low + (high - low) * (position - lower);
};

const round = (value: number | null): number | null => (value === null ? null : Math.round(value * 100) / 100);

/** Cálculo em memória das métricas (o store PostgreSQL faz o mesmo em SQL). */
export const computeWorkflowMetrics = (
  workflowId: string,
  since: Date,
  runs: readonly RunMeta[],
  executions: readonly NodeExecution[],
): WorkflowMetrics => {
  const selected = runs.filter((run) => run.workflowId === workflowId && Date.parse(run.createdAt) >= since.getTime());
  const byStatus: Record<string, number> = {};
  for (const run of selected) byStatus[run.status] = (byStatus[run.status] ?? 0) + 1;
  const finished = (byStatus["succeeded"] ?? 0) + (byStatus["failed"] ?? 0);

  const durations = selected
    .filter((run) => run.status === "succeeded" && run.startedAt !== undefined && run.finishedAt !== undefined)
    .map((run) => Date.parse(run.finishedAt as string) - Date.parse(run.startedAt as string));

  const runIds = new Set(selected.map((run) => run.id));
  const perNode = new Map<string, NodeExecution[]>();
  for (const execution of executions) {
    if (!runIds.has(execution.runId)) continue;
    perNode.set(execution.nodeId, [...(perNode.get(execution.nodeId) ?? []), execution]);
  }

  return {
    workflowId,
    since: since.toISOString(),
    runs: { total: selected.length, byStatus, failureRate: finished === 0 ? 0 : (byStatus["failed"] ?? 0) / finished },
    durationMs: {
      avg: round(durations.length === 0 ? null : durations.reduce((sum, d) => sum + d, 0) / durations.length),
      p50: round(percentileCont(durations, 0.5)),
      p95: round(percentileCont(durations, 0.95)),
    },
    nodes: [...perNode.entries()]
      .map(([nodeId, list]) => {
        const values = list.map((execution) => execution.durationMs);
        return {
          nodeId,
          executions: list.length,
          failures: list.filter((execution) => execution.status === "failed").length,
          avgMs: round(values.reduce((sum, d) => sum + d, 0) / values.length) as number,
          p95Ms: round(percentileCont(values, 0.95)) as number,
        };
      })
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
  };
};
