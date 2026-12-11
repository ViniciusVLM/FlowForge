import type { Edge, Node } from "@xyflow/react";
import type { NodeType, Workflow, WorkflowInput } from "@flowforge/shared";

/** Dados de um nó no canvas: tudo que vira `WorkflowNode` ao salvar. */
export interface ForgeNodeData extends Record<string, unknown> {
  readonly kind: NodeType;
  readonly label: string;
  readonly config: Readonly<Record<string, unknown>>;
}

export type ForgeNode = Node<ForgeNodeData, "forge">;
export type ForgeEdge = Edge;

export interface WorkflowMeta {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export const toFlow = (workflow: Pick<Workflow, "nodes" | "edges">): { nodes: ForgeNode[]; edges: ForgeEdge[] } => ({
  nodes: workflow.nodes.map((node) => ({
    id: node.id,
    type: "forge",
    position: { x: node.position.x, y: node.position.y },
    data: { kind: node.type, label: node.label, config: node.config as Record<string, unknown> },
  })),
  edges: workflow.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    ...(edge.sourceHandle === undefined ? {} : { sourceHandle: edge.sourceHandle }),
  })),
});

/** Documento enviado à API. A versão é atribuída pelo servidor. */
export const fromFlow = (meta: WorkflowMeta, nodes: readonly ForgeNode[], edges: readonly ForgeEdge[]): WorkflowInput =>
  ({
    id: meta.id,
    name: meta.name,
    version: 1,
    ...(meta.description ? { description: meta.description } : {}),
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.data.kind,
      label: node.data.label,
      position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
      config: node.data.config,
    })),
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
    })),
  }) as WorkflowInput;

/** Id estável e legível para uma nova aresta. */
export const edgeIdFor = (source: string, target: string, handle: string | null | undefined, existing: Iterable<string>): string => {
  const taken = new Set(existing);
  const base = `e_${source}_${handle ? `${handle}_` : ""}${target}`.slice(0, 60);
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base.slice(0, 56)}_${index}`;
    if (!taken.has(candidate)) return candidate;
  }
};

/** Renomeia um nó e corrige as arestas e as referências `{{id.…}}` dos demais nós. */
export const renameNode = (
  nodes: readonly ForgeNode[],
  edges: readonly ForgeEdge[],
  from: string,
  to: string,
): { nodes: ForgeNode[]; edges: ForgeEdge[] } => {
  const pattern = new RegExp(`\\{\\{\\s*${from.replace(/[-]/g, "\\-")}(?=[.}\\s\\[])`, "g");
  const rewrite = (value: unknown): unknown => {
    if (typeof value === "string") return value.replace(pattern, (match) => match.replace(from, to));
    if (Array.isArray(value)) return value.map(rewrite);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, rewrite(inner)]));
    }
    return value;
  };
  return {
    nodes: nodes.map((node) => ({
      ...node,
      id: node.id === from ? to : node.id,
      data: { ...node.data, config: rewrite(node.data.config) as Record<string, unknown> },
    })),
    edges: edges.map((edge) => ({
      ...edge,
      source: edge.source === from ? to : edge.source,
      target: edge.target === from ? to : edge.target,
    })),
  };
};
