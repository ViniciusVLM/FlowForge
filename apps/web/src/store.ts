import { create } from "zustand";
import type { Connection, EdgeChangeset, NodeChangeset } from "@xyflow/react";
import { IdentifierSchema, type LiveMessage, type NodeType, type RunMeta, type Workflow, type WorkflowInput } from "@flowforge/shared";
import { api, ApiRequestError, type WorkflowVersionInfo } from "./lib/api";
import { isTrigger, nextNodeId, specOf } from "./lib/catalog";
import { edgeIdFor, fromFlow, renameNode, toFlow, type ForgeEdge, type ForgeNode, type WorkflowMeta } from "./lib/convert";
import { autoLayout, wouldCreateCycle } from "./lib/graph";
import { applyLiveMessage, fromRecord, isActive, mergeViews, type RunView } from "./lib/live";
import { SAMPLE_PAYLOAD, SAMPLE_WORKFLOW } from "./lib/sample";
import { defaultSocketUrl, LiveSocket, type SocketStatus } from "./lib/socket";
import { validateDraft, type DraftReport } from "./lib/validation";

export type Tone = "info" | "success" | "error";
export interface Toast {
  readonly id: number;
  readonly tone: Tone;
  readonly text: string;
}
export type InspectorTab = "node" | "run" | "versions";
type Busy = null | "loading" | "saving" | "running" | "generating";

export interface EditorState {
  meta: WorkflowMeta;
  /** Versão salva no servidor (`null` = rascunho nunca salvo). */
  savedVersion: number | null;
  dirty: boolean;
  nodes: ForgeNode[];
  edges: ForgeEdge[];
  report: DraftReport;
  selectedNodeId: string | null;
  inspectorTab: InspectorTab;
  workflows: Workflow[];
  versions: WorkflowVersionInfo[];
  run: RunView | null;
  runs: RunMeta[];
  /** Acompanhar automaticamente execuções disparadas por webhook/cron. */
  followLive: boolean;
  payloadText: string;
  triggerId: string | null;
  socket: SocketStatus;
  busy: Busy;
  toasts: Toast[];
  /** Incrementado para pedir ao canvas um "enquadrar tudo". */
  fitRequest: number;
  /** Prompt-to-Workflow disponível na API (`null` = ainda não verificado). */
  aiEnabled: boolean | null;
  aiDialogOpen: boolean;

  init(): () => void;
  open(id: string): Promise<void>;
  newDraft(): void;
  loadSample(): void;
  setAiDialog(open: boolean): void;
  /** Gera um rascunho a partir de linguagem natural e o abre no canvas (sem salvar). */
  generateFromPrompt(prompt: string, signal?: AbortSignal): Promise<boolean>;
  setMeta(patch: Partial<WorkflowMeta>): void;
  applyNodeChanges(changes: NodeChangeset<ForgeNode>): void;
  applyEdgeChanges(changes: EdgeChangeset<ForgeEdge>): void;
  canConnect(connection: Connection | ForgeEdge): boolean;
  connect(connection: Connection): void;
  addNode(type: NodeType, position: { x: number; y: number }): void;
  updateNode(id: string, patch: { label?: string; config?: Record<string, unknown> }): void;
  renameNode(id: string, next: string): string | null;
  deleteNode(id: string): void;
  select(id: string | null): void;
  setTab(tab: InspectorTab): void;
  arrange(): void;
  save(): Promise<boolean>;
  execute(): Promise<void>;
  openRun(runId: string): Promise<void>;
  replayFrom(nodeId: string): Promise<void>;
  rollback(version: number): Promise<void>;
  setPayload(text: string): void;
  setTrigger(id: string | null): void;
  setFollowLive(value: boolean): void;
  toast(text: string, tone?: Tone): void;
  dismiss(id: number): void;
}

const draftOf = (state: Pick<EditorState, "meta" | "nodes" | "edges">): WorkflowInput => fromFlow(state.meta, state.nodes, state.edges);
const reportFor = (state: Pick<EditorState, "meta" | "nodes" | "edges">): DraftReport => validateDraft(draftOf(state));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

let socket: LiveSocket | undefined;
let channel: string | undefined;
let toastSeq = 0;

