import { describe, expect, it } from "vitest";
import { extractReferences, interpolate, InterpolationError } from "../src/index.js";

const context = {
  step_1: { data: { price: 149.9, tags: ["a", "b"], items: [{ name: "Teclado" }] } },
  user: { name: "Ana", meta: null },
};

describe("extractReferences", () => {
  it("encontra referências em strings, arrays e objetos aninhados", () => {
    const refs = extractReferences({
      url: "https://api/{{ step_1.data.price }}/x",
      headers: { auth: "Bearer {{user.token}}" },
      list: ["{{user}}", 42, null],
    });
    expect(refs).toEqual([
      { expression: "{{ step_1.data.price }}", nodeId: "step_1", path: ["data", "price"] },
      { expression: "{{user.token}}", nodeId: "user", path: ["token"] },
      { expression: "{{user}}", nodeId: "user", path: [] },
    ]);
  });

  it("ignora texto sem templates válidos", () => {
    expect(extractReferences("preço: {{ }} {single} 100")).toEqual([]);
  });
});

describe("interpolate", () => {
  it("template único preserva o tipo original", () => {
    expect(interpolate("{{step_1.data.price}}", context)).toBe(149.9);
    expect(interpolate("{{step_1.data.tags}}", context)).toEqual(["a", "b"]);
    expect(interpolate("{{step_1.data.items.0.name}}", context)).toBe("Teclado");
  });

  it("templates embutidos em texto são convertidos para string", () => {
    expect(interpolate("Olá {{user.name}}, total: {{step_1.data.price}} {{step_1.data.tags}}", context)).toBe(
      'Olá Ana, total: 149.9 ["a","b"]',
    );
  });

  it("resolve recursivamente objetos e arrays, mantendo valores não-string", () => {
    expect(interpolate({ a: ["{{user.name}}", 1, true, null], b: { c: "{{step_1.data.price}}" } }, context)).toEqual({
      a: ["Ana", 1, true, null],
      b: { c: 149.9 },
    });
  });

  it("lança InterpolationError quando a saída do nó não existe", () => {
    expect(() => interpolate("{{missing.value}}", context)).toThrow(InterpolationError);
    try {
      interpolate("x {{missing.value}}", context);
    } catch (error) {
      expect(error).toMatchObject({ code: "MISSING_NODE_OUTPUT", expression: "{{missing.value}}" });
    }
  });

  it("lança InterpolationError quando o caminho não existe (inclusive através de null)", () => {
    expect(() => interpolate("{{step_1.data.nope}}", context)).toThrow(/não encontrado/);
    try {
      interpolate("{{user.meta.deep}}", context);
    } catch (error) {
      expect(error).toMatchObject({ code: "MISSING_PATH" });
    }
  });

  it("não segue a cadeia de protótipos", () => {
    expect(() => interpolate("{{user.constructor}}", context)).toThrow(InterpolationError);
  });
});
