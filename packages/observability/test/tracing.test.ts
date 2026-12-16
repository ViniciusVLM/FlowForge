import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { SpanStatusCode } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, REDACTED, startRequestSpan, startTracing, traceAttempt, type Tracing } from "../src/index.js";

let tracing: Tracing | undefined;
afterEach(async () => {
  await tracing?.shutdown();
  tracing = undefined;
});

const start = (sampleRatio?: number) => {
  const exporter = new InMemorySpanExporter();
  tracing = startTracing({ service: "teste", processor: new SimpleSpanProcessor({ exporter }), ...(sampleRatio === undefined ? {} : { sampleRatio }) });
  return {
    spans: () => exporter.getFinishedSpans(),
    named: (name: string) => exporter.getFinishedSpans().filter((span) => span.name === name),
  };
};
const request = (traceparent?: string) => startRequestSpan({ method: "POST", route: "/webhooks/*", requestId: "req-1", traceparent });
const parentOf = (span: ReadableSpan | undefined) => span?.parentSpanContext?.spanId;

describe("tracing", () => {
  it("desligado: nada é gravado, nada vai no job e o código instrumentado funciona igual", async () => {
    const off = startTracing({ service: "teste" });
    expect(off.enabled).toBe(false);
    const span = request();
    expect(span.traceparent).toBeUndefined();
    expect(span.run(() => 42)).toBe(42);
    span.end(200);
    await expect(traceAttempt(undefined, {}, async () => "ok")).resolves.toBe("ok");
    await off.shutdown();
  });

  it("requisição → tentativas → nós formam um único trace, com retentativas lado a lado", async () => {
    const { named, spans } = start();
    const span = request();
    span.setAttributes({ "flowforge.run_id": "run-1" });
    span.end(202);

    const failed = traceAttempt(span.traceparent, { "flowforge.attempt": 1 }, async (attempt) => {
      attempt.nodeStarted({ id: "erp", type: "action.http" }, 1000);
      attempt.nodeFinished("erp", 1250, { message: "falhou com Bearer abcdef123456", code: "HTTP_ERROR" });
      attempt.nodeFinished("nunca-iniciou", 1250);
      throw new Error("falhou");
    });
    await expect(failed).rejects.toThrow("falhou");
    await traceAttempt(span.traceparent, { "flowforge.attempt": 2 }, async (attempt) => {
      attempt.nodeStarted({ id: "interrompido", type: "utility.wait" }, 2000);
    });

    const [server] = named("POST /webhooks/*");
    expect(server?.attributes).toMatchObject({ "http.route": "/webhooks/*", "http.response.status_code": 202, "flowforge.request_id": "req-1", "flowforge.run_id": "run-1" });
    expect(server?.resource.attributes["service.name"]).toBe("teste");
    const attempts = named("run.attempt");
    expect(attempts.map(parentOf)).toEqual([server?.spanContext().spanId, server?.spanContext().spanId]);
    expect(attempts.map((attempt) => attempt.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
    const [node] = named("node action.http");
    expect(parentOf(node)).toBe(attempts[0]?.spanContext().spanId);
    expect(node?.startTime).toEqual([1, 0]);
    expect(node?.endTime).toEqual([1, 250_000_000]);
    expect(node?.status).toEqual({ code: SpanStatusCode.ERROR, message: `falhou com Bearer ${REDACTED}` });
    expect(named("node utility.wait")).toHaveLength(1); // nó interrompido também é encerrado
    expect(new Set(spans().map((item) => item.spanContext().traceId)).size).toBe(1);
  });

  it("continua o trace de quem chamou e respeita a decisão de amostragem dele", () => {
    const { spans } = start(0);
    const traceId = "a".repeat(32);
    request(`00-${traceId}-${"b".repeat(16)}-01`).end(200);
    request(`00-${"c".repeat(32)}-${"b".repeat(16)}-00`).end(200);
    request().end(200);
    request("lixo").end(200);
    expect(spans().map((span) => span.spanContext().traceId)).toEqual([traceId]);
  });

  it("5xx marca erro; 4xx não", () => {
    const { spans } = start();
    request().end(503);
    request().end(404);
    expect(spans().map((span) => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
  });

  it("logs dentro do span ganham traceId, inclusive depois de um await", async () => {
    const { named } = start();
    const lines: string[] = [];
    const logger = createLogger({ service: "t", level: "info" }, { write: (line: string) => void lines.push(line) });
    logger.info("fora");
    await traceAttempt(undefined, {}, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      logger.info("dentro");
    });
    const [outside, inside] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(outside).not.toHaveProperty("traceId");
    expect(inside?.["traceId"]).toBe(named("run.attempt")[0]?.spanContext().traceId);
  });

  it("envia por OTLP/HTTP ao coletor configurado", async () => {
    const received: { url: string | undefined; body: string }[] = [];
    const collector = createServer((incoming, response) => {
      let body = "";
      incoming.on("data", (chunk: Buffer) => (body += chunk.toString()));
      incoming.on("end", () => {
        received.push({ url: incoming.url, body });
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const { port } = collector.address() as AddressInfo;
    const live = startTracing({ service: "teste", endpoint: `http://127.0.0.1:${port}/` });
    request().end(202);
    await live.shutdown();
    await new Promise((resolve) => collector.close(resolve));
    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe("/v1/traces");
    expect(received[0]?.body).toContain("POST /webhooks/*");
  });

  it("coletor fora do ar: o encerramento não rejeita nem trava, e o problema é avisado", async () => {
    const onWarning = vi.fn();
    const broken = startTracing({ service: "teste", endpoint: "http://127.0.0.1:9", onWarning });
    request().end(202);
    const startedAt = Date.now();
    await broken.shutdown();
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(onWarning).toHaveBeenCalled();
  });
});
