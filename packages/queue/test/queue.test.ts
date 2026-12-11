import { describe, expect, it } from "vitest";
import { liveChannelsOf, WorkflowSchema, type RunMeta, type Workflow } from "@flowforge/shared";
import {
  applyMetaPatch,
  BACKOFF_TYPE,
  checkpointOf,
  computeBackoffDelay,
  computeWorkflowMetrics,
  MemoryRunEventBus,
  withLiveUpdates,
  percentileCont,
  WebhookConflictError,
  ConfigError,
  createBackoffStrategy,
  cronScheduleId,
  cronSchedulesOf,
  loadConfig,
  MemoryCronScheduler,
  MemoryDeadLetterQueue,
  MemoryRunQueue,
  MemoryRunStore,
  MemoryWorkflowStore,
  normalizeWebhookPath,
  parseCron,
  RunNotFoundError,
  runJobOptions,
  validateCronTriggers,
  webhookRoutesOf,
} from "../src/index.js";

const policy = { baseDelayMs: 1000, maxDelayMs: 30_000, jitter: 0 };

describe("computeBackoffDelay", () => {
  it("dobra a cada falha: 1s, 2s, 4s, 8s…", () => {
    expect([1, 2, 3, 4, 5].map((n) => computeBackoffDelay(n, policy))).toEqual([1000, 2000, 4000, 8000, 16_000]);
  });

  it("respeita o teto, inclusive com expoentes enormes", () => {
    expect(computeBackoffDelay(6, policy)).toBe(30_000);
    expect(computeBackoffDelay(10_000, policy)).toBe(30_000);
    expect(computeBackoffDelay(0, policy)).toBe(1000);
  });

  it("jitter remove até a fração configurada do atraso", () => {
    const jittered = { ...policy, jitter: 0.5 };
    expect(computeBackoffDelay(3, jittered, () => 0)).toBe(4000);
    expect(computeBackoffDelay(3, jittered, () => 1)).toBe(2000);
    expect(computeBackoffDelay(3, jittered, () => 0.5)).toBe(3000);
    expect(computeBackoffDelay(3, { ...policy, jitter: 7 }, () => 1)).toBe(0); // jitter limitado a 1
  });

  it("estratégia BullMQ só responde ao tipo do FlowForge", () => {
    const strategy = createBackoffStrategy(policy);
    expect(strategy(2, BACKOFF_TYPE)).toBe(2000);
    expect(strategy(2, "outro")).toBe(-1);
    expect(runJobOptions({ maxAttempts: 4 })).toMatchObject({ attempts: 4, backoff: { type: BACKOFF_TYPE } });
  });
});

describe("loadConfig", () => {
  it("aplica padrões e converte números", () => {
    const config = loadConfig({ WORKER_CONCURRENCY: "12" });
    expect(config).toMatchObject({ REDIS_URL: "redis://localhost:6379", WORKER_CONCURRENCY: 12, RUN_MAX_ATTEMPTS: 5, FLOWFORGE_PREFIX: "flowforge" });
  });

  it("falha cedo com mensagem clara", () => {
    expect(() => loadConfig({ REDIS_URL: "http://x", WORKER_CONCURRENCY: "0" })).toThrow(ConfigError);
    expect(() => loadConfig({ REDIS_URL: "http://x" })).toThrow(/REDIS_URL/);
    expect(() => loadConfig({ RUN_BACKOFF_BASE_MS: "5000", RUN_BACKOFF_MAX_MS: "100" })).toThrow(/RUN_BACKOFF_MAX_MS/);
  });
});

const wf = (nodes: unknown[], edges: unknown[] = []): Workflow =>
  WorkflowSchema.parse({ id: "wf", name: "wf", version: 1, nodes, edges });
const n = (id: string, type: string, config: object) => ({ id, type, label: id, position: { x: 0, y: 0 }, config });

