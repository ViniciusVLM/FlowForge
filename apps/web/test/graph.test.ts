import { describe, expect, it } from "vitest";
import type { ForgeEdge, ForgeNode } from "../src/lib/convert";
import { autoLayout, LAYOUT, layerIndex, upstreamOf, wouldCreateCycle } from "../src/lib/graph";

const e = (source: string, target: string): ForgeEdge => ({ id: `${source}-${target}`, source, target });
const node = (id: string, y = 0): ForgeNode => ({ id, type: "forge", position: { x: 999, y }, data: { kind: "transform.json", label: id, config: { mapping: {} } } });

describe("grafo no canvas", () => {
  const edges = [e("a", "b"), e("a", "c"), e("b", "d"), e("c", "d")];

  it("impede conexões que fechariam um ciclo", () => {
    expect(wouldCreateCycle(edges, "d", "a")).toBe(true);
    expect(wouldCreateCycle(edges, "b", "b")).toBe(true);
    expect(wouldCreateCycle(edges, "c", "b")).toBe(false);
    expect(wouldCreateCycle([...edges, e("b", "c")], "c", "b")).toBe(true);
  });

  it("lista os passos anteriores, do mais próximo ao mais distante", () => {
    expect(upstreamOf(edges, "d")).toEqual(["b", "c", "a"]);
    expect(upstreamOf(edges, "a")).toEqual([]);
  });

  it("camadas pelo caminho mais longo; nós em ciclo ficam ao final", () => {
    const layers = layerIndex(["a", "b", "c", "d", "x"], [...edges, e("a", "d"), e("ghost", "a")]);
    expect(Object.fromEntries(layers)).toEqual({ a: 0, b: 1, c: 1, d: 2, x: 0 });
    const cyclic = layerIndex(["a", "b", "c"], [e("a", "b"), e("b", "c"), e("c", "b")]);
    expect(Object.fromEntries(cyclic)).toEqual({ a: 0, b: 1, c: 1 });
  });

  it("organiza em colunas centralizadas, mantendo a ordem vertical de cada coluna", () => {
    const laid = autoLayout([node("a"), node("c", 50), node("b", -50), node("d")], edges);
    const at = Object.fromEntries(laid.map((n) => [n.id, n.position]));
    expect(at["a"]).toEqual({ x: 0, y: 0 });
    expect(at["b"]).toEqual({ x: LAYOUT.columnGap, y: -LAYOUT.rowGap / 2 });
    expect(at["c"]).toEqual({ x: LAYOUT.columnGap, y: LAYOUT.rowGap / 2 });
    expect(at["d"]?.x).toBe(2 * LAYOUT.columnGap);
  });
});
