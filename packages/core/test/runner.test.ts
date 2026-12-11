import type { WorkflowNodeInput } from "@flowforge/shared";
import { describe, expect, it, vi } from "vitest";
import {
  assertValidWorkflow,
  createDefaultExecutors,
  executeWorkflow,
  RunConfigurationError,
  type ExecutorRegistry,
  type NodeExecutor,
  type RunEvent,
} from "../src/index.js";
import { condition, edge, node, trigger, workflow } from "./fixtures.js";

const wait = (id: string, durationMs: number): WorkflowNodeInput =>
  node({ id, type: "utility.wait", config: { durationMs } } as Parameters<typeof node>[0]);

const map = (id: string, mapping: Record<string, unknown>): WorkflowNodeInput =>
  node({ id, config: { mapping } } as Parameters<typeof node>[0]);

/** Executor controlável: cada nó termina quando o teste manda (testa concorrência sem timers). */
const deferredExecutors = () => {
  const pending = new Map<string, () => void>();
  const started: string[] = [];
  const executor: NodeExecutor = ({ node: n }) =>
    new Promise((resolve) => {
      started.push(n.id);
      pending.set(n.id, () => resolve({ id: n.id }));
    });
  const executors: ExecutorRegistry = { ...createDefaultExecutors(), "transform.json": executor };
  const finish = async (id: string): Promise<void> => {
    const done = pending.get(id);
    if (!done) throw new Error(`nó ${id} não está rodando (rodando: ${[...pending.keys()].join(", ")})`);
    pending.delete(id);
    done();
    await new Promise((r) => setImmediate(r));
  };
  const flush = () => new Promise((r) => setImmediate(r));
  return { executors, started, finish, flush, running: () => [...pending.keys()] };
};

