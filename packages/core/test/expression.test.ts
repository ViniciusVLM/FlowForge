import { describe, expect, it } from "vitest";
import { evaluateCondition, ExpressionError, InterpolationError } from "../src/index.js";

const ctx = {
  fetch: { data: { price: 149.9, name: "Teclado", tags: ["a"], active: true, nothing: null } },
  limits: { max: 100 },
};

describe("evaluateCondition", () => {
  it.each([
    ["{{fetch.data.price}} > 100", true],
    ["{{fetch.data.price}} >= 149.9", true],
    ["{{fetch.data.price}} < {{limits.max}}", false],
    ["{{fetch.data.price}} <= -1", false],
    ["{{fetch.data.name}} == 'Teclado'", true],
    ['{{fetch.data.name}} != "Mouse"', true],
    ["{{fetch.data.name}} > 'Abacaxi'", true],
    ["{{fetch.data.active}}", true],
    ["!{{fetch.data.active}}", false],
    ["{{fetch.data.nothing}} == null", true],
    ["{{fetch.data.tags}} == {{fetch.data.tags}}", true],
    ["{{fetch.data.price}} > 100 && {{fetch.data.active}}", true],
    ["{{fetch.data.price}} > 1000 || {{fetch.data.name}} == 'Teclado'", true],
    ["!({{fetch.data.price}} > 100 && false) || false", true],
    ["true && false || true", true],
    ["true && (false || false)", false],
    ["'a\\'b' == \"a'b\"", true],
  ])("%s → %s", (expression, expected) => {
    expect(evaluateCondition(expression, ctx)).toBe(expected);
  });

  it("igualdade é estrita (sem coerção de tipos)", () => {
    expect(evaluateCondition("1 == '1'", {})).toBe(false);
    expect(evaluateCondition("0 == false", {})).toBe(false);
  });

  it.each([
    ["{{fetch.data.price}}", /booleano, resultou em number/],
    ["{{fetch.data.name}} > 3", /dois números ou duas strings/],
    ["1 && true", /"&&" exige booleano/],
    ["true || 'x'", /"\|\|" exige booleano/],
    ["!5", /"!" exige booleano/],
    ["{{fetch.data.price}} >", /incompleta/],
    ["(true", /Esperava '\)'/],
    [")", /'\)' inesperado/],
    ["&& true", /Operador "&&" inesperado/],
    ["true true", /inesperado após/],
    ["'aberta", /String sem fechamento/],
    ["{{fetch.data", /sem fechamento/],
    ["process.exit()", /Símbolo inesperado "process"/],
    ["1 + 1", /Símbolo inesperado "\+"/],
  ])("rejeita %s com erro explícito", (expression, message) => {
    expect(() => evaluateCondition(expression, ctx)).toThrow(ExpressionError);
    expect(() => evaluateCondition(expression, ctx)).toThrow(message);
  });

  it("propaga erro de interpolação para referência inexistente", () => {
    expect(() => evaluateCondition("{{fetch.data.nope}} > 1", ctx)).toThrow(InterpolationError);
  });

  it("informa a posição do erro", () => {
    try {
      evaluateCondition("true && 5", {});
    } catch (error) {
      expect(error).toBeInstanceOf(ExpressionError);
      expect((error as ExpressionError).position).toBe(5);
    }
  });
});
