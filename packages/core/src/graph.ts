import type { Workflow, WorkflowEdge, WorkflowNode } from "@flowforge/shared";

/** Representação indexada e imutável de um workflow, pronta para algoritmos de grafo. */
export interface DagGraph {
  /** Nós na ordem em que aparecem no documento (usada para desempates determinísticos). */
  readonly nodes: ReadonlyMap<string, WorkflowNode>;
  readonly edges: readonly WorkflowEdge[];
  readonly outgoing: ReadonlyMap<string, readonly WorkflowEdge[]>;
  readonly incoming: ReadonlyMap<string, readonly WorkflowEdge[]>;
}

/**
 * Indexa nós e arestas. Pressupõe integridade referencial já verificada
 * (ids únicos e arestas apontando para nós existentes) — ver `validateWorkflow`.
 */
export const buildGraph = (workflow: Pick<Workflow, "nodes" | "edges">): DagGraph => {
  const nodes = new Map<string, WorkflowNode>();
  const outgoing = new Map<string, WorkflowEdge[]>();
  const incoming = new Map<string, WorkflowEdge[]>();

  for (const node of workflow.nodes) {
    nodes.set(node.id, node);
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  }

  for (const edge of workflow.edges) {
    outgoing.get(edge.source)?.push(edge);
    incoming.get(edge.target)?.push(edge);
  }

  return { nodes, edges: workflow.edges, outgoing, incoming };
};

export const successors = (graph: DagGraph, nodeId: string): string[] =>
  (graph.outgoing.get(nodeId) ?? []).map((edge) => edge.target);

export const predecessors = (graph: DagGraph, nodeId: string): string[] =>
  (graph.incoming.get(nodeId) ?? []).map((edge) => edge.source);

/** Todos os nós alcançáveis a partir de `startIds` (inclusive). */
export const reachableFrom = (graph: DagGraph, startIds: Iterable<string>): Set<string> => {
  const visited = new Set<string>();
  const stack = [...startIds];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of successors(graph, current)) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return visited;
};

/** Ancestrais (transitivos) de `nodeId`, sem incluir o próprio nó. */
export const ancestorsOf = (graph: DagGraph, nodeId: string): Set<string> => {
  const visited = new Set<string>();
  const stack = predecessors(graph, nodeId);
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (visited.has(current)) continue;
    visited.add(current);
    stack.push(...predecessors(graph, current));
  }
  return visited;
};

/** Descendentes (transitivos) de `nodeId`, sem incluir o próprio nó. */
export const descendantsOf = (graph: DagGraph, nodeId: string): Set<string> => {
  const reachable = reachableFrom(graph, successors(graph, nodeId));
  reachable.delete(nodeId);
  return reachable;
};
