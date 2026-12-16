import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import type { DeadLetterReason, TriggerKind } from "@flowforge/shared";
import { withTimeout } from "./health.js";

/*
 * Regra de cardinalidade: rótulos só recebem valores de conjuntos pequenos e fechados
 * (rota registrada, tipo de nó, status…). Ids de workflow, de execução e de nó NÃO viram
 * rótulo; para o detalhe por workflow existe `GET /workflows/:id/metrics`, calculado no banco.
 */

export interface MetricsOptions {
  /** Métricas do processo Node (CPU, memória, event loop). Padrão: ligadas. */
  readonly processMetrics?: boolean;
}

const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
/** De milissegundos (transformações) a minutos (LLM, delays). */
const WORK_BUCKETS = [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900];

const createRegistry = (options: MetricsOptions): Registry => {
  const registry = new Registry();
  if (options.processMetrics !== false) collectDefaultMetrics({ register: registry });
  return registry;
};

// ---------------------------------------------------------------------------
// LLM (API e worker)
// ---------------------------------------------------------------------------

export interface LlmCall {
  readonly provider: string;
  /** `success` ou o código do `LlmError`. */
  readonly outcome: string;
  readonly durationMs: number;
  /** Só quando houve resposta: o nome do modelo vem do provedor, não do que o usuário digitou. */
  readonly response?: { readonly model: string; readonly inputTokens: number; readonly outputTokens: number };
}

export interface LlmMetrics {
  llmCall(call: LlmCall): void;
}

const createLlmMetrics = (registry: Registry): LlmMetrics => {
  const registers = [registry];
  const duration = new Histogram({
    name: "flowforge_llm_request_duration_seconds",
    help: "Duração das chamadas ao provedor de LLM",
    labelNames: ["provider", "outcome"] as const,
    buckets: WORK_BUCKETS,
    registers,
  });
  const tokens = new Counter({
    name: "flowforge_llm_tokens_total",
    help: "Tokens consumidos, por modelo e direção",
    labelNames: ["provider", "model", "direction"] as const,
    registers,
  });
  return {
    llmCall: ({ provider, outcome, durationMs, response }) => {
      duration.observe({ provider, outcome }, durationMs / 1000);
      if (response === undefined) return;
      tokens.inc({ provider, model: response.model, direction: "input" }, response.inputTokens);
      tokens.inc({ provider, model: response.model, direction: "output" }, response.outputTokens);
    },
  };
};

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

export interface HttpRequestSample {
  readonly method: string;
  /** Padrão da rota (`/runs/:id`), nunca a URL real. `undefined` = rota inexistente. */
  readonly route: string | undefined;
  readonly statusCode: number;
  readonly durationMs: number;
}

/** Jobs por estado, por fila: `{ runs: { waiting: 3, active: 1 } }`. */
export type QueueCounts = Readonly<Record<string, Readonly<Record<string, number>>>>;

export interface ApiMetricsOptions extends MetricsOptions {
  /** Lido a cada coleta do Prometheus. Se falhar, a métrica some da coleta em vez de mostrar um valor velho. */
  readonly queueCounts?: () => Promise<QueueCounts>;
  readonly queueTimeoutMs?: number;
  readonly onCollectError?: (error: unknown) => void;
}

export interface ApiMetrics extends LlmMetrics {
  readonly registry: Registry;
  httpRequest(sample: HttpRequestSample): void;
  runEnqueued(triggerKind: TriggerKind): void;
}

