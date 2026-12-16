import { UnrecoverableError } from "bullmq";
import { describe, expect, it } from "vitest";
import { FakeLlmProvider } from "@flowforge/ai";
import { createDefaultExecutors, LlmError } from "@flowforge/core";
import { MemoryDeadLetterQueue, MemoryRunStore, MemoryWorkflowStore, type RunStore } from "@flowforge/queue";
import { WorkflowSchema, type RunMeta, type Workflow } from "@flowforge/shared";
import { handleFailedJob, processRunJob, RetryableRunError, runIdForJob, type ProcessorDeps, type RunJob } from "../src/processor.js";

// ---------------------------------------------------------------------------
// API externa simulada: cada URL responde com uma sequência roteirizada
// ---------------------------------------------------------------------------

type Scripted = number | "network";

/** `fetch` falso: cada chamada consome o próximo item da sequência da URL (o último se repete). */
const scriptedFetch = (script: Record<string, Scripted[]>) => {
  const calls = new Map<string, number>();
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const key = `${url.origin}${url.pathname}`;
    const count = (calls.get(key) ?? 0) + 1;
    calls.set(key, count);
    const sequence = script[key] ?? [200];
    const step = sequence[Math.min(count, sequence.length) - 1] as Scripted;
    if (step === "network") throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    return new Response(JSON.stringify({ ok: step < 400, total: 750, call: count }), {
      status: step,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls: (key: string) => calls.get(key) ?? 0 };
};

const ORDERS = "http://orders.test/orders";
const NOTIFY = "http://notify.test/send";

const pipeline: Workflow = WorkflowSchema.parse({
  id: "orders_pipeline",
  name: "Pedidos",
  version: 3,
  nodes: [
    { id: "start", type: "trigger.manual", label: "Início", position: { x: 0, y: 0 }, config: {} },
    { id: "fetch_orders", type: "action.http", label: "Pedidos", position: { x: 0, y: 0 }, config: { url: ORDERS } },
    {
      id: "notify",
      type: "action.http",
      label: "Notificar",
      position: { x: 0, y: 0 },
      config: { url: NOTIFY, method: "POST", body: { total: "{{fetch_orders.data.total}}" } },
    },
    { id: "summary", type: "transform.json", label: "Resumo", position: { x: 0, y: 0 }, config: { mapping: { total: "{{fetch_orders.data.total}}", sent: "{{notify.status}}" } } },
  ],
  edges: [
    { id: "e1", source: "start", target: "fetch_orders" },
    { id: "e2", source: "fetch_orders", target: "notify" },
    { id: "e3", source: "notify", target: "summary" },
  ],
});

const T0 = new Date("2026-12-11T12:00:00.000Z");

const setup = async (script: Record<string, Scripted[]> = {}, options: { workflow?: Workflow; runs?: RunStore } = {}) => {
  const api = scriptedFetch(script);
  const workflows = new MemoryWorkflowStore();
  await workflows.save(options.workflow ?? pipeline);
  const runs = options.runs ?? new MemoryRunStore(() => T0);
  const deadLetters = new MemoryDeadLetterQueue();
  const deps: ProcessorDeps = {
    runs,
    workflows,
    deadLetters,
    executors: createDefaultExecutors({ fetch: api.fetch }),
    now: () => T0,
  };
  return { api, workflows, runs, deadLetters, deps };
};

const newRun = (overrides: Partial<RunMeta> = {}): RunMeta => ({
  id: "run-1",
  workflowId: pipeline.id,
  workflowVersion: pipeline.version,
  triggerId: "start",
  triggerKind: "manual",
  status: "queued",
  payload: { source: "teste" },
  attempts: 0,
  maxAttempts: 3,
  deadLettered: false,
  createdAt: T0.toISOString(),
  updatedAt: T0.toISOString(),
  ...overrides,
});

const job = (attemptsMade: number, data: unknown = { runId: "run-1", workflowId: pipeline.id, triggerId: "start", triggerKind: "manual" }, attempts = 3): RunJob => ({
  id: `job-${attemptsMade}`,
  data,
  attemptsMade,
  opts: { attempts },
});

describe("processRunJob", () => {
  it("executa a execução registrada e grava estado por nó", async () => {
    const { runs, deps, api } = await setup();
    await runs.create(newRun(), pipeline);

    const outcome = await processRunJob(job(0), deps);

    expect(outcome).toMatchObject({ runId: "run-1", status: "succeeded", attempt: 1 });
    const run = await runs.get("run-1");
    expect(run).toMatchObject({ status: "succeeded", attempts: 1, startedAt: T0.toISOString(), finishedAt: T0.toISOString() });
    expect(run?.nodes["summary"]).toMatchObject({ status: "succeeded", output: { total: 750, sent: 200 } });
    expect(run?.nodes["start"]?.output).toEqual({ source: "teste" });
    expect(api.calls(ORDERS)).toBe(1);
  });

  describe("API externa instável", () => {
    it("falha transitória (503): agenda retry e, na nova tentativa, retoma do nó que falhou sem repetir os anteriores", async () => {
      const { runs, deps, api, deadLetters } = await setup({ [NOTIFY]: [503, 200] });
      await runs.create(newRun(), pipeline);

      const first = processRunJob(job(0), deps);
      await expect(first).rejects.toBeInstanceOf(RetryableRunError);
      await expect(first).rejects.toMatchObject({ nodeId: "notify" });

      const afterFailure = await runs.get("run-1");
      expect(afterFailure).toMatchObject({ status: "retrying", attempts: 1, error: { nodeId: "notify", retryable: true, code: "HTTP_ERROR" } });
      expect(afterFailure?.nodes["fetch_orders"]?.status).toBe("succeeded"); // dado preservado
      expect(afterFailure?.nodes["notify"]?.status).toBe("failed");
      expect(afterFailure?.nodes["summary"]?.status).toBe("cancelled");

      const outcome = await processRunJob(job(1), deps);

      expect(outcome).toMatchObject({ status: "succeeded", attempt: 2 });
      expect(api.calls(ORDERS)).toBe(1); // NÃO foi chamado de novo
      expect(api.calls(NOTIFY)).toBe(2);
      const run = await runs.get("run-1");
      expect(run).toMatchObject({ status: "succeeded", attempts: 2 });
      expect(run?.error).toBeUndefined();
      expect(run?.nodes["fetch_orders"]).toMatchObject({ status: "succeeded", restored: true, attempt: 1, input: { url: ORDERS } });
      expect(run?.nodes["notify"]).toMatchObject({ attempt: 2, input: { body: { total: 750 } } });
      expect(await deadLetters.list(10)).toEqual([]);

      // Log imutável: cada tentativa de cada nó com entrada e saída.
      const log = await runs.listNodeExecutions("run-1", "notify");
      expect(log.map((e) => [e.attempt, e.status])).toEqual([
        [1, "failed"],
        [2, "succeeded"],
      ]);
      expect(log[0]).toMatchObject({ input: { method: "POST", body: { total: 750 } }, error: { code: "HTTP_ERROR", retryable: true } });
      expect(log[1]?.output).toMatchObject({ status: 200 });
      expect(await runs.listNodeExecutions("run-1", "fetch_orders")).toHaveLength(1);
    });

    it("erro de rede também é transitório", async () => {
      const { runs, deps } = await setup({ [ORDERS]: ["network", 200] });
      await runs.create(newRun(), pipeline);
      await expect(processRunJob(job(0), deps)).rejects.toThrow(/ECONNREFUSED/);
      await expect(processRunJob(job(1), deps)).resolves.toMatchObject({ status: "succeeded" });
    });

    it("tentativas esgotadas: vai para a DLQ como RETRIES_EXHAUSTED", async () => {
      const { runs, deps, deadLetters, api } = await setup({ [NOTIFY]: [503] });
      await runs.create(newRun(), pipeline);

      await expect(processRunJob(job(0), deps)).rejects.toBeInstanceOf(RetryableRunError);
      await expect(processRunJob(job(1), deps)).rejects.toBeInstanceOf(RetryableRunError);
      await expect(processRunJob(job(2), deps)).rejects.toBeInstanceOf(UnrecoverableError);

      expect(api.calls(ORDERS)).toBe(1);
      expect(api.calls(NOTIFY)).toBe(3);
      expect(await deadLetters.get("run-1")).toMatchObject({
        reason: "RETRIES_EXHAUSTED",
        attempts: 3,
        error: { nodeId: "notify", message: expect.stringContaining("HTTP 503") },
      });
      expect(await runs.get("run-1")).toMatchObject({ status: "failed", deadLettered: true, finishedAt: T0.toISOString() });
    });

    it("erro definitivo (404) vai direto para a DLQ, sem gastar tentativas", async () => {
      const { runs, deps, deadLetters, api } = await setup({ [NOTIFY]: [404] });
      await runs.create(newRun(), pipeline);

      await expect(processRunJob(job(0), deps)).rejects.toBeInstanceOf(UnrecoverableError);

      expect(api.calls(NOTIFY)).toBe(1);
      expect(await deadLetters.get("run-1")).toMatchObject({ reason: "NON_RETRYABLE", attempts: 1 });
      expect(await runs.get("run-1")).toMatchObject({ status: "failed", deadLettered: true, error: { retryable: false } });
    });
  });

  describe("nó ai.llm (Fase 5)", () => {
    const triage: Workflow = WorkflowSchema.parse({
      id: "triagem",
      name: "Triagem com IA",
      version: 1,
      nodes: [
        { id: "start", type: "trigger.manual", label: "Início", position: { x: 0, y: 0 }, config: {} },
        {
          id: "classificar",
          type: "ai.llm",
          label: "Classificar",
          position: { x: 0, y: 0 },
          config: { model: "claude-opus-5-5", prompt: "Classifique: {{start.source}}", outputSchema: { type: "object" } },
        },
        { id: "resultado", type: "transform.json", label: "Resultado", position: { x: 0, y: 0 }, config: { mapping: { fila: "{{classificar.data.fila}}" } } },
      ],
      edges: [
        { id: "e1", source: "start", target: "classificar" },
        { id: "e2", source: "classificar", target: "resultado" },
      ],
    });

    const setupLlm = async (provider: FakeLlmProvider) => {
      const ctx = await setup({}, { workflow: triage });
      const deps: ProcessorDeps = { ...ctx.deps, executors: createDefaultExecutors({ llm: { provider } }) };
      await ctx.runs.create(newRun({ workflowId: triage.id, workflowVersion: 1 }), triage);
      return { ...ctx, deps };
    };
    const triageJob = (attemptsMade: number) => job(attemptsMade, { runId: "run-1", workflowId: triage.id, triggerId: "start", triggerKind: "manual" });

    it("429 do provedor: retry com backoff e sucesso na tentativa seguinte, com uso de tokens no log", async () => {
      const provider = new FakeLlmProvider([new LlmError("RATE_LIMITED", "429"), '{"fila":"financeiro"}']);
      const { runs, deps } = await setupLlm(provider);

      await expect(processRunJob(triageJob(0), deps)).rejects.toBeInstanceOf(RetryableRunError);
      expect(await runs.get("run-1")).toMatchObject({ status: "retrying", error: { nodeId: "classificar", code: "LLM_ERROR", retryable: true } });

      await expect(processRunJob(triageJob(1), deps)).resolves.toMatchObject({ status: "succeeded", attempt: 2 });
      const run = await runs.get("run-1");
      expect(run?.nodes["resultado"]?.output).toEqual({ fila: "financeiro" });
      expect(run?.nodes["classificar"]?.output).toMatchObject({ provider: "fake", usage: { inputTokens: 10, outputTokens: 5 } });
      expect(provider.calls.map((call) => call.messages[0]?.content)).toEqual(["Classifique: teste", "Classifique: teste"]);
    });

    it("sem chave de API: falha definitiva, direto para a DLQ", async () => {
      const { runs, deps, deadLetters } = await setupLlm(new FakeLlmProvider([new LlmError("NOT_CONFIGURED", "Defina ANTHROPIC_API_KEY")]));
      await expect(processRunJob(triageJob(0), deps)).rejects.toBeInstanceOf(UnrecoverableError);
      expect(await deadLetters.get("run-1")).toMatchObject({ reason: "NON_RETRYABLE", error: { message: expect.stringContaining("ANTHROPIC_API_KEY") } });
      expect(await runs.get("run-1")).toMatchObject({ status: "failed", deadLettered: true });
    });
  });

  it("jobs do Cron (sem runId) criam o registro com id estável entre tentativas", async () => {
    const { runs, deps } = await setup({ [NOTIFY]: [503, 200] });
    const cronJob = (attemptsMade: number): RunJob => ({
      id: "repeat:cron.orders_pipeline.start:1765454400000",
      data: { workflowId: pipeline.id, triggerId: "start", triggerKind: "cron" },
      attemptsMade,
      opts: { attempts: 3 },
    });

    await expect(processRunJob(cronJob(0), deps)).rejects.toBeInstanceOf(RetryableRunError);
    const outcome = await processRunJob(cronJob(1), deps);

    expect(outcome.runId).toBe("cron-repeat-cron-orders_pipeline-start-1765454400000");
    const run = await runs.get(outcome.runId);
    expect(run).toMatchObject({ triggerKind: "cron", status: "succeeded", attempts: 2, workflowVersion: 1 }); // versão atribuída pelo store
    expect((await runs.list({ limit: 10 })).length).toBe(1);
  });

  it("job duplicado para execução concluída não reexecuta nada", async () => {
    const { runs, deps, api } = await setup();
    await runs.create(newRun(), pipeline);
    await processRunJob(job(0), deps);
    await processRunJob(job(0), deps);
    expect(api.calls(ORDERS)).toBe(1);
  });

  it("workflow removido antes da execução: DLQ WORKFLOW_NOT_FOUND", async () => {
    const { deps, deadLetters, workflows } = await setup();
    await workflows.delete(pipeline.id);
    const data = { workflowId: pipeline.id, triggerId: "start", triggerKind: "cron" };
    await expect(processRunJob({ id: "x1", data, attemptsMade: 0, opts: {} }, deps)).rejects.toBeInstanceOf(UnrecoverableError);
    expect((await deadLetters.list(5))[0]).toMatchObject({ reason: "WORKFLOW_NOT_FOUND", runId: "cron-x1" });
  });

  it("dados de job inválidos: DLQ INVALID_JOB", async () => {
    const { deps, deadLetters } = await setup();
    await expect(processRunJob({ id: "bad:1", data: { foo: 1 }, attemptsMade: 0, opts: {} }, deps)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await deadLetters.get("invalid-bad-1")).toMatchObject({ reason: "INVALID_JOB" });
  });

  it("snapshot com grafo inválido: DLQ INVALID_WORKFLOW", async () => {
    const { runs, deps, deadLetters } = await setup();
    const broken = { ...pipeline, edges: [...pipeline.edges, { id: "back", source: "summary", target: "fetch_orders" }] };
    await runs.create(newRun(), broken);
    await expect(processRunJob(job(0), deps)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await deadLetters.get("run-1")).toMatchObject({ reason: "INVALID_WORKFLOW", error: { message: expect.stringContaining("CYCLE_DETECTED") } });
    expect(await runs.get("run-1")).toMatchObject({ status: "failed", deadLettered: true });
  });

  it("falha ao persistir estado: pede nova tentativa em vez de perder dados", async () => {
    const inner = new MemoryRunStore(() => T0);
    let putCalls = 0;
    const flaky: RunStore = {
      create: (meta, wf) => inner.create(meta, wf),
      get: (id) => inner.get(id),
      getWorkflow: (id) => inner.getWorkflow(id),
      updateMeta: (id, patch) => inner.updateMeta(id, patch),
      list: (options) => inner.list(options),
      appendNodeExecution: (e) => inner.appendNodeExecution(e),
      listNodeExecutions: (id, node) => inner.listNodeExecutions(id, node),
      metrics: (id, since) => inner.metrics(id, since),
      putNodes: async (id, nodes) => {
        putCalls += 1;
        if (putCalls === 3) throw new Error("Redis caiu");
        return inner.putNodes(id, nodes);
      },
    };
    const { deps } = await setup({}, { runs: flaky });
    await inner.create(newRun(), pipeline);
    await expect(processRunJob(job(0), deps)).rejects.toThrow(/Redis caiu/);
  });

  it("cancelamento (worker encerrando): volta para a fila como retrying", async () => {
    const { runs, deps } = await setup();
    await runs.create(newRun(), pipeline);
    const controller = new AbortController();
    controller.abort(new Error("SIGTERM"));
    await expect(processRunJob(job(0), deps, controller.signal)).rejects.toBeInstanceOf(RetryableRunError);
    expect(await runs.get("run-1")).toMatchObject({ status: "retrying" });
  });

  it("runIdForJob exige id quando não há runId", () => {
    expect(() => runIdForJob({ workflowId: "a", triggerId: "b", triggerKind: "cron" }, undefined)).toThrow(UnrecoverableError);
    expect(runIdForJob({ runId: "r1", workflowId: "a", triggerId: "b", triggerKind: "manual" }, "j")).toBe("r1");
  });
});

describe("handleFailedJob (rede de segurança)", () => {
  const data = { runId: "run-1", workflowId: pipeline.id, triggerId: "start", triggerKind: "manual" };

  it("ignora falhas que ainda terão nova tentativa", async () => {
    const { runs, deps, deadLetters } = await setup();
    await runs.create(newRun(), pipeline);
    await handleFailedJob({ id: "1", data, attemptsMade: 1, opts: { attempts: 3 } }, new Error("x"), deps);
    expect(await deadLetters.list(5)).toEqual([]);
  });

  it("falha definitiva de infraestrutura entra na DLQ uma única vez", async () => {
    const { runs, deps, deadLetters } = await setup();
    await runs.create(newRun({ status: "running" }), pipeline);
    const failed: RunJob = { id: "1", data, attemptsMade: 3, opts: { attempts: 3 } };

    await handleFailedJob(failed, new Error("job stalled more than allowable limit"), deps);
    await handleFailedJob(failed, new Error("de novo"), deps);

    expect(await deadLetters.list(5)).toHaveLength(1);
    expect(await deadLetters.get("run-1")).toMatchObject({ reason: "WORKER_ERROR", error: { code: "WORKER_ERROR" } });
    expect(await runs.get("run-1")).toMatchObject({ status: "failed", deadLettered: true });
  });

  it("não duplica o que o processador já enviou para a DLQ e ignora jobs inválidos", async () => {
    const { runs, deps, deadLetters } = await setup({ [NOTIFY]: [404] });
    await runs.create(newRun(), pipeline);
    const failing = job(0);
    const error = await processRunJob(failing, deps).catch((e: Error) => e);
    await handleFailedJob(failing, error as Error, deps);
    await handleFailedJob({ id: "z", data: { nope: true }, attemptsMade: 9, opts: {} }, new UnrecoverableError("x"), deps);
    expect(await deadLetters.list(5)).toHaveLength(1);
  });
});
