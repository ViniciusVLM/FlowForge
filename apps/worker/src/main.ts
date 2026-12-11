#!/usr/bin/env node
import { pino } from "pino";
import { createRedisConnection, loadConfig } from "@flowforge/queue";
import { createFlowForgeWorker } from "./worker.js";

const config = loadConfig();
const logger = pino({ name: "flowforge-worker", level: config.LOG_LEVEL });
const connection = createRedisConnection(config.REDIS_URL, { forWorker: true });

const { worker, close } = createFlowForgeWorker({
  connection,
  prefix: config.FLOWFORGE_PREFIX,
  concurrency: config.WORKER_CONCURRENCY,
  retentionSeconds: config.RUN_RETENTION_HOURS * 3600,
  backoff: {
    baseDelayMs: config.RUN_BACKOFF_BASE_MS,
    maxDelayMs: config.RUN_BACKOFF_MAX_MS,
    jitter: config.RUN_BACKOFF_JITTER,
  },
  logger,
});

worker.on("ready", () => logger.info({ concurrency: config.WORKER_CONCURRENCY, prefix: config.FLOWFORGE_PREFIX }, "worker pronto"));

/** Encerramento gracioso: para de pegar jobs, espera os ativos (que retomam do checkpoint se forem interrompidos). */
let closing = false;
const shutdown = (signal: string): void => {
  if (closing) return;
  closing = true;
  logger.info({ signal }, "encerrando worker...");
  close()
    .then(() => connection.quit())
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      logger.error({ err: error }, "erro ao encerrar");
      process.exit(1);
    });
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