describe("cron", () => {
  it("valida expressão e fuso, devolvendo o próximo disparo", () => {
    const next = parseCron("0 8 * * 1", "America/Sao_Paulo", new Date("2026-12-11T12:00:00Z"));
    expect(next).toEqual({ ok: true, value: new Date("2026-12-14T11:00:00Z") });
    expect(parseCron("*/10 * * * * *").ok).toBe(true);
    expect(parseCron("61 * * * *")).toMatchObject({ ok: false, error: expect.stringContaining("inválida") });
    expect(parseCron("0 8 * * *", "Marte/Base")).toMatchObject({ ok: false, error: expect.stringContaining("Fuso") });
  });

  it("extrai agendamentos e problemas dos gatilhos cron", () => {
    const workflow = wf([n("a", "trigger.cron", { expression: "0 * * * *" }), n("b", "trigger.cron", { expression: "99 * * * *", timezone: "UTC" })]);
    expect(cronSchedulesOf(workflow)).toEqual([
      { id: "cron.wf.a", workflowId: "wf", triggerId: "a", expression: "0 * * * *" },
      { id: "cron.wf.b", workflowId: "wf", triggerId: "b", expression: "99 * * * *", timezone: "UTC" },
    ]);
    expect(validateCronTriggers(workflow)).toEqual([{ nodeId: "b", expression: "99 * * * *", message: expect.any(String) }]);
    expect(cronScheduleId("x", "y")).toBe("cron.x.y");
  });

  it("MemoryCronScheduler substitui agendamentos e rejeita expressão inválida", async () => {
    const scheduler = new MemoryCronScheduler();
    await scheduler.sync(wf([n("a", "trigger.cron", { expression: "0 * * * *" })]));
    await scheduler.sync(wf([n("b", "trigger.cron", { expression: "5 * * * *" })]));
    expect((await scheduler.list()).map((s) => s.id)).toEqual(["cron.wf.b"]);
    await expect(scheduler.sync(wf([n("c", "trigger.cron", { expression: "99 * * * *" })]))).rejects.toThrow();
    expect(await scheduler.list()).toHaveLength(1); // nada mudou
  });
});

describe("helpers de portas", () => {
  it("normaliza paths de webhook", () => {
    expect(normalizeWebhookPath("pedidos//novo/")).toBe("/pedidos/novo");
    expect(normalizeWebhookPath("/")).toBe("/");
    expect(normalizeWebhookPath("")).toBe("/");
  });

  it("extrai rotas de webhook e checkpoint", () => {
    const workflow = wf([n("h", "trigger.webhook", { path: "/a/" })]);
    expect(webhookRoutesOf(workflow)).toEqual([{ method: "POST", path: "/a", workflowId: "wf", triggerId: "h" }]);
    expect(
      checkpointOf({
        nodes: { a: { status: "succeeded", output: 1 }, b: { status: "failed" }, c: { status: "succeeded", output: { x: 1 } } },
      }),
    ).toEqual({ a: 1, c: { x: 1 } });
  });

  it("applyMetaPatch remove campos com undefined e revalida", () => {
    const meta = {
      id: "r",
      workflowId: "wf",
      workflowVersion: 1,
      triggerId: "t",
      triggerKind: "manual",
      status: "failed",
      attempts: 1,
      maxAttempts: 2,
      deadLettered: true,
      error: { message: "x" },
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    } satisfies RunMeta;
    const next = applyMetaPatch(meta, { status: "queued", error: undefined }, "2026-12-11T01:00:00.000Z");
    expect(next).not.toHaveProperty("error");
    expect(next).toMatchObject({ status: "queued", updatedAt: "2026-12-11T01:00:00.000Z" });
    expect(() => applyMetaPatch(meta, { attempts: -1 }, meta.updatedAt)).toThrow();
  });
});

