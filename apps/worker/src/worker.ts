import { Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import {
  BullDeadLetterQueue,
  createBackoffStrategy,
  createDeadLetterQueue,
  QUEUE_NAMES,
  withLiveUpdates,
  type BackoffPolicy,
  type RunEventBus,
  type RunStore,
  type WorkflowStore,
} from "@flowforge/queue";
import type { RunMetrics } from "@flowforge/observability";
import type { RunJobData } from "@flowforge/shared";
import type { ExecutorRegistry, RunEvent } from "@flowforge/core";
import { handleFailedJob, processRunJob, type Logger, type ProcessorDeps, type RunOutcome } from "./processor.js";

export interface FlowForgeWorkerOptions {
  /** Conexão com `maxRetriesPerRequest: null` (ver `createRedisConnection({ forWorker: true })`). */
  readonly connection: Redis;
  readonly prefix: string;
  /** Execuções simultâneas neste processo. */
  readonly concurrency: number;
  readonly backoff: BackoffPolicy;
  /** Persistência (PostgreSQL em produção; memória nos testes). */
  readonly runs: RunStore;
  readonly workflows: WorkflowStore;
  readonly logger: Logger;
  readonly metrics?: RunMetrics;
  readonly executors?: ExecutorRegistry;
  readonly maxNodeConcurrency?: number;
  readonly onEvent?: (runId: string, event: RunEvent, workflowId: string) => void;
  /** Tempo real: publica eventos de nós e mudanças de status (o canvas acompanha ao vivo). */
  readonly events?: RunEventBus;
  /** Para testes: aleatoriedade do jitter. */
  readonly random?: () => number;
}

export interface FlowForgeWorker {
  readonly worker: Worker<RunJobData, RunOutcome>;
  readonly deps: ProcessorDeps;
  close(): Promise<void>;
}

/**
 * Monta um worker BullMQ desacoplado da API: só precisa do Redis e do banco. Rode quantos
 * processos quiser — o BullMQ garante que cada job é entregue a um worker por vez.
 */
export const createFlowForgeWorker = (options: FlowForgeWorkerOptions): FlowForgeWorker => {
  const { connection, prefix, logger } = options;
  const deadLetterQueue = createDeadLetterQueue(connection, prefix);
  const { events } = options;
  const reportLiveError = (error: unknown): void => logger.warn({ err: error }, "falha ao publicar evento em tempo real");
  const onEvent =
    events === undefined
      ? options.onEvent
      : (runId: string, event: RunEvent, workflowId: string): void => {
          options.onEvent?.(runId, event, workflowId);
          events.publish({ type: "run.event", runId, workflowId, event }).catch(reportLiveError);
        };
  const deps: ProcessorDeps = {
    runs: events === undefined ? options.runs : withLiveUpdates(options.runs, events, reportLiveError),
    workflows: options.workflows,
    deadLetters: new BullDeadLetterQueue(deadLetterQueue),
    logger,
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
    ...(options.executors === undefined ? {} : { executors: options.executors }),
    ...(options.maxNodeConcurrency === undefined ? {} : { maxNodeConcurrency: options.maxNodeConcurrency }),
    ...(onEvent === undefined ? {} : { onEvent }),
  };

  const worker = new Worker<RunJobData, RunOutcome>(
    QUEUE_NAMES.runs,
    (job: Job<RunJobData, RunOutcome>, _token?: string, signal?: AbortSignal) => processRunJob(job, deps, signal),
    {
      connection,
      prefix,
      concurrency: options.concurrency,
      settings: { backoffStrategy: createBackoffStrategy(options.backoff, options.random) },
    },
  );

  worker.on("failed", (job, error) => {
    if (!job) return;
    handleFailedJob(job, error, deps).catch((cause: unknown) =>
      logger.error({ jobId: job.id, err: cause }, "falha ao registrar job falho na DLQ"),
    );
  });
  worker.on("error", (error) => logger.error({ err: error }, "erro no worker"));

  return {
    worker,
    deps,
    close: async () => {
      await worker.close();
      await deadLetterQueue.close();
    },
  };
};
