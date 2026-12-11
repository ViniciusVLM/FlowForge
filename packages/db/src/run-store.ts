import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  NodeExecutionSchema,
  NodeStateSchema,
  RunMetaSchema,
  WorkflowSchema,
  type NodeExecution,
  type NodeState,
  type RunMeta,
  type RunRecord,
  type Workflow,
} from "@flowforge/shared";
import {
  RunNotFoundError,
  type ListRunsOptions,
  type RunMetaPatch,
  type RunStore,
  type WorkflowMetrics,
} from "@flowforge/queue";
import { pgErrorCode, PG_FOREIGN_KEY_VIOLATION, type Database } from "./client.js";
import { nodeExecutions, runNodes, runs, workflowVersions } from "./schema.js";

type RunRow = typeof runs.$inferSelect;
type RunInsert = typeof runs.$inferInsert;
type RunNodeRow = typeof runNodes.$inferSelect;

/** `null` do banco vira campo ausente (o contrato usa opcionais, não null). */
const optional = <K extends string, V>(key: K, value: V | null | undefined): { [P in K]?: V } =>
  (value === null || value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

const toMeta = (row: RunRow): RunMeta =>
  RunMetaSchema.parse({
    id: row.id,
    workflowId: row.workflowId,
    workflowVersion: row.workflowVersion,
    triggerId: row.triggerId,
    triggerKind: row.triggerKind,
    status: row.status,
    ...optional("payload", row.payload),
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    ...optional("error", row.error),
    deadLettered: row.deadLettered,
    ...optional("replayOf", row.replayOf),
    ...optional("replayFromNodeId", row.replayFromNodeId),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...optional("startedAt", row.startedAt?.toISOString()),
    ...optional("finishedAt", row.finishedAt?.toISOString()),
  });

const toNodeState = (row: RunNodeRow): NodeState =>
  NodeStateSchema.parse({
    status: row.status,
    ...optional("input", row.input),
    ...optional("output", row.output),
    ...optional("error", row.error),
    ...optional("attempt", row.attempt),
    ...(row.restored ? { restored: true } : {}),
    ...optional("startedAt", row.startedAt),
    ...optional("finishedAt", row.finishedAt),
    ...optional("durationMs", row.durationMs),
  });

const date = (iso: string | undefined): Date | null => (iso === undefined ? null : new Date(iso));

/** Converte o patch do contrato para colunas (`undefined` explícito → NULL). */
const patchToColumns = (patch: RunMetaPatch): Partial<RunInsert> => {
  const columns: Partial<RunInsert> = {};
  const has = (key: keyof RunMetaPatch): boolean => Object.hasOwn(patch, key);
  if (has("workflowId") && patch.workflowId !== undefined) columns.workflowId = patch.workflowId;
  if (has("workflowVersion") && patch.workflowVersion !== undefined) columns.workflowVersion = patch.workflowVersion;
  if (has("triggerId") && patch.triggerId !== undefined) columns.triggerId = patch.triggerId;
  if (has("triggerKind") && patch.triggerKind !== undefined) columns.triggerKind = patch.triggerKind;
  if (has("status") && patch.status !== undefined) columns.status = patch.status;
  if (has("attempts") && patch.attempts !== undefined) columns.attempts = patch.attempts;
  if (has("maxAttempts") && patch.maxAttempts !== undefined) columns.maxAttempts = patch.maxAttempts;
  if (has("deadLettered") && patch.deadLettered !== undefined) columns.deadLettered = patch.deadLettered;
  if (has("payload")) columns.payload = patch.payload ?? null;
  if (has("error")) columns.error = patch.error ?? null;
  if (has("replayOf")) columns.replayOf = patch.replayOf ?? null;
  if (has("replayFromNodeId")) columns.replayFromNodeId = patch.replayFromNodeId ?? null;
  if (has("startedAt")) columns.startedAt = date(patch.startedAt);
  if (has("finishedAt")) columns.finishedAt = date(patch.finishedAt);
  return columns;
};

export interface PgRunStoreOptions {
  readonly now?: () => Date;
}

/**
 * Execuções no PostgreSQL. O "snapshot" do workflow é a linha imutável de
 * `workflow_versions` referenciada pela execução, sem duplicar o JSON.
 */
export class PgRunStore implements RunStore {
  private readonly now: () => Date;

  constructor(
    private readonly db: Database,
    options: PgRunStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async create(meta: RunMeta, _workflow: Workflow): Promise<boolean> {
    const valid = RunMetaSchema.parse(meta);
    const inserted = await this.db
      .insert(runs)
      .values({
        id: valid.id,
        workflowId: valid.workflowId,
        workflowVersion: valid.workflowVersion,
        triggerId: valid.triggerId,
        triggerKind: valid.triggerKind,
        status: valid.status,
        payload: valid.payload ?? null,
        attempts: valid.attempts,
        maxAttempts: valid.maxAttempts,
        error: valid.error ?? null,
        deadLettered: valid.deadLettered,
        replayOf: valid.replayOf ?? null,
        replayFromNodeId: valid.replayFromNodeId ?? null,
        createdAt: new Date(valid.createdAt),
        updatedAt: new Date(valid.updatedAt),
        startedAt: date(valid.startedAt),
        finishedAt: date(valid.finishedAt),
      })
      .onConflictDoNothing({ target: runs.id })
      .returning({ id: runs.id });
    return inserted.length === 1;
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const [row] = await this.db.select().from(runs).where(eq(runs.id, runId));
    if (!row) return undefined;
    const nodeRows = await this.db.select().from(runNodes).where(eq(runNodes.runId, runId));
    const nodes: Record<string, NodeState> = {};
    for (const nodeRow of nodeRows) nodes[nodeRow.nodeId] = toNodeState(nodeRow);
    return { ...toMeta(row), nodes };
  }

  async getWorkflow(runId: string): Promise<Workflow | undefined> {
    const [row] = await this.db
      .select({ definition: workflowVersions.definition })
      .from(runs)
      .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, runs.workflowId), eq(workflowVersions.version, runs.workflowVersion)))
      .where(eq(runs.id, runId));
    return row && WorkflowSchema.parse(row.definition);
  }

  async updateMeta(runId: string, patch: RunMetaPatch): Promise<RunMeta> {
    // Valida os valores informados antes de tocar o banco.
    RunMetaSchema.partial().parse(Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)));
    const [row] = await this.db
      .update(runs)
      .set({ ...patchToColumns(patch), updatedAt: this.now() })
      .where(eq(runs.id, runId))
      .returning();
    if (!row) throw new RunNotFoundError(runId);
    return toMeta(row);
  }

  async putNodes(runId: string, nodes: Readonly<Record<string, NodeState>>): Promise<void> {
    const entries = Object.entries(nodes);
    if (entries.length === 0) return;
    const values = entries.map(([nodeId, raw]) => {
      const state = NodeStateSchema.parse(raw);
      return {
        runId,
        nodeId,
        status: state.status,
        input: state.input ?? null,
        output: state.output ?? null,
        error: state.error ?? null,
        attempt: state.attempt ?? null,
        restored: state.restored === true,
        startedAt: state.startedAt ?? null,
        finishedAt: state.finishedAt ?? null,
        durationMs: state.durationMs === undefined ? null : Math.round(state.durationMs),
      };
    });
    try {
      await this.db
        .insert(runNodes)
        .values(values)
        .onConflictDoUpdate({
          target: [runNodes.runId, runNodes.nodeId],
          set: {
            status: sql`excluded.status`,
            input: sql`excluded.input`,
            output: sql`excluded.output`,
            error: sql`excluded.error`,
            attempt: sql`excluded.attempt`,
            restored: sql`excluded.restored`,
            startedAt: sql`excluded.started_at`,
            finishedAt: sql`excluded.finished_at`,
            durationMs: sql`excluded.duration_ms`,
          },
        });
    } catch (error) {
      if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) throw new RunNotFoundError(runId);
      throw error;
    }
  }

  async appendNodeExecution(execution: NodeExecution): Promise<void> {
    const valid = NodeExecutionSchema.parse(execution);
    try {
      await this.db.insert(nodeExecutions).values({
        runId: valid.runId,
        nodeId: valid.nodeId,
        attempt: valid.attempt,
        status: valid.status,
        input: valid.input ?? null,
        output: valid.output ?? null,
        error: valid.error ?? null,
        startedAt: valid.startedAt,
        finishedAt: valid.finishedAt,
        durationMs: Math.round(valid.durationMs),
      });
    } catch (error) {
      if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) throw new RunNotFoundError(valid.runId);
      throw error;
    }
  }

  async listNodeExecutions(runId: string, nodeId?: string): Promise<NodeExecution[]> {
    const rows = await this.db
      .select()
      .from(nodeExecutions)
      .where(nodeId === undefined ? eq(nodeExecutions.runId, runId) : and(eq(nodeExecutions.runId, runId), eq(nodeExecutions.nodeId, nodeId)))
      .orderBy(asc(nodeExecutions.id));
    return rows.map((row) =>
      NodeExecutionSchema.parse({
        runId: row.runId,
        nodeId: row.nodeId,
        attempt: row.attempt,
        status: row.status,
        ...optional("input", row.input),
        ...optional("output", row.output),
        ...optional("error", row.error),
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        durationMs: row.durationMs,
      }),
    );
  }

  async list(options: ListRunsOptions): Promise<RunMeta[]> {
    const rows = await this.db
      .select()
      .from(runs)
      .where(options.workflowId === undefined ? undefined : eq(runs.workflowId, options.workflowId))
      .orderBy(desc(runs.createdAt))
      .limit(options.limit);
    return rows.map(toMeta);
  }

  async metrics(workflowId: string, since: Date): Promise<WorkflowMetrics> {
    const statusRows = await this.db.execute<{ status: string; count: number }>(sql`
      select status, count(*)::int as count
      from runs
      where workflow_id = ${workflowId} and created_at >= ${since}
      group by status`);

    const durationRows = await this.db.execute<{ avg: string | null; p50: number | null; p95: number | null }>(sql`
      select avg(ms) as avg,
             percentile_cont(0.5) within group (order by ms) as p50,
             percentile_cont(0.95) within group (order by ms) as p95
      from (
        select extract(epoch from (finished_at - started_at)) * 1000 as ms
        from runs
        where workflow_id = ${workflowId} and created_at >= ${since}
          and status = 'succeeded' and started_at is not null and finished_at is not null
      ) as durations`);

    const nodeRows = await this.db.execute<{ node_id: string; executions: number; failures: number; avg_ms: string; p95_ms: number }>(sql`
      select e.node_id,
             count(*)::int as executions,
             (count(*) filter (where e.status = 'failed'))::int as failures,
             avg(e.duration_ms) as avg_ms,
             percentile_cont(0.95) within group (order by e.duration_ms) as p95_ms
      from node_executions e
      join runs r on r.id = e.run_id
      where r.workflow_id = ${workflowId} and r.created_at >= ${since}
      group by e.node_id
      order by e.node_id`);

    const byStatus: Record<string, number> = {};
    for (const row of statusRows.rows) byStatus[row.status] = row.count;
    const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
    const finished = (byStatus["succeeded"] ?? 0) + (byStatus["failed"] ?? 0);
    const round = (value: string | number | null | undefined): number | null =>
      value === null || value === undefined ? null : Math.round(Number(value) * 100) / 100;
    const duration = durationRows.rows[0];

    return {
      workflowId,
      since: since.toISOString(),
      runs: { total, byStatus, failureRate: finished === 0 ? 0 : (byStatus["failed"] ?? 0) / finished },
      durationMs: { avg: round(duration?.avg), p50: round(duration?.p50), p95: round(duration?.p95) },
      nodes: nodeRows.rows.map((row) => ({
        nodeId: row.node_id,
        executions: row.executions,
        failures: row.failures,
        avgMs: round(row.avg_ms) as number,
        p95Ms: round(row.p95_ms) as number,
      })),
    };
  }
}
