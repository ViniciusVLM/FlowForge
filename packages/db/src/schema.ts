import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/*
 * Modelo relacional do FlowForge (Fase 3).
 *
 *   workflows ──< workflow_versions ──< runs ──< run_nodes
 *       │                                 │
 *       └──< webhook_routes               └──< node_executions (log de cada tentativa)
 *
 * - Cada alteração de um workflow cria uma NOVA linha imutável em `workflow_versions`.
 *   O rollback também é uma nova versão (cópia de uma antiga): o histórico nunca se perde.
 * - `runs` aponta para a versão exata executada (o "snapshot" é a própria versão).
 * - `run_nodes` guarda o estado ATUAL de cada nó (base do checkpoint e do replay).
 * - `node_executions` é append-only: entrada e saída de CADA tentativa de cada nó,
 *   usada para auditoria, depuração e métricas de latência.
 *
 * Este arquivo não importa nada local: o drizzle-kit o carrega isoladamente.
 */

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
};

export const workflows = pgTable("workflows", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  currentVersion: integer("current_version").notNull(),
  ...timestamps,
  /** Exclusão lógica: versões e execuções antigas continuam consultáveis. */
  deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
});

export const workflowVersions = pgTable(
  "workflow_versions",
  {
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflows.id),
    version: integer("version").notNull(),
    name: text("name").notNull(),
    /** Documento completo do workflow (já validado), imutável. */
    definition: jsonb("definition").notNull(),
    message: text("message"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workflowId, table.version] })],
);

export const webhookRoutes = pgTable(
  "webhook_routes",
  {
    method: text("method").notNull(),
    path: text("path").notNull(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflows.id),
    triggerId: text("trigger_id").notNull(),
  },
  // A PK garante no banco que uma rota pertence a um único workflow (mesmo com APIs concorrentes).
  (table) => [primaryKey({ columns: [table.method, table.path] }), index("webhook_routes_workflow_idx").on(table.workflowId)],
);

export const runs = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    workflowId: text("workflow_id").notNull(),
    workflowVersion: integer("workflow_version").notNull(),
    triggerId: text("trigger_id").notNull(),
    triggerKind: text("trigger_kind").notNull(),
    status: text("status").notNull(),
    payload: jsonb("payload"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    error: jsonb("error"),
    deadLettered: boolean("dead_lettered").notNull().default(false),
    /** Replay parcial: execução de origem e nó a partir do qual se reexecutou. */
    replayOf: text("replay_of"),
    replayFromNodeId: text("replay_from_node_id"),
    ...timestamps,
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    foreignKey({ columns: [table.workflowId, table.workflowVersion], foreignColumns: [workflowVersions.workflowId, workflowVersions.version] }),
    foreignKey({ columns: [table.replayOf], foreignColumns: [table.id] }),
    index("runs_workflow_created_idx").on(table.workflowId, table.createdAt.desc()),
    index("runs_created_idx").on(table.createdAt.desc()),
    index("runs_status_idx").on(table.status),
  ],
);

export const runNodes = pgTable(
  "run_nodes",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    status: text("status").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    error: jsonb("error"),
    attempt: integer("attempt"),
    restored: boolean("restored").notNull().default(false),
    startedAt: bigint("started_at", { mode: "number" }),
    finishedAt: bigint("finished_at", { mode: "number" }),
    durationMs: integer("duration_ms"),
  },
  (table) => [primaryKey({ columns: [table.runId, table.nodeId] })],
);

export const nodeExecutions = pgTable(
  "node_executions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    error: jsonb("error"),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    finishedAt: bigint("finished_at", { mode: "number" }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().default(sql`now()`),
  },
  (table) => [index("node_executions_run_node_idx").on(table.runId, table.nodeId)],
);
