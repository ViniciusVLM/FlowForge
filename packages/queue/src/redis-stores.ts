import type { Redis } from "ioredis";
import {
  HttpMethodSchema,
  NodeStateSchema,
  RunMetaSchema,
  WorkflowSchema,
  type NodeState,
  type RunMeta,
  type RunRecord,
  type Workflow,
} from "@flowforge/shared";
import { z } from "zod";
import { applyMetaPatch } from "./memory.js";
import {
  RunNotFoundError,
  webhookKey,
  webhookRoutesOf,
  type ListRunsOptions,
  type RunMetaPatch,
  type RunStore,
  type WebhookRoute,
  type WorkflowStore,
} from "./ports.js";

/** Dados vindos do Redis são revalidados: o formato pode ter sido escrito por outra versão do código. */
const parseJson = <T>(schema: z.ZodType<T>, raw: string, what: string): T => {
  const parsed = schema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`Dado corrompido no Redis (${what}): ${parsed.error.message}`);
  return parsed.data;
};

const WebhookRouteSchema = z.object({
  method: HttpMethodSchema,
  path: z.string(),
  workflowId: z.string(),
  triggerId: z.string(),
});

/**
 * Workflows no Redis:
 *   {prefix}:workflow:{id}  → JSON do workflow
 *   {prefix}:workflows      → SET de ids
 *   {prefix}:webhooks       → HASH "MÉTODO /path" → rota
 */
export class RedisWorkflowStore implements WorkflowStore {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
  ) {}

  private key(id: string): string {
    return `${this.prefix}:workflow:${id}`;
  }

  private get indexKey(): string {
    return `${this.prefix}:workflows`;
  }

  private get webhooksKey(): string {
    return `${this.prefix}:webhooks`;
  }

  async get(id: string): Promise<Workflow | undefined> {
    const raw = await this.redis.get(this.key(id));
    return raw === null ? undefined : parseJson(WorkflowSchema, raw, `workflow ${id}`);
  }

  async list(): Promise<Workflow[]> {
    const ids = (await this.redis.smembers(this.indexKey)).sort();
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(ids.map((id) => this.key(id)));
    return raws.flatMap((raw, index) => (raw === null ? [] : [parseJson(WorkflowSchema, raw, `workflow ${ids[index]}`)]));
  }

  async save(workflow: Workflow): Promise<void> {
    const previous = await this.get(workflow.id);
    const tx = this.redis.multi();
    for (const route of previous ? webhookRoutesOf(previous) : []) tx.hdel(this.webhooksKey, webhookKey(route.method, route.path));
    tx.set(this.key(workflow.id), JSON.stringify(workflow));
    tx.sadd(this.indexKey, workflow.id);
    for (const route of webhookRoutesOf(workflow)) {
      tx.hset(this.webhooksKey, webhookKey(route.method, route.path), JSON.stringify(route));
    }
    await tx.exec();
  }

  async delete(id: string): Promise<boolean> {
    const previous = await this.get(id);
    if (!previous) return false;
    const tx = this.redis.multi();
    for (const route of webhookRoutesOf(previous)) tx.hdel(this.webhooksKey, webhookKey(route.method, route.path));
    tx.del(this.key(id));
    tx.srem(this.indexKey, id);
    await tx.exec();
    return true;
  }

  async findWebhook(method: string, path: string): Promise<WebhookRoute | undefined> {
    const raw = await this.redis.hget(this.webhooksKey, webhookKey(method, path));
    return raw === null ? undefined : parseJson(WebhookRouteSchema, raw, "rota de webhook");
  }
}

const META_FIELD = "meta";
const WORKFLOW_FIELD = "workflow";
const NODE_FIELD_PREFIX = "node:";

export interface RedisRunStoreOptions {
  readonly retentionSeconds: number;
  readonly now?: () => Date;
}

/**
 * Execuções no Redis:
 *   {prefix}:run:{id}  → HASH { meta, workflow, node:<id>... } com TTL de retenção
 *   {prefix}:runs      → ZSET por data de criação (listagem)
 *
 * Cada nó é um campo separado do hash: ramos paralelos gravam sem
 * read-modify-write e, portanto, sem perder atualizações uns dos outros.
 */
