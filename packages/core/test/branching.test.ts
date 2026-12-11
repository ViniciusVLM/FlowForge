import { describe, expect, it } from "vitest";
import { assertValidWorkflow, resolveSkippedNodes } from "../src/index.js";
import { condition, edge, node, trigger, workflow } from "./fixtures.js";

//  start → check ─true──→ alert ──┐
//                └false─→ log ────┴→ done
//                └false─→ archive → cleanup
const plan = assertValidWorkflow(
  workflow(
    [
      trigger("start"),
      condition("check"),
      node({ id: "alert" }),
      node({ id: "log" }),
      node({ id: "archive" }),
      node({ id: "cleanup" }),
      node({ id: "done" }),
    ],
    [
      edge("start", "check"),
      edge("check", "alert", "true"),
      edge("check", "log", "false"),
      edge("check", "archive", "false"),
      edge("archive", "cleanup"),
      edge("alert", "done"),
      edge("log", "done"),
    ],
  ),
);

describe("resolveSkippedNodes (fluxo condicional)", () => {
  it("condição verdadeira pula o ramo false e tudo que só depende dele", () => {
    const skipped = resolveSkippedNodes(plan, { decisions: new Map([["check", true]]) });
    expect([...skipped].sort()).toEqual(["archive", "cleanup", "log"]);
  });

  it("condição falsa pula o ramo true; a convergência continua ativa (junção OR)", () => {
    const skipped = resolveSkippedNodes(plan, { decisions: new Map([["check", false]]) });
    expect([...skipped]).toEqual(["alert"]);
    expect(skipped.has("done")).toBe(false);
  });

  it("condição ainda não avaliada não pula nada (resolução incremental)", () => {
    expect(resolveSkippedNodes(plan, { decisions: new Map() }).size).toBe(0);
  });

  it("condições aninhadas propagam o salto", () => {
    const nested = assertValidWorkflow(
      workflow(
        [trigger("start"), condition("outer"), condition("inner"), node({ id: "deep" }), node({ id: "other" })],
        [
          edge("start", "outer"),
          edge("outer", "inner", "true"),
          edge("inner", "deep", "true"),
          edge("outer", "other", "false"),
        ],
      ),
    );
    const skipped = resolveSkippedNodes(nested, { decisions: new Map([["outer", false]]) });
    expect([...skipped].sort()).toEqual(["deep", "inner"]);
  });

  it("com múltiplos gatilhos, pula os gatilhos não acionados e seus ramos exclusivos", () => {
    const multi = assertValidWorkflow(
      workflow(
        [
          trigger("manual"),
          node({ id: "hook", type: "trigger.webhook", config: { path: "/hook" } } as Parameters<typeof node>[0]),
          node({ id: "from_hook" }),
          node({ id: "shared" }),
        ],
        [edge("hook", "from_hook"), edge("from_hook", "shared"), edge("manual", "shared")],
      ),
    );
    const skipped = resolveSkippedNodes(multi, { decisions: new Map(), triggerId: "manual" });
    expect([...skipped].sort()).toEqual(["from_hook", "hook"]);
  });
});
