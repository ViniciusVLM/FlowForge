import {
  RunMetaSchema,
  type DeadLetterEntry,
  type NodeState,
  type RunJobData,
  type RunMeta,
  type RunRecord,
  type Workflow,
} from "@flowforge/shared";
import {
  RunNotFoundError,
  webhookKey,
  webhookRoutesOf,
  type CronSchedule,
  type CronScheduler,
  type DeadLetterQueue,
  type ListRunsOptions,
  type RunMetaPatch,
  type RunQueue,
  type RunStore,
  type WebhookRoute,
  type WorkflowStore,
} from "./ports.js";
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
 * Implementações em memória das portas. Mesma semântica das versões Redis/BullMQ
 * (cópias defensivas, idempotência), usadas nos testes unitários e em demos locais.
 */

export class MemoryWorkflowStore implements WorkflowStore {
  private readonly workflows = new Map<string, Workflow>();
  private readonly webhooks = new Map<string, WebhookRoute>();

  async get(id: string): Promise<Workflow | undefined> {
    const found = this.workflows.get(id);
    return found && clone(found);
  }

  async list(): Promise<Workflow[]> {
    return [...this.workflows.values()].map(clone).sort((a, b) => a.id.localeCompare(b.id));
  }

  async save(workflow: Workflow): Promise<void> {
    await this.delete(workflow.id);
    this.workflows.set(workflow.id, clone(workflow));
    for (const route of webhookRoutesOf(workflow)) this.webhooks.set(webhookKey(route.method, route.path), route);
  }

  async delete(id: string): Promise<boolean> {
    const existing = this.workflows.get(id);
    if (!existing) return false;
    for (const route of webhookRoutesOf(existing)) this.webhooks.delete(webhookKey(route.method, route.path));
    this.workflows.delete(id);
    return true;
  }

  async findWebhook(method: string, path: string): Promise<WebhookRoute | undefined> {
    return this.webhooks.get(webhookKey(method, path));
  }
}

export class MemoryRunStore implements RunStore {
  private readonly runs = new Map<string, { meta: RunMeta; workflow: Workflow; nodes: Record<string, NodeState> }>();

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

  async list(options: ListRunsOptions): Promise<RunMeta[]> {
    return [...this.runs.values()]
      .map((run) => run.meta)
      .filter((meta) => options.workflowId === undefined || meta.workflowId === options.workflowId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, options.limit)
      .map(clone);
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
