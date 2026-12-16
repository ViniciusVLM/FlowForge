/** Verifica uma dependência: resolve se está ok, rejeita se não está. */
export type HealthCheck = () => Promise<unknown>;
export type HealthChecks = Readonly<Record<string, HealthCheck>>;

export interface HealthReport {
  readonly status: "ok" | "degraded";
  readonly checks: Readonly<Record<string, { readonly status: "ok" | "error"; readonly durationMs: number }>>;
}

export interface HealthOptions {
  /** Uma dependência travada conta como falha depois deste tempo. */
  readonly timeoutMs?: number;
  /** A causa vai para o log, nunca para a resposta HTTP (pode conter endereços internos). */
  readonly onError?: (name: string, error: unknown) => void;
}

export const DEFAULT_HEALTH_TIMEOUT_MS = 2000;

/** Rejeita se a promessa não terminar a tempo (a operação original não é cancelada). */
export const withTimeout = async <T>(operation: Promise<T>, timeoutMs: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} não respondeu em ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** Roda todas as verificações em paralelo. Nunca rejeita. */
export const checkHealth = async (checks: HealthChecks, options: HealthOptions = {}): Promise<HealthReport> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const results = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      const startedAt = performance.now();
      let status: "ok" | "error" = "ok";
      try {
        await withTimeout(Promise.resolve().then(check), timeoutMs, name);
      } catch (error) {
        status = "error";
        options.onError?.(name, error);
      }
      return [name, { status, durationMs: Math.round(performance.now() - startedAt) }] as const;
    }),
  );
  return {
    status: results.every(([, result]) => result.status === "ok") ? "ok" : "degraded",
    checks: Object.fromEntries(results),
  };
};

/**
 * PING que falha na hora se a conexão estiver caída: sem isso, conexões de worker
 * (que esperam a reconexão para sempre) acumulariam um PING pendente por verificação.
 */
export const redisCheck =
  (redis: { readonly status: string; ping(): Promise<string> }): HealthCheck =>
  async () => {
    if (redis.status !== "ready") throw new Error(`conexão com o Redis está "${redis.status}"`);
    await redis.ping();
  };
