/**
 * Utilitários dos testes de INTEGRAÇÃO: detectam Redis/PostgreSQL e criam um banco
 * descartável por suíte (migrado do zero e removido no final).
 * Sem os serviços no ar (`pnpm infra:up`), as suítes são puladas.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { Redis } from "ioredis";
import { createDatabase, runMigrations, type DatabaseHandle } from "@flowforge/db";

export const REDIS_URL = process.env["REDIS_URL"] ?? "redis://localhost:6379";
export const DATABASE_URL = process.env["DATABASE_URL"] ?? "postgresql://flowforge:flowforge@localhost:5432/flowforge";

export const redisAvailable = async (): Promise<boolean> => {
  const probe = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
  probe.on("error", () => {});
  try {
    await probe.connect();
    return (await probe.ping()) === "PONG";
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
};

export const postgresAvailable = async (): Promise<boolean> => {
  const client = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1500 });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
};

export interface TestDatabase extends DatabaseHandle {
  readonly name: string;
  drop(): Promise<void>;
}

/** Cria `flowforge_test_<aleatório>`, aplica as migrações e devolve a conexão. */
export const createTestDatabase = async (): Promise<TestDatabase> => {
  const name = `flowforge_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const handle = createDatabase(url.toString(), { max: 5 });
  await runMigrations(handle.db);

  return {
    ...handle,
    name,
    drop: async () => {
      await handle.close();
      const cleanup = new pg.Client({ connectionString: DATABASE_URL });
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    },
  };
};

/** Remove todas as chaves Redis com o prefixo do teste. */
export const deleteRedisPrefix = async (redis: Redis, prefix: string): Promise<void> => {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}:*`, "COUNT", 500);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== "0");
};