describe("executeWorkflow", () => {
  it("fluxo linear: executa em ordem e encadeia saídas via interpolação", async () => {
    const plan = assertValidWorkflow(
      workflow(
        [trigger("start"), map("double", { value: "{{start.n}}", label: "n={{start.n}}" }), map("final", { got: "{{double.label}}" })],
        [edge("start", "double"), edge("double", "final")],
      ),
    );
    const events: RunEvent[] = [];
    const result = await executeWorkflow(plan, { triggerPayload: { n: 21 }, onEvent: (e) => events.push(e) });

    expect(result.status).toBe("succeeded");
    expect(result.outputs).toEqual({ start: { n: 21 }, double: { value: 21, label: "n=21" }, final: { got: "n=21" } });
    expect(events.filter((e) => e.type === "node.started").map((e) => (e as { nodeId: string }).nodeId)).toEqual([
      "start",
      "double",
      "final",
    ]);
    expect(events[0]).toMatchObject({ type: "run.started", triggerId: "start" });
    expect(events.at(-1)).toMatchObject({ type: "run.finished", status: "succeeded" });
  });

  it("fluxo paralelo: ramos independentes rodam simultaneamente", async () => {
    const plan = assertValidWorkflow(
      workflow(
        [trigger("start"), map("a", {}), map("b", {}), map("c", {}), map("merge", {})],
        [edge("start", "a"), edge("start", "b"), edge("start", "c"), edge("a", "merge"), edge("b", "merge"), edge("c", "merge")],
      ),
    );
    const d = deferredExecutors();
    const run = executeWorkflow(plan, { executors: d.executors });
    await d.flush();

    expect(d.running()).toEqual(["a", "b", "c"]);
    await d.finish("b");
    await d.finish("a");
    expect(d.running()).toEqual(["c"]); // merge espera TODOS os predecessores
    await d.finish("c");
    expect(d.running()).toEqual(["merge"]);
    await d.finish("merge");

    expect((await run).status).toBe("succeeded");
  });

  it("agenda por dependência: ramo rápido não espera camada de ramo lento", async () => {
    // start → slow → slow2      start → fast → after_fast
    const plan = assertValidWorkflow(
      workflow(
        [trigger("start"), map("slow", {}), map("slow2", {}), map("fast", {}), map("after_fast", {})],
        [edge("start", "slow"), edge("slow", "slow2"), edge("start", "fast"), edge("fast", "after_fast")],
      ),
    );
    const d = deferredExecutors();
    const run = executeWorkflow(plan, { executors: d.executors });
    await d.flush();
    await d.finish("fast");
    expect(d.running()).toEqual(["slow", "after_fast"]);
    await d.finish("after_fast");
    await d.finish("slow");
    await d.finish("slow2");
    expect((await run).status).toBe("succeeded");
  });

  it("paralelismo real com utility.wait: tempo total ≈ ramo mais lento", async () => {
    vi.useFakeTimers();
    const plan = assertValidWorkflow(
      workflow(
        [trigger("start"), wait("w1", 300), wait("w2", 500), wait("w3", 200), map("merge", {})],
        [edge("start", "w1"), edge("start", "w2"), edge("start", "w3"), edge("w1", "merge"), edge("w2", "merge"), edge("w3", "merge")],
      ),
    );
    const run = executeWorkflow(plan);
    await vi.advanceTimersByTimeAsync(500);
    const result = await run;
    vi.useRealTimers();
    expect(result.status).toBe("succeeded");
    expect(result.durationMs).toBe(500); // sequencial seria 1000ms
  });

  it("respeita maxConcurrency", async () => {
    const plan = assertValidWorkflow(
      workflow(
        [trigger("start"), map("a", {}), map("b", {}), map("c", {})],
        [edge("start", "a"), edge("start", "b"), edge("start", "c")],
      ),
    );
    const d = deferredExecutors();
    const run = executeWorkflow(plan, { executors: d.executors, maxConcurrency: 2 });
    await d.flush();
    expect(d.running()).toEqual(["a", "b"]);
    await d.finish("a");
    expect(d.running()).toEqual(["b", "c"]);
    await d.finish("b");
    await d.finish("c");
    expect((await run).status).toBe("succeeded");
  });

  describe("fluxo condicional", () => {
    const conditional = assertValidWorkflow(
      workflow(
        [
          trigger("start"),
          condition("is_expensive", "{{start.price}} > 100"),
          map("alert", { msg: "caro: {{start.price}}" }),
          map("alert_followup", {}),
          map("normal", { msg: "ok" }),
          map("done", { price: "{{start.price}}", expensive: "{{is_expensive.result}}" }),
        ],
        [
          edge("start", "is_expensive"),
          edge("is_expensive", "alert", "true"),
          edge("alert", "alert_followup"),
          edge("is_expensive", "normal", "false"),
          edge("alert_followup", "done"),
          edge("normal", "done"),
        ],
      ),
    );

    it("ramo true executa, ramo false é pulado e a convergência roda", async () => {
      const result = await executeWorkflow(conditional, { triggerPayload: { price: 150 } });
      expect(result.status).toBe("succeeded");
      expect(result.nodes["normal"]?.status).toBe("skipped");
      expect(result.nodes["alert_followup"]?.status).toBe("succeeded");
      expect(result.outputs["done"]).toEqual({ price: 150, expensive: true });
    });

    it("ramo false executa e todo o ramo true é pulado", async () => {
      const result = await executeWorkflow(conditional, { triggerPayload: { price: 50 } });
      expect(result.nodes["alert"]?.status).toBe("skipped");
      expect(result.nodes["alert_followup"]?.status).toBe("skipped");
      expect(result.outputs["normal"]).toEqual({ msg: "ok" });
      expect(result.outputs["done"]).toEqual({ price: 50, expensive: false });
    });

    it("expressão inválida falha o nó de condição com erro explícito", async () => {
      const result = await executeWorkflow(conditional, { triggerPayload: { price: "barato" } });
      expect(result.status).toBe("failed");
      expect(result.failedNodeId).toBe("is_expensive");
      expect(result.nodes["is_expensive"]?.error).toMatchObject({ name: "ExpressionError" });
    });

    it("executor customizado de condição precisa devolver { result: boolean }", async () => {
      const result = await executeWorkflow(conditional, {
        triggerPayload: { price: 1 },
        executors: { ...createDefaultExecutors(), "logic.condition": async () => ({ result: "sim" }) },
      });
      expect(result.nodes["is_expensive"]?.error).toMatchObject({ code: "INVALID_OUTPUT" });
    });
  });

  describe("falhas (fail-fast)", () => {
    it("para de agendar, deixa os nós em andamento terminarem e cancela os pendentes", async () => {
      const plan = assertValidWorkflow(
        workflow(
          [trigger("start"), map("boom", {}), map("sibling", {}), map("after_boom", {}), map("after_sibling", {})],
          [edge("start", "boom"), edge("start", "sibling"), edge("boom", "after_boom"), edge("sibling", "after_sibling")],
        ),
      );
      let releaseSibling: () => void = () => undefined;
      const executors: ExecutorRegistry = {
        ...createDefaultExecutors(),
        "transform.json": ({ node: n }) => {
          if (n.id === "boom") return Promise.reject(Object.assign(new Error("API externa caiu"), { code: "ECONNRESET" }));
          if (n.id === "sibling") return new Promise((resolve) => (releaseSibling = () => resolve("ok")));
          return Promise.resolve("ran");
        },
      };
      const run = executeWorkflow(plan, { executors });
      await new Promise((r) => setImmediate(r));
      releaseSibling();
      const result = await run;

      expect(result.status).toBe("failed");
      expect(result.failedNodeId).toBe("boom");
      expect(result.nodes["boom"]).toMatchObject({ status: "failed", error: { message: "API externa caiu", code: "ECONNRESET" } });
      expect(result.nodes["sibling"]?.status).toBe("succeeded");
      expect(result.nodes["after_boom"]?.status).toBe("cancelled");
      expect(result.nodes["after_sibling"]?.status).toBe("cancelled");
    });

    it("tipo de nó sem executor falha com UNSUPPORTED_NODE_TYPE", async () => {
      const plan = assertValidWorkflow(
        workflow(
          [trigger("start"), node({ id: "llm", type: "ai.llm", config: { model: "m", prompt: "p" } } as Parameters<typeof node>[0])],
          [edge("start", "llm")],
        ),
      );
      const result = await executeWorkflow(plan);
      expect(result.nodes["llm"]?.error).toMatchObject({ code: "UNSUPPORTED_NODE_TYPE", retryable: false });
    });

    it("erro de interpolação em tempo de execução falha o nó", async () => {
      const plan = assertValidWorkflow(
        workflow([trigger("start"), map("m", { x: "{{start.missing}}" })], [edge("start", "m")]),
      );
      const result = await executeWorkflow(plan, { triggerPayload: {} });
      expect(result.nodes["m"]?.error).toMatchObject({ name: "InterpolationError" });
    });

    it("serializa valores lançados que não são Error", async () => {
      const plan = assertValidWorkflow(workflow([trigger("start"), map("m", {})], [edge("start", "m")]));
      const result = await executeWorkflow(plan, {
        executors: { ...createDefaultExecutors(), "transform.json": () => Promise.reject("texto") },
      });
      expect(result.nodes["m"]?.error).toEqual({ name: "Error", message: "texto" });
    });
  });

  describe("cancelamento", () => {
    it("abort externo cancela nós em andamento e pendentes", async () => {
      const plan = assertValidWorkflow(
        workflow([trigger("start"), wait("long", 60_000), map("after", {})], [edge("start", "long"), edge("long", "after")]),
      );
      const controller = new AbortController();
      const run = executeWorkflow(plan, { signal: controller.signal });
      await new Promise((r) => setImmediate(r));
      controller.abort();
      const result = await run;
      expect(result.status).toBe("cancelled");
      expect(result.nodes["long"]?.status).toBe("cancelled");
      expect(result.nodes["after"]?.status).toBe("cancelled");
    });

    it("signal já abortado não executa nada", async () => {
      const plan = assertValidWorkflow(workflow([trigger("start"), map("m", {})], [edge("start", "m")]));
      const controller = new AbortController();
      controller.abort();
      const result = await executeWorkflow(plan, { signal: controller.signal });
      expect(result.status).toBe("cancelled");
      expect(Object.values(result.nodes).every((s) => s.status === "cancelled")).toBe(true);
    });
  });

  describe("gatilhos e configuração", () => {
    const multi = assertValidWorkflow(
      workflow(
        [
          trigger("manual"),
          node({ id: "hook", type: "trigger.webhook", config: { path: "/in" } } as Parameters<typeof node>[0]),
          map("from_hook", { body: "{{hook}}" }),
          map("shared", {}),
        ],
        [edge("hook", "from_hook"), edge("from_hook", "shared"), edge("manual", "shared")],
      ),
    );

    it("executa a partir do gatilho escolhido e pula os outros", async () => {
      const result = await executeWorkflow(multi, { triggerId: "hook", triggerPayload: { id: 1 } });
      expect(result.triggerId).toBe("hook");
      expect(result.nodes["manual"]?.status).toBe("skipped");
      expect(result.outputs["from_hook"]).toEqual({ body: { id: 1 } });
      expect(result.nodes["shared"]?.status).toBe("succeeded");
    });

    it("exige triggerId quando há mais de um gatilho", async () => {
      await expect(executeWorkflow(multi)).rejects.toMatchObject({ code: "TRIGGER_REQUIRED" });
      await expect(executeWorkflow(multi, { triggerId: "shared" })).rejects.toThrow(RunConfigurationError);
    });

    it("valida maxConcurrency", async () => {
      await expect(executeWorkflow(multi, { triggerId: "manual", maxConcurrency: 0 })).rejects.toMatchObject({
        code: "INVALID_CONCURRENCY",
      });
    });

    it("gatilho sem payload produz objeto vazio e usa o relógio injetado", async () => {
      let t = 1000;
      const plan = assertValidWorkflow(workflow([trigger("start")]));
      const result = await executeWorkflow(plan, { now: () => (t += 10) });
      expect(result.outputs["start"]).toEqual({});
      expect(result.nodes["start"]).toMatchObject({ durationMs: 10 });
    });
  });

  describe("retomada a partir de checkpoint", () => {
    const plan = assertValidWorkflow(
      workflow(
        [trigger("start"), map("a", { v: "{{start.n}}" }), condition("check", "{{a.v}} > 10"), map("big", { ok: true }), map("small", {}), map("end", { from: "{{a.v}}" })],
        [edge("start", "a"), edge("a", "check"), edge("check", "big", "true"), edge("check", "small", "false"), edge("big", "end"), edge("small", "end")],
      ),
    );

    it("não reexecuta nós do checkpoint e reaproveita suas saídas e decisões", async () => {
      const calls: string[] = [];
      const spy: NodeExecutor = async (ctx) => {
        calls.push(ctx.node.id);
        return createDefaultExecutors()["transform.json"]?.(ctx as never);
      };
      const events: RunEvent[] = [];
      const result = await executeWorkflow(plan, {
        executors: { ...createDefaultExecutors(), "transform.json": spy },
        checkpoint: { start: { n: 42 }, a: { v: 42 }, check: { result: true } },
        onEvent: (e) => events.push(e),
      });

      expect(result.status).toBe("succeeded");
      expect(calls).toEqual(["big", "end"]);
      expect(result.nodes["a"]).toMatchObject({ status: "succeeded", restored: true, output: { v: 42 } });
      expect(result.nodes["small"]?.status).toBe("skipped");
      expect(result.outputs["end"]).toEqual({ from: 42 });
      expect(events.filter((e) => e.type === "node.restored").map((e) => (e as { nodeId: string }).nodeId)).toEqual([
        "start",
        "a",
        "check",
      ]);
    });

    it("rejeita checkpoint incoerente com o plano", async () => {
      await expect(executeWorkflow(plan, { checkpoint: { ghost: {} } })).rejects.toMatchObject({ code: "INVALID_CHECKPOINT" });
      await expect(executeWorkflow(plan, { checkpoint: { check: { result: "sim" } } })).rejects.toMatchObject({
        code: "INVALID_CHECKPOINT",
      });
      const multi = assertValidWorkflow(workflow([trigger("t1"), trigger("t2"), map("x", {})], [edge("t1", "x"), edge("t2", "x")]));
      await expect(executeWorkflow(multi, { triggerId: "t1", checkpoint: { t2: {} } })).rejects.toThrow(RunConfigurationError);
    });
  });
});
