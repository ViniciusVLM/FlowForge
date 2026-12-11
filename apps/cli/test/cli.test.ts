import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createDefaultExecutors } from "@flowforge/core";
import { describe, expect, it, vi } from "vitest";
import { EXIT, HELP, runCli, VERSION, type CliIO } from "../src/cli.js";
import { createPaint, formatDuration } from "../src/format.js";

const examples = fileURLToPath(new URL("../../../examples/", import.meta.url));

const setup = (overrides: Partial<CliIO> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  let t = 0;
  const io: CliIO = {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    readFile: (path) => readFile(path.startsWith("/") ? path : `${examples}${path}`, "utf8"),
    color: false,
    now: () => (t += 1),
    ...overrides,
  };
  return { io, out, err, stdout: () => out.join("\n"), stderr: () => err.join("\n") };
};

describe("flowforge validate", () => {
  it("aceita um DAG e mostra as camadas paralelas", async () => {
    const { io, stdout } = setup();
    expect(await runCli(["validate", "parallel.json"], io)).toBe(EXIT.OK);
    expect(stdout()).toContain("é um DAG válido");
    expect(stdout()).toContain("consultar_crm | consultar_erp | consultar_fiscal ⇉ paralelo");
  });

  it("rejeita o exemplo com ciclo, nomeando os nós", async () => {
    const { io, stderr } = setup();
    expect(await runCli(["validate", "cycle.json"], io)).toBe(EXIT.FAILURE);
    expect(stderr()).toContain("[CYCLE_DETECTED] Ciclo detectado: reprocessar → notificar → reprocessar");
  });

  it("valida todos os exemplos válidos", async () => {
    for (const file of ["linear.json", "parallel.json", "conditional.json", "http.json"]) {
      expect(await runCli(["validate", file], setup().io), file).toBe(EXIT.OK);
    }
  });

  it("reporta JSON fora do contrato com o caminho do campo", async () => {
    const { io, stderr } = setup({ readFile: async () => JSON.stringify({ id: "x", name: "x", version: 1, nodes: [] }) });
    expect(await runCli(["validate", "x.json"], io)).toBe(EXIT.FAILURE);
    expect(stderr()).toContain("JSON fora do contrato");
    expect(stderr()).toContain("nodes:");
  });

  it("reporta JSON malformado e arquivo inexistente como erro de uso", async () => {
    const bad = setup({ readFile: async () => "{ nope" });
    expect(await runCli(["validate", "x.json"], bad.io)).toBe(EXIT.USAGE);
    expect(bad.stderr()).toContain("não é um JSON válido");

    const missing = setup();
    expect(await runCli(["validate", "nao-existe.json"], missing.io)).toBe(EXIT.USAGE);
    expect(missing.stderr()).toContain("Não foi possível ler o workflow");
  });
});

