/** Nome da estratégia registrada no worker e usada nos jobs (`backoff: { type }`). */
export const BACKOFF_TYPE = "flowforge-exponential";

export interface BackoffPolicy {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** 0..1 — fração máxima do atraso removida aleatoriamente para espalhar retentativas. */
  readonly jitter: number;
}

/**
 * Exponential backoff com teto e jitter:
 *
 *   atraso(n) = min(max, base · 2^(n−1)) · (1 − jitter · aleatório)
 *
 * `attemptsMade` é o número de falhas já ocorridas (1 após a primeira).
 * O jitter evita que muitas execuções que falharam juntas (ex.: API externa caiu)
 * voltem todas no mesmo instante e derrubem o serviço de novo ("thundering herd").
 */
export const computeBackoffDelay = (attemptsMade: number, policy: BackoffPolicy, random: () => number = Math.random): number => {
  const exponent = Math.max(0, Math.floor(attemptsMade) - 1);
  // 2^exponent cresce rápido: limitar o expoente evita Infinity antes do teto.
  const raw = policy.baseDelayMs * 2 ** Math.min(exponent, 52);
  const capped = Math.min(policy.maxDelayMs, raw);
  const jitter = Math.min(1, Math.max(0, policy.jitter));
  return Math.round(capped * (1 - jitter * random()));
};

/** Estratégia no formato do BullMQ (`settings.backoffStrategy`). */
export const createBackoffStrategy =
  (policy: BackoffPolicy, random?: () => number) =>
  (attemptsMade: number, type?: string): number =>
    // -1 diz ao BullMQ para não tentar de novo: tipos desconhecidos não são nossos.
    type === BACKOFF_TYPE ? computeBackoffDelay(attemptsMade, policy, random) : -1;
