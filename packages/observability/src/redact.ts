/** Texto que substitui qualquer segredo nos logs. */
export const REDACTED = "[OCULTO]";

/** Nomes de campo sensíveis, comparados sem maiúsculas, `-` e `_` (`X-Api-Key` = `apiKey` = `API_KEY`). */
const SENSITIVE_KEY =
  /^(authorization|proxyauthorization|cookie|setcookie|password|passwd|senha|secret|clientsecret|privatekey|credentials?|(x|anthropic)?apikey|(access|refresh|auth|id|bearer|session|x?csrf)?token)$/;

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // Credenciais em URLs: postgresql://usuario:senha@host
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
];

const MAX_DEPTH = 8;

export const isSensitiveKey = (key: string): boolean => SENSITIVE_KEY.test(key.toLowerCase().replace(/[-_]/g, ""));

/** Remove segredos reconhecíveis dentro de um texto livre (mensagens de erro, stacks, URLs). */
export const redactText = (text: string): string =>
  SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);

/**
 * Mantém o caminho e os NOMES dos parâmetros, mas oculta os valores:
 * webhooks de terceiros costumam mandar tokens na query string.
 */
export const redactUrl = (url: string): string => {
  const start = url.indexOf("?");
  if (start === -1) return url;
  const names = [...new URLSearchParams(url.slice(start + 1)).keys()];
  return `${url.slice(0, start)}?${names.map((name) => `${encodeURIComponent(name)}=${REDACTED}`).join("&")}`;
};

const isPlainObject = (value: object): value is Record<string, unknown> => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Cópia do valor sem segredos, em qualquer profundidade. Objetos com classe (Error,
 * requisições do Fastify…) passam intactos: quem cuida deles são os serializers do logger.
 */
export const redact = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  const isArray = Array.isArray(value);
  if (!isArray && !isPlainObject(value)) return value;
  // Corta estruturas profundas demais (ou cíclicas): nada passa sem ter sido inspecionado.
  if (depth >= MAX_DEPTH) return "[…]";
  if (isArray) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, isSensitiveKey(key) && item !== undefined ? REDACTED : redact(item, depth + 1)]),
  );
};
