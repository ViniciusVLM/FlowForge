#!/usr/bin/env node
import {
  BullCronScheduler,
  BullDeadLetterQueue,
  BullRunQueue,
  createDeadLetterQueue,
  createRedisConnection,
  createRunsQueue,
  loadConfig,
  RedisRunStore,
  RedisWorkflowStore,
} from "@flowforge/queue";
import { buildApp } from "./app.js";

const config = loadConfig();
const redis = createRedisConnection(config.REDIS_URL);
const prefix = config.FLOWFORGE_PREFIX;
const policy = { maxAttempts: config.RUN_MAX_ATTEMPTS };

const runsQueue = createRunsQueue(redis, prefix);
const deadLetterQueue = createDeadLetterQueue(redis, prefix);

const app = buildApp({
  workflows: new RedisWorkflowStore(redis, prefix),
  runs: new RedisRunStore(redis, prefix, { retentionSeconds: config.RUN_RETENTION_HOURS * 3600 }),
  queue: new BullRunQueue(runsQueue, policy),
  deadLetters: new BullDeadLetterQueue(deadLetterQueue),
  scheduler: new BullCronScheduler(runsQueue, policy),
  maxAttempts: config.RUN_MAX_ATTEMPTS,
  healthCheck: async () => (await redis.ping()) === "PONG",
  logger: { level: config.LOG_LEVEL, name: "flowforge-api" },
});

let closing = false;
const shutdown = (signal: string): void => {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, "encerrando API...");
  app
    .close()
    .then(() => Promise.all([runsQueue.close(), deadLetterQueue.close()]))
    .then(() => redis.quit())
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      app.log.error({ err: error }, "erro ao encerrar");
      process.exit(1);
    });
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

try {
  await app.listen({ host: config.API_HOST, port: config.API_PORT });
} catch (error) {
  app.log.error({ err: error }, "falha ao iniciar a API");
  process.exit(1);
}
