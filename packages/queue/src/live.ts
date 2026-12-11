import type { Redis } from "ioredis";
import type { LiveMessage } from "@flowforge/shared";
import type { RunStore } from "./ports.js";

export type LiveListener = (message: LiveMessage) => void;

/**
 * Barramento de eventos em tempo real. Workers publicam; cada instância da API assina e
 * repassa aos clientes WebSocket. É "melhor esforço": perder uma mensagem nunca afeta a
 * execução (o estado completo continua no banco e o cliente se ressincroniza por REST).
 */
export interface RunEventBus {
  publish(message: LiveMessage): Promise<void>;
  /** Registra um ouvinte e devolve a função que o remove. */
  subscribe(listener: LiveListener): () => void;
}

const deliver = (listeners: Iterable<LiveListener>, message: LiveMessage): void => {
  for (const listener of listeners) {
    try {
      listener(message);
    } catch {
      // Um ouvinte com defeito não impede os demais.
    }
  }
};

export class MemoryRunEventBus implements RunEventBus {
  readonly published: LiveMessage[] = [];
  private readonly listeners = new Set<LiveListener>();

  async publish(message: LiveMessage): Promise<void> {
    this.published.push(message);
    deliver([...this.listeners], message);
  }

  subscribe(listener: LiveListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export interface RedisRunEventBusOptions {
  /** Conexão comum, usada para PUBLISH. */
  readonly publisher: Redis;
  /** Conexão dedicada ao modo SUBSCRIBE (só necessária para quem assina, ex.: a API). */
  readonly subscriber?: Redis;
  readonly prefix: string;
}

/** Pub/Sub do Redis: um canal por instalação (`<prefix>:live`). */
export class RedisRunEventBus implements RunEventBus {
  readonly channel: string;
  private readonly listeners = new Set<LiveListener>();
  private started = false;

  constructor(private readonly options: RedisRunEventBusOptions) {
    this.channel = `${options.prefix}:live`;
  }

  /** Começa a receber mensagens (exige `subscriber`). Idempotente. */
  async start(): Promise<void> {
    const { subscriber } = this.options;
    if (!subscriber) throw new Error("RedisRunEventBus: conexão `subscriber` não configurada");
    if (this.started) return;
    this.started = true;
    subscriber.on("message", (channel: string, raw: string) => {
      if (channel !== this.channel) return;
      let message: LiveMessage;
      try {
        message = JSON.parse(raw) as LiveMessage;
      } catch {
        return; // mensagem corrompida: ignorada
      }
      deliver([...this.listeners], message);
    });
    await subscriber.subscribe(this.channel);
  }

  async publish(message: LiveMessage): Promise<void> {
    await this.options.publisher.publish(this.channel, JSON.stringify(message));
  }

  subscribe(listener: LiveListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    if (this.started && this.options.subscriber) await this.options.subscriber.unsubscribe(this.channel);
    this.started = false;
    this.listeners.clear();
  }
}

/**
 * Decorador de RunStore: toda criação ou mudança de metadados de uma execução também é
 * publicada no barramento. A publicação não é aguardada e falhas só são reportadas.
 */
export const withLiveUpdates = (runs: RunStore, bus: RunEventBus, onError: (error: unknown) => void = () => {}): RunStore => {
  const notify = (message: LiveMessage): void => {
    bus.publish(message).catch(onError);
  };
  return {
    create: async (meta, workflow) => {
      const created = await runs.create(meta, workflow);
      if (created) notify({ type: "run.updated", run: meta });
      return created;
    },
    updateMeta: async (runId, patch) => {
      const meta = await runs.updateMeta(runId, patch);
      notify({ type: "run.updated", run: meta });
      return meta;
    },
    get: (runId) => runs.get(runId),
    getWorkflow: (runId) => runs.getWorkflow(runId),
    putNodes: (runId, nodes) => runs.putNodes(runId, nodes),
    list: (options) => runs.list(options),
    appendNodeExecution: (execution) => runs.appendNodeExecution(execution),
    listNodeExecutions: (runId, nodeId) => runs.listNodeExecutions(runId, nodeId),
    metrics: (workflowId, since) => runs.metrics(workflowId, since),
  };
};
