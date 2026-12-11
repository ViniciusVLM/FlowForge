/** Integração das filas BullMQ (DLQ e agendador Cron). Requer Redis (`pnpm infra:up`); sem ele, a suíte é pulada. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import { WorkflowSchema, type Workflow } from "@flowforge/shared";
import { deleteRedisPrefix, REDIS_URL, redisAvailable } from "../../../test-support/services.js";
import {
  BullCronScheduler,
  BullDeadLetterQueue,
  createDeadLetterQueue,
  createRedisConnection,
  createRunsQueue,
  RedisRunEventBus,
} from "../src/index.js";
import type { LiveMessage } from "@flowforge/shared";

const available = await redisAvailable();

const n = (id: string, type: string, config: object) => ({ id, type, label: id, position: { x: 0, y: 0 }, config });
const wf = (id: string, nodes: unknown[]): Workflow => WorkflowSchema.parse({ id, name: id, version: 1, nodes, edges: [] });

describe.skipIf(!available)("BullMQ (integração)", () => {
  const prefix = `fftest-${randomUUID().slice(0, 8)}`;
  let redis: Redis;

  beforeAll(() => {
    redis = createRedisConnection(REDIS_URL);
  });

  afterAll(async () => {
    await deleteRedisPrefix(redis, prefix);
    await redis.quit();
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

  it("RedisRunEventBus: Pub/Sub entre processos (worker publica, API recebe)", async () => {
    const subscriber = createRedisConnection(REDIS_URL);
    const apiSide = new RedisRunEventBus({ publisher: redis, subscriber, prefix });
    const workerSide = new RedisRunEventBus({ publisher: redis, prefix });
    await expect(workerSide.start()).rejects.toThrow(/subscriber/);
    await apiSide.start();
    await apiSide.start(); // idempotente

    const received: LiveMessage[] = [];
    const arrived = new Promise<void>((resolve) => {
      apiSide.subscribe((message) => {
        received.push(message);
        if (received.length === 2) resolve();
      });
    });
    await redis.publish(apiSide.channel, "{lixo"); // ignorado
    await redis.publish(`${prefix}:outro-canal`, "{}");
    await workerSide.publish({ type: "run.event", runId: "r1", workflowId: "w", event: { type: "node.started", nodeId: "a", at: 1 } });
    await workerSide.publish({ type: "run.event", runId: "r1", workflowId: "w", event: { type: "node.succeeded", nodeId: "a", at: 2 } });
    await arrived;
    expect(received.map((m) => (m.type === "run.event" ? m.event.type : m.type))).toEqual(["node.started", "node.succeeded"]);

    await apiSide.close();
    await apiSide.close();
    await subscriber.quit();
  });
});
