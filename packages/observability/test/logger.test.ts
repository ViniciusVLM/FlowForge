import { describe, expect, it } from "vitest";
import { createLogger, isSensitiveKey, redact, REDACTED, redactText, redactUrl, resolveRequestId } from "../src/index.js";

/** Logger real gravando em memória: verifica o que de fato sai do processo. */
const capture = () => {
  const lines: string[] = [];
  const logger = createLogger({ service: "teste", level: "info" }, { write: (line: string) => void lines.push(line) });
  return { logger, text: () => lines.join(""), last: () => JSON.parse(lines.at(-1) as string) as Record<string, unknown> };
};

const API_KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";

describe("ocultação de segredos", () => {
  it.each(["Authorization", "x-api-key", "apiKey", "ANTHROPIC_API_KEY", "password", "senha", "Set-Cookie", "access_token", "token", "clientSecret"])(
    "campo sensível: %s",
    (key) => expect(isSensitiveKey(key)).toBe(true),
  );

  it.each(["inputTokens", "maxTokens", "tokens", "nodeId", "requestId", "author", "key"])("campo comum continua visível: %s", (key) =>
    expect(isSensitiveKey(key)).toBe(false),
  );

  it("oculta em qualquer profundidade, dentro de listas, sem alterar o original", () => {
    const original = { a: [{ headers: { authorization: "Bearer abc", accept: "json" } }], n: 1, vazio: null };
    expect(redact(original)).toEqual({ a: [{ headers: { authorization: REDACTED, accept: "json" } }], n: 1, vazio: null });
    expect(original.a[0]?.headers.authorization).toBe("Bearer abc");
  });

  it("estrutura cíclica é cortada em vez de travar", () => {
    const cyclic: Record<string, unknown> = { nome: "x" };
    cyclic["self"] = cyclic;
    expect(JSON.stringify(redact(cyclic))).toContain("[…]");
  });

  it("reconhece segredos em texto livre", () => {
    expect(redactText("falha em postgresql://user:s3nha@db:5432/x")).toBe(`falha em postgresql://${REDACTED}@db:5432/x`);
    expect(redactText(`chave ${API_KEY} inválida`)).toBe(`chave ${REDACTED} inválida`);
    expect(redactText("Authorization: Bearer abcdef123456")).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(redactText("HTTP 503 em POST http://erp.local/notify")).toBe("HTTP 503 em POST http://erp.local/notify");
  });

  it("query string: mantém nomes, oculta valores", () => {
    expect(redactUrl("/webhooks/pedidos?token=abc&id=7")).toBe(`/webhooks/pedidos?token=${REDACTED}&id=${REDACTED}`);
    expect(redactUrl("/runs/1")).toBe("/runs/1");
  });
});

describe("logger", () => {
  it("identifica o serviço e oculta campos e mensagens", () => {
    const { logger, last, text } = capture();
    logger.info({ runId: "r1", apiKey: API_KEY }, `usando ${API_KEY}`);
    expect(last()).toMatchObject({ name: "teste", runId: "r1", apiKey: REDACTED, msg: `usando ${REDACTED}` });
    expect(text()).not.toContain(API_KEY);
  });

  it("erros mantêm tipo e stack, sem segredos na mensagem, na stack nem em propriedades", () => {
    const { logger, last, text } = capture();
    const error = Object.assign(new Error(`falhou com ${API_KEY}`), { config: { headers: { authorization: "valor-secreto" } } });
    logger.error({ err: error }, "erro");
    expect(last()["err"]).toMatchObject({ type: "Error", message: `falhou com ${REDACTED}`, stack: expect.stringContaining("logger.test") });
    logger.error(error);
    expect(last()["msg"]).toBe(`falhou com ${REDACTED}`);
    expect(text()).not.toContain(API_KEY);
    expect(text()).not.toContain("valor-secreto");
  });

  it("loggers filhos herdam a ocultação", () => {
    const { logger, last } = capture();
    logger.child({ requestId: "req-1" }).warn({ password: "x" }, "ops");
    expect(last()).toMatchObject({ requestId: "req-1", password: REDACTED });
  });
});

describe("resolveRequestId", () => {
  it("aceita um id seguro enviado pelo cliente", () => expect(resolveRequestId("pedido-42.a_b")).toBe("pedido-42.a_b"));

  it.each([undefined, "", "a b", 'x"\n{"level":60}', "a".repeat(129), ["a", "b"]])("gera um UUID para %j", (header) =>
    expect(resolveRequestId(header)).toMatch(/^[0-9a-f-]{36}$/),
  );
});
