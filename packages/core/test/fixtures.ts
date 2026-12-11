import { WorkflowSchema, type Workflow, type WorkflowEdge, type WorkflowNodeInput } from "@flowforge/shared";

type NodeSpec = { id: string } & Partial<Omit<WorkflowNodeInput, "id">>;

/** Nó `transform.json` por padrão; aceita sobrescrever tipo/config. */
export const node = (spec: NodeSpec): WorkflowNodeInput =>
  ({
    type: "transform.json",
    label: spec.id,
    position: { x: 0, y: 0 },
    config: { mapping: {} },
    ...spec,
  }) as WorkflowNodeInput;

export const trigger = (id = "start"): WorkflowNodeInput =>
  node({ id, type: "trigger.manual", config: {} } as NodeSpec);

export const condition = (id: string, expression = "true"): WorkflowNodeInput =>
  node({ id, type: "logic.condition", config: { expression } } as NodeSpec);

export const http = (id: string, url: string): WorkflowNodeInput =>
  node({ id, type: "action.http", config: { url } } as NodeSpec);

/** Atalho: `edge("a", "b")` ou `edge("cond", "b", "true")`. */
export const edge = (source: string, target: string, sourceHandle?: string): WorkflowEdge => ({
  id: `${source}__${sourceHandle ? `${sourceHandle}__` : ""}${target}`,
  source,
  target,
  ...(sourceHandle === undefined ? {} : { sourceHandle }),
});

/** Monta e valida a forma do workflow com o schema real (falha o teste se o fixture for inválido). */
export const workflow = (nodes: WorkflowNodeInput[], edges: WorkflowEdge[] = []): Workflow =>
  WorkflowSchema.parse({ id: "wf_test", name: "Teste", version: 1, nodes, edges });