describe("implementações em memória", () => {
  it("workflow store mantém o índice de webhooks em sincronia", async () => {
    const store = new MemoryWorkflowStore();
    await store.save(wf([n("h", "trigger.webhook", { path: "/a" })]));
    expect(await store.findWebhook("post", "/a/")).toMatchObject({ workflowId: "wf", triggerId: "h" });
    await store.save(wf([n("h", "trigger.webhook", { path: "/b" })]));
    expect(await store.findWebhook("POST", "/a")).toBeUndefined();
    expect(await store.list()).toHaveLength(1);
    expect(await store.delete("wf")).toBe(true);
    expect(await store.delete("wf")).toBe(false);
    expect(await store.get("wf")).toBeUndefined();
  });

  it("run store: create idempotente, cópias defensivas e erros explícitos", async () => {
    const store = new MemoryRunStore(() => new Date("2026-12-11T02:00:00Z"));
    const workflow = wf([n("t", "trigger.manual", {})]);
    const meta: RunMeta = {
      id: "r1",
      workflowId: "wf",
      workflowVersion: 1,
      triggerId: "t",
      triggerKind: "manual",
      status: "queued",
      attempts: 0,
      maxAttempts: 1,
      deadLettered: false,
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    };
    expect(await store.create(meta, workflow)).toBe(true);
    expect(await store.create(meta, workflow)).toBe(false);
    await store.create({ ...meta, id: "r2", workflowId: "outro", createdAt: "2026-12-11T01:00:00.000Z" }, workflow);
    await store.putNodes("r1", { t: { status: "succeeded", output: { a: 1 } } });
    const read = await store.get("r1");
    (read?.nodes["t"]?.output as { a: number }).a = 99;
    expect((await store.get("r1"))?.nodes["t"]?.output).toEqual({ a: 1 });
    expect((await store.list({ limit: 10 })).map((r) => r.id)).toEqual(["r2", "r1"]);
    expect((await store.list({ limit: 10, workflowId: "wf" })).map((r) => r.id)).toEqual(["r1"]);
    expect(await store.getWorkflow("r1")).toEqual(workflow);
    await expect(store.updateMeta("nada", {})).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(store.putNodes("nada", {})).rejects.toBeInstanceOf(RunNotFoundError);
    expect(await store.get("nada")).toBeUndefined();
  });

  it("DLQ é idempotente por runId e fila registra jobs", async () => {
    const dlq = new MemoryDeadLetterQueue();
    const entry = {
      runId: "r1",
      workflowId: "wf",
      triggerId: "t",
      reason: "NON_RETRYABLE" as const,
      error: { message: "x" },
      attempts: 1,
      failedAt: "2026-12-11T00:00:00.000Z",
    };
    await dlq.add(entry);
    await dlq.add({ ...entry, attempts: 9 });
    expect(await dlq.list(10)).toEqual([entry]);
    expect(await dlq.remove("r1")).toBe(true);
    expect(await dlq.get("r1")).toBeUndefined();

    const queue = new MemoryRunQueue();
    expect(await queue.enqueue({ workflowId: "wf", triggerId: "t", triggerKind: "cron" })).toBe("1");
  });

  it("workflow store versionado: numeração, histórico, conflito de rota e exclusão lógica", async () => {
    const store = new MemoryWorkflowStore(() => new Date("2026-12-11T00:00:00Z"));
    expect((await store.save(wf([n("h", "trigger.webhook", { path: "/a" })]))).version).toBe(1);
    expect((await store.save(wf([n("h", "trigger.webhook", { path: "/a" })]), { message: "ajuste" })).version).toBe(2);
    expect((await store.listVersions("wf")).map((v) => [v.version, v.message])).toEqual([
      [2, "ajuste"],
      [1, undefined],
    ]);
    expect((await store.getVersion("wf", 1))?.version).toBe(1);
    expect(await store.getVersion("wf", 5)).toBeUndefined();

    const other = WorkflowSchema.parse({ id: "outro", name: "o", version: 1, nodes: [n("h", "trigger.webhook", { path: "/a" })], edges: [] });
    await expect(store.save(other)).rejects.toBeInstanceOf(WebhookConflictError);

    await store.delete("wf");
    expect(await store.listVersions("wf")).toHaveLength(2);
    expect((await store.save(other)).version).toBe(1); // rota liberada
    expect((await store.save(wf([n("t", "trigger.manual", {})]))).version).toBe(3); // numeração continua
  });
});