const follow = (workflowId: string | null): void => {
  const next = workflowId ? `workflow:${workflowId}` : undefined;
  if (next === channel) return;
  if (channel) socket?.unsubscribe(channel);
  channel = next;
  if (next) socket?.subscribe(next);
};

const emptyMeta = (taken: readonly Workflow[]): WorkflowMeta => {
  const ids = new Set(taken.map((w) => w.id));
  let index = 1;
  while (ids.has(`workflow_${index}`)) index += 1;
  return { id: `workflow_${index}`, name: "Novo workflow" };
};

export const useEditor = create<EditorState>()((set, get) => {
  const refreshRun = async (runId: string): Promise<void> => {
    try {
      const fetched = fromRecord(await api.getRun(runId));
      set((state) => (state.run?.meta.id === runId ? { run: mergeViews(state.run, fetched) } : state.run ? {} : { run: fetched }));
    } catch {
      // A execução pode ainda não estar visível; o tempo real completa o quadro.
    }
  };

  const refreshSide = async (workflowId: string): Promise<void> => {
    const [runs, versions] = await Promise.all([
      api.listRuns(workflowId).catch(() => [] as RunMeta[]),
      api.listVersions(workflowId).catch(() => [] as WorkflowVersionInfo[]),
    ]);
    if (get().meta.id === workflowId) set({ runs, versions });
  };

  const handleLive = (message: LiveMessage): void => {
    const state = get();
    if (message.type === "run.updated") {
      const meta = message.run;
      if (meta.workflowId === state.meta.id) {
        const runs = [meta, ...state.runs.filter((run) => run.id !== meta.id)].slice(0, 30);
        set({ runs });
      }
      const current = state.run;
      if (current && current.meta.id === meta.id) {
        set({ run: applyLiveMessage(current, message) });
        if (!isActive(meta)) void refreshRun(meta.id);
        return;
      }
      // Execução nova deste workflow (webhook, cron, outra aba): acompanha se nada estiver rodando na tela.
      if (meta.workflowId === state.meta.id && state.followLive && isActive(meta) && (!current || !isActive(current.meta))) {
        set({ run: { meta, nodes: {} } });
        void refreshRun(meta.id);
      }
      return;
    }
    if (state.run) set({ run: applyLiveMessage(state.run, message) });
  };

  const loadWorkflow = (workflow: Workflow): void => {
    const { nodes, edges } = toFlow(workflow);
    const meta: WorkflowMeta = { id: workflow.id, name: workflow.name, ...(workflow.description ? { description: workflow.description } : {}) };
    const firstManual = workflow.nodes.find((node) => node.type === "trigger.manual")?.id ?? null;
    set((state) => ({
      meta,
      nodes,
      edges,
      savedVersion: workflow.version,
      dirty: false,
      report: reportFor({ meta, nodes, edges }),
      selectedNodeId: null,
      triggerId: firstManual,
      run: state.run?.meta.workflowId === workflow.id ? state.run : null,
      fitRequest: state.fitRequest + 1,
    }));
    follow(workflow.id);
  };

  const initialMeta = emptyMeta([]);
  return {
    meta: initialMeta,
    savedVersion: null,
    dirty: false,
    nodes: [],
    edges: [],
    report: validateDraft(fromFlow(initialMeta, [], [])),
    selectedNodeId: null,
    inspectorTab: "node",
    workflows: [],
    versions: [],
    run: null,
    runs: [],
    followLive: true,
    payloadText: "{}",
    triggerId: null,
    socket: "connecting",
    busy: null,
    toasts: [],
    fitRequest: 0,
    aiEnabled: null,
    aiDialogOpen: false,

    init: () => {
      socket = new LiveSocket({
        url: defaultSocketUrl(),
        onMessage: handleLive,
        onStatus: (status) => {
          set({ socket: status });
          // Reconectou: busca o que pode ter se perdido durante a queda.
          const run = get().run;
          if (status === "online" && run) void refreshRun(run.meta.id);
        },
      });
      socket.connect();
      if (channel) socket.subscribe(channel);
      api
        .aiStatus()
        .then((status) => set({ aiEnabled: status.enabled }))
        .catch(() => set({ aiEnabled: false }));
      set({ busy: "loading" });
      api
        .listWorkflows()
        .then(async (workflows) => {
          set({ workflows });
          const first = workflows[0];
          if (first) await get().open(first.id);
          else get().newDraft();
        })
        .catch((error: unknown) => get().toast(messageOf(error), "error"))
        .finally(() => set({ busy: null }));
      return () => {
        socket?.close();
        socket = undefined;
        channel = undefined;
      };
    },

    open: async (id) => {
      set({ busy: "loading" });
      try {
        const workflow = await api.getWorkflow(id);
        loadWorkflow(workflow);
        set({ run: null, inspectorTab: "node", runs: [], versions: [] });
        await refreshSide(id);
      } catch (error) {
        get().toast(messageOf(error), "error");
      } finally {
        set({ busy: null });
      }
    },

    newDraft: () => {
      const meta = emptyMeta(get().workflows);
      follow(null);
      set((state) => ({
        meta,
        nodes: [],
        edges: [],
        savedVersion: null,
        dirty: false,
        report: reportFor({ meta, nodes: [], edges: [] }),
        selectedNodeId: null,
        run: null,
        runs: [],
        versions: [],
        triggerId: null,
        payloadText: "{}",
        inspectorTab: "node",
        fitRequest: state.fitRequest + 1,
      }));
    },

    loadSample: () => {
      const taken = new Set(get().workflows.map((w) => w.id));
      let id = SAMPLE_WORKFLOW.id;
      for (let index = 2; taken.has(id); index += 1) id = `${SAMPLE_WORKFLOW.id}_${index}`;
      const { nodes, edges } = toFlow(SAMPLE_WORKFLOW as Workflow);
      const meta: WorkflowMeta = { id, name: SAMPLE_WORKFLOW.name, ...(SAMPLE_WORKFLOW.description ? { description: SAMPLE_WORKFLOW.description } : {}) };
      follow(null);
      set((state) => ({
        meta,
        nodes,
        edges,
        savedVersion: null,
        dirty: true,
        report: reportFor({ meta, nodes, edges }),
        selectedNodeId: null,
        run: null,
        runs: [],
        versions: [],
        triggerId: "pedido",
        payloadText: SAMPLE_PAYLOAD,
        fitRequest: state.fitRequest + 1,
      }));
    },

    setAiDialog: (open) => set({ aiDialogOpen: open }),

    generateFromPrompt: async (prompt, signal) => {
      set({ busy: "generating" });
      try {
        const generated = await api.generateWorkflow(prompt, signal);
        const workflow = generated.workflow;
        const { nodes, edges } = toFlow(workflow);
        const meta: WorkflowMeta = { id: workflow.id, name: workflow.name, ...(workflow.description ? { description: workflow.description } : {}) };
        follow(null);
        set((state) => ({
          meta,
          nodes,
          edges,
          savedVersion: null,
          dirty: true,
          report: reportFor({ meta, nodes, edges }),
          selectedNodeId: null,
          run: null,
          runs: [],
          versions: [],
          triggerId: workflow.nodes.find((node) => node.type === "trigger.manual")?.id ?? null,
          payloadText: "{}",
          inspectorTab: "node",
          aiDialogOpen: false,
          fitRequest: state.fitRequest + 1,
        }));
        const fixes = generated.attempts > 1 ? ` O validador pediu ${generated.attempts - 1} correção(ões) ao modelo.` : "";
        get().toast(`Rascunho gerado com ${workflow.nodes.length} passos. Revise e salve.${fixes}`, "success");
        return true;
      } catch (error) {
        if (signal?.aborted) return false;
        if (error instanceof ApiRequestError && error.code === "AI_NOT_CONFIGURED") set({ aiEnabled: false });
        get().toast(messageOf(error), "error");
        return false;
      } finally {
        set({ busy: null });
      }
    },

    setMeta: (patch) =>
      set((state) => {
        // Depois de salvo, o id do workflow é fixo (é a chave do histórico).
        const meta = { ...state.meta, ...patch, ...(state.savedVersion === null ? {} : { id: state.meta.id }) };
        return { meta, dirty: true, report: reportFor({ ...state, meta }) };
      }),

    applyNodeChanges: (changes) =>
      set((state) => {
        const nodes = changes.applyTo(state.nodes);
        const structural = changes.getByType("remove").length + changes.getByType("add").length + changes.getByType("replace").length > 0;
        const moved = changes.getByType("position").some((change) => change.dragging === false);
        const selected = state.selectedNodeId && !nodes.some((node) => node.id === state.selectedNodeId) ? null : state.selectedNodeId;
        return {
          nodes,
          selectedNodeId: selected,
          ...(structural || moved ? { dirty: true } : {}),
          ...(structural ? { report: reportFor({ ...state, nodes }) } : {}),
        };
      }),

    applyEdgeChanges: (changes) =>
      set((state) => {
        const edges = changes.applyTo(state.edges);
        const structural = changes.getByType("remove").length + changes.getByType("add").length > 0;
        return { edges, ...(structural ? { dirty: true, report: reportFor({ ...state, edges }) } : {}) };
      }),

    canConnect: (connection) => {
      const { nodes, edges } = get();
      const { source, target } = connection;
      if (!source || !target || source === target) return false;
      const targetNode = nodes.find((node) => node.id === target);
      if (!targetNode || isTrigger(targetNode.data.kind)) return false;
      const handle = connection.sourceHandle ?? null;
      if (edges.some((edge) => edge.source === source && edge.target === target && (edge.sourceHandle ?? null) === handle)) return false;
      return !wouldCreateCycle(edges, source, target);
    },

    connect: (connection) => {
      if (!get().canConnect(connection)) return;
      set((state) => {
        const edge: ForgeEdge = {
          id: edgeIdFor(connection.source, connection.target, connection.sourceHandle, state.edges.map((e) => e.id)),
          source: connection.source,
          target: connection.target,
          ...(connection.sourceHandle ? { sourceHandle: connection.sourceHandle } : {}),
        };
        const edges = [...state.edges, edge];
        return { edges, dirty: true, report: reportFor({ ...state, edges }) };
      });
    },

    addNode: (type, position) =>
      set((state) => {
        const spec = specOf(type);
        const id = nextNodeId(type, state.nodes.map((node) => node.id));
        const node: ForgeNode = {
          id,
          type: "forge",
          position,
          selected: true,
          data: { kind: type, label: spec.defaultLabel, config: structuredClone(spec.defaultConfig) as Record<string, unknown> },
        };
        const nodes = [...state.nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), node];
        return {
          nodes,
          dirty: true,
          selectedNodeId: id,
          inspectorTab: "node",
          report: reportFor({ ...state, nodes }),
          triggerId: state.triggerId ?? (type === "trigger.manual" ? id : null),
        };
      }),

    updateNode: (id, patch) =>
      set((state) => {
        const nodes = state.nodes.map((node) =>
          node.id === id
            ? { ...node, data: { ...node.data, ...(patch.label === undefined ? {} : { label: patch.label }), ...(patch.config === undefined ? {} : { config: patch.config }) } }
            : node,
        );
        return { nodes, dirty: true, report: reportFor({ ...state, nodes }) };
      }),

    renameNode: (id, next) => {
      const state = get();
      if (next === id) return null;
      if (!IdentifierSchema.safeParse(next).success) return "Use letras, números, _ ou -, começando com letra.";
      if (state.nodes.some((node) => node.id === next)) return `Já existe um passo com o id "${next}".`;
      const renamed = renameNode(state.nodes, state.edges, id, next);
      set({
        ...renamed,
        dirty: true,
        selectedNodeId: next,
        triggerId: state.triggerId === id ? next : state.triggerId,
        report: reportFor({ ...state, ...renamed }),
      });
      return null;
    },

    deleteNode: (id) =>
      set((state) => {
        const nodes = state.nodes.filter((node) => node.id !== id);
        const edges = state.edges.filter((edge) => edge.source !== id && edge.target !== id);
        return {
          nodes,
          edges,
          dirty: true,
          selectedNodeId: state.selectedNodeId === id ? null : state.selectedNodeId,
          triggerId: state.triggerId === id ? null : state.triggerId,
          report: reportFor({ ...state, nodes, edges }),
        };
      }),

    select: (id) => set((state) => ({ selectedNodeId: id, ...(id && state.inspectorTab === "versions" ? { inspectorTab: "node" } : {}) })),
    setTab: (tab) => set({ inspectorTab: tab }),

    arrange: () => set((state) => ({ nodes: autoLayout(state.nodes, state.edges), dirty: true, fitRequest: state.fitRequest + 1 })),

    save: async () => {
      const state = get();
      if (!state.report.ok) {
        get().toast(`Corrija antes de salvar: ${state.report.issues[0]?.message ?? "grafo inválido"}`, "error");
        return false;
      }
      set({ busy: "saving" });
      try {
        const doc = draftOf(state);
        const saved = state.savedVersion === null ? await api.createWorkflow(doc) : await api.updateWorkflow(doc);
        set((current) => ({
          savedVersion: saved.workflow.version,
          dirty: false,
          workflows: [saved.workflow, ...current.workflows.filter((w) => w.id !== saved.workflow.id)],
        }));
        follow(saved.workflow.id);
        get().toast(`Salvo como versão ${saved.workflow.version}.`, "success");
        void refreshSide(saved.workflow.id);
        return true;
      } catch (error) {
        const text =
          error instanceof ApiRequestError && error.code === "WORKFLOW_EXISTS"
            ? `Já existe um workflow com o id "${state.meta.id}". Troque o id nas configurações do workflow.`
            : messageOf(error);
        get().toast(text, "error");
        return false;
      } finally {
        set({ busy: null });
      }
    },

    execute: async () => {
      let payload: unknown;
      try {
        payload = JSON.parse(get().payloadText.trim() || "{}");
      } catch {
        set({ inspectorTab: "run" });
        get().toast("O payload de entrada não é um JSON válido.", "error");
        return;
      }
      if (get().dirty || get().savedVersion === null) {
        if (!(await get().save())) return;
      }
      const { meta, triggerId } = get();
      set({ busy: "running", inspectorTab: "run" });
      try {
        const started = await api.startRun(meta.id, { ...(triggerId ? { triggerId } : {}), payload });
        if (get().run?.meta.id !== started.runId) {
          const now = new Date().toISOString();
          set({
            run: {
              meta: {
                id: started.runId,
                workflowId: meta.id,
                workflowVersion: get().savedVersion ?? 1,
                triggerId: triggerId ?? "",
                triggerKind: "manual",
                status: started.status,
                attempts: 0,
                maxAttempts: 1,
                deadLettered: false,
                createdAt: now,
                updatedAt: "1970-01-01T00:00:00.000Z",
              },
              nodes: {},
            },
          });
        }
        void refreshRun(started.runId);
      } catch (error) {
        get().toast(messageOf(error), "error");
      } finally {
        set({ busy: null });
      }
    },

    openRun: async (runId) => {
      try {
        const view = fromRecord(await api.getRun(runId));
        set({ run: view, inspectorTab: "run" });
      } catch (error) {
        get().toast(messageOf(error), "error");
      }
    },

    replayFrom: async (nodeId) => {
      const { run } = get();
      if (!run) return;
      if (get().dirty) {
        if (!(await get().save())) return;
      }
      set({ busy: "running" });
      try {
        const started = await api.replay(run.meta.id, nodeId);
        set({ run: { meta: { ...run.meta, id: started.runId, status: "queued", updatedAt: "1970-01-01T00:00:00.000Z" }, nodes: {} }, inspectorTab: "run" });
        void refreshRun(started.runId);
        const label = get().nodes.find((node) => node.id === nodeId)?.data.label ?? nodeId;
        get().toast(`Reexecutando a partir de "${label}". ${started.reused.length} passos reaproveitados.`, "info");
      } catch (error) {
        get().toast(messageOf(error), "error");
      } finally {
        set({ busy: null });
      }
    },

    rollback: async (version) => {
      const { meta } = get();
      try {
        const result = await api.rollback(meta.id, version);
        loadWorkflow(result.workflow);
        await refreshSide(meta.id);
        get().toast(`Versão ${version} restaurada como versão ${result.workflow.version}.`, "success");
      } catch (error) {
        get().toast(messageOf(error), "error");
      }
    },

    setPayload: (text) => set({ payloadText: text }),
    setTrigger: (id) => set({ triggerId: id }),
    setFollowLive: (value) => set({ followLive: value }),

    toast: (text, tone = "info") => {
      const id = ++toastSeq;
      set((state) => ({ toasts: [...state.toasts.slice(-3), { id, tone, text }] }));
      setTimeout(() => get().dismiss(id), tone === "error" ? 7000 : 4000);
    },
    dismiss: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
  };
});
