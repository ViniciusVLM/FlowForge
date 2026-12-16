import { describe, expect, it } from "vitest";
import { LlmError, validateWorkflow } from "@flowforge/core";
import { parseWorkflow, type WorkflowInput } from "@flowforge/shared";
import {
  DEFAULT_CLAUDE_MODEL,
  extractJson,
  FakeLlmProvider,
  generateWorkflow,
  layoutWorkflow,
  SYSTEM_PROMPT,
} from "../src/index.js";

const valid: WorkflowInput = {
  id: "triagem_suporte",
  name: "Triagem de suporte",
  version: 1,
  nodes: [
    { id: "chamado", type: "trigger.webhook", label: "Chamado recebido", position: { x: 0, y: 0 }, config: { path: "/chamados", method: "POST" } },
    {
      id: "classificar",
      type: "ai.llm",
      label: "Classificar urgência",
      position: { x: 0, y: 0 },
      config: {
        model: "claude-opus-5-5",
        prompt: "Classifique: {{chamado.body.texto}}",
        outputSchema: { type: "object", properties: { urgente: { type: "boolean" } }, required: ["urgente"] },
      },
    },
    { id: "urgente", type: "logic.condition", label: "Urgente?", position: { x: 0, y: 0 }, config: { expression: "{{classificar.data.urgente}} == true" } },
    { id: "avisar", type: "action.http", label: "Avisar plantão", position: { x: 0, y: 0 }, config: { method: "POST", url: "https://example.com/plantao" } },
    { id: "fila", type: "transform.json", label: "Fila normal", position: { x: 0, y: 0 }, config: { mapping: { fila: "normal" } } },
  ],
  edges: [
    { id: "e1", source: "chamado", target: "classificar" },
    { id: "e2", source: "classificar", target: "urgente" },
    { id: "e3", source: "urgente", target: "avisar", sourceHandle: "true" },
    { id: "e4", source: "urgente", target: "fila", sourceHandle: "false" },
  ],
};

const json = (value: unknown): string => JSON.stringify(value);

describe("extractJson", () => {
  it("aceita JSON puro, com cercas de código ou com texto ao redor", () => {
    expect(extractJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJson('```json\n{"a":2}\n```')).toEqual({ ok: true, value: { a: 2 } });
    expect(extractJson('Aqui está:\n{"a":{"b":3}}\nPronto.')).toEqual({ ok: true, value: { a: { b: 3 } } });
  });

  it("explica por que não conseguiu extrair", () => {
    expect(extractJson("sem objeto")).toEqual({ ok: false, error: "A resposta não contém um objeto JSON" });
    const malformed = extractJson('{"a": }');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error).toMatch(/^JSON malformado/);
  });
});