export const createApiMetrics = (options: ApiMetricsOptions = {}): ApiMetrics => {
  const registry = createRegistry(options);
  const registers = [registry];
  const http = new Histogram({
    name: "flowforge_http_request_duration_seconds",
    help: "Duração das requisições HTTP",
    labelNames: ["method", "route", "status_code"] as const,
    buckets: HTTP_BUCKETS,
    registers,
  });
  const enqueued = new Counter({
    name: "flowforge_runs_enqueued_total",
    help: "Execuções enfileiradas pela API (as do Cron são criadas no worker)",
    labelNames: ["trigger_kind"] as const,
    registers,
  });
  const { queueCounts } = options;
  if (queueCounts !== undefined) {
    new Gauge({
      name: "flowforge_queue_jobs",
      help: "Jobs em cada fila, por estado (delayed inclui o próximo disparo de cada Cron)",
      labelNames: ["queue", "state"] as const,
      registers,
      async collect() {
        this.reset();
        try {
          const counts = await withTimeout(queueCounts(), options.queueTimeoutMs ?? 2000, "contagem das filas");
          for (const [queue, states] of Object.entries(counts)) {
            for (const [state, count] of Object.entries(states)) this.set({ queue, state }, count);
          }
        } catch (error) {
          options.onCollectError?.(error);
        }
      },
    });
  }
  return {
    registry,
    ...createLlmMetrics(registry),
    httpRequest: ({ method, route, statusCode, durationMs }) =>
      http.observe({ method, route: route ?? "desconhecida", status_code: String(statusCode) }, durationMs / 1000),
    runEnqueued: (triggerKind) => enqueued.inc({ trigger_kind: triggerKind }),
  };
};

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/**
 * - `succeeded`: a execução terminou bem;
 * - `retrying`: falha transitória, volta para a fila;
 * - `dead_lettered`: falha definitiva;
 * - `error`: falha de infraestrutura fora do fluxo normal.
 */
export type AttemptOutcome = "succeeded" | "retrying" | "dead_lettered" | "error";

export interface RunMetrics {
  attemptFinished(outcome: AttemptOutcome, durationMs: number): void;
  runFinished(status: "succeeded" | "failed", triggerKind: TriggerKind): void;
  nodeFinished(nodeType: string, status: "succeeded" | "failed", durationMs: number): void;
  deadLettered(reason: DeadLetterReason): void;
  /** Tempo entre a criação da execução e o início da primeira tentativa. */
  queueWait(durationMs: number): void;
}

export interface WorkerMetrics extends RunMetrics, LlmMetrics {
  readonly registry: Registry;
}

export const createWorkerMetrics = (options: MetricsOptions = {}): WorkerMetrics => {
  const registry = createRegistry(options);
  const registers = [registry];
  const attempts = new Histogram({
    name: "flowforge_run_attempt_duration_seconds",
    help: "Duração de cada tentativa de execução, por desfecho (retrying = retry com backoff)",
    labelNames: ["outcome"] as const,
    buckets: WORK_BUCKETS,
    registers,
  });
  const runs = new Counter({
    name: "flowforge_runs_finished_total",
    help: "Execuções encerradas, por status final e gatilho",
    labelNames: ["status", "trigger_kind"] as const,
    registers,
  });
  const nodes = new Histogram({
    name: "flowforge_node_duration_seconds",
    help: "Duração de cada nó executado, por tipo",
    labelNames: ["node_type", "status"] as const,
    buckets: WORK_BUCKETS,
    registers,
  });
  const deadLetters = new Counter({
    name: "flowforge_dead_letters_total",
    help: "Execuções enviadas para a Dead Letter Queue, por motivo",
    labelNames: ["reason"] as const,
    registers,
  });
  const queueWait = new Histogram({
    name: "flowforge_run_queue_wait_seconds",
    help: "Espera na fila até a primeira tentativa",
    buckets: WORK_BUCKETS,
    registers,
  });
  return {
    registry,
    ...createLlmMetrics(registry),
    attemptFinished: (outcome, durationMs) => attempts.observe({ outcome }, durationMs / 1000),
    runFinished: (status, triggerKind) => runs.inc({ status, trigger_kind: triggerKind }),
    nodeFinished: (nodeType, status, durationMs) => nodes.observe({ node_type: nodeType, status }, durationMs / 1000),
    deadLettered: (reason) => deadLetters.inc({ reason }),
    queueWait: (durationMs) => queueWait.observe(Math.max(0, durationMs) / 1000),
  };
};
