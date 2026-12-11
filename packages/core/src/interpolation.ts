import { InterpolationError } from "./errors.js";

/**
 * Interpolação de variáveis entre nós: `{{nodeId.caminho.ate.o.campo}}`.
 * Ex.: `{{step_1.data.price}}`, `{{fetch.data.items.0.name}}`.
 */
const TEMPLATE_PATTERN = /\{\{\s*([A-Za-z][A-Za-z0-9_-]*)((?:\.[A-Za-z0-9_$-]+)*)\s*\}\}/g;
const SINGLE_TEMPLATE_PATTERN = /^\{\{\s*([A-Za-z][A-Za-z0-9_-]*)((?:\.[A-Za-z0-9_$-]+)*)\s*\}\}$/;

export interface TemplateReference {
  /** Expressão original, ex.: `{{step_1.data.price}}`. */
  readonly expression: string;
  readonly nodeId: string;
  readonly path: readonly string[];
}

const toPath = (raw: string | undefined): string[] => (raw ? raw.slice(1).split(".") : []);

/** Extrai (recursivamente) todas as referências de templates de um valor de config. */
export const extractReferences = (value: unknown): TemplateReference[] => {
  const found: TemplateReference[] = [];
  const walk = (current: unknown): void => {
    if (typeof current === "string") {
      for (const match of current.matchAll(TEMPLATE_PATTERN)) {
        found.push({ expression: match[0], nodeId: match[1] as string, path: toPath(match[2]) });
      }
    } else if (Array.isArray(current)) {
      current.forEach(walk);
    } else if (current !== null && typeof current === "object") {
      Object.values(current).forEach(walk);
    }
  };
  walk(value);
  return found;
};

/** Saídas dos nós já executados, indexadas por id do nó. */
export type InterpolationContext = Readonly<Record<string, unknown>>;

const resolvePath = (context: InterpolationContext, ref: TemplateReference): unknown => {
  if (!Object.hasOwn(context, ref.nodeId)) {
    throw new InterpolationError(
      "MISSING_NODE_OUTPUT",
      ref.expression,
      `Saída do nó "${ref.nodeId}" não disponível para ${ref.expression}`,
    );
  }
  let current: unknown = context[ref.nodeId];
  for (const segment of ref.path) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment)) {
      throw new InterpolationError(
        "MISSING_PATH",
        ref.expression,
        `Caminho "${ref.path.join(".")}" não encontrado na saída do nó "${ref.nodeId}" (${ref.expression})`,
      );
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

const stringify = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

/**
 * Resolve templates recursivamente em strings, arrays e objetos.
 * - Uma string que é APENAS um template preserva o tipo original (número, objeto…).
 * - Templates embutidos em texto são convertidos para string (objetos viram JSON).
 * Lança `InterpolationError` se a referência não puder ser resolvida.
 */
export const interpolate = <T>(value: T, context: InterpolationContext): unknown => {
  if (typeof value === "string") {
    const single = SINGLE_TEMPLATE_PATTERN.exec(value);
    if (single) {
      return resolvePath(context, { expression: value, nodeId: single[1] as string, path: toPath(single[2]) });
    }
    return value.replace(TEMPLATE_PATTERN, (expression, nodeId: string, rawPath: string) =>
      stringify(resolvePath(context, { expression, nodeId, path: toPath(rawPath) })),
    );
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, context));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(item, context)]));
  }
  return value;
};
