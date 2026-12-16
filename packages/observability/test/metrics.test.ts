import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmError, type LlmProvider, type LlmRequest } from "@flowforge/core";
import {
  checkHealth,
  createApiMetrics,
  createWorkerMetrics,
  instrumentLlm,
  redisCheck,
  startObservabilityServer,
  type HealthChecks,
  type ObservabilityServer,
} from "../src/index.js";

const never = (): Promise<never> => new Promise(() => {});

describe("checkHealth", () => {
  it("ok quando todas as dependências respondem", async () => {
    const report = await checkHealth({ redis: async () => "PONG", postgres: async () => {} });
    expect(report).toMatchObject({ status: "ok", checks: { redis: { status: "ok" }, postgres: { status: "ok" } } });
  });

  it("uma falha, uma exceção síncrona ou uma dependência travada degradam, com a causa só no callback", async () => {
    const onError = vi.fn();
    const checks: HealthChecks = {
      ok: async () => {},
      rejeita: () => Promise.reject(new Error("10.0.0.5 recusou")),
      lanca: () => {
        throw new Error("síncrono");
      },
      trava: never,
    };
    const report = await checkHealth(checks, { timeoutMs: 20, onError });
    expect(report.status).toBe("degraded");
    expect(Object.entries(report.checks).map(([name, check]) => [name, check.status])).toEqual([
      ["ok", "ok"],
      ["rejeita", "error"],
      ["lanca", "error"],
      ["trava", "error"],
    ]);
    expect(JSON.stringify(report)).not.toContain("10.0.0.5");
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it("redisCheck não enfileira PING numa conexão caída", async () => {
    const ping = vi.fn(async () => "PONG");
    await expect(redisCheck({ status: "reconnecting", ping })()).rejects.toThrow(/reconnecting/);
    expect(ping).not.toHaveBeenCalled();
    await redisCheck({ status: "ready", ping })();
    expect(ping).toHaveBeenCalledOnce();
  });
});

describe("métricas da API", () => {
  it("requisições usam o padrão da rota; rotas inexistentes caem num único rótulo", async () => {
    const metrics = createApiMetrics({ processMetrics: false });
    metrics.httpRequest({ method: "GET", route: "/runs/:id", statusCode: 200, durationMs: 20 });
    metrics.httpRequest({ method: "GET", route: undefined, statusCode: 404, durationMs: 1 });
    metrics.runEnqueued("webhook");
    const text = await metrics.registry.metrics();
    expect(text).toContain('flowforge_http_request_duration_seconds_bucket{le="0.025",method="GET",route="/runs/:id",status_code="200"} 1');
    expect(text).toContain('flowforge_http_request_duration_seconds_count{method="GET",route="desconhecida",status_code="404"} 1');
    expect(text).toContain('flowforge_runs_enqueued_total{trigger_kind="webhook"} 1');
  });

  it("filas são lidas a cada coleta; se o Redis falhar, o resto das métricas continua saindo", async () => {
    const onCollectError = vi.fn();
    const queueCounts = vi
      .fn<() => Promise<Record<string, Record<string, number>>>>()
      .mockResolvedValueOnce({ runs: { waiting: 3 }, "dead-letter": { waiting: 1 } })
      .mockRejectedValueOnce(new Error("Redis caiu"))
      .mockImplementationOnce(never);
    const metrics = createApiMetrics({ processMetrics: false, queueCounts, queueTimeoutMs: 20, onCollectError });
    metrics.runEnqueued("manual");

    const first = await metrics.registry.metrics();
    expect(first).toContain('flowforge_queue_jobs{queue="runs",state="waiting"} 3');
    expect(first).toContain('flowforge_queue_jobs{queue="dead-letter",state="waiting"} 1');
    for (let i = 0; i < 2; i += 1) {
      const text = await metrics.registry.metrics();
      expect(text).not.toContain("flowforge_queue_jobs{");
      expect(text).toContain("flowforge_runs_enqueued_total");
    }
    expect(onCollectError).toHaveBeenCalledTimes(2);
  });

  it("inclui métricas do processo por padrão", async () => {
    expect(await createApiMetrics().registry.metrics()).toContain("nodejs_eventloop_lag_seconds");
  });
});

describe("instrumentLlm", () => {
  const request: LlmRequest = { model: "nome-digitado-pelo-usuario", messages: [], maxTokens: 10 };

  it("conta tokens pelo modelo que respondeu e repassa a resposta", async () => {
    const metrics = createWorkerMetrics({ processMetrics: false });
    const response = { text: "oi", model: "modelo-real", stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 4 } } as const;
    const provider: LlmProvider = { name: "fake", complete: async () => response };
    await expect(instrumentLlm(provider, metrics).complete(request)).resolves.toBe(response);
    const text = await metrics.registry.metrics();
    expect(text).toContain('flowforge_llm_tokens_total{provider="fake",model="modelo-real",direction="input"} 12');
    expect(text).toContain('flowforge_llm_tokens_total{provider="fake",model="modelo-real",direction="output"} 4');
    expect(text).not.toContain("nome-digitado");
  });

  it("registra o código do erro e propaga o mesmo erro", async () => {
    const metrics = createWorkerMetrics({ processMetrics: false });
    const failWith = (error: Error) => instrumentLlm({ name: "fake", complete: () => Promise.reject(error) }, metrics).complete(request);
    const limited = new LlmError("RATE_LIMITED", "429");
    await expect(failWith(limited)).rejects.toBe(limited);
    await expect(failWith(new Error("bug"))).rejects.toThrow("bug");
    const text = await metrics.registry.metrics();
    expect(text).toContain('flowforge_llm_request_duration_seconds_count{provider="fake",outcome="RATE_LIMITED"} 1');
    expect(text).toContain('flowforge_llm_request_duration_seconds_count{provider="fake",outcome="UNKNOWN"} 1');
  });
});

describe("servidor de observabilidade do worker", () => {
  const servers: ObservabilityServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  const start = async (checks: HealthChecks, port = 0, portAttempts?: number) => {
    const { registry } = createWorkerMetrics({ processMetrics: false });
    const server = await startObservabilityServer({
      host: "127.0.0.1",
      port,
      registry,
      checks,
      ...(portAttempts === undefined ? {} : { portAttempts }),
    });
    servers.push(server);
    return { server, registry, get: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${server.port}${path}`, init) };
  };

  it("liveness não depende das dependências; readiness sim", async () => {
    const { get } = await start({ redis: () => Promise.reject(new Error("fora")) });
    expect((await get("/health/live")).status).toBe(200);
    const ready = await get("/health/ready");
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ status: "degraded", checks: { redis: { status: "error" } } });
  });

  it("expõe /metrics, e recusa outras rotas e métodos", async () => {
    const { get } = await start({});
    const metrics = await get("/metrics?x=1");
    expect(metrics.headers.get("content-type")).toContain("text/plain");
    expect(await metrics.text()).toContain("flowforge_node_duration_seconds");
    expect((await get("/health/ready")).status).toBe(200);
    expect((await get("/nada")).status).toBe(404);
    expect((await get("/metrics", { method: "POST" })).status).toBe(405);
  });

  it("falha na coleta responde 500 sem derrubar o processo", async () => {
    const { get, registry } = await start({});
    vi.spyOn(registry, "metrics").mockRejectedValue(new Error("coleta quebrou"));
    expect((await get("/metrics")).status).toBe(500);
  });

  it("porta ocupada: usa a próxima livre; sem tentativas restantes, falha", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const { port } = blocker.address() as AddressInfo;
    try {
      expect((await start({}, port)).server.port).toBeGreaterThan(port);
      await expect(start({}, port, 1)).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});
