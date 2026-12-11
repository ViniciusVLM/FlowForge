#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { runCli } from "./cli.js";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort(new Error("Interrompido pelo usuário (Ctrl+C)")));

const color = process.stdout.isTTY === true && process.env["NO_COLOR"] === undefined;

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    readFile: (path) => readFile(path, "utf8"),
    color,
    signal: controller.signal,
  });
} catch (error) {
  process.stderr.write(`Erro inesperado: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
}
