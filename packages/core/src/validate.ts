import {
  CONDITION_HANDLES,
  err,
  isTriggerType,
  ok,
  type Result,
  type Workflow,
  type WorkflowEdge,
} from "@flowforge/shared";
import { WorkflowValidationError, type ValidationIssue } from "./errors.js";
import { ancestorsOf, buildGraph, reachableFrom, type DagGraph } from "./graph.js";
import { extractReferences } from "./interpolation.js";
import { topologicalLayers } from "./topology.js";

/** Plano de execução de um workflow válido. */
export interface ExecutionPlan {
  readonly workflowId: string;
  readonly version: number;
  /** Camadas paralelas: a camada N só começa após todas as anteriores. */
  readonly layers: readonly (readonly string[])[];
  /** Ordem topológica linear (camadas achatadas). */
  readonly order: readonly string[];
  readonly triggerIds: readonly string[];
  readonly graph: DagGraph;
}

const isConditionHandle = (handle: string | undefined): boolean =>
  handle !== undefined && (CONDITION_HANDLES as readonly string[]).includes(handle);

/** Fase 1 — integridade referencial. Se falhar, o grafo não pode ser montado com segurança. */
const checkIntegrity = (workflow: Workflow): ValidationIssue[] => {
  const issues: ValidationIssue[] = [];
  const nodeIds = new Set<string>();
  for (const node of workflow.nodes) {
    if (nodeIds.has(node.id)) {
      issues.push({ code: "DUPLICATE_NODE_ID", nodeId: node.id, message: `Id de nó duplicado: "${node.id}"` });
    }
    nodeIds.add(node.id);
  }

  const edgeIds = new Set<string>();
  for (const edge of workflow.edges) {
    if (edgeIds.has(edge.id)) {
      issues.push({ code: "DUPLICATE_EDGE_ID", edgeId: edge.id, message: `Id de aresta duplicado: "${edge.id}"` });
    }
    edgeIds.add(edge.id);
    for (const endpoint of ["source", "target"] as const) {
      if (!nodeIds.has(edge[endpoint])) {
        issues.push({
          code: "UNKNOWN_EDGE_ENDPOINT",
          edgeId: edge.id,
          endpoint,
          nodeId: edge[endpoint],
          message: `Aresta "${edge.id}" aponta para nó inexistente (${endpoint}: "${edge[endpoint]}")`,
        });
      }
    }
  }
  return issues;
};

/** Fase 2 — regras estruturais por aresta/nó. */
const checkStructure = (workflow: Workflow, graph: DagGraph): ValidationIssue[] => {
  const issues: ValidationIssue[] = [];
  const connections = new Map<string, string[]>();

  for (const edge of workflow.edges) {
    if (edge.source === edge.target) {
      issues.push({
        code: "SELF_LOOP",
        edgeId: edge.id,
        nodeId: edge.source,
        message: `Aresta "${edge.id}" conecta o nó "${edge.source}" a ele mesmo`,
      });
    }

    const key = `${edge.source}\u0000${edge.sourceHandle ?? ""}\u0000${edge.target}`;
    connections.set(key, [...(connections.get(key) ?? []), edge.id]);

    const source = graph.nodes.get(edge.source);
    const target = graph.nodes.get(edge.target);

    if (target && isTriggerType(target.type)) {
      issues.push({
        code: "TRIGGER_HAS_INCOMING_EDGE",
        nodeId: target.id,
        edgeId: edge.id,
        message: `O gatilho "${target.id}" não pode receber conexões (aresta "${edge.id}")`,
      });
    }

    if (source?.type === "logic.condition" && !isConditionHandle(edge.sourceHandle)) {
      issues.push({
        code: "INVALID_SOURCE_HANDLE",
        edgeId: edge.id,
        nodeId: source.id,
        sourceHandle: edge.sourceHandle,
        message: `Aresta "${edge.id}" sai da condição "${source.id}" e precisa de sourceHandle "true" ou "false"`,
      });
    } else if (source && source.type !== "logic.condition" && edge.sourceHandle !== undefined) {
      issues.push({
        code: "INVALID_SOURCE_HANDLE",
        edgeId: edge.id,
        nodeId: source.id,
        sourceHandle: edge.sourceHandle,
        message: `Aresta "${edge.id}": nós do tipo "${source.type}" não possuem a saída "${edge.sourceHandle}"`,
      });
    }
  }

  for (const edgeIds of connections.values()) {
    if (edgeIds.length > 1) {
      issues.push({
        code: "DUPLICATE_CONNECTION",
        edgeIds,
        message: `Conexão duplicada entre os mesmos nós: ${edgeIds.map((id) => `"${id}"`).join(", ")}`,
      });
    }
  }

  if (!workflow.nodes.some((node) => isTriggerType(node.type))) {
    issues.push({ code: "NO_TRIGGER", message: "O workflow precisa de pelo menos um nó gatilho (trigger.*)" });
  }

  return issues;
};

