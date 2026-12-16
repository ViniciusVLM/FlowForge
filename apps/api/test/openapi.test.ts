import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { FakeLlmProvider } from "@flowforge/ai";
import { createApiMetrics } from "@flowforge/observability";
import { MemoryCronScheduler, MemoryDeadLetterQueue, MemoryRunQueue, MemoryRunStore, MemoryWorkflowStore } from "@flowforge/queue";
import { buildApp } from "../src/app.js";
import { ErrorResponseSchema } from "../src/contract.js";
import { buildOpenApiDocument, OPERATIONS } from "../src/openapi.js";

const pos = { x: 0, y: 0 };
const workflow = {
  id: "orders",
  name: "Pedidos",
  nodes: [
    { id: "start", type: "trigger.manual", label: "Manual", position: pos, config: {} },
    { id: "hook", type: "trigger.webhook", label: "Webhook", position: pos, config: { path: "/novo" } },
    { id: "nightly", type: "trigger.cron", label: "Cron", position: pos, config: { expression: "0 8 * * 1", timezone: "America/Sao_Paulo" } },
    { id: "map", type: "transform.json", label: "Map", position: pos, config: { mapping: { ok: true } } },
  ],
  edges: [
    { id: "e1", source: "start", target: "map" },
    { id: "e2", source: "hook", target: "map" },
    { id: "e3", source: "nightly", target: "map" },
  ],
};

interface Exchange {
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly body: string;
}

