import {
  RunMetaSchema,
  type DeadLetterEntry,
  type NodeExecution,
  type NodeState,
  type RunJobData,
  type RunMeta,
  type RunRecord,
  type Workflow,
} from "@flowforge/shared";
import {
  RunNotFoundError,
  WebhookConflictError,
  webhookKey,
  webhookRoutesOf,
  type CronSchedule,
  type CronScheduler,
  type DeadLetterQueue,
  type ListRunsOptions,
  type RunMetaPatch,
  type RunQueue,
  type RunStore,
  type SaveWorkflowOptions,
  type WebhookRoute,
  type WorkflowMetrics,
  type WorkflowStore,
  type WorkflowVersionInfo,
} from "./ports.js";
import { computeWorkflowMetrics } from "./metrics.js";
import { cronSchedulesOf, parseCron } from "./cron.js";

/** Aplica um patch (`undefined` remove o campo) e revalida o resultado. */
export const applyMetaPatch = (meta: RunMeta, patch: RunMetaPatch, updatedAt: string): RunMeta => {
  const next: Record<string, unknown> = { ...meta };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  next["updatedAt"] = updatedAt;
  return RunMetaSchema.parse(next);
};

const clone = <T>(value: T): T => structuredClone(value);

/**
 * Implementações em memória das portas. Mesma semântica das versões PostgreSQL/BullMQ
 * (cópias defensivas, idempotência), usadas nos testes unitários e em demos locais.
 */

export class MemoryWorkflowStore implements WorkflowStore {
  private readonly versions = new Map<string, { workflow: Workflow; info: WorkflowVersionInfo }[]>();
  private readonly deleted = new Set<string>();
  private readonly webhooks = new Map<string, WebhookRoute>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  private current(id: string): Workflow | undefined {
    if (this.deleted.has(id)) return undefined;
    return this.versions.get(id)?.at(-1)?.workflow;
  }

  async get(id: string): Promise<Workflow | undefined> {
    const found = this.current(id);
    return found && clone(found);
  }