/** Fase 4 — regras que exigem um DAG: alcançabilidade e referências de interpolação. */
const checkDagSemantics = (workflow: Workflow, graph: DagGraph, triggerIds: readonly string[]): ValidationIssue[] => {
  const issues: ValidationIssue[] = [];

  if (triggerIds.length > 0) {
    const reachable = reachableFrom(graph, triggerIds);
    for (const node of workflow.nodes) {
      if (!reachable.has(node.id)) {
        issues.push({
          code: "UNREACHABLE_NODE",
          nodeId: node.id,
          message: `O nó "${node.id}" não é alcançável a partir de nenhum gatilho`,
        });
      }
    }
  }

  for (const node of workflow.nodes) {
    const references = extractReferences(node.config);
    if (references.length === 0) continue;
    const upstream = ancestorsOf(graph, node.id);
    for (const ref of references) {
      if (!graph.nodes.has(ref.nodeId)) {
        issues.push({
          code: "INVALID_REFERENCE",
          nodeId: node.id,
          referencedNodeId: ref.nodeId,
          expression: ref.expression,
          reason: "UNKNOWN_NODE",
          message: `O nó "${node.id}" referencia o nó inexistente "${ref.nodeId}" em ${ref.expression}`,
        });
      } else if (!upstream.has(ref.nodeId)) {
        issues.push({
          code: "INVALID_REFERENCE",
          nodeId: node.id,
          referencedNodeId: ref.nodeId,
          expression: ref.expression,
          reason: "NOT_UPSTREAM",
          message: `O nó "${node.id}" referencia "${ref.nodeId}" em ${ref.expression}, mas ele não é um ancestral no grafo`,
        });
      }
    }
  }

  return issues;
};

/**
 * Valida um workflow (já aprovado pelo `WorkflowSchema`) e produz o plano de execução.
 * Coleta TODOS os problemas possíveis em vez de parar no primeiro, para que o
 * editor possa destacar tudo de uma vez.
 */
export const validateWorkflow = (workflow: Workflow): Result<ExecutionPlan, ValidationIssue[]> => {
  const integrityIssues = checkIntegrity(workflow);
  if (integrityIssues.length > 0) return err(integrityIssues);

  const graph = buildGraph(workflow);
  const issues = checkStructure(workflow, graph);

  // Auto-laços já foram reportados como SELF_LOOP; removê-los evita duplicar o erro como ciclo.
  const edgesWithoutSelfLoops: WorkflowEdge[] = workflow.edges.filter((edge) => edge.source !== edge.target);
  const dag = edgesWithoutSelfLoops.length === workflow.edges.length ? graph : buildGraph({ ...workflow, edges: edgesWithoutSelfLoops });

  const layers = topologicalLayers(dag);
  if (!layers.ok) {
    issues.push({
      code: "CYCLE_DETECTED",
      nodeIds: layers.error.nodeIds,
      cycle: layers.error.cycle,
      message: `Ciclo detectado: ${layers.error.cycle.join(" → ")} (nós envolvidos: ${layers.error.nodeIds.join(", ")})`,
    });
    return err(issues);
  }

  const triggerIds = workflow.nodes.filter((node) => isTriggerType(node.type)).map((node) => node.id);
  issues.push(...checkDagSemantics(workflow, dag, triggerIds));
  if (issues.length > 0) return err(issues);

  return ok({
    workflowId: workflow.id,
    version: workflow.version,
    layers: layers.value,
    order: layers.value.flat(),
    triggerIds,
    graph,
  });
};

/** Variante que lança `WorkflowValidationError` — conveniente nas bordas (API/worker). */
export const assertValidWorkflow = (workflow: Workflow): ExecutionPlan => {
  const result = validateWorkflow(workflow);
  if (!result.ok) throw new WorkflowValidationError(result.error);
  return result.value;
};
