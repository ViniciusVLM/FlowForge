import { describe, expect, it } from "vitest";
import type { WorkflowInput } from "@flowforge/shared";
import { SAMPLE_WORKFLOW } from "../src/lib/sample";
import { validateDraft } from "../src/lib/validation";

describe("validação ao vivo do rascunho", () => {
  it("o exemplo é válido e devolve o plano em camadas paralelas", () => {
    const report = validateDraft(SAMPLE_WORKFLOW);
    expect(report.ok).toBe(true);
    expect(report.plan?.layers).toEqual([["pedido"], ["estoque", "frete"], ["resumo"], ["valor_alto"], ["aprovacao", "liberar"]]);
  });

  it("erros de schema apontam para o passo e o campo", () => {
    const draft = structuredClone(SAMPLE_WORKFLOW) as WorkflowInput;
    (draft.nodes[1] as { config: unknown }).config = { durationMs: -1 };
    draft.edges = [...(draft.edges ?? []), { id: "bad id!", source: "pedido", target: "frete" }];
    const report = validateDraft(draft);
    expect(report.ok).toBe(false);
    expect(report.byNode.get("estoque")?.[0]?.message).toMatch(/^Duração:/);
    expect(report.byEdge.has("bad id!")).toBe(true);
  });

  it("regras de grafo do motor: ciclo, nó solto e workflow sem nós", () => {
    const cyclic: WorkflowInput = {
      ...SAMPLE_WORKFLOW,
      edges: [...(SAMPLE_WORKFLOW.edges ?? []), { id: "back", source: "resumo", target: "estoque" }],
      nodes: [...SAMPLE_WORKFLOW.nodes, { id: "solto", type: "utility.wait", label: "Solto", position: { x: 0, y: 0 }, config: { durationMs: 1 } }],
    };
    const report = validateDraft(cyclic);
    expect(report.issues.map((issue) => issue.code)).toContain("CYCLE_DETECTED");
    expect(report.byNode.get("resumo")?.some((issue) => issue.code === "CYCLE_DETECTED")).toBe(true);

    const empty = validateDraft({ id: "w", name: "W", version: 1, nodes: [], edges: [] });
    expect(empty.ok).toBe(false);
    expect(empty.issues[0]?.nodeIds).toEqual([]);

    const unnamed = validateDraft({ ...SAMPLE_WORKFLOW, name: "" });
    expect(unnamed.issues[0]?.message).toMatch(/^Nome do workflow:/);
  });
});
