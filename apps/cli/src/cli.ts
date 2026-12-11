import { parseArgs } from "node:util";
import {
  createDefaultExecutors,
  executeWorkflow,
  RunConfigurationError,
  validateWorkflow,
  type ExecutorRegistry,
  type RunEvent,
} from "@flowforge/core";
import { parseWorkflow, type Workflow } from "@flowforge/shared";
import {
  createEventFormatter,
  createPaint,
  formatPlan,
  formatSchemaIssues,
  formatSummary,
  formatValidationIssues,
  type Paint,
} from "./format.js";

export const EXIT = { OK: 0, FAILURE: 1, USAGE: 2 } as const;

export interface CliIO {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly readFile: (path: string) => Promise<string>;
  readonly color: boolean;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  /** Permite injetar executores (ex.: fetch simulado nos testes). */
  readonly executors?: ExecutorRegistry;
}

export const VERSION = "0.1.0";

export const HELP = `FlowForge CLI ${VERSION}

Uso:
  flowforge validate <workflow.json>
  flowforge run <workflow.json> [opções]

Opções de "run":
  --trigger <id>        Gatilho que inicia a execução (obrigatório se houver mais de um)
  --payload <json>      Payload do gatilho, ex.: '{"price": 120}'
  --payload-file <arq>  Lê o payload de um arquivo JSON
  --concurrency <n>     Máximo de nós em paralelo (padrão: ilimitado)
  --verbose             Mostra a saída de cada nó
  --json                Imprime apenas o resultado final em JSON

Gerais:
  -h, --help            Mostra esta ajuda
  -v, --version         Mostra a versão

Códigos de saída: 0 sucesso · 1 workflow inválido ou execução com falha · 2 uso incorreto`;

class UsageError extends Error {}

const readJson = async (io: CliIO, path: string, what: string): Promise<unknown> => {
  let text: string;
  try {
    text = await io.readFile(path);
  } catch (error) {
    throw new UsageError(`Não foi possível ler ${what} "${path}": ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${what} "${path}" não é um JSON válido: ${error instanceof Error ? error.message : String(error)}`);
  }
};

type Loaded = { ok: true; workflow: Workflow } | { ok: false };

const loadWorkflow = async (io: CliIO, path: string, paint: Paint, quiet: boolean): Promise<Loaded> => {
  const parsed = parseWorkflow(await readJson(io, path, "o workflow"));
  if (!parsed.ok) {
    if (!quiet) formatSchemaIssues(parsed.error, paint).forEach(io.stderr);
    return { ok: false };
  }
  return { ok: true, workflow: parsed.value };
};

const parsePositiveInt = (raw: string | undefined, flag: string): number | undefined => {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new UsageError(`${flag} deve ser um inteiro >= 1 (recebido "${raw}")`);
  return value;
};

const commandValidate = async (io: CliIO, file: string, paint: Paint): Promise<number> => {
  const loaded = await loadWorkflow(io, file, paint, false);
  if (!loaded.ok) return EXIT.FAILURE;
  const plan = validateWorkflow(loaded.workflow);
  if (!plan.ok) {
    formatValidationIssues(plan.error, paint).forEach(io.stderr);
    return EXIT.FAILURE;
  }
  io.stdout(paint("green", `✔ "${loaded.workflow.name}" (v${loaded.workflow.version}) é um DAG válido`));
  formatPlan(plan.value, paint).forEach(io.stdout);
  return EXIT.OK;
};

interface RunFlags {
  readonly trigger?: string | undefined;
  readonly payload?: string | undefined;
  readonly "payload-file"?: string | undefined;
  readonly concurrency?: string | undefined;
  readonly verbose?: boolean | undefined;
  readonly json?: boolean | undefined;
}

const commandRun = async (io: CliIO, file: string, flags: RunFlags, paint: Paint): Promise<number> => {
  const json = flags.json === true;
  if (flags.payload !== undefined && flags["payload-file"] !== undefined) {
    throw new UsageError("Use --payload ou --payload-file, não os dois");
  }
  let triggerPayload: unknown;
  if (flags.payload !== undefined) {
    try {
      triggerPayload = JSON.parse(flags.payload);
    } catch {
      throw new UsageError(`--payload não é um JSON válido: ${flags.payload}`);
    }
  } else if (flags["payload-file"] !== undefined) {
    triggerPayload = await readJson(io, flags["payload-file"], "o payload");
  }
  const maxConcurrency = parsePositiveInt(flags.concurrency, "--concurrency");

  const loaded = await loadWorkflow(io, file, paint, false);
  if (!loaded.ok) return EXIT.FAILURE;
  const plan = validateWorkflow(loaded.workflow);
  if (!plan.ok) {
    formatValidationIssues(plan.error, paint).forEach(io.stderr);
    return EXIT.FAILURE;
  }

  const now = io.now ?? Date.now;
  const startedAt = now();
  const format = createEventFormatter(startedAt, paint, flags.verbose === true);
  const onEvent = (event: RunEvent): void => {
    if (event.type === "run.started") {
      io.stdout(
        `${paint("bold", `▶ Executando "${loaded.workflow.name}"`)} ${paint("gray", `(v${loaded.workflow.version} · gatilho: ${event.triggerId})`)}`,
      );
      formatPlan(plan.value, paint).forEach(io.stdout);
      io.stdout("");
      return;
    }
    const line = format(event);
    if (line !== undefined) io.stdout(line);
  };

  try {
    const result = await executeWorkflow(plan.value, {
      executors: io.executors ?? createDefaultExecutors(),
      ...(flags.trigger === undefined ? {} : { triggerId: flags.trigger }),
      ...(triggerPayload === undefined ? {} : { triggerPayload }),
      ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
      ...(io.signal === undefined ? {} : { signal: io.signal }),
      now,
      ...(json ? {} : { onEvent }),
    });
    if (json) {
      io.stdout(JSON.stringify(result, null, 2));
    } else {
      io.stdout("");
      io.stdout(formatSummary(result, paint));
    }
    return result.status === "succeeded" ? EXIT.OK : EXIT.FAILURE;
  } catch (error) {
    if (error instanceof RunConfigurationError) throw new UsageError(error.message);
    throw error;
  }
};

/** Ponto de entrada testável: recebe argv (sem `node` e script) e devolve o código de saída. */
export const runCli = async (argv: readonly string[], io: CliIO): Promise<number> => {
  const paint = createPaint(io.color);
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        trigger: { type: "string" },
        payload: { type: "string" },
        "payload-file": { type: "string" },
        concurrency: { type: "string" },
        verbose: { type: "boolean" },
        json: { type: "boolean" },
      },
    });

    if (values.version) {
      io.stdout(VERSION);
      return EXIT.OK;
    }
    const [command, file, ...extra] = positionals;
    if (values.help || command === undefined) {
      io.stdout(HELP);
      return values.help ? EXIT.OK : EXIT.USAGE;
    }
    if (command !== "validate" && command !== "run") throw new UsageError(`Comando desconhecido: "${command}"`);
    if (file === undefined) throw new UsageError(`Informe o arquivo do workflow: flowforge ${command} <workflow.json>`);
    if (extra.length > 0) throw new UsageError(`Argumentos inesperados: ${extra.join(" ")}`);

    return command === "validate" ? await commandValidate(io, file, paint) : await commandRun(io, file, values, paint);
  } catch (error) {
    if (error instanceof UsageError || (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"))) {
      io.stderr(paint("red", `✖ ${error.message}`));
      io.stderr(paint("gray", 'Use "flowforge --help" para ver as opções.'));
      return EXIT.USAGE;
    }
    throw error;
  }
};