describe("flowforge run", () => {
  it("executa o fluxo paralelo com sucesso e resume o resultado", async () => {
    const { io, stdout } = setup();
    expect(await runCli(["run", "parallel.json"], io)).toBe(EXIT.OK);
    expect(stdout()).toContain('▶ Executando "Enriquecimento paralelo (fan-out / fan-in)"');
    expect(stdout()).toMatch(/✔ consolidar\s+concluído/);
    expect(stdout()).toMatch(/✔ Sucesso em .* · 6 concluído\(s\)/);
  });

  it("fluxo condicional segue o ramo correto conforme o payload", async () => {
    const high = setup();
    expect(await runCli(["run", "conditional.json", "--payload", '{"produto":"Teclado","preco":650}', "--verbose"], high.io)).toBe(
      EXIT.OK,
    );
    expect(high.stdout()).toMatch(/⤼ ok\s+pulado/);
    expect(high.stdout()).toContain('→ {"nivel":"alto","texto":"Teclado está caro: R$ 650"}');

    const low = setup();
    await runCli(["run", "conditional.json", "--payload", '{"produto":"Teclado","preco":90}'], low.io);
    expect(low.stdout()).toMatch(/⤼ alerta\s+pulado/);
    expect(low.stdout()).toMatch(/⤼ esperar_aprovacao\s+pulado/);
  });

  it("lê o payload de arquivo e imprime JSON com --json", async () => {
    const files: Record<string, string> = { "payload.json": JSON.stringify({ cliente: "Ana", total: 250 }) };
    const { io, stdout } = setup({
      readFile: async (path) => files[path] ?? readFile(`${examples}${path}`, "utf8"),
    });
    expect(await runCli(["run", "linear.json", "--payload-file", "payload.json", "--json"], io)).toBe(EXIT.OK);
    const result = JSON.parse(stdout());
    expect(result.status).toBe("succeeded");
    expect(result.outputs.confirmar).toEqual({ mensagem: "Pedido de Ana confirmado: 250 BRL" });
  });

  it("execução com falha retorna código 1 e aponta o nó", async () => {
    const { io, stdout } = setup();
    expect(await runCli(["run", "linear.json"], io)).toBe(EXIT.FAILURE);
    expect(stdout()).toMatch(/✖ normalizar\s+falhou: Caminho "cliente" não encontrado/);
    expect(stdout()).toMatch(/■ aguardar_estoque\s+cancelado/);
    expect(stdout()).toContain('✖ Falhou no nó "normalizar"');
  });

  it("usa executores injetados (HTTP simulado)", async () => {
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ completed: true, title: "Estudar grafos" }), { headers: { "content-type": "application/json" } }),
    );
    const { io, stdout } = setup({ executors: createDefaultExecutors({ fetch }) });
    expect(await runCli(["run", "http.json", "--json"], io)).toBe(EXIT.OK);
    const result = JSON.parse(stdout());
    expect(result.outputs.arquivar).toEqual({ acao: "arquivar", titulo: "Estudar grafos" });
    expect(result.nodes.lembrar.status).toBe("skipped");
  });

  it("rejeita workflow inválido antes de executar", async () => {
    const { io, stderr } = setup();
    expect(await runCli(["run", "cycle.json"], io)).toBe(EXIT.FAILURE);
    expect(stderr()).toContain("CYCLE_DETECTED");
  });

  it("mostra cancelamento quando o sinal é abortado", async () => {
    const controller = new AbortController();
    controller.abort();
    const { io, stdout } = setup({ signal: controller.signal });
    expect(await runCli(["run", "parallel.json"], io)).toBe(EXIT.FAILURE);
    expect(stdout()).toContain("■ Cancelado após");
  });

  it.each([
    [["run", "parallel.json", "--payload", "{x"], "--payload não é um JSON válido"],
    [["run", "parallel.json", "--payload", "{}", "--payload-file", "a.json"], "não os dois"],
    [["run", "parallel.json", "--concurrency", "0"], "--concurrency deve ser um inteiro >= 1"],
    [["run", "parallel.json", "--trigger", "nope"], '"nope" não é um gatilho'],
    [["run", "parallel.json", "--payload-file", "nao-existe.json"], "Não foi possível ler o payload"],
    [["run"], "Informe o arquivo do workflow"],
    [["deploy", "x.json"], 'Comando desconhecido: "deploy"'],
    [["run", "a.json", "b.json"], "Argumentos inesperados: b.json"],
    [["run", "a.json", "--nao-existe"], "Unknown option"],
  ])("erro de uso %j", async (argv, message) => {
    const { io, stderr } = setup();
    expect(await runCli(argv, io)).toBe(EXIT.USAGE);
    expect(stderr()).toContain(message);
  });

  it("aceita --concurrency válido", async () => {
    expect(await runCli(["run", "parallel.json", "--concurrency", "1"], setup().io)).toBe(EXIT.OK);
  });
});

describe("ajuda, versão e formatação", () => {
  it("--help e --version", async () => {
    const help = setup();
    expect(await runCli(["--help"], help.io)).toBe(EXIT.OK);
    expect(help.stdout()).toBe(HELP);
    const version = setup();
    expect(await runCli(["-v"], version.io)).toBe(EXIT.OK);
    expect(version.stdout()).toBe(VERSION);
  });

  it("sem argumentos mostra a ajuda com código de uso", async () => {
    const { io, stdout } = setup();
    expect(await runCli([], io)).toBe(EXIT.USAGE);
    expect(stdout()).toContain("Uso:");
  });

  it("cores ANSI apenas quando habilitadas", async () => {
    expect(createPaint(true)("green", "ok")).toBe("\u001b[32mok\u001b[39m");
    expect(createPaint(false)("green", "ok")).toBe("ok");
    const { io, stdout } = setup({ color: true });
    await runCli(["validate", "parallel.json"], io);
    expect(stdout()).toContain("\u001b[");
  });

  it("formatDuration", () => {
    expect(formatDuration(42.4)).toBe("42ms");
    expect(formatDuration(1530)).toBe("1.53s");
  });

  it("propaga erros inesperados", async () => {
    const { io } = setup({
      readFile: async () => JSON.stringify({ id: "x", name: "x", version: 1, nodes: [{ id: "s", type: "trigger.manual", label: "s", position: { x: 0, y: 0 } }] }),
      executors: { "trigger.manual": () => Promise.resolve(1) },
      stdout: () => {
        throw new Error("stdout quebrou");
      },
    });
    await expect(runCli(["run", "x.json"], io)).rejects.toThrow("stdout quebrou");
  });
});
