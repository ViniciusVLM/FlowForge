import { describe, expect, it } from "vitest";
import {
  assertValidWorkflow,
  validateWorkflow,
  WorkflowValidationError,
  type ValidationIssue,
} from "../src/index.js";
import { condition, edge, http, node, trigger, workflow } from "./fixtures.js";

const issuesOf = (wf: ReturnType<typeof workflow>): ValidationIssue[] => {
  const result = validateWorkflow(wf);
  if (result.ok) throw new Error("esperava workflow inválido");
  return result.error;
};

const codes = (issues: ValidationIssue[]) => issues.map((issue) => issue.code);

describe("validateWorkflow", () => {
  describe("fluxos válidos", () => {
    it("linear: gera plano com camadas, ordem e gatilhos", () => {
      const wf = workflow(
        [trigger("start"), http("fetch", "https://api.exemplo.com/preco"), node({ id: "map" })],
        [edge("start", "fetch"), edge("fetch", "map")],
      );
      const result = validateWorkflow(wf);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.layers).toEqual([["start"], ["fetch"], ["map"]]);
      expect(result.value.order).toEqual(["start", "fetch", "map"]);
      expect(result.value.triggerIds).toEqual(["start"]);
      expect(result.value.workflowId).toBe("wf_test");
      expect(result.value.version).toBe(1);
    });

    it("paralelo: ramos independentes na mesma camada", () => {
      const wf = workflow(
        [trigger("start"), http("a", "https://a"), http("b", "https://b"), node({ id: "merge" })],
        [edge("start", "a"), edge("start", "b"), edge("a", "merge"), edge("b", "merge")],
      );
      expect(assertValidWorkflow(wf).layers).toEqual([["start"], ["a", "b"], ["merge"]]);
    });

    it("condicional: IF/ELSE com handles true/false e convergência", () => {
      const wf = workflow(
        [
          trigger("start"),
          http("fetch", "https://api/preco"),
          condition("is_expensive", "{{fetch.data.price}} > 100"),
          node({ id: "alert" }),
          node({ id: "log" }),
          node({ id: "done" }),
        ],
        [
          edge("start", "fetch"),
          edge("fetch", "is_expensive"),
          edge("is_expensive", "alert", "true"),
          edge("is_expensive", "log", "false"),
          edge("alert", "done"),
          edge("log", "done"),
        ],
      );
      expect(assertValidWorkflow(wf).layers).toEqual([
        ["start"],
        ["fetch"],
        ["is_expensive"],
        ["alert", "log"],
        ["done"],
      ]);
    });

    it("aceita referências de interpolação a nós ancestrais (inclusive transitivos)", () => {
      const wf = workflow(
        [
          trigger("step_0"),
          http("step_1", "https://api/precos"),
          node({ id: "step_2", config: { mapping: { total: "{{step_1.data.price}}" } } }),
          http("step_3", "https://api/notify?p={{step_1.data.price}}&t={{step_2.total}}"),
        ],
        [edge("step_0", "step_1"), edge("step_1", "step_2"), edge("step_2", "step_3")],
      );
      expect(validateWorkflow(wf).ok).toBe(true);
    });
  });

  describe("detecção de ciclo", () => {
    it("rejeita ciclo com erro claro indicando os nós envolvidos", () => {
      const wf = workflow(
        [trigger("start"), node({ id: "a" }), node({ id: "b" }), node({ id: "c" })],
        [edge("start", "a"), edge("a", "b"), edge("b", "c"), edge("c", "a")],
      );
      const issues = issuesOf(wf);
      const cycle = issues.find((issue) => issue.code === "CYCLE_DETECTED");
      expect(cycle).toMatchObject({ nodeIds: ["a", "b", "c"], cycle: ["a", "b", "c", "a"] });
      expect(cycle?.message).toContain("a → b → c → a");
    });

    it("ciclo passando por uma condição também é rejeitado", () => {
      const wf = workflow(
        [trigger("start"), condition("retry"), http("call", "https://x")],
        [edge("start", "call"), edge("call", "retry"), edge("retry", "call", "true")],
      );
      expect(codes(issuesOf(wf))).toContain("CYCLE_DETECTED");
    });

    it("auto-laço é reportado como SELF_LOOP (sem duplicar como ciclo)", () => {
      const wf = workflow([trigger("start"), node({ id: "a" })], [edge("start", "a"), edge("a", "a")]);
      expect(codes(issuesOf(wf))).toEqual(["SELF_LOOP"]);
    });

    it("assertValidWorkflow lança WorkflowValidationError com todos os problemas", () => {
      const wf = workflow(
        [trigger("start"), node({ id: "a" }), node({ id: "b" })],
        [edge("start", "a"), edge("a", "b"), edge("b", "a")],
      );
      expect(() => assertValidWorkflow(wf)).toThrow(WorkflowValidationError);
      try {
        assertValidWorkflow(wf);
      } catch (error) {
        expect(error).toBeInstanceOf(WorkflowValidationError);
        const validationError = error as WorkflowValidationError;
        expect(validationError.hasCode("CYCLE_DETECTED")).toBe(true);
        expect(validationError.hasCode("NO_TRIGGER")).toBe(false);
        expect(validationError.message).toMatch(/1 problema\b/);
      }
    });
  });

  describe("integridade referencial", () => {
    it("rejeita ids de nó e aresta duplicados", () => {
      const wf = workflow(
        [trigger("start"), node({ id: "a" }), node({ id: "a" })],
        [edge("start", "a"), { id: "start__a", source: "start", target: "a" }],
      );
      expect(codes(issuesOf(wf))).toEqual(["DUPLICATE_NODE_ID", "DUPLICATE_EDGE_ID"]);
    });

    it("rejeita arestas para nós inexistentes, informando a ponta", () => {
      const wf = workflow([trigger("start")], [edge("start", "ghost"), edge("phantom", "start")]);
      expect(issuesOf(wf)).toEqual([
        expect.objectContaining({ code: "UNKNOWN_EDGE_ENDPOINT", endpoint: "target", nodeId: "ghost" }),
        expect.objectContaining({ code: "UNKNOWN_EDGE_ENDPOINT", endpoint: "source", nodeId: "phantom" }),
      ]);
    });

    it("rejeita conexões duplicadas entre os mesmos nós", () => {
      const wf = workflow(
        [trigger("start"), node({ id: "a" })],
        [edge("start", "a"), { id: "dup", source: "start", target: "a" }],
      );
      expect(issuesOf(wf)).toEqual([
        expect.objectContaining({ code: "DUPLICATE_CONNECTION", edgeIds: ["start__a", "dup"] }),
      ]);
    });
  });

  describe("regras estruturais", () => {
    it("exige ao menos um gatilho", () => {
      const wf = workflow([node({ id: "a" }), node({ id: "b" })], [edge("a", "b")]);
      expect(codes(issuesOf(wf))).toEqual(["NO_TRIGGER"]);
    });

    it("gatilhos não podem receber conexões", () => {
      const wf = workflow(
        [trigger("t1"), trigger("t2"), node({ id: "a" })],
        [edge("t1", "a"), edge("a", "t2")],
      );
      expect(issuesOf(wf)).toEqual([
        expect.objectContaining({ code: "TRIGGER_HAS_INCOMING_EDGE", nodeId: "t2" }),
      ]);
    });

    it("saídas de condição exigem sourceHandle true/false", () => {
      const wf = workflow(
        [trigger("start"), condition("check"), node({ id: "a" }), node({ id: "b" })],
        [edge("start", "check"), edge("check", "a"), edge("check", "b", "maybe")],
      );
      expect(issuesOf(wf)).toEqual([
        expect.objectContaining({ code: "INVALID_SOURCE_HANDLE", edgeId: "check__a", sourceHandle: undefined }),
        expect.objectContaining({ code: "INVALID_SOURCE_HANDLE", edgeId: "check__maybe__b", sourceHandle: "maybe" }),
      ]);
    });

    it("nós que não são condição não aceitam sourceHandle", () => {
      const wf = workflow([trigger("start"), node({ id: "a" })], [edge("start", "a", "true")]);
      expect(codes(issuesOf(wf))).toEqual(["INVALID_SOURCE_HANDLE"]);
    });

    it("rejeita nós inalcançáveis a partir dos gatilhos", () => {
      const wf = workflow(
        [trigger("start"), node({ id: "a" }), node({ id: "orphan" }), node({ id: "child" })],
        [edge("start", "a"), edge("orphan", "child")],
      );
      expect(issuesOf(wf)).toEqual([
        expect.objectContaining({ code: "UNREACHABLE_NODE", nodeId: "orphan" }),
        expect.objectContaining({ code: "UNREACHABLE_NODE", nodeId: "child" }),
      ]);
    });

    it("acumula múltiplos problemas de uma só vez", () => {
      const wf = workflow(
        [trigger("start"), condition("check"), node({ id: "a" }), trigger("t2")],
        [edge("start", "check"), edge("check", "a"), edge("a", "t2")],
      );
      expect(codes(issuesOf(wf))).toEqual(["INVALID_SOURCE_HANDLE", "TRIGGER_HAS_INCOMING_EDGE"]);
    });
  });

  describe("referências de interpolação", () => {
    it("rejeita referência a nó inexistente", () => {
      const wf = workflow(
        [trigger("start"), http("call", "https://x/{{nope.id}}")],
        [edge("start", "call")],
      );
      expect(issuesOf(wf)).toEqual([
        expect.objectContaining({ code: "INVALID_REFERENCE", reason: "UNKNOWN_NODE", referencedNodeId: "nope" }),
      ]);
    });

    it("rejeita referência a nó que não é ancestral (ramo irmão ou downstream)", () => {
      const wf = workflow(
        [
          trigger("start"),
          http("a", "https://a"),
          http("b", "https://b?from={{a.data.id}}"),
          condition("check", "{{after.ok}} == true"),
          node({ id: "after" }),
        ],
        [edge("start", "a"), edge("start", "b"), edge("b", "check"), edge("check", "after", "true")],
      );
      expect(issuesOf(wf)).toEqual([
        expect.objectContaining({ code: "INVALID_REFERENCE", nodeId: "b", referencedNodeId: "a", reason: "NOT_UPSTREAM" }),
        expect.objectContaining({ code: "INVALID_REFERENCE", nodeId: "check", referencedNodeId: "after", reason: "NOT_UPSTREAM" }),
      ]);
    });
  });
});
