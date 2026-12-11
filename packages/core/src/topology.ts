import { err, ok, type Result } from "@flowforge/shared";
import { successors, type DagGraph } from "./graph.js";

export interface CycleInfo {
  /** Nós que não puderam ser ordenados (participam de ciclos ou dependem deles via ciclo). */
  readonly nodeIds: readonly string[];
  /** Um ciclo concreto e fechado, ex.: `["a", "b", "c", "a"]`. */
  readonly cycle: readonly string[];
}

/**
 * Ordenação topológica pelo algoritmo de Kahn, agrupando em CAMADAS:
 * todos os nós de uma camada têm suas dependências satisfeitas pelas camadas
 * anteriores e não dependem uns dos outros — podem executar em paralelo.
 *
 * Determinística: dentro de cada camada, os nós seguem a ordem do documento.
 * Complexidade: O(V + E).
 */
export const topologicalLayers = (graph: DagGraph): Result<string[][], CycleInfo> => {
  const order = [...graph.nodes.keys()];
  const position = new Map(order.map((id, index) => [id, index]));
  const inDegree = new Map<string, number>();
  for (const id of order) inDegree.set(id, graph.incoming.get(id)?.length ?? 0);

  const layers: string[][] = [];
  let current = order.filter((id) => inDegree.get(id) === 0);
  let processed = 0;

  while (current.length > 0) {
    layers.push(current);
    processed += current.length;
    const next: string[] = [];
    for (const id of current) {
      for (const target of successors(graph, id)) {
        const remaining = (inDegree.get(target) ?? 0) - 1;
        inDegree.set(target, remaining);
        if (remaining === 0) next.push(target);
      }
    }
    next.sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));
    current = next;
  }

  if (processed === order.length) return ok(layers);

  const blocked = order.filter((id) => (inDegree.get(id) ?? 0) > 0);
  return err({ nodeIds: findNodesInCycles(graph, blocked), cycle: findCycle(graph, blocked) });
};

/**
 * Entre os nós bloqueados pelo Kahn, mantém apenas os que de fato estão em
 * um ciclo (componentes fortemente conexos não triviais — Tarjan), descartando
 * nós que apenas dependem de um ciclo.
 */
const findNodesInCycles = (graph: DagGraph, candidates: readonly string[]): string[] => {
  const allowed = new Set(candidates);
  const index = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const inCycle = new Set<string>();
  let counter = 0;

  const strongConnect = (id: string): void => {
    index.set(id, counter);
    lowLink.set(id, counter);
    counter += 1;
    stack.push(id);
    onStack.add(id);

    for (const next of successors(graph, id)) {
      if (!allowed.has(next)) continue;
      if (!index.has(next)) {
        strongConnect(next);
        lowLink.set(id, Math.min(lowLink.get(id) as number, lowLink.get(next) as number));
      } else if (onStack.has(next)) {
        lowLink.set(id, Math.min(lowLink.get(id) as number, index.get(next) as number));
      }
    }

    if (lowLink.get(id) === index.get(id)) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop() as string;
        onStack.delete(member);
        component.push(member);
      } while (member !== id);
      const isSelfLoop = component.length === 1 && successors(graph, id).includes(id);
      if (component.length > 1 || isSelfLoop) component.forEach((m) => inCycle.add(m));
    }
  };

  for (const id of candidates) if (!index.has(id)) strongConnect(id);
  return candidates.filter((id) => inCycle.has(id));
};

/** Encontra um ciclo concreto via DFS com coloração (branco/cinza/preto). */
const findCycle = (graph: DagGraph, candidates: readonly string[]): string[] => {
  const allowed = new Set(candidates);
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];

  const visit = (id: string): string[] | undefined => {
    state.set(id, "visiting");
    path.push(id);
    for (const next of successors(graph, id)) {
      if (!allowed.has(next)) continue;
      const nextState = state.get(next);
      if (nextState === "visiting") return [...path.slice(path.indexOf(next)), next];
      if (nextState === undefined) {
        const found = visit(next);
        if (found) return found;
      }
    }
    path.pop();
    state.set(id, "done");
    return undefined;
  };

  for (const id of candidates) {
    if (state.has(id)) continue;
    const found = visit(id);
    if (found) return found;
  }
  /* c8 ignore next -- inalcançável: Kahn só deixa nós bloqueados se houver ciclo. */
  return [];
};