describe("OpenAPI", () => {
  let app: FastifyInstance;
  let runs: MemoryRunStore;
  let deadLetters: MemoryDeadLetterQueue;
  let healthy: boolean;
  const exchanges: Exchange[] = [];

  beforeEach(() => {
    exchanges.length = 0;
    healthy = true;
    let ids = 0;
    runs = new MemoryRunStore();
    deadLetters = new MemoryDeadLetterQueue();
    const draft = { ...workflow, id: "rascunho", version: 1, nodes: [workflow.nodes[0]], edges: [] };
    app = buildApp({
      workflows: new MemoryWorkflowStore(),
      runs,
      queue: new MemoryRunQueue(),
      deadLetters,
      scheduler: new MemoryCronScheduler(),
      maxAttempts: 3,
      newRunId: () => `run-${++ids}`,
      metrics: createApiMetrics({ processMetrics: false }),
      docs: true,
      ai: { provider: new FakeLlmProvider(["não é json", JSON.stringify(draft)]), configured: true, model: "fake-model" },
      healthChecks: {
        redis: async () => {
          if (!healthy) throw new Error("fora");
        },
      },
    });
    app.addHook("onSend", async (request, reply, payload) => {
      const route = request.routeOptions.url;
      if (route !== undefined && !route.startsWith("/docs")) {
        exchanges.push({ method: request.method, route, status: reply.statusCode, body: typeof payload === "string" ? payload : "" });
      }
      return payload;
    });
  });
  afterEach(() => app.close());

  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => {
    const res = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
    return { status: res.statusCode, body: res.body === "" ? undefined : (res.json() as Record<string, unknown>) };
  };

  it("rotas registradas e operações documentadas são exatamente as mesmas", async () => {
    await app.ready();
    // Reconstrói os caminhos a partir da árvore indentada do Fastify (4 colunas por nível).
    const parents: string[] = [];
    const registered = new Set<string>();
    for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
      const match = /^([│ ]*)[├└]── (\S+)(?: \((.+)\))?$/.exec(line);
      if (match === null) continue;
      const depth = (match[1] as string).length / 4;
      const url = (depth === 0 ? "" : (parents[depth - 1] as string)) + (match[2] as string);
      parents[depth] = url;
      for (const method of (match[3] ?? "").split(", ")) registered.add(`${method} ${url}`);
    }
    const relevant = [...registered].filter((route) => !/^(HEAD )|\/docs|^\S* ?\*$|webhooks/.test(route)).sort();
    const documented = OPERATIONS.filter(({ path }) => path !== "/webhooks/*").flatMap(({ methods, path }) => methods.map((method) => `${method.toUpperCase()} ${path}`));
    expect(relevant).toEqual(documented.sort());
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) expect(app.hasRoute({ method, url: "/webhooks/*" })).toBe(true);
  });

  it("as respostas reais seguem o contrato, sem campos fora do documento", async () => {
    expect((await call("POST", "/workflows", workflow)).status).toBe(201);
    expect((await call("POST", "/workflows", workflow)).status).toBe(409);
    expect((await call("POST", "/workflows", { id: "x" })).status).toBe(400);
    expect((await call("PUT", "/workflows/orders", workflow)).status).toBe(200);
    expect((await call("POST", "/workflows/orders/rollback", { version: 1 })).status).toBe(200);
    for (const url of ["/workflows", "/workflows/orders", "/workflows/orders/versions", "/workflows/orders/versions/1", "/schedules", "/ai/status"]) {
      expect((await call("GET", url)).status, url).toBe(200);
    }
    expect((await call("POST", "/workflows/orders/runs", { payload: { a: 1 } })).status).toBe(202);
    expect((await call("POST", "/webhooks/novo", { b: 2 })).status).toBe(202);

    const error = { message: "HTTP 503", code: "HTTP_ERROR", nodeId: "map", retryable: true };
    const at = new Date().toISOString();
    await runs.putNodes("run-1", {
      start: { status: "succeeded", output: { a: 1 }, startedAt: 1, finishedAt: 2, durationMs: 1, attempt: 1 },
      map: { status: "failed", input: {}, error: { name: "E", message: "HTTP 503" }, attempt: 1 },
    });
    await runs.appendNodeExecution({ runId: "run-1", nodeId: "start", attempt: 1, status: "succeeded", input: {}, output: { a: 1 }, startedAt: 1, finishedAt: 2, durationMs: 1 });
    await runs.updateMeta("run-1", { status: "failed", deadLettered: true, error, startedAt: at, finishedAt: at, attempts: 3 });
    await deadLetters.add({ runId: "run-1", workflowId: "orders", triggerId: "start", triggerKind: "manual", reason: "RETRIES_EXHAUSTED", error, attempts: 3, failedAt: at });

    for (const url of ["/runs", "/runs/run-1", "/runs/run-1/executions", "/dlq", "/workflows/orders/metrics"]) expect((await call("GET", url)).status, url).toBe(200);
    expect((await call("GET", "/runs/nada")).status).toBe(404);
    expect((await call("POST", "/runs/run-1/replay", { fromNodeId: "map" })).status).toBe(202);
    expect((await call("POST", "/dlq/run-1/retry")).status).toBe(202);
    expect((await call("DELETE", "/dlq/run-1")).status).toBe(404);
    expect((await call("POST", "/ai/workflows/generate", { prompt: "gere um fluxo" })).status).toBe(200);
    expect((await call("DELETE", "/workflows/orders")).status).toBe(204);
    for (const url of ["/health", "/health/live", "/health/ready"]) expect((await call("GET", url)).status).toBe(200);
    healthy = false;
    for (const url of ["/health", "/health/ready"]) expect((await call("GET", url)).status).toBe(503);

    const covered = new Set<string>();
    for (const { method, route, status, body } of exchanges) {
      const label = `${method} ${route} → ${status}`;
      const operation = OPERATIONS.find((candidate) => candidate.path === route && candidate.methods.includes(method.toLowerCase() as "get"));
      expect(operation, label).toBeDefined();
      const codes = operation?.errors?.[status];
      const success = operation?.responses[status];
      expect(codes ?? success, `${label} não documentado`).toBeDefined();
      covered.add(`${method} ${route}`);
      if (codes !== undefined) {
        const parsed = ErrorResponseSchema.parse(JSON.parse(body));
        expect(codes, label).toContain(parsed.error.code);
      } else if (success?.schema !== undefined) {
        const json: unknown = JSON.parse(body);
        // O Zod descarta chaves desconhecidas: igualdade prova que nada ficou fora do contrato.
        expect(success.schema.parse(json), label).toEqual(json);
      }
    }
    const expected = OPERATIONS.filter(({ path }) => !["/ws", "/metrics", "/webhooks/*"].includes(path)).map(({ methods, path }) => `${String(methods[0]).toUpperCase()} ${path}`);
    expect(expected.filter((operation) => !covered.has(operation))).toEqual([]);
  });

  it("o documento é consistente: toda referência existe e todo operationId é único", () => {
    const document = buildOpenApiDocument() as {
      openapi: string;
      paths: Record<string, Record<string, { operationId: string }>>;
      components: { schemas: Record<string, object> };
    };
    expect(document.openapi).toBe("3.1.0");
    const names = new Set(Object.keys(document.components.schemas));
    const references = [...JSON.stringify(document).matchAll(/"\$ref":"([^"]+)"/g)].map((match) => match[1] as string);
    expect(references.length).toBeGreaterThan(20);
    for (const reference of references) expect(names.has(reference.replace("#/components/schemas/", "")), reference).toBe(true);
    const ids = Object.values(document.paths).flatMap((operations) => Object.values(operations).map(({ operationId }) => operationId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(document.paths["/workflows/{id}/versions/{version}"]?.["get"]).toMatchObject({
      parameters: [{ name: "id", in: "path" }, { name: "version", in: "path" }],
    });
    // Na entrada, `version` e `edges` têm padrão no servidor.
    expect(document.components.schemas["WorkflowInput"]).toMatchObject({ required: expect.not.arrayContaining(["edges", "version"]) });
  });

  it("serve a página e o JSON em /docs; sem a opção, /docs não existe", async () => {
    const page = await app.inject("/docs/");
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect((await app.inject("/docs/json")).json()).toMatchObject({ openapi: "3.1.0", info: { title: "FlowForge API" } });
    await app.close();
    app = buildApp({
      workflows: new MemoryWorkflowStore(),
      runs: new MemoryRunStore(),
      queue: new MemoryRunQueue(),
      deadLetters: new MemoryDeadLetterQueue(),
      scheduler: new MemoryCronScheduler(),
      maxAttempts: 3,
    });
    expect((await app.inject("/docs/")).statusCode).toBe(404);
  });
});
