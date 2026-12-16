import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Registry } from "prom-client";
import { checkHealth, type HealthChecks, type HealthOptions } from "./health.js";

export interface ObservabilityServerOptions extends HealthOptions {
  readonly host: string;
  readonly port: number;
  /** Se a porta estiver ocupada, tenta as seguintes: permite vários workers na mesma máquina. Padrão: 10 portas. */
  readonly portAttempts?: number;
  readonly registry: Registry;
  readonly checks: HealthChecks;
}

export interface ObservabilityServer {
  readonly port: number;
  close(): Promise<void>;
}

const listen = (server: Server, host: string, port: number): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

const isPortInUse = (error: unknown): boolean => (error as { code?: unknown }).code === "EADDRINUSE";

/**
 * Servidor HTTP mínimo para processos sem API própria (o worker):
 * `/health/live`, `/health/ready` e `/metrics`.
 */
export const startObservabilityServer = async (options: ObservabilityServerOptions): Promise<ObservabilityServer> => {
  const respond = async (path: string): Promise<{ status: number; type: string; body: string }> => {
    const json = (status: number, body: unknown) => ({ status, type: "application/json; charset=utf-8", body: JSON.stringify(body) });
    switch (path) {
      case "/health/live":
        return json(200, { status: "ok" });
      case "/health/ready": {
        const report = await checkHealth(options.checks, options);
        return json(report.status === "ok" ? 200 : 503, report);
      }
      case "/metrics":
        return { status: 200, type: options.registry.contentType, body: await options.registry.metrics() };
      default:
        return json(404, { error: { code: "NOT_FOUND", message: "Rota não encontrada" } });
    }
  };

  const server = createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }
    respond((request.url ?? "/").split("?")[0] as string)
      .then(({ status, type, body }) => response.writeHead(status, { "content-type": type }).end(body))
      .catch((error: unknown) => {
        options.onError?.("http", error);
        response.writeHead(500).end();
      });
  });

  const attempts = options.port === 0 ? 1 : (options.portAttempts ?? 10);
  for (let offset = 0; ; offset += 1) {
    const port = options.port + offset;
    try {
      await listen(server, options.host, port);
      break;
    } catch (error) {
      if (!isPortInUse(error) || offset + 1 >= attempts || port >= 65_535) throw error;
    }
  }

  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
};
