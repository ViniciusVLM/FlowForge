import type { NodeExecution, RunMeta, RunRecord, Workflow, WorkflowInput } from "@flowforge/shared";

/** Erro devolvido pela API no envelope `{ error: { code, message, details } }`. */
export class ApiRequestError extends Error {
  override readonly name = "ApiRequestError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface WorkflowVersionInfo {
  readonly version: number;
  readonly name: string;
  readonly message?: string;
  readonly createdAt: string;
}

export interface SavedWorkflow {
  readonly workflow: Workflow;
  readonly plan: { readonly layers: string[][]; readonly triggers: string[] };
  readonly webhooks: readonly { method: string; path: string; triggerId: string }[];
}

export interface StartedRun {
  readonly runId: string;
  readonly status: RunMeta["status"];
}

export interface ReplayStarted extends StartedRun {
  readonly reused: string[];
  readonly rerun: string[];
  readonly workflowVersion: number;
}

export interface AiStatus {
  readonly enabled: boolean;
  readonly provider: string | null;
  readonly model: string | null;
}

export interface GeneratedWorkflow {
  readonly workflow: Workflow;
  readonly plan: { readonly layers: string[][]; readonly triggers: string[] };
  /** Chamadas ao modelo (1 = acertou de primeira; mais = corrigiu problemas apontados pelo validador). */
  readonly attempts: number;
  readonly model: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

const BASE = "/api";

const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
  let response: Response;
  try {
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    response = await fetch(`${BASE}${path}`, { ...init, headers });
  } catch {
    throw new ApiRequestError(0, "NETWORK", "Sem conexão com a API. Confira se `pnpm api` está rodando.");
  }
  const text = await response.text();
  const body: unknown = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    const envelope = (body as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    throw new ApiRequestError(response.status, envelope?.code ?? "HTTP_ERROR", envelope?.message ?? `HTTP ${response.status}`, envelope?.details);
  }
  return body as T;
};

const json = (value: unknown): string => JSON.stringify(value);

export const api = {
  listWorkflows: () => request<{ workflows: Workflow[] }>("/workflows").then((r) => r.workflows),
  getWorkflow: (id: string) => request<{ workflow: Workflow }>(`/workflows/${encodeURIComponent(id)}`).then((r) => r.workflow),
  createWorkflow: (doc: WorkflowInput) => request<SavedWorkflow>("/workflows", { method: "POST", body: json(doc) }),
  updateWorkflow: (doc: WorkflowInput) => request<SavedWorkflow>(`/workflows/${encodeURIComponent(doc.id)}`, { method: "PUT", body: json(doc) }),
  deleteWorkflow: (id: string) => request<void>(`/workflows/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listVersions: (id: string) => request<{ versions: WorkflowVersionInfo[] }>(`/workflows/${encodeURIComponent(id)}/versions`).then((r) => r.versions),
  rollback: (id: string, version: number) =>
    request<SavedWorkflow & { rolledBackFrom: number }>(`/workflows/${encodeURIComponent(id)}/rollback`, { method: "POST", body: json({ version }) }),
  startRun: (id: string, body: { triggerId?: string; payload?: unknown }) =>
    request<StartedRun>(`/workflows/${encodeURIComponent(id)}/runs`, { method: "POST", body: json(body) }),
  listRuns: (workflowId: string, limit = 20) =>
    request<{ runs: RunMeta[] }>(`/runs?workflowId=${encodeURIComponent(workflowId)}&limit=${limit}`).then((r) => r.runs),
  getRun: (runId: string) => request<{ run: RunRecord }>(`/runs/${encodeURIComponent(runId)}`).then((r) => r.run),
  listExecutions: (runId: string, nodeId?: string) =>
    request<{ executions: NodeExecution[] }>(`/runs/${encodeURIComponent(runId)}/executions${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`).then(
      (r) => r.executions,
    ),
  aiStatus: () => request<AiStatus>("/ai/status"),
  generateWorkflow: (prompt: string, signal?: AbortSignal) =>
    request<GeneratedWorkflow>("/ai/workflows/generate", { method: "POST", body: json({ prompt }), ...(signal ? { signal } : {}) }),
  replay: (runId: string, fromNodeId: string) =>
    request<ReplayStarted>(`/runs/${encodeURIComponent(runId)}/replay`, { method: "POST", body: json({ fromNodeId }) }),
};
