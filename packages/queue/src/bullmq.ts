import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import { DeadLetterEntrySchema, type DeadLetterEntry, type RunJobData, type Workflow } from "@flowforge/shared";
import { BACKOFF_TYPE } from "./backoff.js";
import { cronScheduleId, cronSchedulesOf, parseCron } from "./cron.js";
import type { CronSchedule, CronScheduler, DeadLetterQueue, RunQueue } from "./ports.js";

/** Nomes das filas (o BullMQ não aceita ":" em nomes de fila). */
export const QUEUE_NAMES = {
  runs: "runs",
  deadLetter: "dead-letter",
} as const;

export const RUN_JOB_NAME = "run";
export const DEAD_LETTER_JOB_NAME = "dead-letter";

export interface RedisConnectionOptions {
  /** Workers usam comandos bloqueantes: o BullMQ exige `maxRetriesPerRequest: null`. */
  readonly forWorker?: boolean;
}

export const createRedisConnection = (url: string, options: RedisConnectionOptions = {}): Redis =>
  new Redis(url, {
    // Produtores (API) falham rápido se o Redis cair; workers esperam a reconexão.
    maxRetriesPerRequest: options.forWorker === true ? null : 3,
    enableReadyCheck: true,
  });

export interface RunJobPolicy {
  readonly maxAttempts: number;
  /** Por quanto tempo jobs concluídos/falhos ficam visíveis no BullMQ (o estado durável fica no RunStore). */
  readonly keepJobsSeconds?: number;
}

/** Opções de cada job de execução: retry com a estratégia de backoff exponencial do FlowForge. */
export const runJobOptions = (policy: RunJobPolicy): JobsOptions => {
  const age = policy.keepJobsSeconds ?? 24 * 3600;
  return {
    attempts: policy.maxAttempts,
    backoff: { type: BACKOFF_TYPE },
    removeOnComplete: { age, count: 1000 },
    removeOnFail: { age },
  };
};

export const createRunsQueue = (connection: Redis, prefix: string): Queue<RunJobData> =>
  new Queue<RunJobData>(QUEUE_NAMES.runs, { connection, prefix });

export const createDeadLetterQueue = (connection: Redis, prefix: string): Queue<DeadLetterEntry> =>
  new Queue<DeadLetterEntry>(QUEUE_NAMES.deadLetter, { connection, prefix });

/** Jobs por estado em cada fila, para o `/metrics` da API. */
export const readQueueCounts = async (
  runs: Queue<RunJobData>,
  deadLetter: Queue<DeadLetterEntry>,
): Promise<Record<string, Record<string, number>>> => {
  const [runCounts, deadLetterCounts] = await Promise.all([
    runs.getJobCounts("waiting", "active", "delayed", "failed"),
    deadLetter.getJobCounts("waiting"),
  ]);
  return { [QUEUE_NAMES.runs]: runCounts, [QUEUE_NAMES.deadLetter]: deadLetterCounts };
};

export class BullRunQueue implements RunQueue {
  constructor(
    private readonly queue: Queue<RunJobData>,
    private readonly policy: RunJobPolicy,
  ) {}

  async enqueue(data: RunJobData): Promise<string> {
    const job = await this.queue.add(RUN_JOB_NAME, data, runJobOptions(this.policy));
    /* c8 ignore next -- o BullMQ sempre atribui id a jobs adicionados. */
    if (job.id === undefined) throw new Error("O BullMQ não retornou o id do job");
    return job.id;
  }
}

/**
 * Dead Letter Queue: uma fila BullMQ SEM consumidores. Cada entrada usa o `runId`
 * como id do job, o que torna o envio idempotente (o mesmo run nunca entra duas vezes)
 * e permite inspecionar, reprocessar ou descartar por id.
 */
export class BullDeadLetterQueue implements DeadLetterQueue {
  constructor(private readonly queue: Queue<DeadLetterEntry>) {}

  async add(entry: DeadLetterEntry): Promise<void> {
    const valid = DeadLetterEntrySchema.parse(entry);
    await this.queue.add(DEAD_LETTER_JOB_NAME, valid, { jobId: valid.runId, removeOnComplete: false, removeOnFail: false });
  }

  async list(limit: number): Promise<DeadLetterEntry[]> {
    const jobs = await this.queue.getJobs(["waiting", "delayed"], 0, Math.max(0, limit - 1), false);
    return jobs.flatMap((job) => {
      const parsed = DeadLetterEntrySchema.safeParse(job.data);
      return parsed.success ? [parsed.data] : [];
    });
  }

  async get(runId: string): Promise<DeadLetterEntry | undefined> {
    const job = await this.queue.getJob(runId);
    if (!job) return undefined;
    const parsed = DeadLetterEntrySchema.safeParse(job.data);
    return parsed.success ? parsed.data : undefined;
  }

  async remove(runId: string): Promise<boolean> {
    const job = await this.queue.getJob(runId);
    if (!job) return false;
    await job.remove();
    return true;
  }
}

/**
 * Agendador Cron sobre os Job Schedulers do BullMQ: o próprio Redis guarda o
 * próximo disparo, então não há processo "cron" separado nem disparo duplicado
 * com vários workers/API rodando.
 */
export class BullCronScheduler implements CronScheduler {
  constructor(
    private readonly queue: Queue<RunJobData>,
    private readonly policy: RunJobPolicy,
  ) {}

  async sync(workflow: Workflow): Promise<CronSchedule[]> {
    const desired = cronSchedulesOf(workflow);
    for (const schedule of desired) {
      const parsed = parseCron(schedule.expression, schedule.timezone);
      if (!parsed.ok) throw new Error(parsed.error);
    }

    const desiredIds = new Set(desired.map((schedule) => schedule.id));
    for (const existing of await this.list()) {
      if (existing.workflowId === workflow.id && !desiredIds.has(existing.id)) await this.queue.removeJobScheduler(existing.id);
    }

    for (const schedule of desired) {
      await this.queue.upsertJobScheduler(
        schedule.id,
        { pattern: schedule.expression, ...(schedule.timezone === undefined ? {} : { tz: schedule.timezone }) },
        {
          name: RUN_JOB_NAME,
          data: { workflowId: workflow.id, triggerId: schedule.triggerId, triggerKind: "cron" },
          opts: runJobOptions(this.policy),
        },
      );
    }
    return this.list().then((all) => all.filter((schedule) => schedule.workflowId === workflow.id));
  }

  async remove(workflowId: string): Promise<void> {
    for (const schedule of await this.list()) {
      if (schedule.workflowId === workflowId) await this.queue.removeJobScheduler(schedule.id);
    }
  }

  async list(): Promise<CronSchedule[]> {
    const schedulers = await this.queue.getJobSchedulers(0, -1, true);
    return schedulers.flatMap((scheduler) => {
      const data = scheduler.template?.data;
      if (!data || scheduler.pattern === undefined) return [];
      if (scheduler.key !== cronScheduleId(data.workflowId, data.triggerId)) return [];
      return [
        {
          id: scheduler.key,
          workflowId: data.workflowId,
          triggerId: data.triggerId,
          expression: scheduler.pattern,
          ...(scheduler.tz ? { timezone: scheduler.tz } : {}),
          ...(scheduler.next === undefined ? {} : { next: scheduler.next }),
        },
      ];
    });
  }
}
