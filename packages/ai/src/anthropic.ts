import Anthropic from "@anthropic-ai/sdk";
import { LlmError, type LlmProvider, type LlmRequest, type LlmResponse, type LlmStopReason } from "@flowforge/core";

/** Modelo padrão: o Claude mais recente da linha Opus. */
export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

/** Subconjunto do cliente do SDK que o provedor usa (permite injetar um fake nos testes). */
export interface ClaudeMessagesClient {
  readonly beta: {
    readonly messages: {
      create(params: CreateParams, options?: { signal?: AbortSignal | undefined }): PromiseLike<BetaMessage>;
    };
  };
}

export interface ClaudeProviderOptions {
  /** Chave da API. Sem ela (e sem `client`), o SDK resolve as credenciais do ambiente. */
  readonly apiKey?: string;
  /** Cliente pronto (testes, proxies). Tem precedência sobre `apiKey`. */
  readonly client?: ClaudeMessagesClient;
  /** Esforço de raciocínio padrão. Omitido = padrão do modelo. */
  readonly effort?: ClaudeEffort;
  /**
   * Fallback no servidor quando o modelo recusa por política (beta `server-side-fallback`).
   * Padrão: `true` (usa a configuração padrão do modelo).
   */
  readonly refusalFallback?: boolean;
  /** Tentativas automáticas do SDK em 429/5xx/rede. Padrão: 2. */
  readonly maxRetries?: number;
  /** Timeout por requisição, em ms. Padrão: 10 minutos (o do SDK). */
  readonly timeoutMs?: number;
}

const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

const TEMPERATURE_WARNING =
  "temperature ignorada: a API atual da Claude não aceita parâmetros de amostragem (temperature/top_p/top_k)";

const mapStopReason = (reason: BetaMessage["stop_reason"]): LlmStopReason => {
  switch (reason) {
    case "end_turn":
    case "max_tokens":
    case "stop_sequence":
    case "refusal":
      return reason;
    default:
      return "other";
  }
};

/** Traduz os erros tipados do SDK para `LlmError` (código estável + política de retry). */
export const toLlmError = (error: unknown, signal?: AbortSignal): LlmError => {
  if (error instanceof LlmError) return error;
  if (error instanceof Anthropic.APIUserAbortError || signal?.aborted === true) {
    return new LlmError("CANCELLED", "Chamada ao modelo cancelada", { cause: error });
  }
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new LlmError("TIMEOUT", "Tempo esgotado ao chamar a API da Claude", { cause: error });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new LlmError("NETWORK", `Falha de rede ao chamar a API da Claude: ${error.message}`, { cause: error });
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return new LlmError("AUTHENTICATION", "Chave da API da Claude inválida ou ausente (ANTHROPIC_API_KEY)", { status: 401, cause: error });
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new LlmError("PERMISSION_DENIED", `Sem permissão na API da Claude: ${error.message}`, { status: 403, cause: error });
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new LlmError("NOT_FOUND", `Recurso não encontrado na API da Claude (modelo existe?): ${error.message}`, { status: 404, cause: error });
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new LlmError("RATE_LIMITED", "Limite de requisições da API da Claude atingido", { status: 429, cause: error });
  }
  if (error instanceof Anthropic.OverloadedError) {
    return new LlmError("OVERLOADED", "API da Claude sobrecarregada no momento", { status: error.status, cause: error });
  }
  if (error instanceof Anthropic.InternalServerError) {
    return new LlmError("SERVER_ERROR", `Erro ${error.status} na API da Claude`, { status: error.status, cause: error });
  }
  if (error instanceof Anthropic.APIError) {
    const status = typeof error.status === "number" ? error.status : undefined;
    return new LlmError("BAD_REQUEST", `Requisição rejeitada pela API da Claude: ${error.message}`, {
      ...(status === undefined ? {} : { status }),
      cause: error,
    });
  }
  return new LlmError("NETWORK", `Falha inesperada ao chamar a API da Claude: ${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });
};

/**
 * Provedor padrão do FlowForge: Claude via SDK oficial (`@anthropic-ai/sdk`).
 *
 * - Pensamento adaptativo é o padrão dos modelos atuais; `effort` controla a profundidade.
 * - Parâmetros de amostragem (`temperature`) não existem mais na API: são ignorados com aviso.
 * - `jsonSchema` vira saída estruturada (`output_config.format`), garantindo JSON válido.
 * - Recusas por política usam o fallback no servidor (opt-out via `refusalFallback: false`).
 */
export class ClaudeLlmProvider implements LlmProvider {
  readonly name = "anthropic";
  private readonly client: ClaudeMessagesClient;

  constructor(private readonly options: ClaudeProviderOptions = {}) {
    this.client =
      options.client ??
      new Anthropic({
        ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
        maxRetries: options.maxRetries ?? 2,
        ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
      });
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const warnings: string[] = [];
    if (request.temperature !== undefined) warnings.push(TEMPERATURE_WARNING);

    const outputConfig: NonNullable<CreateParams["output_config"]> = {
      ...(this.options.effort === undefined ? {} : { effort: this.options.effort }),
      ...(request.jsonSchema === undefined ? {} : { format: { type: "json_schema" as const, schema: { ...request.jsonSchema } } }),
    };
    const fallback = this.options.refusalFallback ?? true;

    const params: CreateParams = {
      model: request.model,
      max_tokens: request.maxTokens,
      messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
      ...(request.system === undefined ? {} : { system: request.system }),
      ...(Object.keys(outputConfig).length === 0 ? {} : { output_config: outputConfig }),
      ...(fallback ? { betas: [SERVER_SIDE_FALLBACK_BETA], fallbacks: "default" as const } : {}),
    };

    let message: BetaMessage;
    try {
      message = await this.client.beta.messages.create(params, { signal: request.signal });
    } catch (error) {
      throw toLlmError(error, request.signal);
    }

    const text = message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("")
      .trim();

    return {
      text,
      model: message.model,
      stopReason: mapStopReason(message.stop_reason),
      usage: { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens },
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  }
}
