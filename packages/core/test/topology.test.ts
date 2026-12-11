import { describe, expect, it } from "vitest";
import { buildGraph, topologicalLayers } from "../src/index.js";
import { edge, node, trigger, workflow } from "./fixtures.js";

const layersOf = (wf: ReturnType<typeof workflow>) => {
  const result = topologicalLayers(buildGraph(wf));
  if (!result.ok) throw new Error(`esperava DAG, obteve ciclo ${result.error.cycle.join(" → ")}`);
  return result.value;
};

describe("topologicalLayers (Kahn em camadas)", () => {
  it("fluxo linear: uma camada por nó, na ordem das dependências", () => {
    const wf = workflow(
      [node({ id: "c" }), trigger("a"), node({ id: "b" }), node({ id: "d" })],
      [edge("a", "b"), edge("b", "c"), edge("c", "d")],
    );
    expect(layersOf(wf)).toEqual([["a"], ["b"], ["c"], ["d"]]);
  });

  it("fluxo paralelo (fan-out/fan-in): ramos independentes ficam na mesma camada", () => {
    //        ┌─ b ─┐
    //  a ────┼─ c ─┼── e
    //        └─ d ─┘
    const wf = workflow(
      [trigger("a"), node({ id: "b" }), node({ id: "c" }), node({ id: "d" }), node({ id: "e" })],
      [edge("a", "b"), edge("a", "c"), edge("a", "d"), edge("b", "e"), edge("c", "e"), edge("d", "e")],
    );
    expect(layersOf(wf)).toEqual([["a"], ["b", "c", "d"], ["e"]]);
  });

  it("ramos de profundidades diferentes: o nó de junção espera o ramo mais longo", () => {
    // a → b → c → e   e   a → d → e
    const wf = workflow(
      [trigger("a"), node({ id: "b" }), node({ id: "c" }), node({ id: "d" }), node({ id: "e" })],
      [edge("a", "b"), edge("b", "c"), edge("c", "e"), edge("a", "d"), edge("d", "e")],
    );
    expect(layersOf(wf)).toEqual([["a"], ["b", "d"], ["c"], ["e"]]);
  });

  it("múltiplas raízes começam juntas na primeira camada", () => {
    const wf = workflow(
      [trigger("t1"), trigger("t2"), node({ id: "x" })],
      [edge("t1", "x"), edge("t2", "x")],
    );
    expect(layersOf(wf)).toEqual([["t1", "t2"], ["x"]]);
  });

  it("é determinística: a ordem dentro da camada segue a ordem do documento", () => {
    const wf = workflow(
      [trigger("a"), node({ id: "z" }), node({ id: "m" }), node({ id: "b" })],
      [edge("a", "b"), edge("a", "z"), edge("a", "m")],
    );
    expect(layersOf(wf)).toEqual([["a"], ["z", "m", "b"]]);
  });

  it("toda aresta aponta de uma camada anterior para uma posterior", () => {
    const ids = Array.from({ length: 30 }, (_, i) => `n${i}`);
    const edges = ids.flatMap((id, i) =>
      ids.slice(i + 1).filter((_, j) => (i * 7 + j) % 4 === 0).map((target) => edge(id, target)),
    );
    const wf = workflow([trigger("n0"), ...ids.slice(1).map((id) => node({ id }))], edges);
    const layers = layersOf(wf);
    const layerIndex = new Map(layers.flatMap((layer, index) => layer.map((id) => [id, index] as const)));
    expect(layers.flat()).toHaveLength(ids.length);
    for (const e of edges) expect(layerIndex.get(e.source)!).toBeLessThan(layerIndex.get(e.target)!);
  });

  describe("detecção de ciclo", () => {
    it("retorna o ciclo concreto e os nós envolvidos", () => {
      const wf = workflow(
        [trigger("a"), node({ id: "b" }), node({ id: "c" }), node({ id: "d" })],
        [edge("a", "b"), edge("b", "c"), edge("c", "d"), edge("d", "b")],
      );
      const result = topologicalLayers(buildGraph(wf));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.nodeIds).toEqual(["b", "c", "d"]);
      expect(result.error.cycle).toEqual(["b", "c", "d", "b"]);
    });

    it("não inclui nós que apenas dependem do ciclo", () => {
      // a → b ⇄ c → d   (d está bloqueado, mas não faz parte do ciclo)
      const wf = workflow(
        [trigger("a"), node({ id: "b" }), node({ id: "c" }), node({ id: "d" })],
        [edge("a", "b"), edge("b", "c"), edge("c", "b"), edge("c", "d")],
      );
      const result = topologicalLayers(buildGraph(wf));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.nodeIds).toEqual(["b", "c"]);
    });

    it("detecta múltiplos ciclos independentes", () => {
      const wf = workflow(
        [trigger("t"), node({ id: "a" }), node({ id: "b" }), node({ id: "x" }), node({ id: "y" })],
        [edge("t", "a"), edge("a", "b"), edge("b", "a"), edge("t", "x"), edge("x", "y"), edge("y", "x")],
      );
      const result = topologicalLayers(buildGraph(wf));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.nodeIds).toEqual(["a", "b", "x", "y"]);
      expect(result.error.cycle).toEqual(["a", "b", "a"]);
    });

    it("detecta auto-laço quando chamado diretamente sobre o grafo", () => {
      const wf = workflow([trigger("t"), node({ id: "a" })], [edge("t", "a"), edge("a", "a")]);
      const result = topologicalLayers(buildGraph(wf));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toEqual({ nodeIds: ["a"], cycle: ["a", "a"] });
    });
  });
});
