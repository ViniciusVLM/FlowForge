import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { LlmError } from "@flowforge/core";
import { ClaudeLlmProvider, DEFAULT_CLAUDE_MODEL, toLlmError, type ClaudeMessagesClient } from "../src/index.js";

type Params = Parameters<ClaudeMessagesClient["beta"]["messages"]["create"]>[0];
type Message = Awaited<ReturnType<ClaudeMessagesClient["beta"]["messages"]["create"]>>;

/** Cliente fake: registra os parâmetros e devolve uma mensagem montada no teste. Nenhuma chamada de rede. */
const fakeClient = (reply: Partial<Message> | Error = {}) => {
  const calls: { params: Params; signal: AbortSignal | undefined }[] = [];
  const client: ClaudeMessagesClient = {
    beta: {
      messages: {
        create: async (params, options) => {
          calls.push({ params, signal: options?.signal });
          if (reply instanceof Error) throw reply;
          return {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: params.model,
            content: [{ type: "text", text: "olá", citations: null }],
            stop_reason: "end_turn",
            usage: { input_tokens: 12, output_tokens: 3 },
            ...reply,
          } as Message;
        },
      },
    },
  };
  return { client, calls };
};

describe("ClaudeLlmProvider", () => {
  it("monta a requisição com modelo, system, mensagens e fallback de recusa padrão", async () => {
    const { client, calls } = fakeClient();
    const provider = new ClaudeLlmProvider({ client });
    const signal = new AbortController().signal;
    const response = await provider.complete({
      model: DEFAULT_CLAUDE_MODEL,
      system: "Seja breve",
      messages: [{ role: "user", content: "Oi" }],
      maxTokens: 256,
      signal,
    });

    expect(provider.name).toBe("anthropic");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBe(signal);
    expect(calls[0]?.params).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 256,
      system: "Seja breve",
      messages: [{ role: "user", content: "Oi" }],
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    expect(response).toEqual({ text: "olá", model: "claude-opus-5-5", stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 3 } });
  });

  it("nunca envia temperature (removida da API) e avisa que foi ignorada", async () => {
    const { client, calls } = fakeClient();
    const response = await new ClaudeLlmProvider({ client }).complete({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      maxTokens: 10,
      temperature: 0.3,
    });
    expect(calls[0]?.params).not.toHaveProperty("temperature");
    expect(response.warnings?.[0]).toContain("temperature ignorada");
  });

  it("jsonSchema vira saída estruturada e effort vai em output_config", async () => {
    const { client, calls } = fakeClient();
    const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
    await new ClaudeLlmProvider({ client, effort: "high", refusalFallback: false }).complete({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      maxTokens: 10,
      jsonSchema: schema,
    });
    const params = calls[0]?.params;
    expect(params?.output_config).toEqual({ effort: "high", format: { type: "json_schema", schema } });
    expect(params).not.toHaveProperty("betas");
    expect(params).not.toHaveProperty("fallbacks");
  });

  it("junta só os blocos de texto, ignorando pensamento e blocos de fallback", async () => {
    const { client } = fakeClient({
      model: "claude-opus-4-8",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: '{"a":', citations: null },
        { type: "text", text: "1}\n", citations: null },
      ] as Message["content"],
      stop_reason: "refusal",
    });
    const response = await new ClaudeLlmProvider({ client }).complete({ model: "m", messages: [{ role: "user", content: "x" }], maxTokens: 10 });
    expect(response).toMatchObject({ text: '{"a":1}', model: "claude-opus-4-8", stopReason: "refusal" });
  });

  it.each([
    ["max_tokens", "max_tokens"],
    ["stop_sequence", "stop_sequence"],
    ["tool_use", "other"],
    [null, "other"],
  ] as const)("stop_reason %s vira %s", async (stop, expected) => {
    const { client } = fakeClient({ stop_reason: stop });
    const response = await new ClaudeLlmProvider({ client }).complete({ model: "m", messages: [{ role: "user", content: "x" }], maxTokens: 10 });
    expect(response.stopReason).toBe(expected);
  });

  it("converte erros do SDK em LlmError", async () => {
    const { client } = fakeClient(new Anthropic.RateLimitError(429, undefined, "slow down", new Headers()));
    const promise = new ClaudeLlmProvider({ client }).complete({ model: "m", messages: [{ role: "user", content: "x" }], maxTokens: 10 });
    await expect(promise).rejects.toMatchObject({ name: "LlmError", code: "RATE_LIMITED", retryable: true });
  });

  it("constrói o cliente real do SDK quando nenhum é injetado (sem chamar a rede)", () => {
    expect(new ClaudeLlmProvider({ apiKey: "sk-test", timeoutMs: 1000, maxRetries: 0 }).name).toBe("anthropic");
  });
});

describe("toLlmError", () => {
  const headers = new Headers();
  it.each([
    [new Anthropic.AuthenticationError(401, undefined, "bad key", headers), "AUTHENTICATION", false],
    [new Anthropic.PermissionDeniedError(403, undefined, "no", headers), "PERMISSION_DENIED", false],
    [new Anthropic.NotFoundError(404, undefined, "model", headers), "NOT_FOUND", false],
    [new Anthropic.BadRequestError(400, undefined, "bad", headers), "BAD_REQUEST", false],
    [new Anthropic.RateLimitError(429, undefined, "rate", headers), "RATE_LIMITED", true],
    [new Anthropic.OverloadedError(529, undefined, "overloaded", headers), "OVERLOADED", true],
    [new Anthropic.InternalServerError(500, undefined, "boom", headers), "SERVER_ERROR", true],
    [new Anthropic.APIConnectionTimeoutError(), "TIMEOUT", true],
    [new Anthropic.APIConnectionError({ message: "ECONNRESET" }), "NETWORK", true],
    [new Anthropic.APIUserAbortError(), "CANCELLED", false],
    [new Error("???"), "NETWORK", true],
  ] as const)("%s → %s", (error, code, retryable) => {
    const mapped = toLlmError(error);
    expect(mapped).toBeInstanceOf(LlmError);
    expect(mapped.code).toBe(code);
    expect(mapped.retryable).toBe(retryable);
    expect(mapped.cause).toBe(error);
  });

  it("mantém LlmError e trata sinal abortado como cancelamento", () => {
    const original = new LlmError("REFUSAL", "não");
    expect(toLlmError(original)).toBe(original);
    const controller = new AbortController();
    controller.abort();
    expect(toLlmError(new Error("x"), controller.signal).code).toBe("CANCELLED");
    expect(toLlmError("texto").message).toContain("texto");
  });
});
