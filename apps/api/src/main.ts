#!/usr/bin/env node
import { createAiRuntime, loadAiConfig } from "@flowforge/ai";
import { createDatabase, PgRunStore, PgWorkflowStore, runMigrations } from "@flowforge/db";
import { createApiMetrics, instrumentLlm, loggerOptions, redisCheck, startTracing } from "@flowforge/observability";
import {
  BullCronScheduler,
  BullDeadLetterQueue,
  BullRunQueue,
  createDeadLetterQueue,
  createRedisConnection,
  createRunsQueue,
  loadConfig,
  readQueueCounts,
  RedisRunEventBus,
  withLiveUpdates,
} from "@flowforge/queue";
import { buildApp } from "./app.js";

const config = loadConfig();
const tracing = startTracing({
  service: "flowforge-api",
  endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  sampleRatio: config.TRACING_SAMPLE_RATIO,
  onWarning: (message) => app.log.warn({ message }, "problema no envio de traces"),
});
const ai = createAiRuntime(loadAiConfig());
const redis = createRedisConnection(config.REDIS_URL);
/** Conexão exclusiva para o modo SUBSCRIBE do Pub/Sub (tempo real). */
const subscriber = createRedisConnection(config.REDIS_URL);
const database = createDatabase(config.DATABASE_URL, { max: config.DATABASE_POOL_MAX });
const prefix = config.FLOWFORGE_PREFIX;
const policy = { maxAttempts: config.RUN_MAX_ATTEMPTS };

const runsQueue = createRunsQueue(redis, prefix);
const deadLetterQueue = createDeadLetterQueue(redis, prefix);

const events = new RedisRunEventBus({ publisher: redis, subscriber, prefix });

const metrics = createApiMetrics({
  queueCounts: () => readQueueCounts(runsQueue, deadLetterQueue),
  onCollectError: (error) => app.log.warn({ err: error }, "não foi possível ler o tamanho das filas"),
});

const app = buildApp({
  workflows: new PgWorkflowStore(database.db),
  runs: withLiveUpdates(new PgRunStore(database.db), events),
  events,
  queue: new BullRunQueue(runsQueue, policy),
  deadLetters: new BullDeadLetterQueue(deadLetterQueue),
  scheduler: new BullCronScheduler(runsQueue, policy),
  maxAttempts: config.RUN_MAX_ATTEMPTS,
  healthChecks: { redis: redisCheck(redis), postgres: () => database.pool.query("select 1") },
  metrics,
  docs: config.API_DOCS === "true",
  logger: loggerOptions({ service: "flowforge-api", level: config.LOG_LEVEL }),
  ai: { provider: instrumentLlm(ai.provider, metrics), configured: ai.configured, model: ai.config.LLM_MODEL },
});

let closing = false;
const shutdown = (signal: string): void => {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, "encerrando API...");
  app
    .close()
    .then(() => Promise.all([runsQueue.close(), deadLetterQueue.close()]))
    .then(() => events.close())
    .then(() => Promise.all([redis.quit(), subscriber.quit()]))
    .then(() => database.close())
    .then(() => tracing.shutdown())
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      app.log.error({ err: error }, "erro ao encerrar");
      process.exit(1);
    });
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

try {
  // Migrações pendentes são aplicadas na subida da API (o worker apenas usa as tabelas).
  await runMigrations(database.db);
  await events.start();
  await app.listen({ host: config.API_HOST, port: config.API_PORT });
  app.log.info({ tracing: tracing.enabled, docs: config.API_DOCS === "true" }, "API pronta");
  if (ai.configured) app.log.info({ provider: ai.provider.name, model: ai.config.LLM_MODEL }, "camada de IA ativa");
  else app.log.warn("camada de IA desligada: defina ANTHROPIC_API_KEY para usar Prompt-to-Workflow e o nó ai.llm");
} catch (error) {
  app.log.error({ err: error }, "falha ao iniciar a API");
  process.exit(1);
}
