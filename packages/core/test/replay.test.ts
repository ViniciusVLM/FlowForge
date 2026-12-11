import { describe, expect, it } from "vitest";
import { assertValidWorkflow, descendantsOf, executeWorkflow, planReplay, resolveNodeInput } from "../src/index.js";
import { condition, edge, node, trigger, workflow } from "./fixtures.js";

const map = (id: string, mapping: Record<string, unknown> = {}) => node({ id, config: { mapping } } as Parameters<typeof node>[0]);

// start → a → b → d
//      ↘ c ───────↗   (c é um ramo paralelo independente de a/b)
const plan = assertValidWorkflow(
  workflow(
    [trigger("start"), map("a", { v: "{{start.n}}" }), map("b", { v: "{{a.v}}" }), map("c", { k: 1 }), map("d", { b: "{{b.v}}", c: "{{c.k}}" })],
    [edge("start", "a"), edge("a", "b"), edge("b", "d"), edge("start", "c"), edge("c", "d")],
  ),
);

const ok = (output: unknown) => ({ status: "succeeded", output });

describe("planReplay", () => {
  it("reexecuta o nó escolhido e seus descendentes, reaproveitando o resto (inclusive ramos paralelos)", () => {
    const previous = { start: ok({ n: 1 }), a: ok({ v: 1 }), b: { status: "failed" }, c: ok({ k: 1 }), d: { status: "cancelled" } };
    const result = planReplay(plan, previous, "b", "start");
    expect(result).toEqual({
      ok: true,
      value: { checkpoint: { start: { n: 1 }, a: { v: 1 }, c: { k: 1 } }, reused: ["start", "a", "c"], rerun: ["b", "d"] },
    });
  });

  it("replay a partir de um nó que já tinha concluído também o reexecuta", () => {
    const previous = { start: ok({ n: 1 }), a: ok({ v: 1 }), b: ok({ v: 1 }), c: ok({ k: 1 }), d: ok({}) };
    const result = planReplay(plan, previous, "a", "start");
    expect(result.ok && result.value.rerun).toEqual(["a", "b", "d"]);
    expect(result.ok && result.value.reused).toEqual(["start", "c"]);
  });

  it("recusa quando falta dado de algum ancestral", () => {
    const previous = { start: ok({ n: 1 }), a: { status: "failed" }, c: ok({ k: 1 }) };
    expect(planReplay(plan, previous, "d", "start")).toEqual({
      ok: false,
      error: expect.objectContaining({ code: "MISSING_UPSTREAM_DATA", nodeIds: ["a", "b"] }),
    });
  });

  it("valida nó e gatilho contra a versão do workflow", () => {
    expect(planReplay(plan, {}, "ghost", "start")).toMatchObject({ ok: false, error: { code: "UNKNOWN_NODE" } });
    expect(planReplay(plan, {}, "a", "outro")).toMatchObject({ ok: false, error: { code: "UNKNOWN_TRIGGER" } });
  });

  it("aceita ancestrais pulados (ramo inativo) e ignora gatilhos alheios", () => {
    const branchy = assertValidWorkflow(
      workflow(
        [trigger("t1"), trigger("t2"), condition("check", "{{t1.ok}} == true"), map("yes"), map("no"), map("merge"), map("after")],
        [edge("t1", "check"), edge("t2", "check"), edge("check", "yes", "true"), edge("check", "no", "false"), edge("yes", "merge"), edge("no", "merge"), edge("merge", "after")],
      ),
    );
    const previous = { t1: ok({ ok: true }), t2: { status: "skipped" }, check: ok({ result: true }), yes: ok({}), no: { status: "skipped" }, merge: ok({}), after: { status: "failed" } };
    const result = planReplay(branchy, previous, "after", "t1");
    expect(result.ok && result.value.reused).toEqual(["t1", "check", "yes", "merge"]);
    expect(result.ok && result.value.rerun).toEqual(["no", "after"]); // "no" será pulado de novo pela decisão restaurada
  });

  it("ponta a ponta com o runner: só o trecho afetado executa", async () => {
    const first = await executeWorkflow(plan, { triggerPayload: { n: 5 } });
    const replay = planReplay(plan, first.nodes, "b", "start");
    if (!replay.ok) throw new Error(replay.error.message);
    const started: string[] = [];
    const second = await executeWorkflow(plan, {
      checkpoint: replay.value.checkpoint,
      onEvent: (e) => {
        if (e.type === "node.started") started.push(e.nodeId);
      },
    });
    expect(started).toEqual(["b", "d"]);
    expect(second.outputs["d"]).toEqual({ b: 5, c: 1 });
    expect(second.nodes["b"]?.input).toEqual({ mapping: { v: 5 } });
  });
});

describe("helpers", () => {
  it("descendantsOf e resolveNodeInput", () => {
    expect([...descendantsOf(plan.graph, "a")].sort()).toEqual(["b", "d"]);
    const a = plan.graph.nodes.get("a")!;
    expect(resolveNodeInput(a, { start: { n: 2 } }, undefined)).toEqual({ mapping: { v: 2 } });
    expect(resolveNodeInput(a, {}, undefined)).toEqual({ mapping: { v: "{{start.n}}" } }); // falha → config crua
    expect(resolveNodeInput(plan.graph.nodes.get("start")!, {}, undefined)).toEqual({});
    expect(resolveNodeInput(plan.graph.nodes.get("start")!, {}, { x: 1 })).toEqual({ x: 1 });
  });
});