describe("generateWorkflow", () => {
  it("devolve um workflow que passa por Zod e pelo core, com layout por camadas", async () => {
    const provider = new FakeLlmProvider([{ text: json(valid), usage: { inputTokens: 900, outputTokens: 300 } }]);
    const result = await generateWorkflow(provider, "  Quando chegar um chamado, classifique com IA e avise o plantão se for urgente  ");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const generated = result.value;
    expect(generated.attempts).toBe(1);
    expect(generated.corrections).toEqual([]);
    expect(generated.model).toBe(DEFAULT_CLAUDE_MODEL);
    expect(generated.usage).toEqual({ inputTokens: 900, outputTokens: 300 });
    expect(generated.plan).toEqual({ layers: [["chamado"], ["classificar"], ["urgente"], ["avisar", "fila"]], triggers: ["chamado"] });

    // O resultado é aceito pelas mesmas barreiras da API.
    const reparsed = parseWorkflow(generated.workflow);
    expect(reparsed.ok && validateWorkflow(reparsed.value).ok).toBe(true);

    const positions = Object.fromEntries(generated.workflow.nodes.map((node) => [node.id, node.position]));
    expect(positions["chamado"]).toEqual({ x: 0, y: 70 });
    expect(positions["urgente"]).toEqual({ x: 560, y: 70 });
    expect(positions["avisar"]).toEqual({ x: 840, y: 0 });
    expect(positions["fila"]).toEqual({ x: 840, y: 140 });

    const call = provider.calls[0];
    expect(call?.system).toBe(SYSTEM_PROMPT);
    expect(call?.model).toBe(DEFAULT_CLAUDE_MODEL);
    expect(call?.maxTokens).toBe(16_000);
    expect(call?.messages).toEqual([
      { role: "user", content: "Pedido do usuário:\n<pedido>\nQuando chegar um chamado, classifique com IA e avise o plantão se for urgente\n</pedido>" },
    ]);
  });

  it("força version 1 e aceita a resposta dentro de cercas de código", async () => {
    const provider = new FakeLlmProvider(["```json\n" + json({ ...valid, version: 7 }) + "\n```"]);
    const result = await generateWorkflow(provider, "x x x", { model: "claude-sonnet-5-5", maxTokens: 2000 });
    expect(result.ok && result.value.workflow.version).toBe(1);
    expect(provider.calls[0]).toMatchObject({ model: "claude-sonnet-5-5", maxTokens: 2000 });
  });

  it("devolve ao modelo os problemas do grafo (ciclo) e aceita a correção", async () => {
    const withCycle = { ...valid, edges: [...(valid.edges ?? []), { id: "volta", source: "urgente", target: "classificar", sourceHandle: "true" }] };
    const provider = new FakeLlmProvider([json(withCycle), json(valid)]);
    const result = await generateWorkflow(provider, "chamados");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.attempts).toBe(2);
    expect(result.value.corrections).toHaveLength(1);
    expect(result.value.corrections[0]?.kind).toBe("INVALID_WORKFLOW");
    expect(result.value.corrections[0]?.issues.map((issue) => issue.code)).toContain("CYCLE_DETECTED");

    const retry = provider.calls[1]?.messages ?? [];
    expect(retry).toHaveLength(3);
    expect(retry[1]).toEqual({ role: "assistant", content: json(withCycle) });
    expect(retry[2]?.role).toBe("user");
    expect(retry[2]?.content).toContain("viola as regras do grafo");
    expect(retry[2]?.content).toContain("[CYCLE_DETECTED]");
  });

  it("corrige erros de schema (com caminho) e de JSON malformado", async () => {
    const badSchema = { ...valid, nodes: valid.nodes.map((node) => (node.id === "avisar" ? { ...node, config: { method: "FETCH", url: "x" } } : node)) };
    const provider = new FakeLlmProvider(["isto não é json", json(badSchema), json(valid)]);
    const result = await generateWorkflow(provider, "chamados");
    expect(result.ok && result.value.attempts).toBe(3);
    expect(result.ok && result.value.corrections.map((c) => c.kind)).toEqual(["INVALID_JSON", "INVALID_SCHEMA"]);
    const schemaFeedback = provider.calls[2]?.messages.at(-1)?.content ?? "";
    expect(schemaFeedback).toContain("não segue o schema de workflow");
    expect(schemaFeedback).toContain("(nodes.3.config.method)");
  });

  it("falha com GENERATION_FAILED e o histórico depois de esgotar as tentativas", async () => {
    const provider = new FakeLlmProvider(["", json({ ...valid, edges: [] })]);
    const result = await generateWorkflow(provider, "chamados", { maxAttempts: 2 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ code: "GENERATION_FAILED", attempts: 2 });
    expect(result.error.message).toContain("2 tentativas");
    expect(result.error.history.map((attempt) => attempt.kind)).toEqual(["INVALID_JSON", "INVALID_WORKFLOW"]);
    expect(result.error.last.issues.map((issue) => issue.code)).toContain("UNREACHABLE_NODE");
    expect(provider.calls[1]?.messages[1]).toEqual({ role: "assistant", content: "(resposta vazia)" });
  });

  it("uma tentativa só: mensagem no singular", async () => {
    const result = await generateWorkflow(new FakeLlmProvider(["{}"]), "chamados", { maxAttempts: 0 });
    expect(!result.ok && result.error.message).toContain("1 tentativa (");
  });

  it("soma o uso de todas as tentativas e reúne avisos sem repetir", async () => {
    const provider = new FakeLlmProvider([
      { text: "{}", warnings: ["w"], usage: { inputTokens: 1, outputTokens: 2 } },
      { text: json(valid), warnings: ["w"], usage: { inputTokens: 10, outputTokens: 20 }, model: "claude-opus-4-8" },
    ]);
    const result = await generateWorkflow(provider, "chamados");
    expect(result.ok && result.value).toMatchObject({ usage: { inputTokens: 11, outputTokens: 22 }, warnings: ["w"], model: "claude-opus-4-8" });
  });

  it("recusa, truncamento, pedido vazio e erros do provedor são lançados como LlmError", async () => {
    await expect(generateWorkflow(new FakeLlmProvider([{ stopReason: "refusal" }]), "x")).rejects.toMatchObject({ code: "REFUSAL" });
    await expect(generateWorkflow(new FakeLlmProvider([{ stopReason: "max_tokens" }]), "x")).rejects.toMatchObject({ code: "TRUNCATED" });
    await expect(generateWorkflow(new FakeLlmProvider(["{}"]), "   ")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(generateWorkflow(new FakeLlmProvider([new LlmError("RATE_LIMITED", "429")]), "x")).rejects.toBeInstanceOf(LlmError);
  });

  it("repassa o sinal de cancelamento ao provedor", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(generateWorkflow(new FakeLlmProvider([json(valid)]), "x", { signal: controller.signal })).rejects.toMatchObject({ code: "CANCELLED" });
  });
});

describe("layoutWorkflow", () => {
  it("mantém a posição de nós fora do plano", () => {
    const parsed = parseWorkflow(valid);
    if (!parsed.ok) throw new Error("schema");
    const laid = layoutWorkflow(parsed.value, { layers: [["chamado"]] });
    expect(laid.nodes.find((node) => node.id === "chamado")?.position).toEqual({ x: 0, y: 0 });
    expect(laid.nodes.find((node) => node.id === "fila")?.position).toEqual({ x: 0, y: 0 });
  });
});

describe("FakeLlmProvider", () => {
  it("exige respostas, repete a última e aceita funções", async () => {
    expect(() => new FakeLlmProvider([])).toThrow();
    const provider = new FakeLlmProvider(["a", (request) => ({ text: request.model })]);
    const base = { messages: [{ role: "user" as const, content: "x" }], maxTokens: 1 };
    expect((await provider.complete({ ...base, model: "m1" })).text).toBe("a");
    expect((await provider.complete({ ...base, model: "m2" })).text).toBe("m2");
    expect((await provider.complete({ ...base, model: "m3" })).text).toBe("m3");
    expect(provider.calls).toHaveLength(3);
  });
});
