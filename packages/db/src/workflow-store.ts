import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { HttpMethodSchema, WorkflowSchema, type Workflow } from "@flowforge/shared";
import {
  normalizeWebhookPath,
  WebhookConflictError,
  webhookKey,
  webhookRoutesOf,
  type SaveWorkflowOptions,
  type WebhookRoute,
  type WorkflowStore,
  type WorkflowVersionInfo,
} from "@flowforge/queue";
import { pgErrorCode, PG_UNIQUE_VIOLATION, type Database } from "./client.js";
import { webhookRoutes, workflows, workflowVersions } from "./schema.js";

const parseDefinition = (definition: unknown, what: string): Workflow => {
  const parsed = WorkflowSchema.safeParse(definition);
  if (!parsed.success) throw new Error(`Definição corrompida no banco (${what}): ${parsed.error.message}`);
  return parsed.data;
};

/** Workflows versionados no PostgreSQL. Cada `save` é uma transação que cria uma versão imutável. */
export class PgWorkflowStore implements WorkflowStore {
  constructor(private readonly db: Database) {}

  private currentQuery() {
    return this.db
      .select({ definition: workflowVersions.definition, id: workflows.id })
      .from(workflows)
      .innerJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
      .$dynamic();
  }

  async get(id: string): Promise<Workflow | undefined> {
    const [row] = await this.currentQuery().where(and(eq(workflows.id, id), isNull(workflows.deletedAt)));
    return row && parseDefinition(row.definition, `workflow ${id}`);
  }

  async list(): Promise<Workflow[]> {
    const rows = await this.currentQuery().where(isNull(workflows.deletedAt)).orderBy(workflows.id);
    return rows.map((row) => parseDefinition(row.definition, `workflow ${row.id}`));
  }

  async save(workflow: Workflow, options: SaveWorkflowOptions = {}): Promise<Workflow> {
    const routes = webhookRoutesOf(workflow);
    try {
      return await this.db.transaction(async (tx) => {
        // Uma gravação por vez para cada workflow. FOR UPDATE sozinho não basta: na PRIMEIRA
        // gravação ainda não existe linha para travar, e duas simultâneas disputariam a versão 1.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${workflow.id}, 0))`);
        const [current] = await tx
          .select({ currentVersion: workflows.currentVersion })
          .from(workflows)
          .where(eq(workflows.id, workflow.id))
          .for("update");
        const version = (current?.currentVersion ?? 0) + 1;
        const saved: Workflow = { ...workflow, version };

        if (routes.length > 0) {
          const conflicts = await tx
            .select()
            .from(webhookRoutes)
            .where(
              and(
                ne(webhookRoutes.workflowId, workflow.id),
                inArray(
                  sql`(${webhookRoutes.method} || ' ' || ${webhookRoutes.path})`,
                  routes.map((route) => webhookKey(route.method, route.path)),
                ),
              ),
            );
          const [conflict] = conflicts;
          if (conflict) throw new WebhookConflictError(conflict.method, conflict.path, conflict.workflowId);
        }

        await tx
          .insert(workflows)
          .values({ id: workflow.id, name: workflow.name, currentVersion: version })
          .onConflictDoUpdate({
            target: workflows.id,
            set: { name: workflow.name, currentVersion: version, updatedAt: sql`now()`, deletedAt: null },
          });
        await tx.insert(workflowVersions).values({
          workflowId: workflow.id,
          version,
          name: workflow.name,
          definition: saved,
          message: options.message ?? null,
        });
        await tx.delete(webhookRoutes).where(eq(webhookRoutes.workflowId, workflow.id));
        if (routes.length > 0) {
          await tx
            .insert(webhookRoutes)
            .values(routes.map((route) => ({ method: route.method, path: route.path, workflowId: route.workflowId, triggerId: route.triggerId })));
        }
        return saved;
      });
    } catch (error) {
      // Corrida entre duas APIs: a PK de webhook_routes é a última linha de defesa.
      if (!(error instanceof WebhookConflictError) && pgErrorCode(error) === PG_UNIQUE_VIOLATION && routes[0]) {
        throw new WebhookConflictError(routes[0].method, routes[0].path);
      }
      throw error;
    }
  }

  async delete(id: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const removed = await tx
        .update(workflows)
        .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(eq(workflows.id, id), isNull(workflows.deletedAt)))
        .returning({ id: workflows.id });
      if (removed.length === 0) return false;
      await tx.delete(webhookRoutes).where(eq(webhookRoutes.workflowId, id));
      return true;
    });
  }

  async findWebhook(method: string, path: string): Promise<WebhookRoute | undefined> {
    const [row] = await this.db
      .select()
      .from(webhookRoutes)
      .where(and(eq(webhookRoutes.method, method.toUpperCase()), eq(webhookRoutes.path, normalizeWebhookPath(path))));
    if (!row) return undefined;
    return { method: HttpMethodSchema.parse(row.method), path: row.path, workflowId: row.workflowId, triggerId: row.triggerId };
  }

  async listVersions(id: string): Promise<WorkflowVersionInfo[]> {
    const rows = await this.db
      .select({
        workflowId: workflowVersions.workflowId,
        version: workflowVersions.version,
        name: workflowVersions.name,
        message: workflowVersions.message,
        createdAt: workflowVersions.createdAt,
      })
      .from(workflowVersions)
      .where(eq(workflowVersions.workflowId, id))
      .orderBy(desc(workflowVersions.version));
    return rows.map((row) => ({
      workflowId: row.workflowId,
      version: row.version,
      name: row.name,
      ...(row.message === null ? {} : { message: row.message }),
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async getVersion(id: string, version: number): Promise<Workflow | undefined> {
    const [row] = await this.db
      .select({ definition: workflowVersions.definition })
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, id), eq(workflowVersions.version, version)));
    return row && parseDefinition(row.definition, `workflow ${id} v${version}`);
  }
}
