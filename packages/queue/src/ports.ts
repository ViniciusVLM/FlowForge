import type {
  DeadLetterEntry,
  HttpMethod,
  NodeState,
  RunJobData,
  RunMeta,
  RunRecord,
  Workflow,
} from "@flowforge/shared";

/**
 * Portas (interfaces) da infraestrutura assíncrona. API e worker dependem destas
 * abstrações, não do Redis/BullMQ diretamente: os testes unitários usam as
 * implementações em memória e os de integração, as reais.
 */

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

export interface WebhookRoute {
  readonly method: HttpMethod;
  readonly path: string;
  readonly workflowId: string;
  readonly triggerId: string;
}

/** Armazena a definição atual de cada workflow (o versionamento completo chega na Fase 3). */
export interface WorkflowStore {
  get(id: string): Promise<Workflow | undefined>;
  list(): Promise<Workflow[]>;
  /** Cria ou substitui, atualizando o índice de rotas de webhook atomicamente. */
  save(workflow: Workflow): Promise<void>;
  delete(id: string): Promise<boolean>;
  findWebhook(method: string, path: string): Promise<WebhookRoute | undefined>;
}

// ---------------------------------------------------------------------------
// Execuções
// ---------------------------------------------------------------------------

/** Patch parcial dos metadados. `undefined` explícito REMOVE o campo (ex.: limpar `error`). */
export type RunMetaPatch = {
  readonly [K in Exclude<keyof RunMeta, "id" | "createdAt" | "updatedAt">]?: RunMeta[K] | undefined;
};

export interface ListRunsOptions {
  readonly limit: number;
  readonly workflowId?: string;
}

/**
 * Estado durável de cada execução: metadados, snapshot do workflow e estado por nó.
 * O estado por nó é gravado a cada transição, então as saídas dos nós concluídos
 * sobrevivem a falhas e formam o CHECKPOINT usado no retry.
 */
export interface RunStore {
  /** Cria a execução; retorna `false` (sem alterar nada) se o id já existir. */
  create(meta: RunMeta, workflow: Workflow): Promise<boolean>;
  get(runId: string): Promise<RunRecord | undefined>;
  /** Snapshot do workflow congelado na criação: retentativas executam exatamente a mesma definição. */
  getWorkflow(runId: string): Promise<Workflow | undefined>;
  /** Lança `RunNotFoundError` se a execução não existir. */
  updateMeta(runId: string, patch: RunMetaPatch): Promise<RunMeta>;
  /** Grava o estado de um ou mais nós (cada nó é um campo independente: sem corrida entre ramos paralelos). */
  putNodes(runId: string, nodes: Readonly<Record<string, NodeState>>): Promise<void>;
  /** Mais recentes primeiro. */
  list(options: ListRunsOptions): Promise<RunMeta[]>;
}

export class RunNotFoundError extends Error {
  override readonly name = "RunNotFoundError";

  constructor(readonly runId: string) {
    super(`Execução "${runId}" não encontrada`);
  }
}

// ---------------------------------------------------------------------------
// Filas
// ---------------------------------------------------------------------------

export interface RunQueue {
  /** Enfileira uma execução; retorna o id do job. */
  enqueue(data: RunJobData): Promise<string>;
}

export interface DeadLetterQueue {
  /** Idempotente por `runId`. */
  add(entry: DeadLetterEntry): Promise<void>;
  list(limit: number): Promise<DeadLetterEntry[]>;
  get(runId: string): Promise<DeadLetterEntry | undefined>;
  remove(runId: string): Promise<boolean>;
}

export interface CronSchedule {
  readonly id: string;
  readonly workflowId: string;
  readonly triggerId: string;
  readonly expression: string;
  readonly timezone?: string;
  /** Próximo disparo (epoch ms), quando conhecido. */
  readonly next?: number;
}

export interface CronScheduler {
  /** Alinha os agendamentos aos nós `trigger.cron` do workflow (cria, atualiza e remove). */
  sync(workflow: Workflow): Promise<CronSchedule[]>;
  /** Remove todos os agendamentos do workflow. */
  remove(workflowId: string): Promise<void>;
  list(): Promise<CronSchedule[]>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Saídas dos nós concluídos com sucesso: o checkpoint de retomada. */
export const checkpointOf = (record: Pick<RunRecord, "nodes">): Record<string, unknown> => {
  const checkpoint: Record<string, unknown> = {};
  for (const [nodeId, state] of Object.entries(record.nodes)) {
    if (state.status === "succeeded") checkpoint[nodeId] = state.output;
  }
  return checkpoint;
};

/** `/Pedidos/Novo/` → `/Pedidos/Novo` (sem barra final, exceto a raiz). */
export const normalizeWebhookPath = (path: string): string => {
  const withSlash = path.startsWith("/") ? path : `/${path}`;
  const collapsed = withSlash.replace(/\/{2,}/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
};

export const webhookRoutesOf = (workflow: Workflow): WebhookRoute[] =>
  workflow.nodes.flatMap((node) =>
    node.type === "trigger.webhook"
      ? [{ method: node.config.method, path: normalizeWebhookPath(node.config.path), workflowId: workflow.id, triggerId: node.id }]
      : [],
  );

export const webhookKey = (method: string, path: string): string => `${method.toUpperCase()} ${normalizeWebhookPath(path)}`;
