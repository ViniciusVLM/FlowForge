import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  MemoryCronScheduler,
  MemoryDeadLetterQueue,
  MemoryRunQueue,
  MemoryRunStore,
  MemoryWorkflowStore,
} from "@flowforge/queue";
import type { WorkflowInput } from "@flowforge/shared";
import { buildApp } from "../src/app.js";

const T0 = new Date("2026-12-11T12:00:00.000Z");

const workflowDoc = (overrides: Partial<WorkflowInput> = {}): WorkflowInput => ({
  id: "orders",
  name: "Pedidos",
  version: 1,
  nodes: [
    { id: "start", type: "trigger.manual", label: "Manual", position: { x: 0, y: 0 }, config: {} },
    { id: "hook", type: "trigger.webhook", label: "Webhook", position: { x: 0, y: 0 }, config: { path: "/pedidos/novo/", method: "POST" } },
    { id: "nightly", type: "trigger.cron", label: "Cron", position: { x: 0, y: 0 }, config: { expression: "0 8 * * 1", timezone: "America/Sao_Paulo" } },
    { id: "map", type: "transform.json", label: "Map", position: { x: 0, y: 0 }, config: { mapping: { ok: true } } },
  ],
  edges: [
    { id: "e1", source: "start", target: "map" },
    { id: "e2", source: "hook", target: "map" },
    { id: "e3", source: "nightly", target: "map" },
  ],
  ...overrides,
});

