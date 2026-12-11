import { Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import {
  BullDeadLetterQueue,
  createBackoffStrategy,
  createDeadLetterQueue,
  QUEUE_NAMES,
  type BackoffPolicy,
  type RunStore,
  type WorkflowStore,
} from "@flowforge/queue";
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
  readonly executors?: ExecutorRegistry;
  readonly maxNodeConcurrency?: number;
  readonly onEvent?: (runId: string, event: RunEvent) => void;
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
  const deps: ProcessorDeps = {
    runs: options.runs,
    workflows: options.workflows,
    deadLetters: new BullDeadLetterQueue(deadLetterQueue),
    logger,
    ...(options.executors === undefined ? {} : { executors: options.executors }),
    ...(options.maxNodeConcurrency === undefined ? {} : { maxNodeConcurrency: options.maxNodeConcurrency }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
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
