import { describe, expect, it } from "vitest";
import { parseWorkflow, type NodeOfType, type WorkflowInput } from "@flowforge/shared";
import {
  createDefaultExecutors,
  createLlmExecutor,
  createUnconfiguredLlmProvider,
  DEFAULT_LLM_MAX_TOKENS,
  executeWorkflow,
  LlmError,
  NodeExecutionError,
  validateWorkflow,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
} from "../src/index.js";

/** Provedor mínimo e determinístico (o core não depende de nenhum SDK). */
const stubProvider = (reply: Partial<LlmResponse> | LlmError | ((request: LlmRequest) => Partial<LlmResponse>)) => {
  const calls: LlmRequest[] = [];
  const provider: LlmProvider = {
    name: "stub",
    complete: async (request) => {
      calls.push(request);
      if (reply instanceof LlmError) throw reply;
      const partial = typeof reply === "function" ? reply(request) : reply;
      return {
        text: partial.text ?? "",
        model: partial.model ?? request.model,
        stopReason: partial.stopReason ?? "end_turn",
        usage: partial.usage ?? { inputTokens: 3, outputTokens: 2 },
        ...(partial.warnings === undefined ? {} : { warnings: partial.warnings }),
      };
    },
  };
  return { provider, calls };
};

const llmNode = (config: Partial<NodeOfType<"ai.llm">["config"]> = {}): NodeOfType<"ai.llm"> => ({
  id: "resumo",
  type: "ai.llm",
  label: "Resumo",
  position: { x: 0, y: 0 },
  config: { model: "claude-opus-5-5", prompt: "Resuma: {{start.texto}}", ...config },
});

const run = (executor: ReturnType<typeof createLlmExecutor>, node: NodeOfType<"ai.llm">, outputs: Record<string, unknown> = {}) =>
  executor({ node, outputs, triggerPayload: undefined, signal: new AbortController().signal });

const catchError = async (promise: Promise<unknown>): Promise<NodeExecutionError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof NodeExecutionError) return error;
    throw error;
  }
  throw new Error("esperava NodeExecutionError");
};