describe("métricas", () => {
  it("percentil contínuo igual ao percentile_cont do PostgreSQL", () => {
    expect(percentileCont([], 0.5)).toBeNull();
    expect(percentileCont([10], 0.95)).toBe(10);
    expect(percentileCont([100, 300], 0.95)).toBe(290);
    expect(percentileCont([4, 1, 3, 2], 0.5)).toBe(2.5);
  });

  it("agrega execuções e latência por nó a partir da data informada", () => {
    const base = { workflowVersion: 1, triggerId: "t", triggerKind: "manual" as const, attempts: 1, maxAttempts: 1, deadLettered: false };
    const runs: RunMeta[] = [
      { ...base, id: "a", workflowId: "wf", status: "succeeded", createdAt: "2026-12-11T01:00:00.000Z", updatedAt: "2026-12-11T01:00:00.000Z", startedAt: "2026-12-11T01:00:00.000Z", finishedAt: "2026-12-11T01:00:00.500Z" },
      { ...base, id: "b", workflowId: "wf", status: "failed", createdAt: "2026-12-11T02:00:00.000Z", updatedAt: "2026-12-11T02:00:00.000Z" },
      { ...base, id: "c", workflowId: "wf", status: "succeeded", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
      { ...base, id: "d", workflowId: "outro", status: "succeeded", createdAt: "2026-12-11T02:00:00.000Z", updatedAt: "2026-12-11T02:00:00.000Z" },
    ];
    const exec = (runId: string, durationMs: number, status: "succeeded" | "failed" = "succeeded") => ({ runId, nodeId: "n", attempt: 1, status, startedAt: 0, finishedAt: durationMs, durationMs });
    const metrics = computeWorkflowMetrics("wf", new Date("2026-12-10T00:00:00Z"), runs, [exec("a", 100), exec("b", 300, "failed"), exec("c", 999), exec("d", 1)]);
    expect(metrics).toEqual({
      workflowId: "wf",
      since: "2026-12-10T00:00:00.000Z",
      runs: { total: 2, byStatus: { succeeded: 1, failed: 1 }, failureRate: 0.5 },
      durationMs: { avg: 500, p50: 500, p95: 500 },
      nodes: [{ nodeId: "n", executions: 2, failures: 1, avgMs: 200, p95Ms: 290 }],
    });
    expect(computeWorkflowMetrics("wf", new Date("2030-01-01T00:00:00Z"), runs, []).runs.failureRate).toBe(0);
  });
});

describe("tempo real", () => {
  it("barramento em memória isola ouvintes com defeito e permite cancelar", async () => {
    const bus = new MemoryRunEventBus();
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error("ouvinte quebrado");
    });
    const off = bus.subscribe((m) => seen.push(m.type));
    await bus.publish({ type: "run.event", runId: "r", workflowId: "w", event: { type: "run.started", at: 1 } });
    off();
    await bus.publish({ type: "run.event", runId: "r", workflowId: "w", event: { type: "run.finished", at: 2 } });
    expect(seen).toEqual(["run.event"]);
    expect(bus.published).toHaveLength(2);
    expect(liveChannelsOf(bus.published[0]!)).toEqual(["*", "workflow:w", "run:r"]);
  });

  it("withLiveUpdates publica criação e mudanças de status sem bloquear o store", async () => {
    const bus = new MemoryRunEventBus();
    const errors: unknown[] = [];
    const inner = new MemoryRunStore(() => new Date("2026-12-11T00:00:00Z"));
    const runs = withLiveUpdates(inner, bus);
    const meta = {
      id: "r1", workflowId: "wf", workflowVersion: 1, triggerId: "t", triggerKind: "manual" as const, status: "queued" as const,
      attempts: 0, maxAttempts: 1, deadLettered: false, createdAt: "2026-12-11T00:00:00.000Z", updatedAt: "2026-12-11T00:00:00.000Z",
    };
    const snapshot = wf([n("t", "trigger.manual", {})]);
    expect(await runs.create(meta, snapshot)).toBe(true);
    expect(await runs.create(meta, snapshot)).toBe(false); // duplicado: não publica
    await runs.updateMeta("r1", { status: "running" });
    await runs.putNodes("r1", { t: { status: "succeeded" } });
    await runs.appendNodeExecution({ runId: "r1", nodeId: "t", attempt: 1, status: "succeeded", startedAt: 0, finishedAt: 1, durationMs: 1 });
    expect(bus.published.map((m) => (m.type === "run.updated" ? m.run.status : m.type))).toEqual(["queued", "running"]);
    expect((await runs.get("r1"))?.nodes["t"]?.status).toBe("succeeded");
    expect(await runs.getWorkflow("r1")).toBeDefined();
    expect(await runs.list({ limit: 5 })).toHaveLength(1);
    expect(await runs.listNodeExecutions("r1")).toHaveLength(1);
    expect((await runs.metrics("wf", new Date(0))).runs.total).toBe(1);

    const failing = withLiveUpdates(inner, { publish: async () => Promise.reject(new Error("redis fora")), subscribe: () => () => {} }, (e) => errors.push(e));
    await failing.updateMeta("r1", { status: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors).toHaveLength(1);
    expect(withLiveUpdates(inner, bus)).toBeDefined(); // onError padrão
    await withLiveUpdates(inner, { publish: async () => Promise.reject(new Error("x")), subscribe: () => () => {} }).updateMeta("r1", { attempts: 1 });
  });
});
