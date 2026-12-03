import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { object } from "./store.ts";
import type { Service } from "./service.ts";

export class Admin {
  readonly server;
  private readonly service: Service;

  constructor(service: Service) {
    this.service = service;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        console.error("Administration request failed");
        if (!response.headersSent)
          this.json(response, 500, {
            error: "Request failed; check the service log and retry.",
          });
        else response.destroy();
      });
    });
    this.server.requestTimeout = 40000;
    this.server.headersTimeout = 10000;
  }

  private json(response: ServerResponse, status: number, value: unknown) {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify(value));
  }

  private authorized(request: IncomingMessage) {
    const provided = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${this.service.store.adminKey}`);
    return (
      provided.length === expected.length && timingSafeEqual(provided, expected)
    );
  }

  private async body(request: IncomingMessage): Promise<unknown> {
    if (
      !/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? "")
    ) {
      throw new Error("Send application/json");
    }
    let length = 0;
    const parts: Buffer[] = [];
    for await (const part of request) {
      const buffer = Buffer.from(part);
      length += buffer.length;
      if (length > 70000) throw new Error("Request is too large");
      parts.push(buffer);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
    const host = request.headers.host ?? "";
    if (
      !/^(127\.0\.0\.1|localhost):\d+$/.test(host) ||
      (request.headers.origin && request.headers.origin !== `http://${host}`)
    ) {
      return this.json(response, 403, {
        error: "Use the loopback administration URL",
      });
    }
    const path = new URL(request.url ?? "/", `http://${host}`).pathname;
    const assets: Record<string, [string, string]> = {
      "/": ["index.html", "text/html"],
      "/app.js": ["app.js", "text/javascript"],
      "/style.css": ["style.css", "text/css"],
    };
    if (request.method === "GET" && assets[path]) {
      const [name, type] = assets[path];
      const content = await readFile(
        fileURLToPath(new URL(`../public/${name}`, import.meta.url)),
      );
      response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` });
      response.end(content);
      return;
    }
    if (!this.authorized(request))
      return this.json(response, 401, {
        error: "Enter the local administration key",
      });
    if (request.method === "GET" && path === "/api/status") {
      return this.json(response, 200, this.service.status());
    }
    if (request.method === "POST") {
      try {
        const body = await this.body(request);
        if (path === "/api/config") await this.service.configure(body);
        else if (path === "/api/token") {
          if (!object(body) || typeof body.token !== "string")
            throw new Error("A separate Ring token is required");
          await this.service.importToken(body.token.trim());
        } else if (path === "/api/retry") await this.service.retry();
        else if (path === "/api/credentials") {
          return this.json(response, 200, {
            username: this.service.store.configuration.username,
            password: this.service.store.bridgePassword,
          });
        } else return this.json(response, 404, { error: "Unknown operation" });
        return this.json(response, 200, this.service.status());
      } catch (error) {
        console.error(`Administration operation failed: ${path}`);
        return this.json(response, 400, {
          error: error instanceof Error ? error.message : "Operation failed",
        });
      }
    }
    return this.json(response, 404, { error: "Not found" });
  }

  async listen(port: number) {
    this.server.listen(port, "127.0.0.1");
    await once(this.server, "listening");
  }

  async close() {
    this.server.closeIdleConnections();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