describe("executor ai.llm", () => {
  it("interpola prompt e instruções com as saídas anteriores e devolve texto, modelo e uso", async () => {
    const { provider, calls } = stubProvider({ text: "Pedido urgente.", model: "claude-opus-5-5", usage: { inputTokens: 40, outputTokens: 4 } });
    const output = await run(createLlmExecutor({ provider }), llmNode({ systemPrompt: "Cliente {{start.cliente}}" }), {
      start: { texto: "Preciso disso hoje", cliente: "ACME" },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      model: "claude-opus-5-5",
      system: "Cliente ACME",
      messages: [{ role: "user", content: "Resuma: Preciso disso hoje" }],
      maxTokens: DEFAULT_LLM_MAX_TOKENS,
    });
    expect(calls[0]?.jsonSchema).toBeUndefined();
    expect(output).toEqual({
      text: "Pedido urgente.",
      model: "claude-opus-5-5",
      provider: "stub",
      stopReason: "end_turn",
      usage: { inputTokens: 40, outputTokens: 4 },
    });
  });

  it("serializa como JSON uma referência que resolve para objeto", async () => {
    const { provider, calls } = stubProvider({ text: "ok" });
    await run(createLlmExecutor({ provider }), llmNode({ prompt: "{{start.pedido}}" }), { start: { pedido: { id: 7, itens: ["a"] } } });
    expect(calls[0]?.messages[0]?.content).toBe('{"id":7,"itens":["a"]}');
  });

  it("usa maxTokens do nó, depois o padrão configurado, e repassa temperature e o sinal", async () => {
    const { provider, calls } = stubProvider({ text: "ok" });
    const executor = createLlmExecutor({ provider, defaultMaxTokens: 900 });
    await run(executor, llmNode(), { start: { texto: "x" } });
    await run(executor, llmNode({ maxTokens: 50, temperature: 0.2 }), { start: { texto: "x" } });
    expect(calls[0]?.maxTokens).toBe(900);
    expect(calls[1]).toMatchObject({ maxTokens: 50, temperature: 0.2 });
    expect(calls[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("com outputSchema, pede saída estruturada e devolve o JSON em data", async () => {
    const schema = { type: "object", properties: { prioridade: { type: "string" } }, required: ["prioridade"] };
    const { provider, calls } = stubProvider({ text: '{"prioridade":"alta"}', warnings: ["aviso"] });
    const output = await run(createLlmExecutor({ provider }), llmNode({ outputSchema: schema }), { start: { texto: "x" } });
    expect(calls[0]?.jsonSchema).toEqual(schema);
    expect(output).toMatchObject({ data: { prioridade: "alta" }, text: '{"prioridade":"alta"}', warnings: ["aviso"] });
  });

  it("falha com INVALID_OUTPUT (sem retry) quando o JSON estruturado é inválido", async () => {
    const { provider } = stubProvider({ text: "não é json" });
    const error = await catchError(run(createLlmExecutor({ provider }), llmNode({ outputSchema: { type: "object" } }), { start: { texto: "x" } }));
    expect(error.code).toBe("INVALID_OUTPUT");
    expect(error.retryable).toBe(false);
  });

  it("recusa do modelo e resposta truncada são falhas definitivas", async () => {
    const refused = await catchError(run(createLlmExecutor(stubProvider({ stopReason: "refusal" })), llmNode(), { start: { texto: "x" } }));
    expect(refused).toMatchObject({ code: "LLM_ERROR", retryable: false });
    expect(refused.message).toContain("[REFUSAL]");

    const truncated = await catchError(run(createLlmExecutor(stubProvider({ stopReason: "max_tokens" })), llmNode(), { start: { texto: "x" } }));
    expect(truncated).toMatchObject({ code: "LLM_ERROR", retryable: false });
    expect(truncated.message).toContain("maxTokens");
  });

  it.each([
    ["RATE_LIMITED", true],
    ["OVERLOADED", true],
    ["SERVER_ERROR", true],
    ["NETWORK", true],
    ["TIMEOUT", true],
    ["AUTHENTICATION", false],
    ["BAD_REQUEST", false],
    ["NOT_CONFIGURED", false],
  ] as const)("erro %s do provedor vira LLM_ERROR com retryable=%s", async (code, retryable) => {
    const { provider } = stubProvider(new LlmError(code, "falhou", { status: 429 }));
    const error = await catchError(run(createLlmExecutor({ provider }), llmNode(), { start: { texto: "x" } }));
    expect(error).toMatchObject({ code: "LLM_ERROR", retryable });
    expect(error.options.details).toMatchObject({ llmCode: code, status: 429 });
    expect(error.cause).toBeInstanceOf(LlmError);
  });

  it("cancelamento vira CANCELLED", async () => {
    const { provider } = stubProvider(new LlmError("CANCELLED", "cancelado"));
    expect((await catchError(run(createLlmExecutor({ provider }), llmNode(), { start: { texto: "x" } }))).code).toBe("CANCELLED");

    const controller = new AbortController();
    controller.abort();
    const throwing: LlmProvider = { name: "x", complete: () => Promise.reject(new Error("abortado")) };
    const error = await catchError(
      createLlmExecutor({ provider: throwing })({ node: llmNode(), outputs: { start: { texto: "x" } }, triggerPayload: undefined, signal: controller.signal }),
    );
    expect(error.code).toBe("CANCELLED");
  });

  it("propaga erros inesperados sem mascarar", async () => {
    const broken: LlmProvider = { name: "x", complete: () => Promise.reject(new TypeError("bug")) };
    await expect(run(createLlmExecutor({ provider: broken }), llmNode(), { start: { texto: "x" } })).rejects.toThrow(TypeError);
  });

  it("provedor não configurado falha com mensagem explícita", async () => {
    const error = await catchError(
      run(createLlmExecutor({ provider: createUnconfiguredLlmProvider("Defina ANTHROPIC_API_KEY") }), llmNode(), { start: { texto: "x" } }),
    );
    expect(error).toMatchObject({ code: "LLM_ERROR", retryable: false });
    expect(error.message).toContain("ANTHROPIC_API_KEY");
  });
});

describe("ai.llm no runner", () => {
  const doc: WorkflowInput = {
    id: "triagem",
    name: "Triagem",
    version: 1,
    nodes: [
      { id: "start", type: "trigger.manual", label: "Início", position: { x: 0, y: 0 } },
      {
        id: "classificar",
        type: "ai.llm",
        label: "Classificar",
        position: { x: 1, y: 0 },
        config: { model: "claude-opus-5-5", prompt: "Classifique: {{start.texto}}", outputSchema: { type: "object" } },
      },
      { id: "urgente", type: "logic.condition", label: "Urgente?", position: { x: 2, y: 0 }, config: { expression: "{{classificar.data.urgente}} == true" } },
      { id: "alerta", type: "transform.json", label: "Alerta", position: { x: 3, y: 0 }, config: { mapping: { msg: "{{classificar.data.motivo}}" } } },
    ],
    edges: [
      { id: "e1", source: "start", target: "classificar" },
      { id: "e2", source: "classificar", target: "urgente" },
      { id: "e3", source: "urgente", target: "alerta", sourceHandle: "true" },
    ],
  };

  const planOf = () => {
    const parsed = parseWorkflow(doc);
    if (!parsed.ok) throw new Error("schema");
    const plan = validateWorkflow(parsed.value);
    if (!plan.ok) throw new Error("grafo");
    return plan.value;
  };

  it("a saída estruturada do LLM alimenta condição e transformação", async () => {
    const { provider } = stubProvider({ text: '{"urgente":true,"motivo":"servidor fora do ar"}' });
    const result = await executeWorkflow(planOf(), {
      executors: createDefaultExecutors({ llm: { provider } }),
      triggerPayload: { texto: "O servidor caiu" },
    });
    expect(result.status).toBe("succeeded");
    expect(result.nodes["alerta"]?.output).toEqual({ msg: "servidor fora do ar" });
  });

  it("sem provedor, ai.llm continua sem executor (UNSUPPORTED_NODE_TYPE)", async () => {
    const result = await executeWorkflow(planOf(), { executors: createDefaultExecutors(), triggerPayload: { texto: "x" } });
    expect(result.nodes["classificar"]?.error).toMatchObject({ code: "UNSUPPORTED_NODE_TYPE" });
  });

  it("falha transitória do provedor é marcada como retryable no estado do nó", async () => {
    const { provider } = stubProvider(new LlmError("OVERLOADED", "sobrecarregado"));
    const result = await executeWorkflow(planOf(), { executors: createDefaultExecutors({ llm: { provider } }), triggerPayload: { texto: "x" } });
    expect(result.status).toBe("failed");
    expect(result.nodes["classificar"]?.error).toMatchObject({ code: "LLM_ERROR", retryable: true });
  });
});
