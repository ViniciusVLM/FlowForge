import { isTriggerType, type WorkflowNode } from "@flowforge/shared";
import { resolveSkippedNodes } from "./branching.js";
import { createDefaultExecutors, NodeExecutionError, type ExecutorRegistry, type NodeExecutor } from "./executors.js";
import { predecessors } from "./graph.js";
import { interpolate } from "./interpolation.js";
import type { ExecutionPlan } from "./validate.js";

export type NodeStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled";
export type RunStatus = "succeeded" | "failed" | "cancelled";

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly retryable?: boolean;
}

export interface NodeRunState {
  readonly status: NodeStatus;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly durationMs?: number;
  /** Entrada efetiva do nó: config com as variáveis já resolvidas (ou o payload, em gatilhos). */
  readonly input?: unknown;
  readonly output?: unknown;
  readonly error?: SerializedError;
  /** `true` quando a saída veio de um checkpoint (execução retomada), sem reexecutar o nó. */
  readonly restored?: boolean;
}

/** Eventos emitidos durante a execução: base para logs, CLI e (Fase 4) WebSockets do canvas. */
export type RunEvent =
  | { readonly type: "run.started"; readonly workflowId: string; readonly triggerId: string; readonly at: number }
  | { readonly type: "node.restored"; readonly nodeId: string; readonly output: unknown; readonly at: number }
  | { readonly type: "node.started"; readonly nodeId: string; readonly input: unknown; readonly at: number }
  | { readonly type: "node.succeeded"; readonly nodeId: string; readonly output: unknown; readonly durationMs: number; readonly at: number }
  | { readonly type: "node.failed"; readonly nodeId: string; readonly error: SerializedError; readonly durationMs: number; readonly at: number }
  | { readonly type: "node.skipped"; readonly nodeId: string; readonly at: number }
  | { readonly type: "node.cancelled"; readonly nodeId: string; readonly at: number }
  | { readonly type: "run.finished"; readonly status: RunStatus; readonly durationMs: number; readonly at: number };

export interface RunOptions {
  /** Executores por tipo de nó. Padrão: `createDefaultExecutors()`. */
  readonly executors?: ExecutorRegistry;
  /** Gatilho que inicia a execução. Obrigatório se o workflow tiver mais de um. */
  readonly triggerId?: string;
  readonly triggerPayload?: unknown;
  /**
   * Checkpoint: saídas de nós que já concluíram em uma tentativa anterior.
   * Esses nós não são reexecutados (a saída é reaproveitada), o que permite
   * retomar uma execução a partir do ponto de falha sem repetir efeitos colaterais.
   */
  readonly checkpoint?: Readonly<Record<string, unknown>>;
  /** Máximo de nós executando ao mesmo tempo. Padrão: ilimitado. */
  readonly maxConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: RunEvent) => void;
  /** Relógio injetável (testes determinísticos). */
  readonly now?: () => number;
}

export interface RunResult {
  readonly status: RunStatus;
  readonly triggerId: string;
  readonly nodes: Readonly<Record<string, NodeRunState>>;
  /** Saídas dos nós concluídos com sucesso. */
  readonly outputs: Readonly<Record<string, unknown>>;
  readonly durationMs: number;
  /** Primeiro nó que falhou, se houver. */
  readonly failedNodeId?: string;
}

/** Erro de uso da API do runner (detectado antes de qualquer nó executar). */
export class RunConfigurationError extends Error {
  override readonly name = "RunConfigurationError";

  constructor(
    readonly code: "TRIGGER_REQUIRED" | "UNKNOWN_TRIGGER" | "INVALID_CONCURRENCY" | "INVALID_CHECKPOINT",
    message: string,
  ) {
    super(message);
  }
}

const serializeError = (error: unknown): SerializedError => {
  if (error instanceof NodeExecutionError) {
    return { name: error.name, message: error.message, code: error.code, retryable: error.retryable };
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { name: error.name, message: error.message, ...(typeof code === "string" ? { code } : {}) };
  }
  return { name: "Error", message: String(error) };
};

