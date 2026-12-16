import type { NodeType } from "@flowforge/shared";

export type NodeCategory = "trigger" | "action" | "logic" | "data" | "ai" | "utility";

export type FieldSpec =
  | { readonly key: string; readonly label: string; readonly kind: "text"; readonly placeholder?: string; readonly help?: string; readonly mono?: boolean }
  | { readonly key: string; readonly label: string; readonly kind: "textarea"; readonly placeholder?: string; readonly help?: string; readonly mono?: boolean }
  | { readonly key: string; readonly label: string; readonly kind: "number"; readonly placeholder?: string; readonly help?: string; readonly min?: number; readonly max?: number; readonly step?: number }
  | { readonly key: string; readonly label: string; readonly kind: "select"; readonly options: readonly string[]; readonly help?: string }
  | { readonly key: string; readonly label: string; readonly kind: "json"; readonly placeholder?: string; readonly help?: string };

export interface NodeSpec {
  readonly type: NodeType;
  readonly title: string;
  readonly category: NodeCategory;
  /** Uma frase sobre o que o nó faz, do ponto de vista de quem monta o fluxo. */
  readonly summary: string;
  readonly defaultLabel: string;
  /** Prefixo do id gerado (`http_1`, `http_2`…). */
  readonly idPrefix: string;
  readonly defaultConfig: Readonly<Record<string, unknown>>;
  readonly fields: readonly FieldSpec[];
  /** Saídas nomeadas (ex.: `true`/`false` na condição). Vazio = uma saída padrão. */
  readonly outputs: readonly string[];
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

export const CATEGORIES: readonly { readonly id: NodeCategory; readonly title: string }[] = [
  { id: "trigger", title: "Gatilhos" },
  { id: "action", title: "Integrações" },
  { id: "logic", title: "Decisões" },
  { id: "data", title: "Dados" },
  { id: "ai", title: "IA" },
  { id: "utility", title: "Utilidades" },
];

export const NODE_SPECS: Readonly<Record<NodeType, NodeSpec>> = {
  "trigger.manual": {
    type: "trigger.manual",
    title: "Início manual",
    category: "trigger",
    summary: "Começa o fluxo quando você clica em Executar ou chama a API.",
    defaultLabel: "Início manual",
    idPrefix: "inicio",
    defaultConfig: {},
    fields: [],
    outputs: [],
  },
  "trigger.webhook": {
    type: "trigger.webhook",
    title: "Webhook",
    category: "trigger",
    summary: "Começa o fluxo quando um sistema externo chama a URL do webhook.",
    defaultLabel: "Webhook recebido",
    idPrefix: "webhook",
    defaultConfig: { method: "POST", path: "/novo-evento" },
    fields: [
      { key: "method", label: "Método", kind: "select", options: HTTP_METHODS },
      { key: "path", label: "Caminho", kind: "text", mono: true, placeholder: "/pedidos/novo", help: "A URL final fica em /webhooks seguido deste caminho." },
    ],
    outputs: [],
  },
  "trigger.cron": {
    type: "trigger.cron",
    title: "Agendamento",
    category: "trigger",
    summary: "Começa o fluxo em horários fixos, usando uma expressão cron.",
    defaultLabel: "Todo dia às 8h",
    idPrefix: "agenda",
    defaultConfig: { expression: "0 8 * * *", timezone: "America/Sao_Paulo" },
    fields: [
      { key: "expression", label: "Expressão cron", kind: "text", mono: true, placeholder: "0 8 * * 1-5", help: "Minuto, hora, dia do mês, mês e dia da semana." },
      { key: "timezone", label: "Fuso horário", kind: "text", placeholder: "America/Sao_Paulo" },
    ],
    outputs: [],
  },
  "action.http": {
    type: "action.http",
    title: "Requisição HTTP",
    category: "action",
    summary: "Chama uma API externa e entrega o status e a resposta ao próximo passo.",
    defaultLabel: "Chamar API",
    idPrefix: "http",
    defaultConfig: { method: "GET", url: "https://api.exemplo.com/recurso" },
    fields: [
      { key: "method", label: "Método", kind: "select", options: HTTP_METHODS },
      { key: "url", label: "URL", kind: "text", mono: true, placeholder: "https://api.exemplo.com/{{inicio.id}}" },
      { key: "headers", label: "Cabeçalhos", kind: "json", placeholder: '{ "Authorization": "Bearer ..." }' },
      { key: "query", label: "Parâmetros da URL", kind: "json", placeholder: '{ "pagina": "1" }' },
      { key: "body", label: "Corpo", kind: "json", placeholder: '{ "total": "{{calculo.total}}" }' },
      { key: "timeoutMs", label: "Tempo limite (ms)", kind: "number", min: 1, max: 300000, step: 1000 },
    ],
    outputs: [],
  },
  "logic.condition": {
    type: "logic.condition",
    title: "Condição",
    category: "logic",
    summary: "Segue pelo caminho Sim ou Não conforme uma comparação.",
    defaultLabel: "Valor alto?",
    idPrefix: "condicao",
    defaultConfig: { expression: "{{inicio.valor}} > 100" },
    fields: [
      { key: "expression", label: "Expressão", kind: "text", mono: true, placeholder: "{{pedido.total}} >= 500 && {{cliente.vip}} == true" },
    ],
    outputs: ["true", "false"],
  },
  "transform.json": {
    type: "transform.json",
    title: "Montar dados",
    category: "data",
    summary: "Monta um novo objeto a partir das saídas dos passos anteriores.",
    defaultLabel: "Montar resposta",
    idPrefix: "dados",
    defaultConfig: { mapping: { ok: true } },
    fields: [{ key: "mapping", label: "Objeto de saída", kind: "json", placeholder: '{ "cliente": "{{http.data.nome}}" }', help: "Cada valor pode usar {{id_do_no.campo}}." }],
    outputs: [],
  },
  "ai.llm": {
    type: "ai.llm",
    title: "Modelo de linguagem",
    category: "ai",
    summary: "Envia um prompt ao Claude e usa a resposta (texto ou JSON estruturado) nos próximos passos.",
    defaultLabel: "Resumir com IA",
    idPrefix: "llm",
    defaultConfig: { model: "claude-opus-5-5", prompt: "Resuma: {{inicio.texto}}" },
    fields: [
      { key: "model", label: "Modelo", kind: "text", mono: true, help: "Padrão: claude-opus-5-5 (o mais recente)." },
      { key: "systemPrompt", label: "Instruções do sistema", kind: "textarea" },
      { key: "prompt", label: "Prompt", kind: "textarea", placeholder: "Classifique o pedido {{inicio.id}}...", help: "Use {{id_do_no.campo}} para incluir dados dos passos anteriores." },
      { key: "maxTokens", label: "Máximo de tokens", kind: "number", min: 1, max: 128000, step: 1, help: "Vazio = padrão do worker (LLM_MAX_TOKENS)." },
      {
        key: "outputSchema",
        label: "Saída estruturada (JSON Schema)",
        kind: "json",
        placeholder: '{ "type": "object", "properties": { "urgente": { "type": "boolean" } }, "required": ["urgente"], "additionalProperties": false }',
        help: "Opcional. Com schema, a resposta vira JSON em {{id.data}}; sem ele, o texto fica em {{id.text}}.",
      },
    ],
    outputs: [],
  },
  "utility.wait": {
    type: "utility.wait",
    title: "Esperar",
    category: "utility",
    summary: "Pausa este ramo por um tempo fixo antes de continuar.",
    defaultLabel: "Esperar 1s",
    idPrefix: "espera",
    defaultConfig: { durationMs: 1000 },
    fields: [{ key: "durationMs", label: "Duração (ms)", kind: "number", min: 0, max: 3600000, step: 100 }],
    outputs: [],
  },
};

export const OUTPUT_LABELS: Readonly<Record<string, string>> = { true: "Sim", false: "Não" };

export const specOf = (type: NodeType): NodeSpec => NODE_SPECS[type];

export const isTrigger = (type: NodeType): boolean => NODE_SPECS[type].category === "trigger";

/** Próximo id livre com o prefixo do tipo (`http_1`, `http_2`…). */
export const nextNodeId = (type: NodeType, existing: Iterable<string>): string => {
  const taken = new Set(existing);
  const prefix = NODE_SPECS[type].idPrefix;
  for (let index = 1; ; index += 1) {
    const candidate = `${prefix}_${index}`;
    if (!taken.has(candidate)) return candidate;
  }
};