export class RedisRunStore implements RunStore {
  private readonly now: () => Date;

  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly options: RedisRunStoreOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  private key(runId: string): string {
    return `${this.prefix}:run:${runId}`;
  }

  private get indexKey(): string {
    return `${this.prefix}:runs`;
  }

  async create(meta: RunMeta, workflow: Workflow): Promise<boolean> {
    const valid = RunMetaSchema.parse(meta);
    const created = await this.redis.hsetnx(this.key(valid.id), META_FIELD, JSON.stringify(valid));
    if (created === 0) return false;
    const cutoff = this.now().getTime() - this.options.retentionSeconds * 1000;
    await this.redis
      .multi()
      .hset(this.key(valid.id), WORKFLOW_FIELD, JSON.stringify(workflow))
      .expire(this.key(valid.id), this.options.retentionSeconds)
      .zadd(this.indexKey, Date.parse(valid.createdAt), valid.id)
      .zremrangebyscore(this.indexKey, "-inf", cutoff)
      .exec();
    return true;
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const hash = await this.redis.hgetall(this.key(runId));
    const rawMeta = hash[META_FIELD];
    if (rawMeta === undefined) return undefined;
    const nodes: Record<string, NodeState> = {};
    for (const [field, value] of Object.entries(hash)) {
      if (field.startsWith(NODE_FIELD_PREFIX)) {
        nodes[field.slice(NODE_FIELD_PREFIX.length)] = parseJson(NodeStateSchema, value, `nó ${field} da execução ${runId}`);
      }
    }
    return { ...parseJson(RunMetaSchema, rawMeta, `execução ${runId}`), nodes };
  }

  async getWorkflow(runId: string): Promise<Workflow | undefined> {
    const raw = await this.redis.hget(this.key(runId), WORKFLOW_FIELD);
    return raw === null ? undefined : parseJson(WorkflowSchema, raw, `snapshot da execução ${runId}`);
  }

  async updateMeta(runId: string, patch: RunMetaPatch): Promise<RunMeta> {
    const raw = await this.redis.hget(this.key(runId), META_FIELD);
    if (raw === null) throw new RunNotFoundError(runId);
    const next = applyMetaPatch(parseJson(RunMetaSchema, raw, `execução ${runId}`), patch, this.now().toISOString());
    await this.redis
      .multi()
      .hset(this.key(runId), META_FIELD, JSON.stringify(next))
      .expire(this.key(runId), this.options.retentionSeconds)
      .exec();
    return next;
  }

  async putNodes(runId: string, nodes: Readonly<Record<string, NodeState>>): Promise<void> {
    const entries = Object.entries(nodes);
    if (entries.length === 0) return;
    if ((await this.redis.hexists(this.key(runId), META_FIELD)) === 0) throw new RunNotFoundError(runId);
    const fields: string[] = [];
    for (const [nodeId, state] of entries) fields.push(`${NODE_FIELD_PREFIX}${nodeId}`, JSON.stringify(state));
    await this.redis.hset(this.key(runId), ...fields);
  }

  async list(options: ListRunsOptions): Promise<RunMeta[]> {
    // Com filtro por workflow, lê uma janela maior e filtra (suficiente até a Fase 3 trazer o PostgreSQL).
    const window = options.workflowId === undefined ? options.limit : Math.max(options.limit * 10, 500);
    const ids = await this.redis.zrevrange(this.indexKey, 0, window - 1);
    if (ids.length === 0) return [];
    const pipeline = this.redis.pipeline();
    for (const id of ids) pipeline.hget(this.key(id), META_FIELD);
    const results = (await pipeline.exec()) ?? [];

    const metas: RunMeta[] = [];
    const expired: string[] = [];
    results.forEach(([error, raw], index) => {
      const id = ids[index] as string;
      if (error) throw error;
      if (typeof raw !== "string") expired.push(id);
      else metas.push(parseJson(RunMetaSchema, raw, `execução ${id}`));
    });
    if (expired.length > 0) await this.redis.zrem(this.indexKey, ...expired);

    return metas.filter((meta) => options.workflowId === undefined || meta.workflowId === options.workflowId).slice(0, options.limit);
  }
}
