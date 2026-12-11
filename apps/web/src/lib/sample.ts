import type { WorkflowInput } from "@flowforge/shared";

/**
 * Fluxo de demonstração que roda sem nenhuma API externa: ramos paralelos com esperas
 * (dá para ver o paralelismo no canvas), uma condição e a junção no final.
 */
export const SAMPLE_WORKFLOW: WorkflowInput = {
  id: "pedido_demo",
  name: "Aprovação de pedido",
  version: 1,
  description: "Recebe um pedido, consulta estoque e frete em paralelo e decide se precisa de aprovação.",
  nodes: [
    { id: "pedido", type: "trigger.manual", label: "Pedido recebido", position: { x: 0, y: 0 }, config: {} },
    { id: "estoque", type: "utility.wait", label: "Consultar estoque", position: { x: 300, y: -90 }, config: { durationMs: 1400 } },
    { id: "frete", type: "utility.wait", label: "Calcular frete", position: { x: 300, y: 90 }, config: { durationMs: 900 } },
    {
      id: "resumo",
      type: "transform.json",
      label: "Montar resumo",
      position: { x: 600, y: 0 },
      config: { mapping: { cliente: "{{pedido.cliente}}", total: "{{pedido.total}}", itens: "{{pedido.itens}}" } },
    },
    { id: "valor_alto", type: "logic.condition", label: "Acima de R$ 1.000?", position: { x: 900, y: 0 }, config: { expression: "{{resumo.total}} > 1000" } },
    { id: "aprovacao", type: "transform.json", label: "Pedir aprovação", position: { x: 1200, y: -90 }, config: { mapping: { status: "aguardando_aprovacao", total: "{{resumo.total}}" } } },
    { id: "liberar", type: "transform.json", label: "Liberar envio", position: { x: 1200, y: 90 }, config: { mapping: { status: "liberado", cliente: "{{resumo.cliente}}" } } },
  ],
  edges: [
    { id: "e1", source: "pedido", target: "estoque" },
    { id: "e2", source: "pedido", target: "frete" },
    { id: "e3", source: "estoque", target: "resumo" },
    { id: "e4", source: "frete", target: "resumo" },
    { id: "e5", source: "resumo", target: "valor_alto" },
    { id: "e6", source: "valor_alto", target: "aprovacao", sourceHandle: "true" },
    { id: "e7", source: "valor_alto", target: "liberar", sourceHandle: "false" },
  ],
};

export const SAMPLE_PAYLOAD = `{
  "cliente": "Ana Souza",
  "total": 1890.5,
  "itens": 3
}`;
