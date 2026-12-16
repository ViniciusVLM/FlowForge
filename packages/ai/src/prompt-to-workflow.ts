import { LlmError, validateWorkflow, type ExecutionPlan, type LlmMessage, type LlmProvider, type LlmUsage } from "@flowforge/core";
import { err, ok, parseWorkflow, type Result, type Workflow } from "@flowforge/shared";
import { DEFAULT_CLAUDE_MODEL } from "./anthropic.js";

// ---------------------------------------------------------------------------
// Prompt-to-Workflow
//
// Linguagem natural → JSON do grafo. O modelo NUNCA é a fonte da verdade:
// toda resposta passa pelas mesmas barreiras de um workflow enviado à API
// (forma via Zod do `@flowforge/shared`, regras de grafo via `@flowforge/core`:
// ciclos, handles de condição, referências {{id.campo}} a ancestrais…).
// Se algo falhar, os problemas exatos voltam ao modelo para correção, até
// `maxAttempts` tentativas.
// ---------------------------------------------------------------------------

export const SYSTEM_PROMPT = `Você é o gerador de workflows do FlowForge, uma engine de automação baseada em DAG (grafo acíclico dirigido).
Converta o pedido do usuário em UM documento JSON de workflow. Responda SOMENTE com o JSON, sem texto antes ou depois e sem cercas de código.

## Formato do documento
{
  "id": string,          // identificador: começa com letra; letras, dígitos, "_" ou "-"; até 64 caracteres
  "name": string,        // nome legível, até 200 caracteres
  "version": 1,
  "description": string, // opcional, até 2000 caracteres
  "nodes": Node[],       // pelo menos um
  "edges": Edge[]
}
Node = { "id": identificador, "type": TipoDeNó, "label": string (até 120), "position": { "x": número, "y": número }, "config": objeto }
Edge = { "id": identificador, "source": id do nó de origem, "target": id do nó de destino, "sourceHandle"?: "true" | "false" }

## Tipos de nó e seus "config" (nenhuma chave extra é aceita)
- "trigger.manual": {} — início manual. A saída é o payload enviado ao executar.
- "trigger.webhook": { "path": "/caminho", "method": "POST" } — a saída é { "body", "query", "headers" } da requisição.
- "trigger.cron": { "expression": "0 9 * * 1-5", "timezone"?: "America/Sao_Paulo" } — expressão cron de 5 ou 6 campos.
- "action.http": { "method": "GET"|"POST"|"PUT"|"PATCH"|"DELETE"|"HEAD"|"OPTIONS", "url": string, "headers"?: {..}, "query"?: {..}, "body"?: qualquer, "timeoutMs"?: inteiro }
  Saída: { "status", "headers", "data" }.
- "logic.condition": { "expression": "{{no.campo}} > 100" } — operadores: == != > >= < <= && || ! e parênteses. Saída: { "result": boolean }.
- "transform.json": { "mapping": { "chave": "valor ou {{no.campo}}" } } — a saída é o objeto montado.
- "ai.llm": { "model": "${DEFAULT_CLAUDE_MODEL}", "prompt": string, "systemPrompt"?: string, "maxTokens"?: inteiro, "outputSchema"?: JSON Schema }
  Saída: { "text", "data"? (quando há outputSchema), "model", "usage" }.
- "utility.wait": { "durationMs": inteiro entre 0 e 3600000 }.

## Regras do grafo (verificadas automaticamente)
1. Pelo menos um gatilho (trigger.*). Gatilhos não recebem arestas.
2. Sem ciclos, sem aresta de um nó para ele mesmo, sem arestas duplicadas, e todo nó alcançável a partir de um gatilho.
3. Arestas que saem de "logic.condition" DEVEM ter "sourceHandle": "true" ou "false". Arestas de outros nós NÃO usam sourceHandle.
4. Referências {{id_do_no.caminho}} só podem apontar para nós ANTERIORES no mesmo caminho (ancestrais).
5. ids de nós e arestas são únicos. Prefira ids curtos e descritivos em snake_case (ex.: "buscar_pedido").
6. Escreva labels em português. Para posições, use x crescente da esquerda para a direita (o editor reorganiza depois).
7. Use URLs de exemplo plausíveis quando o usuário não informar uma, e nunca invente credenciais.`;

