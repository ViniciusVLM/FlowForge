import type { NodeOfType, NodeType, WorkflowNode } from "@flowforge/shared";
import { evaluateCondition } from "./expression.js";
import { interpolate } from "./interpolation.js";
import { createLlmExecutor, type LlmExecutorOptions } from "./llm.js";

/** Contexto entregue a cada executor de nó. */
export interface NodeExecutionContext<TNode extends WorkflowNode = WorkflowNode> {
  readonly node: TNode;
  /** Saídas dos nós já concluídos com sucesso, indexadas por id. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** Payload que disparou a execução (corpo do webhook, entrada manual etc.). */
  readonly triggerPayload: unknown;
  /** Cancelamento cooperativo: executores devem repassá-lo a I/O. */
  readonly signal: AbortSignal;
}

export type NodeExecutor<TNode extends WorkflowNode = WorkflowNode> = (context: NodeExecutionContext<TNode>) => Promise<unknown>;

export type ExecutorRegistry = { readonly [T in NodeType]?: NodeExecutor<NodeOfType<T>> };

export type NodeExecutionErrorCode = "UNSUPPORTED_NODE_TYPE" | "HTTP_ERROR" | "LLM_ERROR" | "INVALID_OUTPUT" | "CANCELLED";

/** Falha esperada na execução de um nó. `retryable` orientará o retry da Fase 2. */
export class NodeExecutionError extends Error {
  override readonly name = "NodeExecutionError";

  constructor(
    readonly code: NodeExecutionErrorCode,
    message: string,
    readonly options: { readonly retryable?: boolean; readonly details?: Readonly<Record<string, unknown>>; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
  }

  get retryable(): boolean {
    return this.options.retryable ?? false;
  }
}

// ---------------------------------------------------------------------------
// Executores nativos
// ---------------------------------------------------------------------------

export const triggerExecutor: NodeExecutor = async ({ triggerPayload }) => triggerPayload ?? {};

export interface ConditionOutput {
  readonly result: boolean;
}

export const conditionExecutor: NodeExecutor<NodeOfType<"logic.condition">> = async ({ node, outputs }) => ({
  result: evaluateCondition(node.config.expression, outputs),
}) satisfies ConditionOutput;

export const transformJsonExecutor: NodeExecutor<NodeOfType<"transform.json">> = async ({ node, outputs }) =>
  interpolate(node.config.mapping, outputs);

const abortError = (signal: AbortSignal): NodeExecutionError =>
  new NodeExecutionError("CANCELLED", "Execução cancelada", { cause: signal.reason });

export const waitExecutor: NodeExecutor<NodeOfType<"utility.wait">> = ({ node, signal }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve({ waitedMs: Date.now() - startedAt });
    }, node.config.durationMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** `fetch` do Node esconde a causa real (DNS, conexão recusada…) em `error.cause`. */
const describeNetworkError = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    return `${error.message} (${typeof code === "string" ? `${code}: ` : ""}${cause.message})`;
  }
  return error.message;
};

export interface HttpOutput {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly data: unknown;
}

export interface HttpExecutorOptions {
  /** Injeção do `fetch` (testes, proxies, instrumentação). Padrão: `globalThis.fetch`. */
  readonly fetch?: typeof globalThis.fetch;
}

/** `action.http`: interpola a configuração, faz a requisição e devolve `{ status, headers, data }`. */
export const createHttpExecutor =
  (options: HttpExecutorOptions = {}): NodeExecutor<NodeOfType<"action.http">> =>
  async ({ node, outputs, signal }) => {
    const doFetch = options.fetch ?? globalThis.fetch;
    const config = node.config;
    const url = new URL(String(interpolate(config.url, outputs)));
    for (const [key, value] of Object.entries(config.query)) url.searchParams.set(key, String(interpolate(value, outputs)));

    const headers = new Headers(
      Object.fromEntries(Object.entries(config.headers).map(([key, value]) => [key, String(interpolate(value, outputs))])),
    );
    let body: string | undefined;
    if (config.body !== undefined && config.method !== "GET" && config.method !== "HEAD") {
      const resolved = interpolate(config.body, outputs);
      if (typeof resolved === "string") {
        body = resolved;
      } else {
        body = JSON.stringify(resolved);
        if (!headers.has("content-type")) headers.set("content-type", "application/json");
      }
    }

    let response: Response;
    try {
      response = await doFetch(url, {
        method: config.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]),
      });
    } catch (error) {
      if (signal.aborted) throw abortError(signal);
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      throw new NodeExecutionError(
        "HTTP_ERROR",
        timedOut
          ? `Timeout de ${config.timeoutMs}ms em ${config.method} ${url.origin}${url.pathname}`
          : `Falha de rede em ${config.method} ${url.origin}${url.pathname}: ${describeNetworkError(error)}`,
        { retryable: true, cause: error },
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    let data: unknown = text;
    if (contentType.includes("json") && text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        throw new NodeExecutionError("INVALID_OUTPUT", `Resposta JSON inválida de ${url.origin}${url.pathname}`, { cause: error });
      }
    }

    if (!response.ok) {
      throw new NodeExecutionError("HTTP_ERROR", `HTTP ${response.status} em ${config.method} ${url.origin}${url.pathname}`, {
        // 5xx, 408 e 429 são transitórios; demais 4xx indicam erro de configuração.
        retryable: response.status >= 500 || response.status === 408 || response.status === 429,
        details: { status: response.status, data },
      });
    }

    return { status: response.status, headers: Object.fromEntries(response.headers), data } satisfies HttpOutput;
  };

export interface DefaultExecutorsOptions extends HttpExecutorOptions {
  /**
   * Provedor de LLM para o nó `ai.llm`. Sem ele, executar `ai.llm` falha com
   * `UNSUPPORTED_NODE_TYPE` (a validação do grafo continua funcionando).
   */
  readonly llm?: LlmExecutorOptions;
}

/** Executores nativos. `ai.llm` só é registrado quando há um provedor de LLM configurado. */
export const createDefaultExecutors = (options: DefaultExecutorsOptions = {}): ExecutorRegistry => ({
  "trigger.manual": triggerExecutor,
  "trigger.webhook": triggerExecutor,
  "trigger.cron": triggerExecutor,
  "action.http": createHttpExecutor(options.fetch === undefined ? {} : { fetch: options.fetch }),
  "logic.condition": conditionExecutor,
  "transform.json": transformJsonExecutor,
  "utility.wait": waitExecutor,
  ...(options.llm === undefined ? {} : { "ai.llm": createLlmExecutor(options.llm) }),
});
