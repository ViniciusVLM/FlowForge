import { describe, expect, it } from "vitest";
import { WorkflowSchema } from "@flowforge/shared";
import { edgeIdFor, fromFlow, renameNode, toFlow } from "../src/lib/convert";
import { SAMPLE_WORKFLOW } from "../src/lib/sample";

describe("conversão workflow ↔ canvas", () => {
  it("ida e volta preserva o documento (exceto a versão, atribuída pelo servidor)", () => {
    const workflow = WorkflowSchema.parse(SAMPLE_WORKFLOW);
    const { nodes, edges } = toFlow(workflow);
    expect(nodes[0]).toMatchObject({ id: "pedido", type: "forge", data: { kind: "trigger.manual" } });
    expect(edges.find((edge) => edge.id === "e6")?.sourceHandle).toBe("true");
    const back = WorkflowSchema.parse(fromFlow({ id: workflow.id, name: workflow.name, description: workflow.description as string }, nodes, edges));
    expect(back).toEqual({ ...workflow, version: 1 });
  });

  it("arredonda posições e omite campos vazios", () => {
    const doc = fromFlow(
      { id: "w", name: "W", description: "" },
      [{ id: "a", type: "forge", position: { x: 10.6, y: -3.2 }, data: { kind: "trigger.manual", label: "A", config: {} } }],
      [{ id: "e", source: "a", target: "b", sourceHandle: null }],
    );
    expect(doc).not.toHaveProperty("description");
    expect(doc.nodes[0]?.position).toEqual({ x: 11, y: -3 });
    expect(doc.edges?.[0]).toEqual({ id: "e", source: "a", target: "b" });
  });

  it("ids de aresta legíveis e únicos", () => {
    expect(edgeIdFor("a", "b", null, [])).toBe("e_a_b");
    expect(edgeIdFor("cond", "b", "true", [])).toBe("e_cond_true_b");
    expect(edgeIdFor("a", "b", undefined, ["e_a_b", "e_a_b_2"])).toBe("e_a_b_3");
  });

  it("renomear um passo corrige arestas e referências {{id}} sem tocar em ids parecidos", () => {
    const { nodes, edges } = toFlow(WorkflowSchema.parse(SAMPLE_WORKFLOW));
    const renamed = renameNode(nodes, edges, "resumo", "sumario");
    expect(renamed.nodes.map((n) => n.id)).toContain("sumario");
    expect(renamed.edges.filter((edge) => edge.source === "sumario" || edge.target === "sumario")).toHaveLength(3);
    const condition = renamed.nodes.find((n) => n.id === "valor_alto");
    expect(condition?.data.config).toEqual({ expression: "{{sumario.total}} > 1000" });
    const approval = renamed.nodes.find((n) => n.id === "aprovacao");
    expect(approval?.data.config).toEqual({ mapping: { status: "aguardando_aprovacao", total: "{{sumario.total}}" } });

    const tricky = renameNode(
      [{ id: "a", type: "forge", position: { x: 0, y: 0 }, data: { kind: "transform.json", label: "a", config: { mapping: { x: "{{ab.v}} {{a.v}} {{ a }}", list: ["{{a[0]}}", 3, null] } } } }],
      [],
      "a",
      "novo",
    );
    expect(tricky.nodes[0]?.data.config).toEqual({ mapping: { x: "{{ab.v}} {{novo.v}} {{ novo }}", list: ["{{novo[0]}}", 3, null] } });
  });
});
