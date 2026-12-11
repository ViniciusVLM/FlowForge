import type { ForgeEdge, ForgeNode } from "./convert";

interface EdgeLike {
  readonly source: string;
  readonly target: string;
}

/** Ligar `source → target` criaria um ciclo? (existe caminho de `target` até `source`) */
export const wouldCreateCycle = (edges: readonly EdgeLike[], source: string, target: string): boolean => {
  if (source === target) return true;
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target]);
  const stack = [target];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (current === source) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...(outgoing.get(current) ?? []));
  }
  return false;
};

/** Ancestrais de um nó: os passos cujas saídas ele pode usar. */
export const upstreamOf = (edges: readonly EdgeLike[], nodeId: string): string[] => {
  const incoming = new Map<string, string[]>();
  for (const edge of edges) incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge.source]);
  const result: string[] = [];
  const seen = new Set<string>([nodeId]);
  const queue = [...(incoming.get(nodeId) ?? [])];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    result.push(current);
    queue.push(...(incoming.get(current) ?? []));
  }
  return result;
};

/**
 * Camada de cada nó pelo caminho mais longo a partir das raízes (Kahn).
 * Nós presos em ciclos ficam numa camada extra, ao final.
 */
export const layerIndex = (nodeIds: readonly string[], edges: readonly EdgeLike[]): Map<string, number> => {
  const known = new Set(nodeIds);
  const inDegree = new Map(nodeIds.map((id) => [id, 0]));
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (!known.has(edge.source) || !known.has(edge.target)) continue;
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target]);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }
  const layer = new Map<string, number>();
  const queue = nodeIds.filter((id) => inDegree.get(id) === 0);
  for (const id of queue) layer.set(id, 0);
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const next of outgoing.get(current) ?? []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, (layer.get(current) ?? 0) + 1));
      const remaining = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  const stuck = nodeIds.filter((id) => (inDegree.get(id) ?? 0) > 0);
  const deepest = Math.max(-1, ...nodeIds.filter((id) => !stuck.includes(id)).map((id) => layer.get(id) ?? 0));
  for (const id of stuck) layer.set(id, deepest + 1);
  return layer;
};

export const LAYOUT = { columnGap: 300, rowGap: 130 } as const;

/** Organiza o grafo em colunas (uma por camada paralela do motor), centralizadas na vertical. */
export const autoLayout = (nodes: readonly ForgeNode[], edges: readonly ForgeEdge[]): ForgeNode[] => {
  const layers = layerIndex(
    nodes.map((node) => node.id),
    edges,
  );
  const columns = new Map<number, ForgeNode[]>();
  for (const node of nodes) {
    const column = layers.get(node.id) ?? 0;
    columns.set(column, [...(columns.get(column) ?? []), node]);
  }
  const positions = new Map<string, { x: number; y: number }>();
  for (const [column, members] of columns) {
    // Mantém a ordem vertical atual dentro da coluna (o usuário costuma ter uma intenção).
    const sorted = [...members].sort((a, b) => a.position.y - b.position.y);
    const offset = ((sorted.length - 1) * LAYOUT.rowGap) / 2;
    sorted.forEach((node, row) => positions.set(node.id, { x: column * LAYOUT.columnGap, y: row * LAYOUT.rowGap - offset }));
  }
  return nodes.map((node) => ({ ...node, position: positions.get(node.id) ?? node.position }));
};
