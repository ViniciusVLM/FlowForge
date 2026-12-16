import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { FakeLlmProvider, type FakeReply } from "@flowforge/ai";
import { LlmError } from "@flowforge/core";
import { MemoryCronScheduler, MemoryDeadLetterQueue, MemoryRunQueue, MemoryRunStore, MemoryWorkflowStore } from "@flowforge/queue";
import type { WorkflowInput } from "@flowforge/shared";
import { buildApp, type AiDeps } from "../src/app.js";

const generated: WorkflowInput = {
  id: "boas_vindas",
  name: "Boas-vindas",
  version: 1,
  nodes: [
    { id: "cadastro", type: "trigger.webhook", label: "Novo cadastro", position: { x: 0, y: 0 }, config: { path: "/cadastros", method: "POST" } },
    {
      id: "mensagem",
      type: "ai.llm",
      label: "Escrever mensagem",
      position: { x: 0, y: 0 },
      config: { model: "claude-opus-5-5", prompt: "Escreva boas-vindas para {{cadastro.body.nome}}" },
    },
  ],
  edges: [{ id: "e1", source: "cadastro", target: "mensagem" }],
};

describe("API: Prompt-to-Workflow", () => {
  let app: FastifyInstance;
  let workflows: MemoryWorkflowStore;

  const build = (ai?: AiDeps) => {
    workflows = new MemoryWorkflowStore();
    app = buildApp({
      workflows,
      runs: new MemoryRunStore(),
      queue: new MemoryRunQueue(),
      deadLetters: new MemoryDeadLetterQueue(),
      scheduler: new MemoryCronScheduler(),
      maxAttempts: 3,
      ...(ai === undefined ? {} : { ai }),
    });
    return app;
  };

  const withProvider = (replies: FakeReply[], extra: Partial<AiDeps> = {}) => {
    const provider = new FakeLlmProvider(replies);
    build({ provider, configured: true, model: "claude-opus-5-5", ...extra });
    return provider;
  };

  const generate = (payload: unknown) => app.inject({ method: "POST", url: "/ai/workflows/generate", payload: payload as object });

  afterEach(() => app.close());

  it("/ai/status informa se a IA está ativa", async () => {
    build();
    expect((await app.inject("/ai/status")).json()).toEqual({ enabled: false, provider: null, model: null });
    await app.close();
    withProvider(["{}"]);
    expect((await app.inject("/ai/status")).json()).toEqual({ enabled: true, provider: "fake", model: "claude-opus-5-5" });
  });

  it("gera um workflow validado sem salvá-lo", async () => {
    const provider = withProvider([JSON.stringify(generated)]);
    const res = await generate({ prompt: "Quando alguém se cadastrar, escreva uma mensagem de boas-vindas" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.workflow).toMatchObject({ id: "boas_vindas", version: 1 });
    expect(body.plan).toEqual({ layers: [["cadastro"], ["mensagem"]], triggers: ["cadastro"] });
    expect(body.attempts).toBe(1);
    expect(provider.calls[0]?.model).toBe("claude-opus-5-5");
    expect(await workflows.get("boas_vindas")).toBeUndefined();
  });

  it("aceita outro modelo e evita colisão de id com workflows existentes", async () => {
    const provider = withProvider([JSON.stringify(generated)]);
    const saved = await app.inject({ method: "POST", url: "/workflows", payload: generated as object });
    expect(saved.statusCode).toBe(201);

    const res = await generate({ prompt: "boas-vindas", model: "claude-sonnet-5-5" });
    expect(res.json().workflow.id).toBe("boas_vindas_2");
    expect(provider.calls[0]?.model).toBe("claude-sonnet-5-5");
  });

  it("valida o corpo", async () => {
    withProvider(["{}"]);
    const res = await generate({ prompt: "x" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("INVALID_BODY");
  });

  it("503 quando a IA não está configurada", async () => {
    build({ provider: new FakeLlmProvider(["{}"]), configured: false, model: "m" });
    const res = await generate({ prompt: "um fluxo qualquer" });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("AI_NOT_CONFIGURED");

    await app.close();
    build();
    expect((await generate({ prompt: "um fluxo qualquer" })).statusCode).toBe(503);
  });

  it("422 com os problemas quando o modelo não chega a um grafo válido", async () => {
    withProvider(["{}"], { maxAttempts: 2 });
    const res = await generate({ prompt: "um fluxo qualquer" });
    expect(res.statusCode).toBe(422);
    const error = res.json().error;
    expect(error.code).toBe("GENERATION_FAILED");
    expect(error.details.attempts).toBe(2);
    expect(error.details.last.kind).toBe("INVALID_SCHEMA");
  });

  it.each([
    ["RATE_LIMITED", 429, "AI_PROVIDER_ERROR"],
    ["AUTHENTICATION", 502, "AI_PROVIDER_ERROR"],
    ["OVERLOADED", 503, "AI_PROVIDER_ERROR"],
    ["TIMEOUT", 504, "AI_PROVIDER_ERROR"],
    ["REFUSAL", 422, "AI_PROVIDER_ERROR"],
    ["NOT_CONFIGURED", 503, "AI_NOT_CONFIGURED"],
  ] as const)("falha %s do provedor vira HTTP %i", async (llmCode, status, code) => {
    withProvider([new LlmError(llmCode, "falhou")]);
    const res = await generate({ prompt: "um fluxo qualquer" });
    expect(res.statusCode).toBe(status);
    expect(res.json().error).toMatchObject({ code, message: "falhou", details: { llmCode } });
  });

  it("erros inesperados continuam virando 500", async () => {
    withProvider([() => { throw new TypeError("bug"); }]);
    const res = await generate({ prompt: "um fluxo qualquer" });
    expect(res.statusCode).toBe(500);
  });
});
