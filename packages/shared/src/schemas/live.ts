import { z } from "zod";
import type { RunMeta } from "./run.js";

/**
 * Contrato do tempo real (Fase 4): mensagens que a API envia aos clientes WebSocket.
 * Os eventos do runner (`@flowforge/core`) trafegam como `LiveRunEvent`.
 */
export interface LiveRunEvent {
  readonly type: string;
  readonly at: number;
  readonly nodeId?: string;
  readonly [key: string]: unknown;
}

export type LiveMessage =
  /** Metadados da execução mudaram (enfileirada, rodando, retentando, concluída…). */
  | { readonly type: "run.updated"; readonly run: RunMeta }
  /** Evento do runner (nó iniciou, concluiu, falhou, foi pulado…). */
  | { readonly type: "run.event"; readonly runId: string; readonly workflowId: string; readonly event: LiveRunEvent };

/** Canais: `*` (tudo), `workflow:<id>` ou `run:<id>`. */
export const LiveChannelSchema = z
  .string()
  .regex(/^(\*|workflow:[A-Za-z][A-Za-z0-9_-]{0,63}|run:[A-Za-z0-9_-]{1,128})$/, { message: "Canal inválido" });

export const LiveClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("subscribe"), channel: LiveChannelSchema }),
  z.strictObject({ type: z.literal("unsubscribe"), channel: LiveChannelSchema }),
  z.strictObject({ type: z.literal("ping") }),
]);
export type LiveClientMessage = z.infer<typeof LiveClientMessageSchema>;

export type LiveServerMessage =
  | LiveMessage
  | { readonly type: "hello"; readonly live: boolean }
  | { readonly type: "subscribed" | "unsubscribed"; readonly channel: string }
  | { readonly type: "pong" }
  | { readonly type: "error"; readonly message: string };

/** Canais em que uma mensagem é entregue. */
export const liveChannelsOf = (message: LiveMessage): string[] =>
  message.type === "run.updated"
    ? ["*", `workflow:${message.run.workflowId}`, `run:${message.run.id}`]
    : ["*", `workflow:${message.workflowId}`, `run:${message.runId}`];