describe("API", () => {
  let app: FastifyInstance;
  let workflows: MemoryWorkflowStore;
  let runs: MemoryRunStore;
  let queue: MemoryRunQueue;
  let deadLetters: MemoryDeadLetterQueue;
  let scheduler: MemoryCronScheduler;
  let healthy: boolean;
  let ids: number;

  beforeEach(() => {
    workflows = new MemoryWorkflowStore();
    runs = new MemoryRunStore(() => T0);
    queue = new MemoryRunQueue();
    deadLetters = new MemoryDeadLetterQueue();
    scheduler = new MemoryCronScheduler();
    healthy = true;
    ids = 0;
    app = buildApp({
      workflows,
      runs,
      queue,
      deadLetters,
      scheduler,
      maxAttempts: 4,
      now: () => T0,
      newRunId: () => `run-${++ids}`,
      healthChecks: {
        redis: async () => {
          if (!healthy) throw new Error("connect ECONNREFUSED 10.0.0.5:6379");
        },
      },
    });
  });

  afterEach(() => app.close());

  const create = (doc: unknown = workflowDoc()) => app.inject({ method: "POST", url: "/workflows", payload: doc as object });

  describe("/health", () => {
    it("reflete o estado das dependências", async () => {
      expect((await app.inject("/health")).json()).toEqual({ status: "ok" });
      healthy = false;
      const res = await app.inject("/health");
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "degraded" });
    });
  });

  describe("workflows", () => {
    it("cria: valida, registra webhooks e agenda o cron", async () => {
      const res = await create();
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.plan.layers).toEqual([["start", "hook", "nightly"], ["map"]]);
      expect(body.webhooks).toEqual([{ method: "POST", path: "/webhooks/pedidos/novo", triggerId: "hook" }]);
      expect(body.schedules).toEqual([
        { id: "cron.orders.nightly", workflowId: "orders", triggerId: "nightly", expression: "0 8 * * 1", timezone: "America/Sao_Paulo" },
      ]);
      expect(await scheduler.list()).toHaveLength(1);
      expect((await app.inject("/workflows")).json().workflows).toHaveLength(1);
      expect((await app.inject("/workflows/orders")).json().workflow.name).toBe("Pedidos");
    });

    it("400 para schema inválido, 422 para grafo inválido e cron inválido", async () => {
      const schema = await create({ id: "x" });
      expect(schema.statusCode).toBe(400);
      expect(schema.json().error.code).toBe("INVALID_SCHEMA");

      const cyclic = await create(
        workflowDoc({
          nodes: [
            { id: "start", type: "trigger.manual", label: "s", position: { x: 0, y: 0 }, config: {} },
            { id: "a", type: "transform.json", label: "a", position: { x: 0, y: 0 }, config: { mapping: {} } },
            { id: "b", type: "transform.json", label: "b", position: { x: 0, y: 0 }, config: { mapping: {} } },
          ],
          edges: [
            { id: "e1", source: "start", target: "a" },
            { id: "e2", source: "a", target: "b" },
            { id: "e3", source: "b", target: "a" },
          ],
        }),
      );
      expect(cyclic.statusCode).toBe(422);
      expect(cyclic.json().error.details[0]).toMatchObject({ code: "CYCLE_DETECTED", nodeIds: ["a", "b"] });

      const doc = workflowDoc();
      const badCron = await create({
        ...doc,
        nodes: doc.nodes.map((n) => (n.id === "nightly" ? { ...n, config: { expression: "61 * * * *" } } : n)),
      });
      expect(badCron.statusCode).toBe(422);
      expect(badCron.json().error).toMatchObject({ code: "INVALID_CRON", details: [{ nodeId: "nightly" }] });

      const badTz = await create({
        ...doc,
        nodes: doc.nodes.map((n) => (n.id === "nightly" ? { ...n, config: { expression: "0 8 * * *", timezone: "Marte/Base" } } : n)),
      });
      expect(badTz.json().error.details[0].message).toContain("Fuso horário desconhecido");
    });

    it("409 para id duplicado e para rota de webhook de outro workflow", async () => {
      await create();
      expect((await create()).json().error.code).toBe("WORKFLOW_EXISTS");

      const other = await create(workflowDoc({ id: "other" }));
      expect(other.statusCode).toBe(409);
      expect(other.json().error).toMatchObject({ code: "WEBHOOK_CONFLICT", details: { owner: { workflowId: "orders" } } });
    });

    it("409 para dois gatilhos com a mesma rota no mesmo workflow", async () => {
      const doc = workflowDoc();
      const res = await create({
        ...doc,
        nodes: [...doc.nodes, { id: "hook2", type: "trigger.webhook", label: "h2", position: { x: 0, y: 0 }, config: { path: "/pedidos/novo" } }],
        edges: [...(doc.edges ?? []), { id: "e4", source: "hook2", target: "map" }],
      });
      expect(res.statusCode).toBe(409);
    });

    it("PUT cria ou substitui, removendo agendamentos que saíram", async () => {
      expect((await app.inject({ method: "PUT", url: "/workflows/orders", payload: workflowDoc() })).statusCode).toBe(201);
      const doc = workflowDoc({ version: 2 });
      const withoutCron = {
        ...doc,
        nodes: doc.nodes.filter((n) => n.id !== "nightly"),
        edges: (doc.edges ?? []).filter((e) => e.source !== "nightly"),
      };
      const res = await app.inject({ method: "PUT", url: "/workflows/orders", payload: withoutCron });
      expect(res.statusCode).toBe(200);
      expect(res.json().schedules).toEqual([]);
      expect(await scheduler.list()).toEqual([]);

      const mismatch = await app.inject({ method: "PUT", url: "/workflows/outro", payload: workflowDoc() });
      expect(mismatch.json().error.code).toBe("ID_MISMATCH");
    });

    it("DELETE remove workflow, webhooks e agendamentos", async () => {
      await create();
      expect((await app.inject({ method: "DELETE", url: "/workflows/orders" })).statusCode).toBe(204);
      expect((await app.inject("/workflows/orders")).statusCode).toBe(404);
      expect(await scheduler.list()).toEqual([]);
      expect(await workflows.findWebhook("POST", "/pedidos/novo")).toBeUndefined();
      expect((await app.inject({ method: "DELETE", url: "/workflows/orders" })).statusCode).toBe(404);
    });

    it("400 para id malformado na URL", async () => {
      const res = await app.inject("/workflows/1-invalido");
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("INVALID_PARAMETER");
    });
  });

  describe("execuções", () => {
    beforeEach(async () => {
      await create();
    });

    it("execução manual: registra como queued, enfileira e responde 202", async () => {
      const res = await app.inject({ method: "POST", url: "/workflows/orders/runs", payload: { payload: { pedido: 42 } } });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ runId: "run-1", status: "queued", links: { run: "/runs/run-1" } });
      expect(queue.jobs).toEqual([{ id: "1", data: { runId: "run-1", workflowId: "orders", triggerId: "start", triggerKind: "manual", requestId: expect.any(String) } }]);

      const run = (await app.inject("/runs/run-1")).json().run;
      expect(run).toMatchObject({ status: "queued", payload: { pedido: 42 }, maxAttempts: 4, workflowVersion: 1, nodes: {} });
      expect((await app.inject("/runs?workflowId=orders")).json().runs).toHaveLength(1);
    });

    it("permite escolher o gatilho e valida a escolha", async () => {
      const res = await app.inject({ method: "POST", url: "/workflows/orders/runs", payload: { triggerId: "nightly" } });
      expect(queue.jobs[0]?.data).toMatchObject({ triggerId: "nightly", triggerKind: "cron" });
      expect(res.statusCode).toBe(202);
      const bad = await app.inject({ method: "POST", url: "/workflows/orders/runs", payload: { triggerId: "map" } });
      expect(bad.json().error.code).toBe("UNKNOWN_TRIGGER");
      const malformed = await app.inject({ method: "POST", url: "/workflows/orders/runs", payload: { triggerId: 5 } });
      expect(malformed.json().error.code).toBe("INVALID_BODY");
    });

    it("exige triggerId quando não há gatilho manual único", async () => {
      const doc = workflowDoc({ id: "hooks_only" });
      await create({
        ...doc,
        nodes: doc.nodes.filter((n) => n.id !== "start").map((n) => (n.id === "hook" ? { ...n, config: { path: "/so-hook" } } : n)),
        edges: (doc.edges ?? []).filter((e) => e.source !== "start"),
      });
      const res = await app.inject({ method: "POST", url: "/workflows/hooks_only/runs" });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("TRIGGER_REQUIRED");
    });

    it("fila indisponível: 503 e a execução fica registrada como failed", async () => {
      queue.failWith = new Error("ECONNREFUSED");
      const res = await app.inject({ method: "POST", url: "/workflows/orders/runs" });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toMatchObject({ code: "QUEUE_UNAVAILABLE", details: { runId: "run-1" } });
      expect((await runs.get("run-1"))?.status).toBe("failed");
    });

    it("404 para workflow ou execução inexistente", async () => {
      expect((await app.inject({ method: "POST", url: "/workflows/nope/runs" })).json().error.code).toBe("WORKFLOW_NOT_FOUND");
      expect((await app.inject("/runs/nada")).json().error.code).toBe("RUN_NOT_FOUND");
      expect((await app.inject("/rota/que/nao/existe")).json().error.code).toBe("NOT_FOUND");
    });
  });

  describe("webhooks", () => {
    beforeEach(async () => {
      await create();
    });

    it("dispara o workflow com corpo, query e cabeçalhos (sem os sensíveis)", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/webhooks/pedidos/novo/?origem=loja",
        headers: { authorization: "Bearer segredo", "x-request-id": "abc" },
        payload: { id: 7 },
      });
      expect(res.statusCode).toBe(202);
      expect(queue.jobs[0]?.data).toMatchObject({ triggerId: "hook", triggerKind: "webhook" });
      const run = await runs.get(res.json().runId);
      expect(run?.payload).toMatchObject({ body: { id: 7 }, query: { origem: "loja" }, headers: { "x-request-id": "abc" } });
      expect((run?.payload as { headers: Record<string, string> }).headers["authorization"]).toBeUndefined();
    });

    it("aceita corpo não-JSON", async () => {
      const res = await app.inject({ method: "POST", url: "/webhooks/pedidos/novo", headers: { "content-type": "text/csv" }, payload: "a,b\n1,2" });
      expect(res.statusCode).toBe(202);
      expect((await runs.get(res.json().runId))?.payload).toMatchObject({ body: "a,b\n1,2" });
    });

    it("404 para rota ou método sem gatilho e 400 para JSON malformado", async () => {
      expect((await app.inject({ method: "GET", url: "/webhooks/pedidos/novo" })).statusCode).toBe(404);
      expect((await app.inject({ method: "POST", url: "/webhooks/outra" })).json().error.code).toBe("WEBHOOK_NOT_FOUND");
      const malformed = await app.inject({
        method: "POST",
        url: "/webhooks/pedidos/novo",
        headers: { "content-type": "application/json" },
        payload: "{quebrado",
      });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json().error.code).toBe("BAD_REQUEST");
    });
  });

  describe("agendamentos e DLQ", () => {
    beforeEach(async () => {
      await create();
    });

    it("lista agendamentos", async () => {
      expect((await app.inject("/schedules")).json().schedules).toHaveLength(1);
    });

    it("reprocessa execução da DLQ: volta para queued e é reenfileirada", async () => {
      await app.inject({ method: "POST", url: "/workflows/orders/runs" });
      await runs.updateMeta("run-1", { status: "failed", deadLettered: true, attempts: 4, error: { message: "HTTP 503", nodeId: "map" } });
      await deadLetters.add({
        runId: "run-1",
        workflowId: "orders",
        triggerId: "start",
        triggerKind: "manual",
        reason: "RETRIES_EXHAUSTED",
        error: { message: "HTTP 503" },
        attempts: 4,
        failedAt: T0.toISOString(),
      });
      expect((await app.inject("/dlq")).json().entries).toHaveLength(1);

      const res = await app.inject({ method: "POST", url: "/dlq/run-1/retry" });
      expect(res.statusCode).toBe(202);
      expect(queue.jobs).toHaveLength(2);
      expect(queue.jobs[1]?.data).toEqual({ runId: "run-1", workflowId: "orders", triggerId: "start", triggerKind: "manual", requestId: expect.any(String) });
      const run = await runs.get("run-1");
      expect(run).toMatchObject({ status: "queued", deadLettered: false, attempts: 0 });
      expect(run?.error).toBeUndefined();
      expect(await deadLetters.list(10)).toEqual([]);
      expect((await app.inject({ method: "POST", url: "/dlq/run-1/retry" })).statusCode).toBe(404);
    });

    it("reprocessamento com fila indisponível mantém a execução na DLQ", async () => {
      await app.inject({ method: "POST", url: "/workflows/orders/runs" });
      await runs.updateMeta("run-1", { status: "failed", deadLettered: true });
      await deadLetters.add({
        runId: "run-1",
        workflowId: "orders",
        triggerId: "start",
        reason: "NON_RETRYABLE",
        error: { message: "x" },
        attempts: 1,
        failedAt: T0.toISOString(),
      });
      queue.failWith = new Error("redis fora");
      expect((await app.inject({ method: "POST", url: "/dlq/run-1/retry" })).statusCode).toBe(503);
      expect(await deadLetters.get("run-1")).toBeDefined();
      expect(await runs.get("run-1")).toMatchObject({ status: "failed", deadLettered: true });
    });

    it("409 quando o estado da execução expirou; DELETE descarta a entrada", async () => {
      await deadLetters.add({
        runId: "velho",
        workflowId: "orders",
        triggerId: "start",
        reason: "NON_RETRYABLE",
        error: { message: "x" },
        attempts: 1,
        failedAt: T0.toISOString(),
      });
      expect((await app.inject({ method: "POST", url: "/dlq/velho/retry" })).json().error.code).toBe("RUN_EXPIRED");
      expect((await app.inject({ method: "DELETE", url: "/dlq/velho" })).statusCode).toBe(204);
      expect((await app.inject({ method: "DELETE", url: "/dlq/velho" })).statusCode).toBe(404);
    });
  });

  describe("versionamento (Fase 3)", () => {
    it("PUT gera nova versão; histórico, consulta por versão e rollback de um clique", async () => {
      await create();
      const doc = workflowDoc({ name: "Pedidos v2" });
      const v2 = await app.inject({ method: "PUT", url: "/workflows/orders", payload: { ...doc, version: 77 } });
      expect(v2.json().workflow.version).toBe(2); // versão atribuída pelo servidor

      const history = (await app.inject("/workflows/orders/versions")).json().versions;
      expect(history.map((v: { version: number }) => v.version)).toEqual([2, 1]);
      expect((await app.inject("/workflows/orders/versions/1")).json().workflow.name).toBe("Pedidos");
      expect((await app.inject("/workflows/orders/versions/9")).json().error.code).toBe("VERSION_NOT_FOUND");
      expect((await app.inject("/workflows/orders/versions/zero")).statusCode).toBe(400);

      const rollback = await app.inject({ method: "POST", url: "/workflows/orders/rollback", payload: { version: 1 } });
      expect(rollback.statusCode).toBe(200);
      expect(rollback.json()).toMatchObject({ rolledBackFrom: 1, workflow: { version: 3, name: "Pedidos" } });
      const after = (await app.inject("/workflows/orders/versions")).json().versions;
      expect(after[0]).toMatchObject({ version: 3, message: "rollback para v1" });

      expect((await app.inject({ method: "POST", url: "/workflows/orders/rollback", payload: { version: 50 } })).statusCode).toBe(404);
      expect((await app.inject({ method: "POST", url: "/workflows/orders/rollback", payload: {} })).json().error.code).toBe("INVALID_BODY");
      expect((await app.inject("/workflows/nada/versions")).statusCode).toBe(404);
    });

    it("aceita workflow sem o campo version", async () => {
      const { version: _omit, ...doc } = workflowDoc();
      const res = await create(doc);
      expect(res.statusCode).toBe(201);
      expect(res.json().workflow.version).toBe(1);
    });

    it("conflito de rota detectado pelo store vira 409", async () => {
      await create();
      const racing = buildApp({
        // Simula uma corrida: a checagem prévia não vê o dono da rota, mas o store recusa ao gravar.
        workflows: {
          get: (id) => workflows.get(id),
          list: () => workflows.list(),
          save: (w, o) => workflows.save(w, o),
          delete: (id) => workflows.delete(id),
          findWebhook: async () => undefined,
          listVersions: (id) => workflows.listVersions(id),
          getVersion: (id, v) => workflows.getVersion(id, v),
        },
        runs,
        queue,
        deadLetters,
        scheduler,
        maxAttempts: 1,
      });
      const res = await racing.inject({ method: "POST", url: "/workflows", payload: workflowDoc({ id: "other" }) });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("WEBHOOK_CONFLICT");
      await racing.close();
    });
  });

  describe("replay parcial e métricas (Fase 3)", () => {
    const linear = (url: string): WorkflowInput => ({
      id: "pipe",
      name: "Pipe",
      nodes: [
        { id: "start", type: "trigger.manual", label: "s", position: { x: 0, y: 0 }, config: {} },
        { id: "fetch", type: "action.http", label: "f", position: { x: 0, y: 0 }, config: { url: "http://api.test/a" } },
        { id: "send", type: "action.http", label: "e", position: { x: 0, y: 0 }, config: { url } },
        { id: "done", type: "transform.json", label: "d", position: { x: 0, y: 0 }, config: { mapping: { ok: true } } },
      ],
      edges: [
        { id: "e1", source: "start", target: "fetch" },
        { id: "e2", source: "fetch", target: "send" },
        { id: "e3", source: "send", target: "done" },
      ],
    } as WorkflowInput);

    const failedRun = async () => {
      await create(linear("http://api.test/errado"));
      await app.inject({ method: "POST", url: "/workflows/pipe/runs", payload: { payload: { p: 1 } } });
      await runs.updateMeta("run-1", { status: "failed", deadLettered: true, attempts: 1, error: { message: "HTTP 404", nodeId: "send" } });
      await runs.putNodes("run-1", {
        start: { status: "succeeded", output: { p: 1 }, input: { p: 1 }, attempt: 1 },
        fetch: { status: "succeeded", output: { status: 200, data: { v: 9 } }, input: { url: "http://api.test/a" }, attempt: 1 },
        send: { status: "failed", error: { name: "NodeExecutionError", message: "HTTP 404" }, attempt: 1 },
        done: { status: "cancelled" },
      });
    };

    it("corrige o nó (nova versão) e reexecuta a partir dele reaproveitando os dados anteriores", async () => {
      await failedRun();
      await app.inject({ method: "PUT", url: "/workflows/pipe", payload: linear("http://api.test/certo") });

      const res = await app.inject({ method: "POST", url: "/runs/run-1/replay", payload: { fromNodeId: "send" } });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ runId: "run-2", replayOf: "run-1", fromNodeId: "send", workflowVersion: 2, reused: ["start", "fetch"], rerun: ["send", "done"] });

      const replay = (await app.inject("/runs/run-2")).json().run;
      expect(replay).toMatchObject({ status: "queued", replayOf: "run-1", replayFromNodeId: "send", workflowVersion: 2, payload: { p: 1 } });
      expect(replay.nodes.fetch).toMatchObject({ status: "succeeded", restored: true, output: { data: { v: 9 } } });
      expect(replay.nodes.send).toBeUndefined();
      expect(queue.jobs.at(-1)?.data).toEqual({ runId: "run-2", workflowId: "pipe", triggerId: "start", triggerKind: "manual", requestId: expect.any(String) });
      expect((await runs.getWorkflow("run-2"))?.nodes.find((node) => node.id === "send")?.config).toMatchObject({ url: "http://api.test/certo" });
    });

    it("replay numa versão específica e validações", async () => {
      await failedRun();
      const pinned = await app.inject({ method: "POST", url: "/runs/run-1/replay", payload: { fromNodeId: "send", version: 1 } });
      expect(pinned.json().workflowVersion).toBe(1);

      expect((await app.inject({ method: "POST", url: "/runs/run-1/replay", payload: { fromNodeId: "ghost" } })).json().error.code).toBe("UNKNOWN_NODE");
      expect((await app.inject({ method: "POST", url: "/runs/run-1/replay", payload: { fromNodeId: "done" } })).json().error).toMatchObject({
        code: "MISSING_UPSTREAM_DATA",
        details: { nodeIds: ["send"] },
      });
      expect((await app.inject({ method: "POST", url: "/runs/run-1/replay", payload: { fromNodeId: "send", version: 8 } })).statusCode).toBe(404);
      expect((await app.inject({ method: "POST", url: "/runs/nada/replay", payload: { fromNodeId: "send" } })).statusCode).toBe(404);
      expect((await app.inject({ method: "POST", url: "/runs/run-1/replay", payload: {} })).json().error.code).toBe("INVALID_BODY");
      // run-2 (pinned) ainda está na fila
      expect((await app.inject({ method: "POST", url: "/runs/run-2/replay", payload: { fromNodeId: "send" } })).json().error.code).toBe("RUN_IN_PROGRESS");
    });

    it("histórico de tentativas por nó e métricas do workflow", async () => {
      await failedRun();
      await runs.appendNodeExecution({ runId: "run-1", nodeId: "send", attempt: 1, status: "failed", startedAt: 0, finishedAt: 40, durationMs: 40 });
      await runs.appendNodeExecution({ runId: "run-1", nodeId: "fetch", attempt: 1, status: "succeeded", startedAt: 0, finishedAt: 10, durationMs: 10 });

      expect((await app.inject("/runs/run-1/executions")).json().executions).toHaveLength(2);
      expect((await app.inject("/runs/run-1/executions?nodeId=send")).json().executions[0]).toMatchObject({ status: "failed" });
      expect((await app.inject("/runs/nada/executions")).statusCode).toBe(404);

      const metrics = (await app.inject("/workflows/pipe/metrics?days=30")).json().metrics;
      expect(metrics).toMatchObject({ workflowId: "pipe", runs: { total: 1, byStatus: { failed: 1 }, failureRate: 1 } });
      expect(metrics.nodes.map((node: { nodeId: string }) => node.nodeId)).toEqual(["fetch", "send"]);
      expect((await app.inject("/workflows/nada/metrics")).statusCode).toBe(404);
      expect((await app.inject("/workflows/pipe/metrics?days=0")).statusCode).toBe(400);
    });
  });
});
