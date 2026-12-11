import { interpolate, type InterpolationContext } from "./interpolation.js";

/**
 * Avaliador SEGURO de expressões booleanas para `logic.condition`.
 * Nada de `eval`/`new Function`: tokenizador + parser descendente recursivo.
 *
 * Gramática:
 *   expr       := or
 *   or         := and ( "||" and )*
 *   and        := not ( "&&" not )*
 *   not        := "!" not | comparison
 *   comparison := primary ( ( "==" | "!=" | ">" | ">=" | "<" | "<=" ) primary )?
 *   primary    := número | string | true | false | null | {{ref}} | "(" expr ")"
 *
 * Semântica:
 * - `==`/`!=` são estritos (sem coerção) e comparam objetos/arrays por valor (JSON).
 * - `>`, `<`, `>=`, `<=` exigem dois números ou duas strings.
 * - `&&`, `||` e `!` exigem booleanos; o resultado final precisa ser booleano.
 */
export class ExpressionError extends Error {
  override readonly name = "ExpressionError";

  constructor(
    readonly expression: string,
    message: string,
    readonly position?: number,
  ) {
    super(position === undefined ? message : `${message} (posição ${position})`);
  }
}

type Token =
  | { kind: "value"; value: unknown; pos: number }
  | { kind: "ref"; raw: string; pos: number }
  | { kind: "op"; op: string; pos: number }
  | { kind: "paren"; paren: "(" | ")"; pos: number }
  | { kind: "eof"; pos: number };

const OPERATORS = ["==", "!=", ">=", "<=", "&&", "||", ">", "<", "!"] as const;

const tokenize = (source: string): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i] as string;
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (source.startsWith("{{", i)) {
      const end = source.indexOf("}}", i);
      if (end === -1) throw new ExpressionError(source, "Template '{{' sem fechamento", i);
      tokens.push({ kind: "ref", raw: source.slice(i, end + 2), pos: i });
      i = end + 2;
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push({ kind: "paren", paren: char, pos: i });
      i += 1;
      continue;
    }
    const op = OPERATORS.find((candidate) => source.startsWith(candidate, i));
    if (op) {
      tokens.push({ kind: "op", op, pos: i });
      i += op.length;
      continue;
    }
    if (char === '"' || char === "'") {
      let j = i + 1;
      let text = "";
      while (j < source.length && source[j] !== char) {
        if (source[j] === "\\" && j + 1 < source.length) j += 1;
        text += source[j];
        j += 1;
      }
      if (j >= source.length) throw new ExpressionError(source, "String sem fechamento", i);
      tokens.push({ kind: "value", value: text, pos: i });
      i = j + 1;
      continue;
    }
    const number = /^-?\d+(\.\d+)?/.exec(source.slice(i));
    if (number) {
      tokens.push({ kind: "value", value: Number(number[0]), pos: i });
      i += number[0].length;
      continue;
    }
    const word = /^[A-Za-z_]+/.exec(source.slice(i));
    if (word && ["true", "false", "null"].includes(word[0])) {
      tokens.push({ kind: "value", value: word[0] === "null" ? null : word[0] === "true", pos: i });
      i += word[0].length;
      continue;
    }
    throw new ExpressionError(source, `Símbolo inesperado "${word?.[0] ?? char}"`, i);
  }
  tokens.push({ kind: "eof", pos: source.length });
  return tokens;
};

const describe = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

const deepEqual = (a: unknown, b: unknown): boolean =>
  a === b || (typeof a === "object" && typeof b === "object" && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));

/** Avalia a expressão usando as saídas dos nós anteriores. */
export const evaluateCondition = (expression: string, context: InterpolationContext): boolean => {
  const tokens = tokenize(expression);
  let index = 0;
  const peek = (): Token => tokens[index] as Token;
  const next = (): Token => tokens[index++] as Token;
  const isOp = (op: string): boolean => {
    const token = peek();
    return token.kind === "op" && token.op === op;
  };

  const requireBoolean = (value: unknown, op: string, pos: number): boolean => {
    if (typeof value !== "boolean") {
      throw new ExpressionError(expression, `Operador "${op}" exige booleano, recebeu ${describe(value)}`, pos);
    }
    return value;
  };

  const parsePrimary = (): unknown => {
    const token = next();
    switch (token.kind) {
      case "value":
        return token.value;
      case "ref":
        return interpolate(token.raw, context);
      case "paren": {
        if (token.paren === ")") throw new ExpressionError(expression, "')' inesperado", token.pos);
        const value = parseOr();
        const closing = next();
        if (closing.kind !== "paren" || closing.paren !== ")") {
          throw new ExpressionError(expression, "Esperava ')'", closing.pos);
        }
        return value;
      }
      case "op":
        throw new ExpressionError(expression, `Operador "${token.op}" inesperado`, token.pos);
      case "eof":
        throw new ExpressionError(expression, "Expressão incompleta", token.pos);
    }
  };

  const parseComparison = (): unknown => {
    const left = parsePrimary();
    const token = peek();
    if (token.kind !== "op" || !["==", "!=", ">", ">=", "<", "<="].includes(token.op)) return left;
    next();
    const right = parsePrimary();
    switch (token.op) {
      case "==":
        return deepEqual(left, right);
      case "!=":
        return !deepEqual(left, right);
      default: {
        const comparable =
          (typeof left === "number" && typeof right === "number") || (typeof left === "string" && typeof right === "string");
        if (!comparable) {
          throw new ExpressionError(
            expression,
            `Operador "${token.op}" exige dois números ou duas strings, recebeu ${describe(left)} e ${describe(right)}`,
            token.pos,
          );
        }
        const [l, r] = [left as number | string, right as number | string];
        return token.op === ">" ? l > r : token.op === ">=" ? l >= r : token.op === "<" ? l < r : l <= r;
      }
    }
  };

  const parseNot = (): unknown => {
    if (isOp("!")) {
      const token = next();
      return !requireBoolean(parseNot(), "!", token.pos);
    }
    return parseComparison();
  };

  const parseAnd = (): unknown => {
    let left = parseNot();
    while (isOp("&&")) {
      const token = next();
      const right = parseNot();
      // Os dois lados já foram avaliados: validamos ambos antes de combinar (tipagem estrita, sem atalho).
      const [l, r] = [requireBoolean(left, "&&", token.pos), requireBoolean(right, "&&", token.pos)];
      left = l && r;
    }
    return left;
  };

  function parseOr(): unknown {
    let left = parseAnd();
    while (isOp("||")) {
      const token = next();
      const right = parseAnd();
      // Os dois lados já foram avaliados: validamos ambos antes de combinar (tipagem estrita, sem atalho).
      const [l, r] = [requireBoolean(left, "||", token.pos), requireBoolean(right, "||", token.pos)];
      left = l || r;
    }
    return left;
  }

  const result = parseOr();
  const trailing = peek();
  if (trailing.kind !== "eof") throw new ExpressionError(expression, "Conteúdo inesperado após a expressão", trailing.pos);
  if (typeof result !== "boolean") {
    throw new ExpressionError(expression, `A condição deve resultar em booleano, resultou em ${describe(result)}`);
  }
  return result;
};
