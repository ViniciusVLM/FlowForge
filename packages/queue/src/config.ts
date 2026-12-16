import { z } from "zod";

const intFromEnv = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/** Configuração comum a API e worker, lida do ambiente e validada (falha cedo e com mensagem clara). */
export const RuntimeConfigSchema = z.object({
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).default("redis://localhost:6379"),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).default("postgresql://flowforge:flowforge@localhost:5432/flowforge"),
  /** Conexões máximas do pool do PostgreSQL por processo. */
  DATABASE_POOL_MAX: intFromEnv(10, 1, 200),
  /** Prefixo de todas as chaves no Redis (filas BullMQ e stores). Permite isolar ambientes. */
  FLOWFORGE_PREFIX: z.string().regex(/^[A-Za-z0-9_-]+$/).default("flowforge"),
  // Padrão seguro: só a máquina local. Em container/servidor, defina API_HOST=0.0.0.0.
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: intFromEnv(3000, 1, 65_535),
  WORKER_CONCURRENCY: intFromEnv(5, 1, 1000),
  /** Servidor de health checks e métricas do worker. Se a porta estiver ocupada, usa a próxima livre. */
  WORKER_HTTP_HOST: z.string().min(1).default("127.0.0.1"),
  WORKER_HTTP_PORT: intFromEnv(9464, 1, 65_535),
  /** Tentativas por execução (1 = sem retry). */
  RUN_MAX_ATTEMPTS: intFromEnv(5, 1, 50),
  RUN_BACKOFF_BASE_MS: intFromEnv(1000, 1, 3_600_000),
  RUN_BACKOFF_MAX_MS: intFromEnv(60_000, 1, 86_400_000),
  /** Fração aleatória removida do atraso (0 = sem jitter, 1 = "full jitter"). */
  RUN_BACKOFF_JITTER: z.coerce.number().min(0).max(1).default(0.2),
  /** Coletor OTLP/HTTP dos traces (ex.: http://localhost:4318). Vazio = tracing desligado. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.preprocess((value) => (value === "" ? undefined : value), z.url({ protocol: /^https?$/ }).optional()),
  /** Fração dos traces gravados (0 a 1). */
  TRACING_SAMPLE_RATIO: z.coerce.number().min(0).max(1).default(1),
  /** Documentação navegável da API em /docs. */
  API_DOCS: z.enum(["true", "false"]).default("true"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export const loadConfig = (env: Readonly<Record<string, string | undefined>> = process.env): RuntimeConfig => {
  const parsed = RuntimeConfigSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`).join("\n");
    throw new ConfigError(`Configuração inválida:\n${details}`);
  }
  if (parsed.data.RUN_BACKOFF_MAX_MS < parsed.data.RUN_BACKOFF_BASE_MS) {
    throw new ConfigError("Configuração inválida:\n  - RUN_BACKOFF_MAX_MS deve ser >= RUN_BACKOFF_BASE_MS");
  }
  return parsed.data;
};
