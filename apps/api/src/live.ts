import websocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { RunEventBus } from "@flowforge/queue";
import { LiveClientMessageSchema, liveChannelsOf, type LiveServerMessage } from "@flowforge/shared";

export interface LiveOptions {
  /** Intervalo do ping de keep-alive; conexões que não respondem são encerradas. */
  readonly heartbeatMs?: number;
  /** Máximo de canais por conexão. */
  readonly maxSubscriptions?: number;
}

const OPEN = 1;

const send = (socket: WebSocket, message: LiveServerMessage): void => {
  if (socket.readyState === OPEN) socket.send(JSON.stringify(message));
};

/**
 * `GET /ws`: tempo real para o canvas. O cliente assina canais (`workflow:<id>`, `run:<id>`
 * ou `*`) e recebe as mensagens do barramento que tocam esses canais.
 */
export const registerLive = (app: FastifyInstance, bus: RunEventBus | undefined, options: LiveOptions = {}): void => {
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const maxSubscriptions = options.maxSubscriptions ?? 50;
  const clients = new Map<WebSocket, { channels: Set<string>; alive: boolean }>();

  if (bus) {
    const unsubscribe = bus.subscribe((message) => {
      const channels = liveChannelsOf(message);
      let data: string | undefined;
      for (const [socket, client] of clients) {
        if (socket.readyState !== OPEN || !channels.some((channel) => client.channels.has(channel))) continue;
        data ??= JSON.stringify(message);
        socket.send(data);
      }
    });
    app.addHook("onClose", async () => unsubscribe());
  }

  const heartbeat = setInterval(() => {
    for (const [socket, client] of clients) {
      if (!client.alive) {
        socket.terminate();
        continue;
      }
      client.alive = false;
      socket.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();
  app.addHook("onClose", async () => {
    clearInterval(heartbeat);
    for (const socket of clients.keys()) socket.close(1001, "servidor encerrando");
  });

  app.register(websocket, { options: { maxPayload: 16 * 1024 } });
  app.register(async (scope) => {
    scope.get("/ws", { websocket: true }, (socket) => {
      const client = { channels: new Set<string>(), alive: true };
      clients.set(socket, client);
      socket.on("pong", () => {
        client.alive = true;
      });
      socket.on("close", () => clients.delete(socket));
      socket.on("message", (raw) => {
        let json: unknown;
        try {
          json = JSON.parse(String(raw));
        } catch {
          send(socket, { type: "error", message: "Mensagem não é JSON válido" });
          return;
        }
        const parsed = LiveClientMessageSchema.safeParse(json);
        if (!parsed.success) {
          send(socket, { type: "error", message: parsed.error.issues[0]?.message ?? "Mensagem inválida" });
          return;
        }
        const message = parsed.data;
        switch (message.type) {
          case "ping":
            send(socket, { type: "pong" });
            return;
          case "subscribe":
            if (!client.channels.has(message.channel) && client.channels.size >= maxSubscriptions) {
              send(socket, { type: "error", message: `Limite de ${maxSubscriptions} canais por conexão` });
              return;
            }
            client.channels.add(message.channel);
            send(socket, { type: "subscribed", channel: message.channel });
            return;
          case "unsubscribe":
            client.channels.delete(message.channel);
            send(socket, { type: "unsubscribed", channel: message.channel });
            return;
        }
      });
      send(socket, { type: "hello", live: bus !== undefined });
    });
  });
};