const resolveTrigger = (plan: ExecutionPlan, triggerId: string | undefined): string => {
  if (triggerId !== undefined) {
    if (!plan.triggerIds.includes(triggerId)) {
      throw new RunConfigurationError(
        "UNKNOWN_TRIGGER",
        `"${triggerId}" não é um gatilho deste workflow (gatilhos: ${plan.triggerIds.join(", ")})`,
      );
    }
    return triggerId;
  }
  const [only, ...others] = plan.triggerIds;
  if (only === undefined || others.length > 0) {
    throw new RunConfigurationError(
      "TRIGGER_REQUIRED",
      `O workflow tem ${plan.triggerIds.length} gatilhos (${plan.triggerIds.join(", ")}); informe triggerId`,
    );
  }
  return only;
};

/**
 * Entrada efetiva de um nó, para log/auditoria: a config com os templates resolvidos.
 * Se a interpolação falhar, devolve a config crua (o executor reportará o erro).
 */
export const resolveNodeInput = (node: WorkflowNode, outputs: Readonly<Record<string, unknown>>, triggerPayload: unknown): unknown => {
  if (isTriggerType(node.type)) return triggerPayload ?? {};
  try {
    return interpolate(node.config, outputs);
  } catch {
    return node.config;
  }
};

const conditionResult = (output: unknown): boolean | undefined => {
  const result = (output as { result?: unknown } | null)?.result;
  return typeof result === "boolean" ? result : undefined;
};

/** Garante que o checkpoint é coerente com o plano antes de qualquer nó executar. */
const checkCheckpoint = (plan: ExecutionPlan, checkpoint: Readonly<Record<string, unknown>>, triggerId: string): void => {
  for (const [nodeId, output] of Object.entries(checkpoint)) {
    const node = plan.graph.nodes.get(nodeId);
    if (!node) {
      throw new RunConfigurationError("INVALID_CHECKPOINT", `Checkpoint contém o nó "${nodeId}", que não existe neste workflow`);
    }
    if (node.type === "logic.condition" && conditionResult(output) === undefined) {
      throw new RunConfigurationError("INVALID_CHECKPOINT", `Checkpoint da condição "${nodeId}" precisa ser { result: boolean }`);
    }
    if (nodeId !== triggerId && plan.triggerIds.includes(nodeId)) {
      throw new RunConfigurationError("INVALID_CHECKPOINT", `Checkpoint contém o gatilho "${nodeId}", diferente do gatilho da execução "${triggerId}"`);
    }
  }
};

/**
 * Executa um plano validado.
 *
 * Agendamento por dependências (não por camada): um nó inicia assim que TODOS os
 * seus predecessores terminam, então um ramo rápido não espera um ramo lento de
 * outra camada. Ramos independentes rodam em paralelo (limitados por `maxConcurrency`).
 *
 * Política de falha (Fase 1): fail-fast. Ao primeiro nó com erro, nenhum nó novo
 * é iniciado, os que já estão rodando terminam e os pendentes viram `cancelled`.
 *
 * Retomada (Fase 2): com `checkpoint`, os nós já concluídos são restaurados sem
 * reexecução; o worker usa isso para que o retry com backoff recomece do nó que
 * falhou, preservando os dados das etapas anteriores.
 */
