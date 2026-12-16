import type { NodeOfType } from "@flowforge/shared";
import { NodeExecutionError, type NodeExecutor } from "./executors.js";
import { interpolate } from "./interpolation.js";

// ---------------------------------------------------------------------------
// Porta de provedor de LLM
//
// O core define só o CONTRATO. Implementações concretas (Claude via SDK oficial,
// fakes de teste) vivem em `@flowforge/ai`, de modo que o motor de grafos não
// depende de nenhum SDK externo.
// ---------------------------------------------------------------------------

export interface LlmMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface LlmRequest {
  readonly model: string;
  readonly messages: readonly LlmMessage[];
  readonly system?: string;
  readonly maxTokens: number;
  /** Ajuste de amostragem. Provedores que não aceitam o parâmetro devem ignorá-lo e avisar em `warnings`. */
  readonly temperature?: number;
  /** JSON Schema da saída estruturada. Quando presente, `text` deve ser um JSON que segue o schema. */
  readonly jsonSchema?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export type LlmStopReason = "end_turn" | "max_tokens" | "stop_sequence" | "refusal" | "other";

export interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface LlmResponse {
  readonly text: string;
  /** Modelo que efetivamente respondeu (pode diferir do pedido em caso de fallback). */
  readonly model: string;
  readonly stopReason: LlmStopReason;
  readonly usage: LlmUsage;
  /** Avisos não fatais (ex.: parâmetro ignorado pelo provedor). */
  readonly warnings?: readonly string[];
}

export interface LlmProvider {
  /** Nome curto do provedor (`anthropic`, `fake`…), usado em logs e saídas. */
  readonly name: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export type LlmErrorCode =
  /** Provedor não configurado (ex.: falta a chave de API). */
  | "NOT_CONFIGURED"
  | "AUTHENTICATION"
  | "PERMISSION_DENIED"
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "OVERLOADED"
  | "SERVER_ERROR"
  | "NETWORK"
  | "TIMEOUT"
  | "CANCELLED"
  /** O modelo recusou a solicitação por política de segurança. */
  | "REFUSAL"
  /** A resposta foi cortada por `maxTokens`. */
  | "TRUNCATED"
  /** A resposta não tem o formato esperado (ex.: JSON inválido). */
  | "INVALID_OUTPUT";

const RETRYABLE_LLM_ERRORS: ReadonlySet<LlmErrorCode> = new Set(["RATE_LIMITED", "OVERLOADED", "SERVER_ERROR", "NETWORK", "TIMEOUT"]);

/** Falha tipada de um provedor de LLM. `retryable` indica falhas transitórias (429, 529, 5xx, rede). */
export class LlmError extends Error {
  override readonly name = "LlmError";

  constructor(
    readonly code: LlmErrorCode,
    message: string,
    readonly options: { readonly status?: number; readonly cause?: unknown; readonly details?: Readonly<Record<string, unknown>> } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
  }

  get retryable(): boolean {
    return RETRYABLE_LLM_ERRORS.has(this.code);
  }
}

/** Provedor que sempre falha com `NOT_CONFIGURED`: deixa o erro explícito quando não há chave de API. */
export const createUnconfiguredLlmProvider = (reason: string): LlmProvider => ({
  name: "unconfigured",
  complete: () => Promise.reject(new LlmError("NOT_CONFIGURED", reason)),
});

// ---------------------------------------------------------------------------
// Executor do nó `ai.llm`
// ---------------------------------------------------------------------------

export interface LlmNodeOutput {
  /** Texto da resposta. */
  readonly text: string;
  /** Resposta já convertida, quando o nó define `outputSchema`. */
  readonly data?: unknown;
  readonly model: string;
  readonly provider: string;
  readonly stopReason: LlmStopReason;
  readonly usage: LlmUsage;
  readonly warnings?: readonly string[];
}

export interface LlmExecutorOptions {
  readonly provider: LlmProvider;
  /** `maxTokens` quando o nó não define um. */
  readonly defaultMaxTokens?: number;
}

export const DEFAULT_LLM_MAX_TOKENS = 4096;

const toText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

/** Converte `LlmError` em `NodeExecutionError`, preservando o código e a política de retry. */
export const llmErrorToNodeError = (error: LlmError): NodeExecutionError =>
  new NodeExecutionError(error.code === "CANCELLED" ? "CANCELLED" : "LLM_ERROR", `${error.message} [${error.code}]`, {
    retryable: error.retryable,
    cause: error,
    details: { llmCode: error.code, ...(error.options.status === undefined ? {} : { status: error.options.status }) },
  });

/**
 * `ai.llm`: interpola `prompt` e `systemPrompt` com as saídas dos nós anteriores
 * (`{{id.campo}}`), chama o provedor e devolve `{ text, data?, model, usage… }`.
 *
 * Erros transitórios do provedor (429, sobrecarga, 5xx, rede) viram falhas
 * `retryable`, aproveitando o retry com backoff da fila. Recusa, truncamento e
 * JSON inválido são definitivos.
 */
export const createLlmExecutor =
  (options: LlmExecutorOptions): NodeExecutor<NodeOfType<"ai.llm">> =>
  async ({ node, outputs, signal }) => {
    const config = node.config;
    const prompt = toText(interpolate(config.prompt, outputs));
    const system = config.systemPrompt === undefined ? undefined : toText(interpolate(config.systemPrompt, outputs));

    let response: LlmResponse;
    try {
      response = await options.provider.complete({
        model: config.model,
        messages: [{ role: "user", content: prompt }],
        maxTokens: config.maxTokens ?? options.defaultMaxTokens ?? DEFAULT_LLM_MAX_TOKENS,
        signal,
        ...(system === undefined ? {} : { system }),
        ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
        ...(config.outputSchema === undefined ? {} : { jsonSchema: config.outputSchema }),
      });
    } catch (error) {
      if (error instanceof LlmError) throw llmErrorToNodeError(error);
      if (signal.aborted) throw new NodeExecutionError("CANCELLED", "Execução cancelada", { cause: signal.reason });
      throw error;
    }

    if (response.stopReason === "refusal") {
      throw llmErrorToNodeError(new LlmError("REFUSAL", `O modelo ${response.model} recusou a solicitação do nó "${node.id}"`));
    }
    if (response.stopReason === "max_tokens") {
      throw llmErrorToNodeError(
        new LlmError("TRUNCATED", `A resposta do nó "${node.id}" foi cortada no limite de tokens; aumente maxTokens`),
      );
    }

    let data: unknown;
    if (config.outputSchema !== undefined) {
      try {
        data = JSON.parse(response.text);
      } catch (error) {
        throw new NodeExecutionError("INVALID_OUTPUT", `O nó "${node.id}" esperava JSON (outputSchema), mas a resposta não é JSON válido`, {
          cause: error,
          details: { text: response.text.slice(0, 500) },
        });
      }
    }

    return {
      text: response.text,
      ...(data === undefined ? {} : { data }),
      model: response.model,
      provider: options.provider.name,
      stopReason: response.stopReason,
      usage: response.usage,
      ...(response.warnings === undefined || response.warnings.length === 0 ? {} : { warnings: response.warnings }),
    } satisfies LlmNodeOutput;
  };
