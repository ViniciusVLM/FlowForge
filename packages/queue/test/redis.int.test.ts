/** Integração das implementações Redis/BullMQ. Requer Redis (`pnpm infra:up`); sem ele, a suíte é pulada. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { WorkflowSchema, type RunMeta, type Workflow } from "@flowforge/shared";
import {
  BullCronScheduler,
  BullDeadLetterQueue,
  createDeadLetterQueue,
  createRedisConnection,
  createRunsQueue,
  RedisRunStore,
  RedisWorkflowStore,
  RunNotFoundError,
} from "../src/index.js";

const REDIS_URL = process.env["REDIS_URL"] ?? "redis://localhost:6379";

const available = await (async () => {
  const probe = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
  probe.on("error", () => {});
  try {
    await probe.connect();
    return (await probe.ping()) === "PONG";
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
})();

const n = (id: string, type: string, config: object) => ({ id, type, label: id, position: { x: 0, y: 0 }, config });
const wf = (id: string, nodes: unknown[]): Workflow => WorkflowSchema.parse({ id, name: id, version: 1, nodes, edges: [] });

const meta = (id: string, createdAt: string): RunMeta => ({
  id,
  workflowId: "wf",
  workflowVersion: 1,
  triggerId: "t",
  triggerKind: "manual",
  status: "queued",
  attempts: 0,
  maxAttempts: 3,
  deadLettered: false,
  createdAt,
  updatedAt: createdAt,
});

describe.skipIf(!available)("Redis/BullMQ (integração)", () => {
  const prefix = `fftest-${randomUUID().slice(0, 8)}`;
  let redis: Redis;

  beforeAll(() => {
    redis = createRedisConnection(REDIS_URL);
  });

  afterAll(async () => {
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}:*`, "COUNT", 500);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== "0");
    await redis.quit();
  });

  it("RedisWorkflowStore: CRUD e índice de webhooks atômico", async () => {
    const store = new RedisWorkflowStore(redis, prefix);
    await store.save(wf("a", [n("h", "trigger.webhook", { path: "/x" })]));
    await store.save(wf("b", [n("t", "trigger.manual", {})]));
    expect((await store.list()).map((w) => w.id)).toEqual(["a", "b"]);
    expect(await store.findWebhook("POST", "/x/")).toEqual({ method: "POST", path: "/x", workflowId: "a", triggerId: "h" });

    await store.save(wf("a", [n("h", "trigger.webhook", { path: "/y", method: "PUT" })]));
    expect(await store.findWebhook("POST", "/x")).toBeUndefined();
    expect(await store.findWebhook("PUT", "/y")).toMatchObject({ workflowId: "a" });

    expect(await store.delete("a")).toBe(true);
    expect(await store.delete("a")).toBe(false);
    expect(await store.findWebhook("PUT", "/y")).toBeUndefined();
    expect(await store.get("a")).toBeUndefined();
  });

  it("RedisRunStore: estado por nó, TTL, listagem e limpeza de expirados", async () => {
    const store = new RedisRunStore(redis, prefix, { retentionSeconds: 86_400, now: () => new Date("2026-12-11T03:00:00Z") });
    const workflow = wf("wf", [n("t", "trigger.manual", {})]);
    expect(await store.create(meta("r1", "2026-12-11T01:00:00.000Z"), workflow)).toBe(true);
    expect(await store.create(meta("r1", "2026-12-11T01:00:00.000Z"), workflow)).toBe(false);
    await store.create({ ...meta("r2", "2026-12-11T02:00:00.000Z"), workflowId: "outro" }, workflow);

    await store.putNodes("r1", { t: { status: "succeeded", output: { ok: true } }, x: { status: "pending" } });
    await store.putNodes("r1", {});
    const updated = await store.updateMeta("r1", { status: "running", attempts: 1 });
    expect(updated).toMatchObject({ status: "running", updatedAt: "2026-12-11T03:00:00.000Z" });

    const run = await store.get("r1");
    expect(run?.nodes).toEqual({ t: { status: "succeeded", output: { ok: true } }, x: { status: "pending" } });
    expect(await store.getWorkflow("r1")).toEqual(workflow);
    expect(await redis.ttl(`${prefix}:run:r1`)).toBeGreaterThan(100);

    expect((await store.list({ limit: 10 })).map((r) => r.id)).toEqual(["r2", "r1"]);
    expect((await store.list({ limit: 10, workflowId: "wf" })).map((r) => r.id)).toEqual(["r1"]);

    await redis.del(`${prefix}:run:r2`); // simula expiração
    expect((await store.list({ limit: 10 })).map((r) => r.id)).toEqual(["r1"]);
    expect(await redis.zscore(`${prefix}:runs`, "r2")).toBeNull();

    await expect(store.updateMeta("nada", {})).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(store.putNodes("nada", { a: { status: "pending" } })).rejects.toBeInstanceOf(RunNotFoundError);
    expect(await store.get("nada")).toBeUndefined();
    expect(await store.getWorkflow("nada")).toBeUndefined();
    expect(await new RedisWorkflowStore(redis, `${prefix}-vazio`).list()).toEqual([]);
    expect(await new RedisRunStore(redis, `${prefix}-vazio`, { retentionSeconds: 10 }).list({ limit: 5 })).toEqual([]);
  });

  it("dados corrompidos no Redis geram erro explícito", async () => {
    const store = new RedisRunStore(redis, prefix, { retentionSeconds: 60 });
    await redis.hset(`${prefix}:run:corrompido`, "meta", JSON.stringify({ id: "corrompido" }));
    await expect(store.get("corrompido")).rejects.toThrow(/Dado corrompido/);
  });

  it("BullDeadLetterQueue: idempotente por runId, lista, busca e remove", async () => {
    const queue = createDeadLetterQueue(redis, prefix);
    const dlq = new BullDeadLetterQueue(queue);
    const entry = {
      runId: "r-dlq",
      workflowId: "wf",
      triggerId: "t",
      reason: "RETRIES_EXHAUSTED" as const,
      error: { message: "HTTP 503", nodeId: "n" },
      attempts: 5,
      failedAt: "2026-12-11T00:00:00.000Z",
    };
    await dlq.add(entry);
    await dlq.add({ ...entry, attempts: 99 });
    expect(await dlq.list(10)).toEqual([entry]);
    expect(await dlq.get("r-dlq")).toEqual(entry);
    expect(await dlq.remove("r-dlq")).toBe(true);
    expect(await dlq.remove("r-dlq")).toBe(false);
    expect(await dlq.get("r-dlq")).toBeUndefined();
    await queue.close();
  });

  it("BullCronScheduler: cria, atualiza, remove agendamentos órfãos e rejeita cron inválido", async () => {
    const queue = createRunsQueue(redis, prefix);
    const scheduler = new BullCronScheduler(queue, { maxAttempts: 3 });

    const first = await scheduler.sync(
      wf("sched", [n("a", "trigger.cron", { expression: "0 8 * * 1", timezone: "America/Sao_Paulo" }), n("b", "trigger.cron", { expression: "*/5 * * * *" })]),
    );
    expect(first.map((s) => s.id).sort()).toEqual(["cron.sched.a", "cron.sched.b"]);
    expect(first.find((s) => s.id === "cron.sched.a")).toMatchObject({ timezone: "America/Sao_Paulo", next: expect.any(Number) });

    const second = await scheduler.sync(wf("sched", [n("b", "trigger.cron", { expression: "0 * * * *" })]));
    expect(second).toEqual([expect.objectContaining({ id: "cron.sched.b", expression: "0 * * * *" })]);

    await expect(scheduler.sync(wf("sched", [n("c", "trigger.cron", { expression: "99 * * * *" })]))).rejects.toThrow(/inválida/);
    expect((await scheduler.list()).map((s) => s.id)).toEqual(["cron.sched.b"]);

    await queue.upsertJobScheduler("alheio", { every: 60_000 }, { name: "x", data: { workflowId: "z", triggerId: "y", triggerKind: "cron" } });
    expect((await scheduler.list()).map((s) => s.id)).toEqual(["cron.sched.b"]); // ignora agendadores que não são do FlowForge

    await scheduler.remove("sched");
    expect(await scheduler.list()).toEqual([]);
    await queue.removeJobScheduler("alheio");
    await queue.close();
  });
});
