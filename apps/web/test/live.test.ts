import { describe, expect, it } from "vitest";
import type { LiveMessage, RunMeta, RunRecord } from "@flowforge/shared";
import { applyLiveMessage, formatDuration, fromRecord, isActive, mergeViews, type RunView } from "../src/lib/live";

const meta = (overrides: Partial<RunMeta> = {}): RunMeta => ({
  id: "r1",
  workflowId: "w",
  workflowVersion: 1,
  triggerId: "t",
  triggerKind: "manual",
  status: "running",
  attempts: 1,
  maxAttempts: 3,
  deadLettered: false,
  createdAt: "2026-12-11T00:00:00.000Z",
  updatedAt: "2026-12-11T00:00:01.000Z",
  ...overrides,
});

const event = (body: Record<string, unknown> & { type: string }, runId = "r1"): LiveMessage => ({ type: "run.event", runId, workflowId: "w", event: { at: 1, ...body } });

describe("estado da execução no canvas", () => {
  it("monta a visão a partir do registro do servidor", () => {
    const record: RunRecord = {
      ...meta(),
      nodes: {
        t: { status: "succeeded", output: { a: 1 }, input: { a: 1 }, attempt: 1, durationMs: 2, startedAt: 5, restored: true },
        x: { status: "failed", error: { name: "E", message: "boom" } },
      },
    };
    const view = fromRecord(record);
    expect(view.meta).not.toHaveProperty("nodes");
    expect(view.nodes["t"]).toEqual({ status: "succeeded", input: { a: 1 }, output: { a: 1 }, durationMs: 2, startedAt: 5, attempt: 1, restored: true });
    expect(view.nodes["x"]).toEqual({ status: "failed", error: { name: "E", message: "boom" } });
  });

  it("aplica eventos ao vivo e ignora outras execuções", () => {
    let view: RunView = { meta: meta(), nodes: {} };
    view = applyLiveMessage(view, event({ type: "node.started", nodeId: "a", input: { q: 1 } }));
    expect(view.nodes["a"]).toEqual({ status: "running", input: { q: 1 }, startedAt: 1 });
    view = applyLiveMessage(view, event({ type: "node.succeeded", nodeId: "a", output: { ok: true }, durationMs: 12 }));
    expect(view.nodes["a"]).toMatchObject({ status: "succeeded", input: { q: 1 }, output: { ok: true }, durationMs: 12 });
    view = applyLiveMessage(view, event({ type: "node.failed", nodeId: "b", error: { name: "E", message: "x" }, durationMs: 3 }));
    view = applyLiveMessage(view, event({ type: "node.skipped", nodeId: "c" }));
    view = applyLiveMessage(view, event({ type: "node.cancelled", nodeId: "d" }));
    view = applyLiveMessage(view, event({ type: "node.restored", nodeId: "e", output: 7 }));
    expect(view.nodes["b"]?.status).toBe("failed");
    expect(view.nodes["c"]).toEqual({ status: "skipped" });
    expect(view.nodes["d"]?.status).toBe("cancelled");
    expect(view.nodes["e"]).toEqual({ status: "succeeded", output: 7, restored: true });

    const same = applyLiveMessage(view, event({ type: "node.started", nodeId: "a" }, "outra"));
    expect(same).toBe(view);
    expect(applyLiveMessage(view, event({ type: "node.unknown", nodeId: "a" }))).toBe(view);
    expect(applyLiveMessage(view, event({ type: "run.finished" }))).toBe(view);

    // Nova tentativa: o que falhou volta a pendente; o que deu certo fica.
    const retry = applyLiveMessage(view, event({ type: "run.started" }));
    expect(retry.nodes["b"]).toEqual({ status: "pending" });
    expect(retry.nodes["a"]?.status).toBe("succeeded");
    expect(retry.nodes["e"]?.restored).toBe(true);

    const updated = applyLiveMessage(view, { type: "run.updated", run: meta({ status: "succeeded" }) });
    expect(updated.meta.status).toBe("succeeded");
    expect(applyLiveMessage(view, { type: "run.updated", run: meta({ id: "r2" }) })).toBe(view);
  });

  it("junta snapshot REST e eventos: vence o estado mais avançado de cada nó", () => {
    const live: RunView = { meta: meta({ updatedAt: "2026-12-11T00:00:05.000Z", status: "running" }), nodes: { a: { status: "succeeded" }, b: { status: "running" } } };
    const fetched: RunView = { meta: meta({ updatedAt: "2026-12-11T00:00:02.000Z" }), nodes: { a: { status: "running" }, b: { status: "pending" }, c: { status: "pending" } } };
    const merged = mergeViews(live, fetched);
    expect(merged.nodes).toEqual({ a: { status: "succeeded" }, b: { status: "running" }, c: { status: "pending" } });
    expect(merged.meta.updatedAt).toBe("2026-12-11T00:00:05.000Z");
    const newer = mergeViews(live, { ...fetched, meta: meta({ updatedAt: "2026-12-11T00:01:00.000Z", status: "succeeded" }) });
    expect(newer.meta.status).toBe("succeeded");
    const other = { meta: meta({ id: "r9" }), nodes: {} };
    expect(mergeViews(live, other)).toBe(other);
  });

  it("formatos e estados ativos", () => {
    expect(isActive({ status: "queued" })).toBe(true);
    expect(isActive({ status: "retrying" })).toBe(true);
    expect(isActive({ status: "failed" })).toBe(false);
    expect(formatDuration(undefined)).toBe("");
    expect(formatDuration(840.4)).toBe("840 ms");
    expect(formatDuration(2400)).toBe("2,4 s");
    expect(formatDuration(65_000)).toBe("1 min 05 s");
  });
});
