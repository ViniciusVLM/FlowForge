import {
  context,
  diag,
  DiagLogLevel,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { TRACE_PARENT_HEADER, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, TracerProvider, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { withTimeout } from "./health.js";
import { redactText } from "./redact.js";

/*
 * Instrumentação manual e explícita: nada é interceptado em bibliotecas de terceiros.
 * Com o tracing desligado, a API do OpenTelemetry devolve spans vazios, então o resto
 * do código não precisa de nenhum `if`.
 */

export interface TracingConfig {
  readonly service: string;
  /** Base do coletor OTLP/HTTP (ex.: `http://localhost:4318`). Ausente = tracing desligado. */
  readonly endpoint?: string | undefined;
  /** Fração de traces novos a gravar (0 a 1). Quem chega com `traceparent` mantém a decisão de origem. */
  readonly sampleRatio?: number;
  /** Para testes: substitui o envio ao coletor. */
  readonly processor?: SpanProcessor;
  /** Problemas do próprio OpenTelemetry (ex.: coletor fora do ar). Nunca afetam as execuções. */
  readonly onWarning?: (message: string) => void;
}

export interface Tracing {
  readonly enabled: boolean;
  /** Envia o que falta e encerra. Nunca rejeita nem segura o desligamento por mais de 3 s. */
  shutdown(): Promise<void>;
}

const SHUTDOWN_TIMEOUT_MS = 3000;
const propagator = new W3CTraceContextPropagator();
/** Obtido a cada uso: o provedor global pode ser registrado depois da importação deste módulo. */
const tracer = () => trace.getTracer("flowforge");

export const startTracing = (config: TracingConfig): Tracing => {
  const endpoint = config.endpoint?.replace(/\/+$/, "");
  const processor =
    config.processor ?? (endpoint === undefined ? undefined : new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }) }));
  if (processor === undefined) return { enabled: false, shutdown: async () => {} };

  const { onWarning } = config;
  if (onWarning !== undefined) {
    const report = (message: string): void => onWarning(redactText(message));
    const ignore = (): void => {};
    diag.setLogger({ error: report, warn: report, info: ignore, debug: ignore, verbose: ignore }, { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true });
  }
  const provider = new TracerProvider({
    resource: defaultResource().merge(resourceFromAttributes({ "service.name": config.service })),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampleRatio ?? 1) }),
    spanProcessors: [processor],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
  return {
    enabled: true,
    shutdown: async () => {
      await withTimeout(provider.shutdown(), SHUTDOWN_TIMEOUT_MS, "envio dos traces").catch((error: unknown) => onWarning?.(redactText(String(error))));
      trace.disable();
      context.disable();
      diag.disable();
    },
  };
};

/** Ids do span ativo, para cruzar logs e traces. Vazio quando não há trace gravado. */
export const activeTraceFields = (): { traceId?: string; spanId?: string } => {
  const active = trace.getActiveSpan()?.spanContext();
  return active !== undefined && trace.isSpanContextValid(active) ? { traceId: active.traceId, spanId: active.spanId } : {};
};

const contextFrom = (traceparent: string | undefined): Context =>
  traceparent === undefined
    ? ROOT_CONTEXT
    : propagator.extract(ROOT_CONTEXT, { [TRACE_PARENT_HEADER]: traceparent }, { get: (carrier, key) => carrier[key], keys: (carrier) => Object.keys(carrier) });

const traceparentOf = (span: Span): string | undefined => {
  const carrier: Record<string, string> = {};
  propagator.inject(trace.setSpan(ROOT_CONTEXT, span), carrier, { set: (target, key, value) => void (target[key] = value) });
  return carrier[TRACE_PARENT_HEADER];
};

const fail = (span: Span, message: string): void => void span.setStatus({ code: SpanStatusCode.ERROR, message: redactText(message) });

// ---------------------------------------------------------------------------
// API: um span por requisição
// ---------------------------------------------------------------------------

export interface RequestSpan {
  /** Vai no job para o worker continuar o mesmo trace. `undefined` com o tracing desligado. */
  readonly traceparent: string | undefined;
  /** Roda `fn` com o span ativo (os logs ganham `traceId`). */
  run<T>(fn: () => T): T;
  setAttributes(attributes: Attributes): void;
  end(statusCode: number): void;
}

export interface RequestInfo {
  readonly method: string;
  /** Padrão da rota (`/runs/:id`); a URL real poderia conter segredos. */
  readonly route: string | undefined;
  readonly requestId: string;
  readonly traceparent: string | undefined;
}

export const startRequestSpan = ({ method, route, requestId, traceparent }: RequestInfo): RequestSpan => {
  const parent = contextFrom(traceparent);
  const span = tracer().startSpan(
    route === undefined ? method : `${method} ${route}`,
    {
      kind: SpanKind.SERVER,
      attributes: { "http.request.method": method, ...(route === undefined ? {} : { "http.route": route }), "flowforge.request_id": requestId },
    },
    parent,
  );
  return {
    traceparent: traceparentOf(span),
    run: (fn) => context.with(trace.setSpan(parent, span), fn),
    setAttributes: (attributes) => void span.setAttributes(attributes),
    end: (statusCode) => {
      span.setAttribute("http.response.status_code", statusCode);
      if (statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    },
  };
};

// ---------------------------------------------------------------------------
// Worker: um span por tentativa, com um filho por nó
// ---------------------------------------------------------------------------

export interface AttemptSpan {
  setAttributes(attributes: Attributes): void;
  nodeStarted(node: { readonly id: string; readonly type: string }, at: number): void;
  /** Sem efeito para nós que não chegaram a iniciar. */
  nodeFinished(nodeId: string, at: number, error?: { readonly message: string; readonly code?: string | undefined }): void;
}

/**
 * Executa `fn` dentro do span da tentativa, ligado à requisição de origem. Retentativas da
 * mesma execução aparecem lado a lado no mesmo trace. Jobs do Cron iniciam um trace próprio.
 */
export const traceAttempt = <T>(traceparent: string | undefined, attributes: Attributes, fn: (span: AttemptSpan) => Promise<T>): Promise<T> => {
  const parent = contextFrom(traceparent);
  const span = tracer().startSpan("run.attempt", { kind: SpanKind.CONSUMER, attributes }, parent);
  const active = trace.setSpan(parent, span);
  const nodes = new Map<string, Span>();
  const attempt: AttemptSpan = {
    setAttributes: (extra) => void span.setAttributes(extra),
    nodeStarted: ({ id, type }, at) =>
      void nodes.set(id, tracer().startSpan(`node ${type}`, { startTime: new Date(at), attributes: { "flowforge.node_id": id, "flowforge.node_type": type } }, active)),
    nodeFinished: (nodeId, at, error) => {
      const node = nodes.get(nodeId);
      if (node === undefined) return;
      nodes.delete(nodeId);
      if (error !== undefined) {
        if (error.code !== undefined) node.setAttribute("error.type", error.code);
        fail(node, error.message);
      }
      node.end(new Date(at));
    },
  };
  return context.with(active, async () => {
    try {
      return await fn(attempt);
    } catch (error) {
      fail(span, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      for (const node of nodes.values()) node.end();
      span.end();
    }
  });
};
