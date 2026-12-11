import { describe, expect, it } from "vitest";
import { EdgeSchema, NodeSchema, parseWorkflow, WorkflowSchema } from "../src/index.js";

const validWorkflow = {
  id: "wf_price_alert",
  name: "Alerta de preço",
  version: 1,
  nodes: [
    { id: "start", type: "trigger.manual", label: "Início", position: { x: 0, y: 0 } },
    {
      id: "fetch",
      type: "action.http",
      label: "Buscar preço",
      position: { x: 200, y: 0 },
      config: { url: "https://api.exemplo.com/preco" },
    },
    {
      id: "check",
      type: "logic.condition",
      label: "Caro?",
      position: { x: 400, y: 0 },
      config: { expression: "{{fetch.data.price}} > 100" },
    },
  ],
  edges: [
    { id: "e1", source: "start", target: "fetch" },
    { id: "e2", source: "fetch", target: "check" },
  ],
};

describe("WorkflowSchema", () => {
  it("aceita um workflow válido e aplica defaults", () => {
    const parsed = WorkflowSchema.parse(validWorkflow);
    const fetch = parsed.nodes[1];
    expect(fetch?.type).toBe("action.http");
    if (fetch?.type !== "action.http") return;
    expect(fetch.config).toEqual({
      url: "https://api.exemplo.com/preco",
      method: "GET",
      headers: {},
      query: {},
      timeoutMs: 30_000,
    });
    expect(parsed.nodes[0]?.config).toEqual({});
  });

  it("edges é opcional (default [])", () => {
    const { edges: _edges, ...withoutEdges } = validWorkflow;
    expect(WorkflowSchema.parse(withoutEdges).edges).toEqual([]);
  });

  it("exige ao menos um nó e versão inteira positiva", () => {
    const result = parseWorkflow({ ...validWorkflow, version: 0, nodes: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.map((issue) => issue.path)).toEqual(["version", "nodes"]);
  });

  it("parseWorkflow retorna Result com caminho do erro", () => {
    const result = parseWorkflow({
      ...validWorkflow,
      nodes: [{ ...validWorkflow.nodes[1], config: { method: "GET" } }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error[0]?.path).toBe("nodes.0.config.url");
  });

  it("parseWorkflow retorna ok com o documento válido", () => {
    const result = parseWorkflow(validWorkflow);
    expect(result.ok).toBe(true);
  });
});

describe("NodeSchema", () => {
  const base = { id: "n1", label: "Nó", position: { x: 1, y: 2 } };

  it("rejeita tipo de nó desconhecido", () => {
    expect(NodeSchema.safeParse({ ...base, type: "action.ftp", config: {} }).success).toBe(false);
  });

  it("rejeita chaves desconhecidas no config (strict)", () => {
    expect(NodeSchema.safeParse({ ...base, type: "logic.condition", config: { expression: "x", typo: 1 } }).success).toBe(
      false,
    );
  });

  it("valida ids seguros para interpolação", () => {
    expect(NodeSchema.safeParse({ ...base, id: "1abc", type: "trigger.manual" }).success).toBe(false);
    expect(NodeSchema.safeParse({ ...base, id: "a.b", type: "trigger.manual" }).success).toBe(false);
    expect(NodeSchema.safeParse({ ...base, id: "step_1-ok", type: "trigger.manual" }).success).toBe(true);
  });

  it("valida configs específicas de cada tipo", () => {
    const cases: Array<[string, unknown, boolean]> = [
      ["trigger.webhook", { path: "/hooks/pedido" }, true],
      ["trigger.webhook", { path: "sem-barra" }, false],
      ["trigger.cron", { expression: "*/5 * * * *", timezone: "America/Sao_Paulo" }, true],
      ["trigger.cron", { expression: "* * *" }, false],
      ["transform.json", { mapping: { total: "{{a.b}}" } }, true],
      ["ai.llm", { model: "claude-sonnet-5-5", prompt: "Resuma {{fetch.data}}", temperature: 0.2 }, true],
      ["ai.llm", { model: "claude-sonnet-5-5", prompt: "x", temperature: 3 }, false],
      ["action.http", { url: "https://x", timeoutMs: 0 }, false],
    ];
    for (const [type, config, expected] of cases) {
      expect(NodeSchema.safeParse({ ...base, type, config }).success, `${type} ${JSON.stringify(config)}`).toBe(expected);
    }
  });

  it("rejeita posição não finita", () => {
    expect(NodeSchema.safeParse({ ...base, type: "trigger.manual", position: { x: Infinity, y: 0 } }).success).toBe(false);
  });
});

describe("EdgeSchema", () => {
  it("aceita sourceHandle opcional", () => {
    expect(EdgeSchema.parse({ id: "e", source: "a", target: "b" })).toEqual({ id: "e", source: "a", target: "b" });
    expect(EdgeSchema.parse({ id: "e", source: "a", target: "b", sourceHandle: "true" }).sourceHandle).toBe("true");
  });

  it("rejeita sourceHandle vazio", () => {
    expect(EdgeSchema.safeParse({ id: "e", source: "a", target: "b", sourceHandle: "" }).success).toBe(false);
  });
});
