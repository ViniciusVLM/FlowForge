import type { LiveMessage, LiveServerMessage } from "@flowforge/shared";

export type SocketStatus = "connecting" | "online" | "offline";

export interface LiveSocketOptions {
  readonly url: string;
  readonly onMessage: (message: LiveMessage) => void;
  readonly onStatus: (status: SocketStatus) => void;
}

/**
 * WebSocket com reconexão (backoff exponencial até 10 s) e reassinatura automática dos
 * canais. Ao reconectar, `onStatus("online")` permite ao app ressincronizar pelo REST
 * o que se perdeu durante a queda.
 */
export class LiveSocket {
  private socket: WebSocket | undefined;
  private readonly channels = new Set<string>();
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly options: LiveSocketOptions) {}

  connect(): void {
    this.closed = false;
    this.options.onStatus("connecting");
    const socket = new WebSocket(this.options.url);
    this.socket = socket;
    socket.addEventListener("open", () => {
      this.retry = 0;
      for (const channel of this.channels) this.send({ type: "subscribe", channel });
      this.options.onStatus("online");
    });
    socket.addEventListener("message", (event) => {
      let message: LiveServerMessage;
      try {
        message = JSON.parse(String(event.data)) as LiveServerMessage;
      } catch {
        return;
      }
      if (message.type === "run.updated" || message.type === "run.event") this.options.onMessage(message);
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.options.onStatus("offline");
      if (this.closed) return;
      const delay = Math.min(10_000, 500 * 2 ** this.retry);
      this.retry += 1;
      this.timer = setTimeout(() => this.connect(), delay);
    });
  }

  subscribe(channel: string): void {
    this.channels.add(channel);
    this.send({ type: "subscribe", channel });
  }

  unsubscribe(channel: string): void {
    if (!this.channels.delete(channel)) return;
    this.send({ type: "unsubscribe", channel });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.socket?.close();
    this.socket = undefined;
  }

  private send(message: unknown): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}

export const defaultSocketUrl = (): string => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`;
