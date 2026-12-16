import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createApiMetrics, loggerOptions, REDACTED, type HealthChecks } from "@flowforge/observability";
import { MemoryCronScheduler, MemoryDeadLetterQueue, MemoryRunQueue, MemoryRunStore, MemoryWorkflowStore } from "@flowforge/queue";
import { buildApp } from "../src/app.js";

const workflow = {
  id: "orders",
  name: "Pedidos",
  version: 1,
  nodes: [{ id: "hook", type: "trigger.webhook", label: "Webhook", position: { x: 0, y: 0 }, config: { path: "/novo" } }],
  edges: [],
};

describe("observabilidade da API", () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  const setup = (healthChecks: HealthChecks = {}) => {
    const lines: string[] = [];
    const queue = new MemoryRunQueue();
    app = buildApp({
      workflows: new MemoryWorkflowStore(),
      runs: new MemoryRunStore(),
      queue,
      deadLetters: new MemoryDeadLetterQueue(),
      scheduler: new MemoryCronScheduler(),
      maxAttempts: 3,
      healthChecks,
      metrics: createApiMetrics({ processMetrics: false }),
      logger: { ...loggerOptions({ service: "flowforge-api", level: "info" }), stream: { write: (line: string) => void lines.push(line) } },
    });
    return { queue, logs: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>), text: () => lines.join("") };
  };

  it("o mesmo id aparece na resposta, nos logs e no job", async () => {
    const { queue, logs } = setup();
    await app.inject({ method: "POST", url: "/workflows", payload: workflow });
    const res = await app.inject({ method: "POST", url: "/webhooks/novo", headers: { "x-request-id": "pedido-42" }, payload: { a: 1 } });

    expect(res.statusCode).toBe(202);
    expect(res.headers["x-request-id"]).toBe("pedido-42");
    expect(queue.jobs[0]?.data.requestId).toBe("pedido-42");
    expect(logs().find((line) => line["msg"] === "execução enfileirada")).toMatchObject({
      name: "flowforge-api",
      requestId: "pedido-42",
      runId: res.json().runId,
      workflowId: "orders",
    });
  });

  it("gera um id quando o cliente não manda ou manda um inseguro, inclusive em erros", async () => {
    setup();
    const res = await app.inject({ url: "/nada", headers: { "x-request-id": "a b{}" } });
    expect(res.statusCode).toBe(404);
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("segredos da query string e dos cabeçalhos não chegam aos logs", async () => {
    const { text } = setup();
    await app.inject({ url: "/webhooks/x?token=super-secreto", headers: { authorization: "Bearer super-secreto" } });
    expect(text()).toContain(`token=${REDACTED}`);
    expect(text()).not.toContain("super-secreto");
  });

  it("liveness continua ok com dependência fora; readiness detalha sem vazar a causa", async () => {
    const { logs } = setup({ postgres: async () => {}, redis: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:6379")) });
    expect((await app.inject("/health/live")).statusCode).toBe(200);
    const ready = await app.inject("/health/ready");
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ status: "degraded", checks: { postgres: { status: "ok" }, redis: { status: "error" } } });
    expect(ready.body).not.toContain("10.0.0.5");
    expect(logs().find((line) => line["msg"] === "dependência indisponível")).toMatchObject({ check: "redis" });
  });

  it("/metrics mede rotas pelo padrão e ignora sondas e a própria coleta", async () => {
    const { text } = setup();
    await app.inject({ method: "POST", url: "/workflows", payload: workflow });
    await app.inject("/workflows/orders");
    await app.inject({ method: "POST", url: "/webhooks/novo" });
    await app.inject("/rota/que/nao/existe");
    await app.inject("/health/live");
    await app.inject("/metrics");
    const res = await app.inject("/metrics");
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body).toContain('_count{method="GET",route="/workflows/:id",status_code="200"} 1');
    expect(res.body).toContain('_count{method="GET",route="desconhecida",status_code="404"} 1');
    expect(res.body).toContain('flowforge_runs_enqueued_total{trigger_kind="webhook"} 1');
    expect(res.body).not.toMatch(/route="\/(health|metrics)/);
    expect(text()).toContain('"url":"/workflows/orders"');
    expect(text()).not.toMatch(/"url":"\/(health|metrics)/);
  });
});
