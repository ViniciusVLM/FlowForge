import type {
  DeadLetterEntry,
  HttpMethod,
  NodeExecution,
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

export interface WorkflowVersionInfo {
  readonly workflowId: string;
  readonly version: number;
  readonly name: string;
  readonly message?: string;
  readonly createdAt: string;
}

export interface SaveWorkflowOptions {
  /** Descrição da mudança, guardada no histórico (ex.: "rollback para v2"). */
  readonly message?: string;
}

/**
 * Workflows VERSIONADOS: cada `save` cria uma versão nova e imutável
 * (o número é atribuído pelo store: atual + 1). Versões antigas nunca são apagadas.
 */
export interface WorkflowStore {
  /** Versão atual; `undefined` se não existir ou tiver sido excluído. */
  get(id: string): Promise<Workflow | undefined>;
  list(): Promise<Workflow[]>;
  /**
   * Grava uma nova versão e atualiza as rotas de webhook na mesma transação.
   * Retorna o workflow com o número de versão atribuído.
   * Lança `WebhookConflictError` se uma rota já pertencer a outro workflow.
   */
  save(workflow: Workflow, options?: SaveWorkflowOptions): Promise<Workflow>;
  /** Exclusão lógica: some das listagens e libera as rotas, mas o histórico fica. */
  delete(id: string): Promise<boolean>;
  findWebhook(method: string, path: string): Promise<WebhookRoute | undefined>;
  /** Histórico, da versão mais nova para a mais antiga. */
  listVersions(id: string): Promise<WorkflowVersionInfo[]>;
  getVersion(id: string, version: number): Promise<Workflow | undefined>;
}

export class WebhookConflictError extends Error {
  override readonly name = "WebhookConflictError";

  constructor(
    readonly method: string,
    readonly path: string,
    readonly ownerWorkflowId?: string,
  ) {
    super(`${method} ${path} já pertence ${ownerWorkflowId === undefined ? "a outro workflow" : `ao workflow "${ownerWorkflowId}"`}`);
  }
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

export interface WorkflowMetrics {
  readonly workflowId: string;
  readonly since: string;
  readonly runs: {
    readonly total: number;
    readonly byStatus: Readonly<Record<string, number>>;
    /** Fração de execuções finalizadas que terminaram em falha (0..1). */
    readonly failureRate: number;
  };
  /** Duração ponta a ponta das execuções concluídas com sucesso. */
  readonly durationMs: { readonly avg: number | null; readonly p50: number | null; readonly p95: number | null };
  /** Latência por nó, considerando todas as tentativas registradas. */
  readonly nodes: readonly {
    readonly nodeId: string;
    readonly executions: number;
    readonly failures: number;
    readonly avgMs: number;
    readonly p95Ms: number;
  }[];
}

/**
 * Estado durável de cada execução: metadados, snapshot do workflow e estado por nó.
 * O estado por nó é gravado a cada transição, então as saídas dos nós concluídos
 * sobrevivem a falhas e formam o CHECKPOINT usado no retry e no replay.
 */
export interface RunStore {
  /**
   * Cria a execução; retorna `false` (sem alterar nada) se o id já existir.
   * `workflow` é a versão exata que será executada (stores relacionais apenas a referenciam).
   */
  create(meta: RunMeta, workflow: Workflow): Promise<boolean>;
  get(runId: string): Promise<RunRecord | undefined>;
  /** Snapshot do workflow congelado na criação: retentativas executam exatamente a mesma definição. */
  getWorkflow(runId: string): Promise<Workflow | undefined>;
  /** Lança `RunNotFoundError` se a execução não existir. */
  updateMeta(runId: string, patch: RunMetaPatch): Promise<RunMeta>;
  /** Grava o estado ATUAL de um ou mais nós (cada nó é independente: sem corrida entre ramos paralelos). */
  putNodes(runId: string, nodes: Readonly<Record<string, NodeState>>): Promise<void>;
  /** Log append-only: entrada/saída de cada tentativa de cada nó. */
  appendNodeExecution(execution: NodeExecution): Promise<void>;
  /** Histórico de tentativas, em ordem cronológica (opcionalmente de um nó). */
  listNodeExecutions(runId: string, nodeId?: string): Promise<NodeExecution[]>;
  /** Mais recentes primeiro. */
  list(options: ListRunsOptions): Promise<RunMeta[]>;
  /** Métricas de execução e latência por nó desde `since`. */
  metrics(workflowId: string, since: Date): Promise<WorkflowMetrics>;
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
