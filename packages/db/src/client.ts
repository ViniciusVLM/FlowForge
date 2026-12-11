import { fileURLToPath } from "node:url";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema.js";

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseHandle {
  readonly db: Database;
  readonly pool: pg.Pool;
  close(): Promise<void>;
}

export interface DatabaseOptions {
  readonly max?: number;
}

export const createDatabase = (connectionString: string, options: DatabaseOptions = {}): DatabaseHandle => {
  const pool = new pg.Pool({ connectionString, max: options.max ?? 10 });
  // Erros de conexões ociosas não devem derrubar o processo; a próxima query reconecta.
  pool.on("error", () => {});
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
};

/** Pasta das migrações SQL geradas pelo drizzle-kit (vale para `src/` e para `dist/`). */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/** Aplica as migrações pendentes (idempotente; seguro de chamar a cada inicialização). */
export const runMigrations = (db: Database): Promise<void> => migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

/** Código de erro do PostgreSQL (ex.: 23505 violação de unicidade). */
export const pgErrorCode = (error: unknown): string | undefined => {
  let current: unknown = error;
  // O drizzle embrulha o erro do driver em `cause`.
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
};

export const PG_UNIQUE_VIOLATION = "23505";
export const PG_FOREIGN_KEY_VIOLATION = "23503";
