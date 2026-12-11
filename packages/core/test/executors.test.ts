import type { NodeOfType } from "@flowforge/shared";
import { NodeSchema } from "@flowforge/shared";
import { describe, expect, it, vi } from "vitest";
import { createHttpExecutor, NodeExecutionError, waitExecutor } from "../src/index.js";

const httpNode = (config: Record<string, unknown>) =>
  NodeSchema.parse({ id: "call", type: "action.http", label: "call", position: { x: 0, y: 0 }, config }) as NodeOfType<"action.http">;

const ctx = (node: NodeOfType<"action.http">, outputs: Record<string, unknown> = {}, signal = new AbortController().signal) => ({
  node,
  outputs,
  triggerPayload: undefined,
  signal,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("createHttpExecutor", () => {
  it("interpola url, query, headers e body, e devolve { status, headers, data }", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => jsonResponse(201, { id: 7 }));
    const node = httpNode({
      method: "POST",
      url: "https://api.exemplo.com/users/{{start.userId}}",
      query: { lang: "{{start.lang}}" },
      headers: { authorization: "Bearer {{start.token}}" },
      body: { price: "{{start.price}}", note: "preço {{start.price}}" },
    });
    const output = await createHttpExecutor({ fetch })(
      ctx(node, { start: { userId: 42, lang: "pt", token: "abc", price: 9.5 } }),
    );

    expect(output).toMatchObject({ status: 201, data: { id: 7 } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.exemplo.com/users/42?lang=pt");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer abc");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({ price: 9.5, note: "preço 9.5" });
  });

  it("envia body string como está e ignora body em GET", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("ok", { status: 200 }));
    await createHttpExecutor({ fetch })(ctx(httpNode({ method: "PUT", url: "https://x.dev", body: "raw" })));
    expect(fetch.mock.calls[0]![1]?.body).toBe("raw");
    const output = await createHttpExecutor({ fetch })(ctx(httpNode({ url: "https://x.dev", body: { a: 1 } })));
    expect(fetch.mock.calls[1]![1]?.body).toBeUndefined();
    expect(output).toMatchObject({ data: "ok" });
  });

  it.each([
    [503, true],
    [429, true],
    [404, false],
  ])("HTTP %i vira NodeExecutionError (retryable=%s)", async (status, retryable) => {
    const fetch = vi.fn(async () => jsonResponse(status, { error: "x" }));
    const error = await createHttpExecutor({ fetch })(ctx(httpNode({ url: "https://x.dev/a" }))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NodeExecutionError);
    expect(error).toMatchObject({ code: "HTTP_ERROR", retryable, options: { details: { status, data: { error: "x" } } } });
  });

  it("falha de rede é retryable e mostra a causa", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND x.dev"), { code: "ENOTFOUND" }) });
    });
    const error = await createHttpExecutor({ fetch })(ctx(httpNode({ url: "https://x.dev" }))).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "HTTP_ERROR", retryable: true });
    expect((error as Error).message).toContain("ENOTFOUND");
  });

  it("timeout gera mensagem específica", async () => {
    const fetch = vi.fn(async () => {
      throw new DOMException("timeout", "TimeoutError");
    });
    await expect(createHttpExecutor({ fetch })(ctx(httpNode({ url: "https://x.dev", timeoutMs: 50 })))).rejects.toThrow(
      /Timeout de 50ms/,
    );
  });

  it("cancelamento externo vira CANCELLED", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    await expect(
      createHttpExecutor({ fetch })(ctx(httpNode({ url: "https://x.dev" }), {}, controller.signal)),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("JSON inválido na resposta vira INVALID_OUTPUT", async () => {
    const fetch = vi.fn(async () => new Response("{oops", { headers: { "content-type": "application/json" } }));
    await expect(createHttpExecutor({ fetch })(ctx(httpNode({ url: "https://x.dev" })))).rejects.toMatchObject({
      code: "INVALID_OUTPUT",
    });
  });
});

describe("waitExecutor", () => {
  const waitNode = (durationMs: number) =>
    NodeSchema.parse({ id: "w", type: "utility.wait", label: "w", position: { x: 0, y: 0 }, config: { durationMs } }) as NodeOfType<"utility.wait">;

  it("espera e devolve o tempo aguardado", async () => {
    vi.useFakeTimers();
    const promise = waitExecutor({ node: waitNode(500), outputs: {}, triggerPayload: undefined, signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(500);
    await expect(promise).resolves.toEqual({ waitedMs: 500 });
    vi.useRealTimers();
  });

  it("é cancelável antes e durante a espera", async () => {
    const before = new AbortController();
    before.abort();
    await expect(
      waitExecutor({ node: waitNode(10_000), outputs: {}, triggerPayload: undefined, signal: before.signal }),
    ).rejects.toMatchObject({ code: "CANCELLED" });

    const during = new AbortController();
    const promise = waitExecutor({ node: waitNode(10_000), outputs: {}, triggerPayload: undefined, signal: during.signal });
    during.abort();
    await expect(promise).rejects.toMatchObject({ code: "CANCELLED" });
  });
});
