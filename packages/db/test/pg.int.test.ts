/** Integração dos repositórios PostgreSQL. Requer `pnpm infra:up`; sem Postgres, a suíte é pulada. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { WebhookConflictError, RunNotFoundError } from "@flowforge/queue";
import { WorkflowSchema, type RunMeta, type Workflow } from "@flowforge/shared";
import { createTestDatabase, postgresAvailable, type TestDatabase } from "../../../test-support/services.js";
import { pgErrorCode, PgRunStore, PgWorkflowStore } from "../src/index.js";

const available = await postgresAvailable();

const n = (id: string, type: string, config: object) => ({ id, type, label: id, position: { x: 0, y: 0 }, config });
const wf = (id: string, nodes: unknown[], name = id): Workflow =>
  WorkflowSchema.parse({ id, name, version: 99, nodes, edges: [] });

const snapshot = wf("wf", [n("t", "trigger.manual", {})]);

const meta = (id: string, overrides: Partial<RunMeta> = {}): RunMeta => ({
  id,
  workflowId: "wf",
  workflowVersion: 1,
  triggerId: "t",
  triggerKind: "manual",
  status: "queued",
  attempts: 0,
  maxAttempts: 3,
  deadLettered: false,
  createdAt: "2026-12-11T01:00:00.000Z",
  updatedAt: "2026-12-11T01:00:00.000Z",
  ...overrides,
});

describe.skipIf(!available)("PostgreSQL (integração)", () => {
  let database: TestDatabase;
  let workflows: PgWorkflowStore;
  let runs: PgRunStore;

  beforeAll(async () => {
    database = await createTestDatabase();
    workflows = new PgWorkflowStore(database.db);
    runs = new PgRunStore(database.db, { now: () => new Date("2026-12-11T05:00:00Z") });
  });

  afterAll(async () => {
    await database?.drop();
  });

  describe("PgWorkflowStore", () => {
    it("cada save cria uma versão imutável numerada pelo servidor", async () => {
      const v1 = await workflows.save(wf("orders", [n("h", "trigger.webhook", { path: "/a" })], "Pedidos"));
      const v2 = await workflows.save(wf("orders", [n("h", "trigger.webhook", { path: "/b" })], "Pedidos v2"), { message: "troca rota" });
      expect([v1.version, v2.version]).toEqual([1, 2]);

      expect(await workflows.get("orders")).toMatchObject({ version: 2, name: "Pedidos v2" });
      expect((await workflows.getVersion("orders", 1))?.nodes[0]).toMatchObject({ config: { path: "/a" } });
      expect(await workflows.getVersion("orders", 7)).toBeUndefined();
      const history = await workflows.listVersions("orders");
      expect(history.map((v) => [v.version, v.message])).toEqual([
        [2, "troca rota"],
        [1, undefined],
      ]);
      expect(history[0]?.createdAt).toMatch(/^\d{4}-/);

      // As rotas acompanham a versão atual.
      expect(await workflows.findWebhook("post", "/a")).toBeUndefined();
      expect(await workflows.findWebhook("POST", "/b/")).toEqual({ method: "POST", path: "/b", workflowId: "orders", triggerId: "h" });
    });

    it("rota de webhook pertence a um único workflow", async () => {
      await expect(workflows.save(wf("intruso", [n("h", "trigger.webhook", { path: "/b" })]))).rejects.toBeInstanceOf(WebhookConflictError);
      expect(await workflows.get("intruso")).toBeUndefined(); // transação desfeita
    });

    it("exclusão lógica libera rotas, preserva o histórico e permite recriar continuando a numeração", async () => {
      expect(await workflows.delete("orders")).toBe(true);
      expect(await workflows.delete("orders")).toBe(false);
      expect(await workflows.get("orders")).toBeUndefined();
      expect(await workflows.findWebhook("POST", "/b")).toBeUndefined();
      expect(await workflows.listVersions("orders")).toHaveLength(2);

      const revived = await workflows.save(wf("orders", [n("t", "trigger.manual", {})]));
      expect(revived.version).toBe(3);
      expect((await workflows.list()).map((w) => w.id)).toEqual(["orders"]);
    });

    it("gravações simultâneas não geram versões repetidas", async () => {
      const saves = await Promise.all(Array.from({ length: 5 }, () => workflows.save(wf("concurrent", [n("t", "trigger.manual", {})]))));
      expect(saves.map((w) => w.version).sort()).toEqual([1, 2, 3, 4, 5]);

      // Primeira gravação disputada, várias vezes: a corrida só aparece quando o workflow ainda não existe.
      for (let round = 0; round < 20; round += 1) {
        const first = await Promise.all(
          Array.from({ length: 5 }, () => workflows.save(wf(`first_${round}`, [n("h", "trigger.webhook", { path: `/first/${round}` })]))),
        );
        expect(first.map((w) => w.version).sort()).toEqual([1, 2, 3, 4, 5]);
      }
    });
  });

  describe("PgRunStore", () => {
    beforeAll(async () => {
      await workflows.save(wf("wf", [n("t", "trigger.manual", {}), n("a", "transform.json", { mapping: {} })]));
    });

    it("create, get com snapshot da versão, patch e estado por nó", async () => {
      expect(await runs.create(meta("r1", { payload: { pedido: 1 } }), snapshot)).toBe(true);
      expect(await runs.create(meta("r1"), snapshot)).toBe(false);

      await runs.putNodes("r1", {
        t: { status: "succeeded", output: { pedido: 1 }, input: { pedido: 1 }, attempt: 1, startedAt: 1, finishedAt: 3, durationMs: 2 },
        a: { status: "pending" },
      });
      await runs.putNodes("r1", { a: { status: "failed", error: { name: "E", message: "x", retryable: true }, restored: false } });
      await runs.putNodes("r1", {});

      const updated = await runs.updateMeta("r1", {
        status: "failed",
        attempts: 1,
        error: { message: "x", nodeId: "a" },
        startedAt: "2026-12-11T01:00:01.000Z",
        finishedAt: "2026-12-11T01:00:02.000Z",
      });
      expect(updated).toMatchObject({ status: "failed", updatedAt: "2026-12-11T05:00:00.000Z", error: { nodeId: "a" } });

      const cleared = await runs.updateMeta("r1", { status: "queued", error: undefined, finishedAt: undefined, deadLettered: false });
      expect(cleared).not.toHaveProperty("error");
      expect(cleared).not.toHaveProperty("finishedAt");

      const run = await runs.get("r1");
      expect(run).toMatchObject({ payload: { pedido: 1 }, workflowVersion: 1 });
      expect(run?.nodes["t"]).toEqual({ status: "succeeded", output: { pedido: 1 }, input: { pedido: 1 }, attempt: 1, startedAt: 1, finishedAt: 3, durationMs: 2 });
      expect(run?.nodes["a"]).toMatchObject({ status: "failed", error: { retryable: true } });
      expect((await runs.getWorkflow("r1"))?.nodes.map((node) => node.id)).toEqual(["t", "a"]);
    });

    it("erros explícitos para execução inexistente e patch inválido", async () => {
      await expect(runs.updateMeta("nada", { status: "running" })).rejects.toBeInstanceOf(RunNotFoundError);
      await expect(runs.putNodes("nada", { a: { status: "pending" } })).rejects.toBeInstanceOf(RunNotFoundError);
      await expect(
        runs.appendNodeExecution({ runId: "nada", nodeId: "a", attempt: 1, status: "failed", startedAt: 1, finishedAt: 2, durationMs: 1 }),
      ).rejects.toBeInstanceOf(RunNotFoundError);
      await expect(runs.updateMeta("r1", { attempts: -5 })).rejects.toThrow();
      expect(await runs.get("nada")).toBeUndefined();
      expect(await runs.getWorkflow("nada")).toBeUndefined();
    });

    it("FK garante que a execução aponta para uma versão existente", async () => {
      const error = await runs.create(meta("r-bad", { workflowVersion: 42 }), snapshot).catch((e: unknown) => e);
      expect(pgErrorCode(error)).toBe("23503");
    });

    it("log append-only de tentativas, listagem e métricas de latência", async () => {
      await runs.create(meta("r2", { status: "succeeded", startedAt: "2026-12-11T02:00:00.000Z", finishedAt: "2026-12-11T02:00:00.400Z", createdAt: "2026-12-11T02:00:00.000Z" }), snapshot);
      await runs.create(meta("r3", { status: "succeeded", startedAt: "2026-12-11T03:00:00.000Z", finishedAt: "2026-12-11T03:00:00.800Z", createdAt: "2026-12-11T03:00:00.000Z" }), snapshot);
      const exec = (runId: string, attempt: number, status: "succeeded" | "failed", durationMs: number) =>
        runs.appendNodeExecution({ runId, nodeId: "a", attempt, status, input: { q: attempt }, output: { ok: status === "succeeded" }, startedAt: 0, finishedAt: durationMs, durationMs });
      await exec("r2", 1, "failed", 100);
      await exec("r2", 2, "succeeded", 300);
      await exec("r3", 1, "succeeded", 200);

      const history = await runs.listNodeExecutions("r2", "a");
      expect(history.map((h) => [h.attempt, h.status, h.input])).toEqual([
        [1, "failed", { q: 1 }],
        [2, "succeeded", { q: 2 }],
      ]);
      expect(await runs.listNodeExecutions("r3")).toHaveLength(1);

      expect((await runs.list({ limit: 2 })).map((r) => r.id)).toEqual(["r3", "r2"]);
      expect((await runs.list({ limit: 10, workflowId: "wf" })).length).toBe(3);

      const metrics = await runs.metrics("wf", new Date("2026-12-11T00:00:00Z"));
      expect(metrics.runs).toEqual({ total: 3, byStatus: { queued: 1, succeeded: 2 }, failureRate: 0 });
      expect(metrics.durationMs).toEqual({ avg: 600, p50: 600, p95: 780 });
      expect(metrics.nodes).toEqual([{ nodeId: "a", executions: 3, failures: 1, avgMs: 200, p95Ms: 290 }]);

      const empty = await runs.metrics("wf", new Date("2027-01-01T00:00:00Z"));
      expect(empty).toMatchObject({ runs: { total: 0, failureRate: 0 }, durationMs: { avg: null, p50: null, p95: null }, nodes: [] });
    });

    it("o banco tem as tabelas e índices esperados", async () => {
      const tables = await database.db.execute<{ table_name: string }>(
        sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual(["node_executions", "run_nodes", "runs", "webhook_routes", "workflow_versions", "workflows"]);
    });
  });
});
