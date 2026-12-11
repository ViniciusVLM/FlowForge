import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { WebSocket as WsClient } from "ws";
import {
  MemoryCronScheduler,
  MemoryDeadLetterQueue,
  MemoryRunEventBus,
  MemoryRunQueue,
  MemoryRunStore,
  MemoryWorkflowStore,
  withLiveUpdates,
} from "@flowforge/queue";
import type { LiveServerMessage } from "@flowforge/shared";
import { buildApp } from "../src/app.js";

/** Cliente de teste: guarda as mensagens e permite esperar por uma condição. */
const collect = (socket: WsClient) => {
  const messages: LiveServerMessage[] = [];
  const waiters: Array<() => void> = [];
  socket.on("message", (raw) => {
    messages.push(JSON.parse(String(raw)) as LiveServerMessage);
    for (const wake of waiters.splice(0)) wake();
  });
  const until = async (predicate: (all: LiveServerMessage[]) => boolean, timeoutMs = 2000): Promise<LiveServerMessage[]> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(messages)) {
      if (Date.now() > deadline) throw new Error(`timeout; recebidas: ${JSON.stringify(messages)}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    return messages;
  };
  return { messages, until, send: (value: unknown) => socket.send(typeof value === "string" ? value : JSON.stringify(value)) };
};

const workflow = {
  id: "orders",
  name: "Pedidos",
  nodes: [
    { id: "start", type: "trigger.manual", label: "s", position: { x: 0, y: 0 }, config: {} },
    { id: "map", type: "transform.json", label: "m", position: { x: 0, y: 0 }, config: { mapping: { ok: true } } },
  ],
  edges: [{ id: "e1", source: "start", target: "map" }],
};

describe("tempo real (WebSocket /ws)", () => {
  let app: FastifyInstance;
  let bus: MemoryRunEventBus;
  let sockets: WsClient[];

  beforeEach(() => {
    bus = new MemoryRunEventBus();
    sockets = [];
    let ids = 0;
    app = buildApp({
      workflows: new MemoryWorkflowStore(),
      runs: withLiveUpdates(new MemoryRunStore(), bus),
      queue: new MemoryRunQueue(),
      deadLetters: new MemoryDeadLetterQueue(),
      scheduler: new MemoryCronScheduler(),
      maxAttempts: 3,
      newRunId: () => `run-${++ids}`,
      events: bus,
      live: { heartbeatMs: 40, maxSubscriptions: 2 },
    });
  });

  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    await app.close();
  });

  const connect = async (target: FastifyInstance = app) => {
    await target.ready();
    let client: ReturnType<typeof collect> | undefined;
    // onInit: o ouvinte é registrado antes do "hello" chegar.
    const socket = await target.injectWS("/ws", {}, { onInit: (ws) => (client = collect(ws)) });
    sockets.push(socket);
    return client as ReturnType<typeof collect>;
  };

  it("entrega só as mensagens dos canais assinados", async () => {
    const client = await connect();
    const other = await connect();
    client.send({ type: "subscribe", channel: "workflow:orders" });
    other.send({ type: "subscribe", channel: "workflow:outro" });
    await client.until((all) => all.some((m) => m.type === "subscribed"));
    await other.until((all) => all.some((m) => m.type === "subscribed"));

    await app.inject({ method: "POST", url: "/workflows", payload: workflow });
    await app.inject({ method: "POST", url: "/workflows/orders/runs", payload: {} });
    await bus.publish({ type: "run.event", runId: "run-1", workflowId: "orders", event: { type: "node.started", nodeId: "map", at: 1 } });

    const received = await client.until((all) => all.some((m) => m.type === "run.event"));
    expect(received[0]).toEqual({ type: "hello", live: true });
    expect(received.find((m) => m.type === "run.updated")).toMatchObject({ run: { id: "run-1", status: "queued", workflowId: "orders" } });
    expect(received.find((m) => m.type === "run.event")).toMatchObject({ runId: "run-1", event: { type: "node.started", nodeId: "map" } });
    expect(other.messages.filter((m) => m.type === "run.updated" || m.type === "run.event")).toEqual([]);
  });

  it("assinatura por execução, cancelamento, ping e validação das mensagens", async () => {
    const client = await connect();
    client.send({ type: "subscribe", channel: "run:run-9" });
    client.send({ type: "ping" });
    client.send("{oops");
    client.send({ type: "subscribe", channel: "../../etc" });
    client.send({ type: "subscribe", channel: "*" });
    client.send({ type: "subscribe", channel: "workflow:a" }); // excede o limite de 2
    await client.until((all) => all.filter((m) => m.type === "error").length === 3);
    expect(client.messages.filter((m) => m.type === "error").map((m) => (m as { message: string }).message)).toEqual([
      "Mensagem não é JSON válido",
      "Canal inválido",
      "Limite de 2 canais por conexão",
    ]);
    expect(client.messages).toContainEqual({ type: "pong" });

    await bus.publish({ type: "run.event", runId: "run-9", workflowId: "x", event: { type: "run.started", at: 1 } });
    await client.until((all) => all.some((m) => m.type === "run.event"));

    client.send({ type: "unsubscribe", channel: "run:run-9" });
    client.send({ type: "unsubscribe", channel: "*" });
    await client.until((all) => all.filter((m) => m.type === "unsubscribed").length === 2);
    await bus.publish({ type: "run.event", runId: "run-9", workflowId: "x", event: { type: "run.finished", at: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(client.messages.filter((m) => m.type === "run.event")).toHaveLength(1);
  });

  it("heartbeat: cliente real (que responde ao ping) continua conectado", async () => {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const real = new WebSocket(`${address.replace("http", "ws")}/ws`);
    const received: string[] = [];
    real.addEventListener("message", (event) => received.push(String(event.data)));
    await new Promise((resolve, reject) => {
      real.addEventListener("open", resolve);
      real.addEventListener("error", reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 200)); // ~5 ciclos de heartbeat
    expect(real.readyState).toBe(WebSocket.OPEN);
    real.send(JSON.stringify({ type: "ping" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.map((raw) => JSON.parse(raw).type)).toEqual(["hello", "pong"]);
    real.close();
  });

  it("heartbeat: conexão que não responde ao ping é encerrada", async () => {
    // O cliente injetado em memória não devolve pong: serve para provar o encerramento.
    await app.ready();
    const socket = await app.injectWS("/ws");
    sockets.push(socket);
    const closed = new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
    expect(await closed).toBeGreaterThan(0);
  });

  it("sem barramento o endpoint avisa que não há tempo real", async () => {
    const plain = buildApp({
      workflows: new MemoryWorkflowStore(),
      runs: new MemoryRunStore(),
      queue: new MemoryRunQueue(),
      deadLetters: new MemoryDeadLetterQueue(),
      scheduler: new MemoryCronScheduler(),
      maxAttempts: 1,
    });
    const client = await connect(plain);
    await client.until((all) => all.length > 0);
    expect(client.messages[0]).toEqual({ type: "hello", live: false });
    sockets.pop()?.terminate();
    await plain.close();
  });
});