  async list(): Promise<Workflow[]> {
    return [...this.versions.keys()]
      .flatMap((id) => {
        const found = this.current(id);
        return found ? [clone(found)] : [];
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async save(workflow: Workflow, options: SaveWorkflowOptions = {}): Promise<Workflow> {
    const routes = webhookRoutesOf(workflow);
    for (const route of routes) {
      const owner = this.webhooks.get(webhookKey(route.method, route.path));
      if (owner && owner.workflowId !== workflow.id) throw new WebhookConflictError(route.method, route.path, owner.workflowId);
    }
    const history = this.versions.get(workflow.id) ?? [];
    const saved: Workflow = { ...clone(workflow), version: (history.at(-1)?.workflow.version ?? 0) + 1 };
    const previous = this.current(workflow.id);
    for (const route of previous ? webhookRoutesOf(previous) : []) this.webhooks.delete(webhookKey(route.method, route.path));
    for (const route of routes) this.webhooks.set(webhookKey(route.method, route.path), route);
    history.push({
      workflow: saved,
      info: {
        workflowId: saved.id,
        version: saved.version,
        name: saved.name,
        ...(options.message === undefined ? {} : { message: options.message }),
        createdAt: this.now().toISOString(),
      },
    });
    this.versions.set(workflow.id, history);
    this.deleted.delete(workflow.id);
    return clone(saved);
  }

  async delete(id: string): Promise<boolean> {
    const existing = this.current(id);
    if (!existing) return false;
    for (const route of webhookRoutesOf(existing)) this.webhooks.delete(webhookKey(route.method, route.path));
    this.deleted.add(id);
    return true;
  }

  async findWebhook(method: string, path: string): Promise<WebhookRoute | undefined> {
    return this.webhooks.get(webhookKey(method, path));
  }

  async listVersions(id: string): Promise<WorkflowVersionInfo[]> {
    return (this.versions.get(id) ?? []).map((entry) => clone(entry.info)).reverse();
  }

  async getVersion(id: string, version: number): Promise<Workflow | undefined> {
    const found = this.versions.get(id)?.find((entry) => entry.workflow.version === version);
    return found && clone(found.workflow);
  }
}

export class MemoryRunStore implements RunStore {
  private readonly runs = new Map<string, { meta: RunMeta; workflow: Workflow; nodes: Record<string, NodeState> }>();
  private readonly executions: NodeExecution[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  async create(meta: RunMeta, workflow: Workflow): Promise<boolean> {
    if (this.runs.has(meta.id)) return false;
    this.runs.set(meta.id, { meta: RunMetaSchema.parse(clone(meta)), workflow: clone(workflow), nodes: {} });
    return true;
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const run = this.runs.get(runId);
    return run && clone({ ...run.meta, nodes: run.nodes });
  }

  async getWorkflow(runId: string): Promise<Workflow | undefined> {
    const run = this.runs.get(runId);
    return run && clone(run.workflow);
  }

  async updateMeta(runId: string, patch: RunMetaPatch): Promise<RunMeta> {
    const run = this.runs.get(runId);
    if (!run) throw new RunNotFoundError(runId);
    run.meta = applyMetaPatch(run.meta, patch, this.now().toISOString());
    return clone(run.meta);
  }

  async putNodes(runId: string, nodes: Readonly<Record<string, NodeState>>): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) throw new RunNotFoundError(runId);
    Object.assign(run.nodes, clone(nodes));
  }

  async appendNodeExecution(execution: NodeExecution): Promise<void> {
    if (!this.runs.has(execution.runId)) throw new RunNotFoundError(execution.runId);
    this.executions.push(clone(execution));
  }

  async listNodeExecutions(runId: string, nodeId?: string): Promise<NodeExecution[]> {
    return this.executions.filter((e) => e.runId === runId && (nodeId === undefined || e.nodeId === nodeId)).map(clone);
  }

  async list(options: ListRunsOptions): Promise<RunMeta[]> {
    return [...this.runs.values()]
      .map((run) => run.meta)
      .filter((meta) => options.workflowId === undefined || meta.workflowId === options.workflowId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, options.limit)
      .map(clone);
  }

  async metrics(workflowId: string, since: Date): Promise<WorkflowMetrics> {
    return computeWorkflowMetrics(workflowId, since, [...this.runs.values()].map((run) => run.meta), this.executions);
  }
}

export class MemoryRunQueue implements RunQueue {
  readonly jobs: { id: string; data: RunJobData }[] = [];
  private counter = 0;
  /** Permite simular indisponibilidade da fila nos testes. */
  failWith: Error | undefined;

  async enqueue(data: RunJobData): Promise<string> {
    if (this.failWith) throw this.failWith;
    this.counter += 1;
    const id = String(this.counter);
    this.jobs.push({ id, data: clone(data) });
    return id;
  }
}

export class MemoryDeadLetterQueue implements DeadLetterQueue {
  private readonly entries = new Map<string, DeadLetterEntry>();

  async add(entry: DeadLetterEntry): Promise<void> {
    if (!this.entries.has(entry.runId)) this.entries.set(entry.runId, clone(entry));
  }

  async list(limit: number): Promise<DeadLetterEntry[]> {
    return [...this.entries.values()].slice(0, limit).map(clone);
  }

  async get(runId: string): Promise<DeadLetterEntry | undefined> {
    const entry = this.entries.get(runId);
    return entry && clone(entry);
  }

  async remove(runId: string): Promise<boolean> {
    return this.entries.delete(runId);
  }
}

export class MemoryCronScheduler implements CronScheduler {
  private readonly schedules = new Map<string, CronSchedule>();

  async sync(workflow: Workflow): Promise<CronSchedule[]> {
    const schedules = cronSchedulesOf(workflow);
    for (const schedule of schedules) {
      const parsed = parseCron(schedule.expression, schedule.timezone);
      if (!parsed.ok) throw new Error(parsed.error);
    }
    await this.remove(workflow.id);
    for (const schedule of schedules) this.schedules.set(schedule.id, schedule);
    return schedules.map(clone);
  }

  async remove(workflowId: string): Promise<void> {
    for (const [id, schedule] of this.schedules) if (schedule.workflowId === workflowId) this.schedules.delete(id);
  }

  async list(): Promise<CronSchedule[]> {
    return [...this.schedules.values()].map(clone);
  }
}
