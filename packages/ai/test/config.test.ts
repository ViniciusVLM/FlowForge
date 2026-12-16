import { describe, expect, it } from "vitest";
import { AiConfigError, ClaudeLlmProvider, createAiRuntime, DEFAULT_CLAUDE_MODEL, loadAiConfig, type ClaudeMessagesClient } from "../src/index.js";

describe("loadAiConfig", () => {
  it("usa padrões seguros e trata variáveis vazias como ausentes", () => {
    const config = loadAiConfig({ ANTHROPIC_API_KEY: "  ", LLM_EFFORT: "" });
    expect(config).toEqual({ LLM_PROVIDER: "anthropic", LLM_MODEL: DEFAULT_CLAUDE_MODEL, LLM_MAX_TOKENS: 4096, LLM_TIMEOUT_MS: 600_000 });
  });

  it("lê e valida os valores informados", () => {
    expect(loadAiConfig({ ANTHROPIC_API_KEY: "sk", LLM_MODEL: "claude-sonnet-5-5", LLM_EFFORT: "high", LLM_MAX_TOKENS: "800" })).toMatchObject({
      ANTHROPIC_API_KEY: "sk",
      LLM_MODEL: "claude-sonnet-5-5",
      LLM_EFFORT: "high",
      LLM_MAX_TOKENS: 800,
    });
    expect(() => loadAiConfig({ LLM_PROVIDER: "openai" })).toThrow(AiConfigError);
    expect(() => loadAiConfig({ LLM_MAX_TOKENS: "0" })).toThrow(/LLM_MAX_TOKENS/);
  });
});

describe("createAiRuntime", () => {
  it("sem chave: provedor que falha com NOT_CONFIGURED explicando o que fazer", async () => {
    const runtime = createAiRuntime(loadAiConfig({}));
    expect(runtime.configured).toBe(false);
    await expect(runtime.provider.complete({ model: "m", messages: [], maxTokens: 1 })).rejects.toMatchObject({
      code: "NOT_CONFIGURED",
      message: expect.stringContaining("ANTHROPIC_API_KEY"),
    });
  });

  it("LLM_PROVIDER=none desliga a IA mesmo com chave", async () => {
    const runtime = createAiRuntime(loadAiConfig({ LLM_PROVIDER: "none", ANTHROPIC_API_KEY: "sk" }));
    expect(runtime.configured).toBe(false);
    await expect(runtime.provider.complete({ model: "m", messages: [], maxTokens: 1 })).rejects.toThrow(/LLM_PROVIDER=none/);
  });

  it("com chave (ou cliente injetado) usa a Claude", () => {
    expect(createAiRuntime(loadAiConfig({ ANTHROPIC_API_KEY: "sk", LLM_EFFORT: "low" })).provider).toBeInstanceOf(ClaudeLlmProvider);
    const client = { beta: { messages: { create: () => Promise.reject(new Error("não usado")) } } } as ClaudeMessagesClient;
    const runtime = createAiRuntime(loadAiConfig({}), { client });
    expect(runtime.configured).toBe(true);
    expect(runtime.provider.name).toBe("anthropic");
  });
});
