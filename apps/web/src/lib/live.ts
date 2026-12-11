import type { LiveMessage, LiveRunEvent, NodeState, RunMeta, RunRecord } from "@flowforge/shared";

export type SerializedError = NonNullable<NodeState["error"]>;

export type NodeLiveStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled";

export interface NodeLive {
  readonly status: NodeLiveStatus;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly error?: SerializedError;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly attempt?: number;
  /** Saída reaproveitada (retentativa ou replay), sem reexecutar o nó. */
  readonly restored?: boolean;
}

/** O que o canvas precisa para pintar uma execução. */
export interface RunView {
  readonly meta: RunMeta;
  readonly nodes: Readonly<Record<string, NodeLive>>;
}

export const isActive = (meta: Pick<RunMeta, "status">): boolean =>
  meta.status === "queued" || meta.status === "running" || meta.status === "retrying";

export const fromRecord = (record: RunRecord): RunView => {
  const { nodes, ...meta } = record;
  const view: Record<string, NodeLive> = {};
  for (const [nodeId, state] of Object.entries(nodes)) {
    view[nodeId] = {
      status: state.status,
      ...(state.input === undefined ? {} : { input: state.input }),
      ...(state.output === undefined ? {} : { output: state.output }),
      ...(state.error === undefined ? {} : { error: state.error }),
      ...(state.durationMs === undefined ? {} : { durationMs: state.durationMs }),
      ...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
      ...(state.attempt === undefined ? {} : { attempt: state.attempt }),
      ...(state.restored ? { restored: true } : {}),
    };
  }
  return { meta, nodes: view };
};

const nodeUpdate = (previous: NodeLive | undefined, event: LiveRunEvent): NodeLive | undefined => {
  switch (event.type) {
    case "node.started":
      return { status: "running", input: event["input"], startedAt: event.at };
    case "node.succeeded":
      return { ...previous, status: "succeeded", output: event["output"], durationMs: event["durationMs"] as number };
    case "node.failed":
      return { ...previous, status: "failed", error: event["error"] as SerializedError, durationMs: event["durationMs"] as number };
    case "node.skipped":
      return { status: "skipped" };
    case "node.cancelled":
      return { ...previous, status: "cancelled" };
    case "node.restored":
      return { ...previous, status: "succeeded", output: event["output"], restored: true };
    default:
      return undefined;
  }
};

/** Aplica uma mensagem do WebSocket à execução que está na tela (imutável). */
export const applyLiveMessage = (view: RunView, message: LiveMessage): RunView => {
  if (message.type === "run.updated") {
    if (message.run.id !== view.meta.id) return view;
    return { ...view, meta: message.run };
  }
  if (message.runId !== view.meta.id) return view;
  const { event } = message;
  if (event.type === "run.started") {
    // Nova tentativa: nós que não foram reaproveitados voltam a "pendente".
    const nodes: Record<string, NodeLive> = {};
    for (const [nodeId, node] of Object.entries(view.nodes)) {
      nodes[nodeId] = node.restored || node.status === "succeeded" ? node : { status: "pending" };
    }
    return { ...view, nodes };
  }
  if (event.nodeId === undefined) return view;
  const next = nodeUpdate(view.nodes[event.nodeId], event);
  if (!next) return view;
  return { ...view, nodes: { ...view.nodes, [event.nodeId]: next } };
};

/** Duração legível: 840 ms, 2,4 s, 1 min 05 s. */
export const formatDuration = (ms: number | undefined): string => {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} min ${String(seconds).padStart(2, "0")} s`;
};

export const RUN_STATUS_LABEL: Readonly<Record<RunMeta["status"], string>> = {
  queued: "Na fila",
  running: "Executando",
  retrying: "Aguardando nova tentativa",
  succeeded: "Concluída",
  failed: "Falhou",
};

export const NODE_STATUS_LABEL: Readonly<Record<NodeLiveStatus, string>> = {
  pending: "Aguardando",
  running: "Executando",
  succeeded: "Concluído",
  failed: "Falhou",
  skipped: "Ignorado",
  cancelled: "Cancelado",
};

const PROGRESS: Readonly<Record<NodeLiveStatus, number>> = { pending: 0, running: 1, succeeded: 2, failed: 2, skipped: 2, cancelled: 2 };

/**
 * Junta o que chegou pelo WebSocket com um snapshot buscado pelo REST. O snapshot pode
 * ser mais antigo que os eventos já aplicados: em cada nó vence o estado mais avançado,
 * e nos metadados vence o `updatedAt` mais recente.
 */
export const mergeViews = (live: RunView, fetched: RunView): RunView => {
  if (live.meta.id !== fetched.meta.id) return fetched;
  const nodes: Record<string, NodeLive> = { ...fetched.nodes };
  for (const [nodeId, node] of Object.entries(live.nodes)) {
    const other = fetched.nodes[nodeId];
    if (!other || PROGRESS[node.status] > PROGRESS[other.status]) nodes[nodeId] = node;
  }
  const meta = Date.parse(live.meta.updatedAt) > Date.parse(fetched.meta.updatedAt) ? live.meta : fetched.meta;
  return { meta, nodes };
};
