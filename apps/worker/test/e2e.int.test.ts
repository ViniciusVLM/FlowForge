/**
 * Teste de integração ponta a ponta com Redis e PostgreSQL REAIS:
 *   API Fastify → BullMQ/Redis → workers → API externa simulada (instável) → PostgreSQL/DLQ.
 *
 * Requer `pnpm infra:up`. Sem Redis ou Postgres acessíveis, a suíte é pulada.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import { PgRunStore, PgWorkflowStore } from "@flowforge/db";
import { createApiMetrics, createWorkerMetrics, startTracing } from "@flowforge/observability";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import {
  BullCronScheduler,
  BullDeadLetterQueue,
  BullRunQueue,
  createDeadLetterQueue,
  createRedisConnection,
  createRunsQueue,
  readQueueCounts,
  RedisRunEventBus,
  withLiveUpdates,
} from "@flowforge/queue";
import type { LiveServerMessage, NodeExecution, RunRecord, WorkflowInput } from "@flowforge/shared";
import {
  createTestDatabase,
  deleteRedisPrefix,
  postgresAvailable,
  REDIS_URL,
  redisAvailable,
  type TestDatabase,
} from "../../../test-support/services.js";
import { buildApp } from "../../api/src/app.js";
import { createFlowForgeWorker, type FlowForgeWorker } from "../src/worker.js";

const available = (await redisAvailable()) && (await postgresAvailable());
if (!available) console.warn("[e2e] Redis ou PostgreSQL indisponível: suíte de integração pulada (rode pnpm infra:up).");

// ---------------------------------------------------------------------------
// API externa instável: cada path responde conforme um roteiro de status
// ---------------------------------------------------------------------------

const flakyApi = () => {
  const script = new Map<string, number[]>();
  const calls = new Map<string, number>();
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    const count = (calls.get(path) ?? 0) + 1;
    calls.set(path, count);
    const sequence = script.get(path) ?? [200];
    const status = sequence[Math.min(count, sequence.length) - 1] as number;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ path, call: count, total: 980 }));
  });
  return {
    server,
    set: (path: string, statuses: number[]) => script.set(path, statuses),
    calls: (path: string) => calls.get(path) ?? 0,
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
};

describe.skipIf(!available)("Fases 2 e 3 ponta a ponta (Redis + PostgreSQL reais)", () => {
  const prefix = `fftest-${randomUUID().slice(0, 8)}`;
  const external = flakyApi();
  let apiRedis: Redis;
  let workerRedis: Redis;
  let app: ReturnType<typeof buildApp>;
  let workers: FlowForgeWorker[] = [];
  const processedBy = new Map<string, number>();
  let closeQueues: () => Promise<void>;
  const workerMetrics = createWorkerMetrics({ processMetrics: false });
  const workerLogs: Record<string, unknown>[] = [];
  let database: TestDatabase;
  let subscriberRedis: Redis;
  let liveBus: RedisRunEventBus;

  beforeAll(async () => {
    await new Promise<void>((resolve) => external.server.listen(0, "127.0.0.1", resolve));
    database = await createTestDatabase();
    const pgRuns = new PgRunStore(database.db);
    const workflows = new PgWorkflowStore(database.db);
    apiRedis = createRedisConnection(REDIS_URL);
    workerRedis = createRedisConnection(REDIS_URL, { forWorker: true });
    subscriberRedis = createRedisConnection(REDIS_URL);
    liveBus = new RedisRunEventBus({ publisher: apiRedis, subscriber: subscriberRedis, prefix });
    await liveBus.start();
    const runs = withLiveUpdates(pgRuns, liveBus);
    const policy = { maxAttempts: 4 };
    const runsQueue = createRunsQueue(apiRedis, prefix);
    const dlqQueue = createDeadLetterQueue(apiRedis, prefix);
    closeQueues = async () => {
      await runsQueue.close();
      await dlqQueue.close();
    };

    app = buildApp({
      workflows,
      runs,
      queue: new BullRunQueue(runsQueue, policy),
      deadLetters: new BullDeadLetterQueue(dlqQueue),
      scheduler: new BullCronScheduler(runsQueue, policy),
      maxAttempts: policy.maxAttempts,
      events: liveBus,
      metrics: createApiMetrics({ processMetrics: false, queueCounts: () => readQueueCounts(runsQueue, dlqQueue) }),
    });

    // Dois workers independentes consumindo a mesma fila (como dois processos/containers).
    workers = ["w1", "w2"].map((name) =>
      createFlowForgeWorker({
        connection: workerRedis,
        prefix,
        concurrency: 4,
        runs: pgRuns,
        workflows,
        events: new RedisRunEventBus({ publisher: workerRedis, prefix }),
        backoff: { baseDelayMs: 40, maxDelayMs: 400, jitter: 0.2 },
        logger: {
          debug: () => {},
          info: (fields) => void workerLogs.push(fields as Record<string, unknown>),
          warn: () => {},
          error: () => {},
        },
        metrics: workerMetrics,
        onEvent: (_runId, event) => {
          if (event.type === "run.started") processedBy.set(name, (processedBy.get(name) ?? 0) + 1);
        },
      }),
    );
    await Promise.all(workers.map((w) => w.worker.waitUntilReady()));
  });

  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    await closeQueues?.();
    await app?.close();
    await liveBus?.close();
    await subscriberRedis?.quit();
    // Limpa as chaves Redis e o banco descartável deste teste.
    if (apiRedis) {
      await deleteRedisPrefix(apiRedis, prefix);
      await apiRedis.quit();
    }
    await workerRedis?.quit();
    await database?.drop();
    await new Promise<void>((resolve) => external.server.close(() => resolve()));
  });

  const pipeline = (id: string, hookPath: string): WorkflowInput => ({
    id,
    name: `Pipeline ${id}`,
    version: 1,
    nodes: [
      { id: "hook", type: "trigger.webhook", label: "Pedido recebido", position: { x: 0, y: 0 }, config: { path: hookPath } },
      { id: "start", type: "trigger.manual", label: "Manual", position: { x: 0, y: 0 }, config: {} },
      { id: "orders", type: "action.http", label: "Buscar pedidos", position: { x: 0, y: 0 }, config: { url: `${external.url()}/${id}/orders` } },
      {
        id: "notify",
        type: "action.http",
        label: "Notificar ERP",
        position: { x: 0, y: 0 },
        config: { url: `${external.url()}/${id}/notify`, method: "POST", body: { total: "{{orders.data.total}}" } },
      },
      { id: "summary", type: "transform.json", label: "Resumo", position: { x: 0, y: 0 }, config: { mapping: { total: "{{orders.data.total}}", erp: "{{notify.data.call}}" } } },
    ],
    edges: [
      { id: "e0", source: "hook", target: "orders" },
      { id: "e1", source: "start", target: "orders" },
      { id: "e2", source: "orders", target: "notify" },
      { id: "e3", source: "notify", target: "summary" },
    ],
  });

  const register = async (doc: WorkflowInput): Promise<void> => {
    const res = await app.inject({ method: "POST", url: "/workflows", payload: doc });
    expect(res.statusCode, res.body).toBe(201);
  };

  const waitForRun = async (runId: string, done: (run: RunRecord) => boolean, timeoutMs = 10_000): Promise<RunRecord> => {
    const deadline = Date.now() + timeoutMs;
    let last: RunRecord | undefined;
    while (Date.now() < deadline) {
      const res = await app.inject(`/runs/${runId}`);
      if (res.statusCode === 200) {
        last = res.json().run as RunRecord;
        if (done(last)) return last;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timeout esperando a execução ${runId}. Último estado: ${JSON.stringify(last)}`);
  };

  const settled = (run: RunRecord) => run.status === "succeeded" || (run.status === "failed" && run.deadLettered);

  it("webhook → fila → worker: execução concluída com saída de cada nó", async () => {
    await register(pipeline("happy", "/happy"));
    const res = await app.inject({ method: "POST", url: "/webhooks/happy", payload: { pedido: 1 } });
    expect(res.statusCode).toBe(202);

    const run = await waitForRun(res.json().runId, settled);
    expect(run).toMatchObject({ status: "succeeded", attempts: 1, triggerKind: "webhook" });
    expect(run.nodes["hook"]?.output).toMatchObject({ body: { pedido: 1 } });
    expect(run.nodes["summary"]).toMatchObject({ status: "succeeded", output: { total: 980, erp: 1 } });
    expect(run.nodes["start"]?.status).toBe("skipped");
  });

  it("API externa cai 2x (503): retry com backoff retoma do nó que falhou, sem repetir os anteriores", async () => {
    await register(pipeline("flaky", "/flaky"));
    external.set("/flaky/notify", [503, 503, 200]);

    const res = await app.inject({ method: "POST", url: "/workflows/flaky/runs" });
    const run = await waitForRun(res.json().runId, settled);

    expect(run).toMatchObject({ status: "succeeded", attempts: 3 });
    expect(run.error).toBeUndefined();
    expect(external.calls("/flaky/orders")).toBe(1); // dado preservado, nada repetido
    expect(external.calls("/flaky/notify")).toBe(3);
    expect(run.nodes["orders"]).toMatchObject({ status: "succeeded", restored: true });
    expect(run.nodes["summary"]?.output).toEqual({ total: 980, erp: 3 });
  });

  it("API externa fora do ar: tentativas esgotadas → DLQ; após o conserto, o reprocessamento termina sem refazer o início", async () => {
    await register(pipeline("down", "/down"));
    external.set("/down/notify", [500]);

    const res = await app.inject({ method: "POST", url: "/workflows/down/runs" });
    const runId = res.json().runId as string;
    const failed = await waitForRun(runId, settled);

    expect(failed).toMatchObject({ status: "failed", deadLettered: true, attempts: 4, error: { nodeId: "notify", retryable: true } });
    expect(external.calls("/down/notify")).toBe(4);
    const dlq = (await app.inject("/dlq")).json().entries as { runId: string; reason: string }[];
    expect(dlq.find((entry) => entry.runId === runId)).toMatchObject({ reason: "RETRIES_EXHAUSTED" });

    external.set("/down/notify", [200]); // a API externa voltou
    expect((await app.inject({ method: "POST", url: `/dlq/${runId}/retry` })).statusCode).toBe(202);
    const recovered = await waitForRun(runId, (run) => run.status === "succeeded");

    expect(recovered.nodes["summary"]?.status).toBe("succeeded");
    expect(external.calls("/down/orders")).toBe(1);
    expect((await app.inject("/dlq")).json().entries.some((entry: { runId: string }) => entry.runId === runId)).toBe(false);
  });

  it("erro definitivo (404) vai direto para a DLQ, sem retentativas", async () => {
    await register(pipeline("notfound", "/notfound"));
    external.set("/notfound/notify", [404]);

    const res = await app.inject({ method: "POST", url: "/workflows/notfound/runs" });
    const run = await waitForRun(res.json().runId, settled);

    expect(run).toMatchObject({ status: "failed", deadLettered: true, attempts: 1, error: { retryable: false } });
    expect(external.calls("/notfound/notify")).toBe(1);
  });

  it("observabilidade: o id da requisição chega ao worker pela fila e as métricas refletem o Redis real", async () => {
    await register(pipeline("observed", "/observed"));
    external.set("/observed/notify", [404]);
    const res = await app.inject({ method: "POST", url: "/webhooks/observed", headers: { "x-request-id": "e2e-req-1" } });
    const run = await waitForRun(res.json().runId, settled);

    expect(workerLogs.find((line) => line["requestId"] === "e2e-req-1")).toMatchObject({ runId: run.id, workflowId: "observed" });
    expect(await workerMetrics.registry.metrics()).toMatch(/flowforge_dead_letters_total\{reason="NON_RETRYABLE"\} [1-9]/);
    const api = (await app.inject("/metrics")).body;
    expect(api).toMatch(/flowforge_queue_jobs\{queue="dead-letter",state="waiting"\} [1-9]/);
    expect(api).toMatch(/flowforge_queue_jobs\{queue="runs",state="waiting"\} \d+/);
  });

  it("tracing: um único trace liga o webhook, cada tentativa e cada nó através do Redis", async () => {
    const exporter = new InMemorySpanExporter();
    const tracing = startTracing({ service: "e2e", processor: new SimpleSpanProcessor({ exporter }) });
    try {
      await register(pipeline("traced", "/traced"));
      external.set("/traced/notify", [503, 200]);
      const res = await app.inject({ method: "POST", url: "/webhooks/traced", payload: { pedido: 1 } });
      const runId = res.json().runId as string;
      await waitForRun(runId, settled);

      const request = exporter.getFinishedSpans().find((span) => span.name === "POST /webhooks/*");
      const traceId = request?.spanContext().traceId;
      // O span da tentativa fecha logo depois de o status final ser gravado.
      const attemptsOf = () => exporter.getFinishedSpans().filter((span) => span.spanContext().traceId === traceId && span.name === "run.attempt");
      await expect.poll(() => attemptsOf().length).toBe(2);

      const attempts = attemptsOf();
      for (const attempt of attempts) {
        expect(attempt.parentSpanContext?.spanId).toBe(request?.spanContext().spanId);
        expect(attempt.attributes["flowforge.run_id"]).toBe(runId);
      }
      expect(attempts.map((attempt) => attempt.attributes["flowforge.outcome"])).toEqual(["retrying", "succeeded"]);
      const nodesOf = (index: number) =>
        exporter
          .getFinishedSpans()
          .filter((span) => span.parentSpanContext?.spanId === attempts[index]?.spanContext().spanId)
          .map((span) => span.attributes["flowforge.node_id"]);
      expect(nodesOf(0)).toEqual(["hook", "orders", "notify"]);
      expect(nodesOf(1)).toEqual(["notify", "summary"]); // o resto veio do checkpoint
    } finally {
      await tracing.shutdown();
    }
  });

  it("carga: 40 webhooks simultâneos distribuídos entre dois workers, nenhum perdido", async () => {
    await register(pipeline("burst", "/burst"));
    const before = new Map(processedBy);
    const responses = await Promise.all(
      Array.from({ length: 40 }, (_, i) => app.inject({ method: "POST", url: "/webhooks/burst", payload: { i } })),
    );
    expect(responses.every((r) => r.statusCode === 202)).toBe(true);

    const runs = await Promise.all(responses.map((r) => waitForRun(r.json().runId, settled, 15_000)));
    expect(runs.every((run) => run.status === "succeeded")).toBe(true);
    expect(new Set(runs.map((run) => (run.nodes["hook"]?.output as { body: { i: number } }).body.i)).size).toBe(40);
    for (const name of ["w1", "w2"]) expect((processedBy.get(name) ?? 0) - (before.get(name) ?? 0)).toBeGreaterThan(0);
  });

  it("agendador Cron dispara execuções e é removido junto com o workflow", async () => {
    const doc = pipeline("cron", "/cron");
    await register({
      ...doc,
      nodes: [...doc.nodes, { id: "every_second", type: "trigger.cron", label: "Cron", position: { x: 0, y: 0 }, config: { expression: "* * * * * *" } }],
      edges: [...(doc.edges ?? []), { id: "e4", source: "every_second", target: "orders" }],
    });
    expect((await app.inject("/schedules")).json().schedules).toEqual([
      expect.objectContaining({ id: "cron.cron.every_second", workflowId: "cron", expression: "* * * * * *" }),
    ]);

    const deadline = Date.now() + 8000;
    let cronRun: RunRecord | undefined;
    while (Date.now() < deadline && !cronRun) {
      const runs = (await app.inject("/runs?workflowId=cron")).json().runs as RunRecord[];
      cronRun = runs.find((run) => run.triggerKind === "cron" && run.status === "succeeded");
      if (!cronRun) await new Promise((r) => setTimeout(r, 100));
    }
    expect(cronRun).toMatchObject({ triggerId: "every_second", status: "succeeded" });

    expect((await app.inject({ method: "DELETE", url: "/workflows/cron" })).statusCode).toBe(204);
    expect((await app.inject("/schedules")).json().schedules).toEqual([]);
  });

  it("Time-Travel Replay: corrige o nó 4 numa nova versão e reexecuta só dali em diante", async () => {
    // Nó "notify" aponta para uma rota inexistente (erro de configuração → 404 → DLQ).
    const broken = pipeline("replay", "/replay");
    const withWrongUrl = {
      ...broken,
      nodes: broken.nodes.map((node) =>
        node.id === "notify" ? { ...node, config: { url: `${external.url()}/replay/rota-errada`, method: "POST" } } : node,
      ),
    } as WorkflowInput;
    await register(withWrongUrl);
    external.set("/replay/rota-errada", [404]);

    const first = await app.inject({ method: "POST", url: "/workflows/replay/runs", payload: { payload: { pedido: 7 } } });
    const failedId = first.json().runId as string;
    const failed = await waitForRun(failedId, settled);
    expect(failed).toMatchObject({ status: "failed", deadLettered: true, attempts: 1, error: { nodeId: "notify" } });
    expect(external.calls("/replay/orders")).toBe(1);

    // O usuário corrige a URL: nova versão do workflow.
    const fixed = await app.inject({ method: "PUT", url: "/workflows/replay", payload: pipeline("replay", "/replay") });
    expect(fixed.json().workflow.version).toBe(2);

    const replay = await app.inject({ method: "POST", url: `/runs/${failedId}/replay`, payload: { fromNodeId: "notify" } });
    expect(replay.statusCode, replay.body).toBe(202);
    expect(replay.json()).toMatchObject({ reused: ["start", "orders"], rerun: ["notify", "summary"], workflowVersion: 2 });

    const done = await waitForRun(replay.json().runId, settled);
    expect(done).toMatchObject({ status: "succeeded", replayOf: failedId, replayFromNodeId: "notify", workflowVersion: 2, payload: { pedido: 7 } });
    expect(done.nodes["orders"]).toMatchObject({ status: "succeeded", restored: true, input: { url: `${external.url()}/replay/orders` } });
    expect(done.nodes["summary"]?.output).toEqual({ total: 980, erp: 1 });
    expect(external.calls("/replay/orders")).toBe(1); // o início NÃO foi refeito
    expect(external.calls("/replay/notify")).toBe(1);

    // Logs completos de entrada/saída por nó, na execução original e no replay.
    const originalLog = (await app.inject(`/runs/${failedId}/executions`)).json().executions as NodeExecution[];
    expect(originalLog.find((e) => e.nodeId === "notify")).toMatchObject({ status: "failed", input: { url: `${external.url()}/replay/rota-errada` } });
    const replayLog = (await app.inject(`/runs/${done.id}/executions`)).json().executions as NodeExecution[];
    expect(replayLog.map((e) => e.nodeId)).toEqual(["notify", "summary"]);
    expect(replayLog[0]).toMatchObject({ status: "succeeded", input: { body: { total: 980 } }, output: { status: 200 } });

    // Histórico de versões e métricas de latência.
    expect((await app.inject("/workflows/replay/versions")).json().versions).toHaveLength(2);
    const metrics = (await app.inject("/workflows/replay/metrics")).json().metrics;
    expect(metrics.runs).toMatchObject({ total: 2, byStatus: { failed: 1, succeeded: 1 }, failureRate: 0.5 });
    expect(metrics.nodes.find((node: { nodeId: string }) => node.nodeId === "notify")).toMatchObject({ executions: 2, failures: 1 });
  });

  it("tempo real: o cliente WebSocket acompanha cada nó enquanto o worker executa", async () => {
    await register(pipeline("live", "/live"));
    await app.ready();
    const messages: LiveServerMessage[] = [];
    const socket = await app.injectWS("/ws", {}, { onInit: (ws) => ws.on("message", (raw) => messages.push(JSON.parse(String(raw)))) });
    socket.send(JSON.stringify({ type: "subscribe", channel: "workflow:live" }));
    const until = async (predicate: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timeout: ${JSON.stringify(messages.map((m) => m.type))}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await until(() => messages.some((m) => m.type === "subscribed"));

    const res = await app.inject({ method: "POST", url: "/webhooks/live", payload: { pedido: 3 } });
    const runId = res.json().runId as string;
    await until(() => messages.some((m) => m.type === "run.updated" && m.run.id === runId && m.run.status === "succeeded"));
    socket.terminate();

    const statuses = messages.flatMap((m) => (m.type === "run.updated" ? [m.run.status] : []));
    expect(statuses).toEqual(["queued", "running", "succeeded"]);
    const nodeEvents = messages.flatMap((m) => (m.type === "run.event" && m.event.nodeId !== undefined ? [`${m.event.nodeId}:${m.event.type}`] : []));
    expect(nodeEvents).toEqual(expect.arrayContaining(["orders:node.started", "orders:node.succeeded", "notify:node.succeeded", "summary:node.succeeded", "start:node.skipped"]));
    expect(nodeEvents.indexOf("orders:node.succeeded")).toBeLessThan(nodeEvents.indexOf("notify:node.started"));
    const summary = messages.find((m) => m.type === "run.event" && m.event.nodeId === "summary" && m.event.type === "node.succeeded");
    expect(summary).toMatchObject({ runId, workflowId: "live", event: { output: { total: 980, erp: 1 } } });
  });
});
