#!/usr/bin/env node
import { createAiRuntime, loadAiConfig } from "@flowforge/ai";
import { createDefaultExecutors } from "@flowforge/core";
import { createDatabase, PgRunStore, PgWorkflowStore } from "@flowforge/db";
import {
  createLogger,
  createWorkerMetrics,
  instrumentLlm,
  redisCheck,
  startObservabilityServer,
  startTracing,
  type ObservabilityServer,
} from "@flowforge/observability";
import { createRedisConnection, loadConfig, RedisRunEventBus } from "@flowforge/queue";
import { createFlowForgeWorker } from "./worker.js";

const config = loadConfig();
const ai = createAiRuntime(loadAiConfig());
const logger = createLogger({ service: "flowforge-worker", level: config.LOG_LEVEL });
const metrics = createWorkerMetrics();
const tracing = startTracing({
  service: "flowforge-worker",
  endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  sampleRatio: config.TRACING_SAMPLE_RATIO,
  onWarning: (message) => logger.warn({ message }, "problema no envio de traces"),
});
const connection = createRedisConnection(config.REDIS_URL, { forWorker: true });
const database = createDatabase(config.DATABASE_URL, { max: config.DATABASE_POOL_MAX });

const { worker, close } = createFlowForgeWorker({
  connection,
  prefix: config.FLOWFORGE_PREFIX,
  concurrency: config.WORKER_CONCURRENCY,
  runs: new PgRunStore(database.db),
  workflows: new PgWorkflowStore(database.db),
  events: new RedisRunEventBus({ publisher: connection, prefix: config.FLOWFORGE_PREFIX }),
  backoff: {
    baseDelayMs: config.RUN_BACKOFF_BASE_MS,
    maxDelayMs: config.RUN_BACKOFF_MAX_MS,
    jitter: config.RUN_BACKOFF_JITTER,
  },
  logger,
  metrics,
  // Sem chave, o nó ai.llm falha com erro explícito (NOT_CONFIGURED) em vez de "tipo não suportado".
  executors: createDefaultExecutors({
    llm: { provider: instrumentLlm(ai.provider, metrics), defaultMaxTokens: ai.config.LLM_MAX_TOKENS },
  }),
});

worker.on("ready", () =>
  logger.info(
    { tracing: tracing.enabled, concurrency: config.WORKER_CONCURRENCY, prefix: config.FLOWFORGE_PREFIX, ai: ai.configured ? ai.provider.name : "desligada" },
    "worker pronto",
  ),
);

let closing = false;

/** Health checks e métricas. Observabilidade é acessória: se o servidor não subir, o worker continua processando. */
const observability: Promise<ObservabilityServer | undefined> = startObservabilityServer({
  host: config.WORKER_HTTP_HOST,
  port: config.WORKER_HTTP_PORT,
  registry: metrics.registry,
  checks: {
    redis: redisCheck(connection),
    postgres: () => database.pool.query("select 1"),
    worker: async () => {
      if (closing || !worker.isRunning()) throw new Error("o worker não está consumindo a fila");
    },
  },
  onError: (check, error) => logger.warn({ check, err: error }, "dependência indisponível"),
}).then(
  (server) => {
    logger.info({ host: config.WORKER_HTTP_HOST, port: server.port }, "health checks e métricas do worker no ar");
    return server;
  },
  (error: unknown) => {
    logger.error({ err: error }, "servidor de health checks e métricas não subiu");
    return undefined;
  },
);

/** Encerramento gracioso: para de pegar jobs, espera os ativos (que retomam do checkpoint se forem interrompidos). */
const shutdown = (signal: string): void => {
  if (closing) return;
  closing = true;
  logger.info({ signal }, "encerrando worker...");
  close()
    .then(() => observability)
    .then((server) => server?.close())
    .then(() => connection.quit())
    .then(() => database.close())
    .then(() => tracing.shutdown())
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      logger.error({ err: error }, "erro ao encerrar");
      process.exit(1);
    });
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