export const executeWorkflow = async (plan: ExecutionPlan, options: RunOptions = {}): Promise<RunResult> => {
  const now = options.now ?? Date.now;
  const triggerId = resolveTrigger(plan, options.triggerId);
  const maxConcurrency = options.maxConcurrency ?? Number.POSITIVE_INFINITY;
  if (!(maxConcurrency >= 1)) {
    throw new RunConfigurationError("INVALID_CONCURRENCY", `maxConcurrency deve ser >= 1 (recebido ${maxConcurrency})`);
  }

  const checkpoint = options.checkpoint ?? {};
  checkCheckpoint(plan, checkpoint, triggerId);

  const executors = options.executors ?? createDefaultExecutors();
  const emit = (event: RunEvent): void => options.onEvent?.(event);
  const controller = new AbortController();
  const abortFromParent = (): void => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) controller.abort(options.signal.reason);
  options.signal?.addEventListener("abort", abortFromParent, { once: true });

  const states = new Map<string, NodeRunState>(plan.order.map((id) => [id, { status: "pending" }]));
  const outputs: Record<string, unknown> = {};
  const decisions = new Map<string, boolean>();
  let running = 0;
  let failedNodeId: string | undefined;

  const startedAt = now();
  emit({ type: "run.started", workflowId: plan.workflowId, triggerId, at: startedAt });

  for (const nodeId of plan.order) {
    if (!Object.hasOwn(checkpoint, nodeId)) continue;
    const output = checkpoint[nodeId];
    outputs[nodeId] = output;
    const decision = conditionResult(output);
    if (decision !== undefined && plan.graph.nodes.get(nodeId)?.type === "logic.condition") decisions.set(nodeId, decision);
    states.set(nodeId, { status: "succeeded", output, restored: true });
    emit({ type: "node.restored", nodeId, output, at: startedAt });
  }

  const setState = (id: string, state: NodeRunState): void => {
    states.set(id, state);
  };

  const statusOf = (id: string): NodeStatus => (states.get(id) as NodeRunState).status;

  const markSkipped = (): void => {
    const skipped = resolveSkippedNodes(plan, { decisions, triggerId });
    for (const id of plan.order) {
      if (skipped.has(id) && statusOf(id) === "pending") {
        setState(id, { status: "skipped" });
        emit({ type: "node.skipped", nodeId: id, at: now() });
      }
    }
  };

  const isReady = (id: string): boolean =>
    statusOf(id) === "pending" &&
    predecessors(plan.graph, id).every((pred) => statusOf(pred) === "succeeded" || statusOf(pred) === "skipped");

  const runNode = async (node: WorkflowNode): Promise<void> => {
    const nodeStartedAt = now();
    const input = resolveNodeInput(node, outputs, options.triggerPayload);
    setState(node.id, { status: "running", startedAt: nodeStartedAt, input });
    emit({ type: "node.started", nodeId: node.id, input, at: nodeStartedAt });

    try {
      const executor = executors[node.type] as NodeExecutor | undefined;
      if (!executor) {
        throw new NodeExecutionError("UNSUPPORTED_NODE_TYPE", `Nenhum executor registrado para nós do tipo "${node.type}"`);
      }
      const output = await executor({ node, outputs: { ...outputs }, triggerPayload: options.triggerPayload, signal: controller.signal });

      if (node.type === "logic.condition") {
        const result = conditionResult(output);
        if (result === undefined) {
          throw new NodeExecutionError("INVALID_OUTPUT", `A condição "${node.id}" deve produzir { result: boolean }`);
        }
        decisions.set(node.id, result);
      }

      const finishedAt = now();
      outputs[node.id] = output;
      setState(node.id, { status: "succeeded", startedAt: nodeStartedAt, finishedAt, durationMs: finishedAt - nodeStartedAt, input, output });
      emit({ type: "node.succeeded", nodeId: node.id, output, durationMs: finishedAt - nodeStartedAt, at: finishedAt });
    } catch (error) {
      const finishedAt = now();
      if (controller.signal.aborted) {
        setState(node.id, { status: "cancelled", startedAt: nodeStartedAt, finishedAt, input });
        emit({ type: "node.cancelled", nodeId: node.id, at: finishedAt });
        return;
      }
      const serialized = serializeError(error);
      failedNodeId ??= node.id;
      setState(node.id, {
        status: "failed",
        startedAt: nodeStartedAt,
        finishedAt,
        durationMs: finishedAt - nodeStartedAt,
        input,
        error: serialized,
      });
      emit({ type: "node.failed", nodeId: node.id, error: serialized, durationMs: finishedAt - nodeStartedAt, at: finishedAt });
    }
  };

  await new Promise<void>((resolve) => {
    const schedule = (): void => {
      const halted = failedNodeId !== undefined || controller.signal.aborted;
      if (!halted) {
        markSkipped();
        for (const id of plan.order) {
          if (running >= maxConcurrency) break;
          if (!isReady(id)) continue;
          running += 1;
          void runNode(plan.graph.nodes.get(id) as WorkflowNode).finally(() => {
            running -= 1;
            schedule();
          });
        }
      }
      if (running === 0) resolve();
    };
    schedule();
  });

  options.signal?.removeEventListener("abort", abortFromParent);

  for (const id of plan.order) {
    if (statusOf(id) === "pending") {
      setState(id, { status: "cancelled" });
      emit({ type: "node.cancelled", nodeId: id, at: now() });
    }
  }

  const status: RunStatus = failedNodeId !== undefined ? "failed" : controller.signal.aborted ? "cancelled" : "succeeded";
  const finishedAt = now();
  emit({ type: "run.finished", status, durationMs: finishedAt - startedAt, at: finishedAt });

  return {
    status,
    triggerId,
    nodes: Object.fromEntries(states),
    outputs,
    durationMs: finishedAt - startedAt,
    ...(failedNodeId === undefined ? {} : { failedNodeId }),
  };
};