export interface GenerateWorkflowOptions {
  readonly model?: string;
  /** Tentativas no total (a primeira + correções). Padrão: 3. */
  readonly maxAttempts?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export type GenerationIssueKind = "INVALID_JSON" | "INVALID_SCHEMA" | "INVALID_WORKFLOW";

export interface GenerationIssue {
  readonly code: string;
  readonly path?: string;
  readonly message: string;
}

export interface GenerationAttempt {
  readonly kind: GenerationIssueKind;
  readonly issues: readonly GenerationIssue[];
}

export interface GeneratedWorkflow {
  readonly workflow: Workflow;
  readonly plan: { readonly layers: readonly (readonly string[])[]; readonly triggers: readonly string[] };
  /** Quantas chamadas ao modelo foram necessárias (1 = acertou de primeira). */
  readonly attempts: number;
  /** Problemas corrigidos nas tentativas anteriores (transparência para o usuário). */
  readonly corrections: readonly GenerationAttempt[];
  readonly model: string;
  readonly usage: LlmUsage;
  readonly warnings?: readonly string[];
}

export interface GenerationFailure {
  readonly code: "GENERATION_FAILED";
  readonly message: string;
  readonly attempts: number;
  /** Problemas da última tentativa. */
  readonly last: GenerationAttempt;
  readonly history: readonly GenerationAttempt[];
}

export const DEFAULT_GENERATION_MAX_TOKENS = 16_000;
export const DEFAULT_GENERATION_ATTEMPTS = 3;
const MAX_ISSUES_FED_BACK = 20;

/**
 * Extrai o objeto JSON de uma resposta. Tolera cercas de código e texto ao
 * redor (o prompt pede só JSON, mas a defesa não depende disso).
 */
export const extractJson = (text: string): Result<unknown, string> => {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return err("A resposta não contém um objeto JSON");
  try {
    return ok(JSON.parse(candidate.slice(start, end + 1)) as unknown);
  } catch (error) {
    return err(`JSON malformado: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const LAYER_GAP_X = 280;
const ROW_GAP_Y = 140;

/**
 * Reposiciona os nós pelas camadas topológicas (colunas da esquerda para a
 * direita, ramos paralelos empilhados e centralizados). Independe das posições
 * que o modelo sugeriu, então o canvas abre sempre organizado.
 */
export const layoutWorkflow = (workflow: Workflow, plan: Pick<ExecutionPlan, "layers">): Workflow => {
  const positions = new Map<string, { x: number; y: number }>();
  const tallest = Math.max(1, ...plan.layers.map((layer) => layer.length));
  plan.layers.forEach((layer, column) => {
    const offset = ((tallest - layer.length) * ROW_GAP_Y) / 2;
    layer.forEach((nodeId, row) => positions.set(nodeId, { x: column * LAYER_GAP_X, y: offset + row * ROW_GAP_Y }));
  });
  return {
    ...workflow,
    nodes: workflow.nodes.map((node) => ({ ...node, position: positions.get(node.id) ?? node.position })),
  };
};

const formatIssues = (attempt: GenerationAttempt): string =>
  attempt.issues
    .slice(0, MAX_ISSUES_FED_BACK)
    .map((issue) => `- [${issue.code}]${issue.path ? ` (${issue.path})` : ""} ${issue.message}`)
    .join("\n");

const describeKind: Record<GenerationIssueKind, string> = {
  INVALID_JSON: "não é um JSON válido",
  INVALID_SCHEMA: "não segue o schema de workflow",
  INVALID_WORKFLOW: "viola as regras do grafo",
};

/** O cliente pode omitir `version`; o servidor sempre começa na 1. */
const withVersion = (value: unknown): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? { ...value, version: 1 } : value;

type Check = { readonly ok: true; readonly workflow: Workflow; readonly plan: ExecutionPlan } | { readonly ok: false; readonly attempt: GenerationAttempt };

const check = (text: string): Check => {
  const json = extractJson(text);
  if (!json.ok) return { ok: false, attempt: { kind: "INVALID_JSON", issues: [{ code: "INVALID_JSON", message: json.error }] } };

  const parsed = parseWorkflow(withVersion(json.value));
  if (!parsed.ok) {
    return {
      ok: false,
      attempt: { kind: "INVALID_SCHEMA", issues: parsed.error.map((issue) => ({ code: "INVALID_SCHEMA", path: issue.path, message: issue.message })) },
    };
  }

  const plan = validateWorkflow(parsed.value);
  if (!plan.ok) {
    return { ok: false, attempt: { kind: "INVALID_WORKFLOW", issues: plan.error.map((issue) => ({ code: issue.code, message: issue.message })) } };
  }
  return { ok: true, workflow: parsed.value, plan: plan.value };
};

/**
 * Gera um workflow validado a partir de uma descrição em linguagem natural.
 *
 * - `Ok`: documento que passou por Zod + core, com layout aplicado. Não é salvo:
 *   quem chama decide (o editor abre no canvas para revisão).
 * - `Err(GENERATION_FAILED)`: o modelo não chegou a um grafo válido em `maxAttempts`.
 * - Lança `LlmError` em falhas do provedor (rede, 429, chave inválida, recusa…).
 */
export const generateWorkflow = async (
  provider: LlmProvider,
  description: string,
  options: GenerateWorkflowOptions = {},
): Promise<Result<GeneratedWorkflow, GenerationFailure>> => {
  const prompt = description.trim();
  if (prompt.length === 0) throw new LlmError("BAD_REQUEST", "Descreva o workflow que deseja gerar");

  const model = options.model ?? DEFAULT_CLAUDE_MODEL;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_GENERATION_ATTEMPTS);
  const messages: LlmMessage[] = [{ role: "user", content: `Pedido do usuário:\n<pedido>\n${prompt}\n</pedido>` }];
  const history: GenerationAttempt[] = [];
  const warnings = new Set<string>();
  const usage = { inputTokens: 0, outputTokens: 0 };
  let answeredBy = model;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await provider.complete({
      model,
      system: SYSTEM_PROMPT,
      messages,
      maxTokens: options.maxTokens ?? DEFAULT_GENERATION_MAX_TOKENS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    usage.inputTokens += response.usage.inputTokens;
    usage.outputTokens += response.usage.outputTokens;
    answeredBy = response.model;
    for (const warning of response.warnings ?? []) warnings.add(warning);

    if (response.stopReason === "refusal") throw new LlmError("REFUSAL", "O modelo recusou gerar este workflow");
    if (response.stopReason === "max_tokens") {
      throw new LlmError("TRUNCATED", "A resposta do modelo foi cortada no limite de tokens; simplifique o pedido");
    }

    const result = check(response.text);
    if (result.ok) {
      return ok({
        workflow: layoutWorkflow(result.workflow, result.plan),
        plan: { layers: result.plan.layers, triggers: result.plan.triggerIds },
        attempts: attempt,
        corrections: history,
        model: answeredBy,
        usage,
        ...(warnings.size === 0 ? {} : { warnings: [...warnings] }),
      });
    }

    history.push(result.attempt);
    messages.push(
      { role: "assistant", content: response.text.length > 0 ? response.text : "(resposta vazia)" },
      {
        role: "user",
        content:
          `O documento ${describeKind[result.attempt.kind]}. Corrija TODOS os problemas abaixo e responda novamente apenas com o JSON completo:\n` +
          formatIssues(result.attempt),
      },
    );
  }

  const last = history[history.length - 1] as GenerationAttempt;
  return err({
    code: "GENERATION_FAILED",
    message: `O modelo não produziu um workflow válido em ${maxAttempts} tentativa${maxAttempts === 1 ? "" : "s"} (${describeKind[last.kind]})`,
    attempts: maxAttempts,
    last,
    history,
  });
};
