/**
 * Teste de integração ponta a ponta com Redis REAL:
 *   API Fastify → BullMQ/Redis → workers → API externa simulada (instável) → RunStore/DLQ.
 *
 * Requer Redis (`pnpm infra:up`). Sem Redis acessível, a suíte é pulada.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import {
  BullCronScheduler,
  BullDeadLetterQueue,
  BullRunQueue,
  createDeadLetterQueue,
  createRedisConnection,
  createRunsQueue,
  RedisRunStore,
  RedisWorkflowStore,
} from "@flowforge/queue";
import type { RunRecord, WorkflowInput } from "@flowforge/shared";
import { buildApp } from "../../api/src/app.js";
import { createFlowForgeWorker, type FlowForgeWorker } from "../src/worker.js";

const REDIS_URL = process.env["REDIS_URL"] ?? "redis://localhost:6379";

const redisAvailable = async (): Promise<boolean> => {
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
};

const available = await redisAvailable();
if (!available) console.warn(`[e2e] Redis indisponível em ${REDIS_URL}: suíte de integração pulada (rode pnpm infra:up).`);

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

describe.skipIf(!available)("Fase 2 ponta a ponta (Redis real)", () => {
  const prefix = `fftest-${randomUUID().slice(0, 8)}`;
  const external = flakyApi();
  let apiRedis: Redis;
  let workerRedis: Redis;
  let app: ReturnType<typeof buildApp>;
  let workers: FlowForgeWorker[] = [];
  const processedBy = new Map<string, number>();
  let closeQueues: () => Promise<void>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => external.server.listen(0, "127.0.0.1", resolve));
    apiRedis = createRedisConnection(REDIS_URL);
    workerRedis = createRedisConnection(REDIS_URL, { forWorker: true });
    const policy = { maxAttempts: 4 };
    const runsQueue = createRunsQueue(apiRedis, prefix);
    const dlqQueue = createDeadLetterQueue(apiRedis, prefix);
    closeQueues = async () => {
      await runsQueue.close();
      await dlqQueue.close();
    };

    app = buildApp({
      workflows: new RedisWorkflowStore(apiRedis, prefix),
      runs: new RedisRunStore(apiRedis, prefix, { retentionSeconds: 3600 }),
      queue: new BullRunQueue(runsQueue, policy),
      deadLetters: new BullDeadLetterQueue(dlqQueue),
      scheduler: new BullCronScheduler(runsQueue, policy),
      maxAttempts: policy.maxAttempts,
    });

    // Dois workers independentes consumindo a mesma fila (como dois processos/containers).
    workers = ["w1", "w2"].map((name) =>
      createFlowForgeWorker({
        connection: workerRedis,
        prefix,
        concurrency: 4,
        retentionSeconds: 3600,
        backoff: { baseDelayMs: 40, maxDelayMs: 400, jitter: 0.2 },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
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
    // Limpa todas as chaves deste teste.
    if (apiRedis) {
      let cursor = "0";
      do {
        const [next, keys] = await apiRedis.scan(cursor, "MATCH", `${prefix}:*`, "COUNT", 500);
        cursor = next;
        if (keys.length > 0) await apiRedis.del(...keys);
      } while (cursor !== "0");
      await apiRedis.quit();
    }
    await workerRedis?.quit();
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
});
