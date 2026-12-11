#!/usr/bin/env node
import { createDatabase, runMigrations } from "./client.js";

const url = process.env["DATABASE_URL"] ?? "postgresql://flowforge:flowforge@localhost:5432/flowforge";
const handle = createDatabase(url, { max: 1 });
try {
  await runMigrations(handle.db);
  process.stdout.write("Migrações aplicadas.\n");
} catch (error) {
  process.stderr.write(`Falha ao aplicar migrações: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await handle.close();
}
