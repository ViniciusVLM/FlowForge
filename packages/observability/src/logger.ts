import { randomUUID } from "node:crypto";
import { pino, stdSerializers, type DestinationStream, type Logger as PinoLogger, type LoggerOptions } from "pino";
import { RequestIdSchema } from "@flowforge/shared";
import { redact, redactText, redactUrl } from "./redact.js";
import { activeTraceFields } from "./tracing.js";

/** Cabeçalho que liga a requisição HTTP aos logs do worker. */
export const REQUEST_ID_HEADER = "x-request-id";

export interface LoggerConfig {
  /** Nome do processo, em todas as linhas (`flowforge-api`, `flowforge-worker`). */
  readonly service: string;
  readonly level: string;
}

interface LoggedRequest {
  readonly method?: string;
  readonly url?: string;
  readonly ip?: string;
}

const serializeError = (error: unknown): unknown =>
  error instanceof Error ? redact({ ...stdSerializers.err(error) }) : redact(error);

/**
 * Opções pino comuns à API e ao worker. Toda linha passa pela ocultação de segredos:
 * campos, erros (mensagem e stack), mensagens de texto e a query string das requisições.
 */
export const loggerOptions = (config: LoggerConfig): LoggerOptions => ({
  name: config.service,
  level: config.level,
  mixin: activeTraceFields,
  formatters: { log: (fields) => redact(fields) as Record<string, unknown> },
  serializers: {
    err: serializeError,
    req: (request: LoggedRequest) => ({
      method: request.method,
      url: request.url === undefined ? undefined : redactUrl(request.url),
      remoteAddress: request.ip,
    }),
  },
  hooks: {
    logMethod(args, method) {
      const values: unknown[] = [...args];
      // `log.error(erro)` sem texto: o pino copiaria `erro.message` sem ocultação.
      if (values[0] instanceof Error && values[1] === undefined) values[1] = values[0].message;
      const clean = values.map((value) => (typeof value === "string" ? redactText(value) : value));
      method.apply(this, clean as Parameters<typeof method>);
    },
  },
});

export const createLogger = (config: LoggerConfig, destination?: DestinationStream): PinoLogger =>
  destination === undefined ? pino(loggerOptions(config)) : pino(loggerOptions(config), destination);

/** Reaproveita o id enviado pelo cliente se ele for seguro para logs e cabeçalhos; senão, gera um. */
export const resolveRequestId = (header: string | readonly string[] | undefined): string => {
  const parsed = RequestIdSchema.safeParse(header);
  return parsed.success ? parsed.data : randomUUID();
};
