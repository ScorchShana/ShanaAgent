import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { AUTH_SUBPROTOCOL } from "../../src/web/protocol.js";
import { WebServer } from "../../src/web/server.js";
import { makeRuntime, TestClient } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
  const fixture = await makeRuntime();
  const server = new WebServer(fixture.runtime, {
    port: 0,
    token: "security-test-token-0123456789abcdef",
    workspacePath: fixture.workspacePath,
  });
  cleanups.push(() => fixture.cleanup(server));
  await server.start();
  return { fixture, server };
}

function rejectedUpgrade(
  server: WebServer,
  options: { protocols?: string[]; headers?: Record<string, string>; query?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `${server.webUrl}${options.query ?? ""}`,
      options.protocols ?? [AUTH_SUBPROTOCOL, server.token],
      {
        headers: { Origin: `http://127.0.0.1:${server.port}`, ...options.headers },
      },
    );
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("Upgrade did not reject"));
    }, 3000);
    socket.on("unexpected-response", (_request, response) => {
      let body = "";
      response.on("data", (chunk) => {
        body += chunk.toString();
      });
      response.on("end", () => {
        clearTimeout(timer);
        socket.terminate();
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
      });
    });
    socket.on("open", () => {
      clearTimeout(timer);
      socket.terminate();
      reject(new Error("Upgrade unexpectedly succeeded"));
    });
    socket.on("error", () => {});
  });
}

describe("Web transport security", () => {
  it("rejects missing or incorrect tokens without reflecting them", async () => {
    const { server } = await start();
    for (const protocols of [[AUTH_SUBPROTOCOL], [AUTH_SUBPROTOCOL, "wrong-token"]]) {
      const response = await rejectedUpgrade(server, { protocols });
      expect(response.status).toBe(401);
      expect(JSON.stringify(response.headers)).not.toContain(server.token);
      expect(response.body).not.toContain(server.token);
    }
  });

  it("rejects query tokens, wrong Host and wrong or missing Origin", async () => {
    const { server } = await start();
    expect((await rejectedUpgrade(server, { query: `?token=${server.token}` })).status).toBe(403);
    expect((await rejectedUpgrade(server, { headers: { Host: "evil.test" } })).status).toBe(403);
    expect((await rejectedUpgrade(server, { headers: { Origin: "https://evil.test" } })).status).toBe(403);
    expect((await rejectedUpgrade(server, { headers: { Origin: "" } })).status).toBe(403);
  });

  it("selects the public authentication subprotocol without reflecting the token", async () => {
    const { server } = await start();
    const socket = new WebSocket(server.webUrl, [AUTH_SUBPROTOCOL, server.token], {
      headers: { Origin: `http://127.0.0.1:${server.port}` },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    expect(socket.protocol).toBe(AUTH_SUBPROTOCOL);
    expect(socket.protocol).not.toContain(server.token);
    socket.close();
  });

  it("allows only one controlling connection", async () => {
    const { server } = await start();
    const first = new TestClient(server);
    await first.ready();
    expect((await rejectedUpgrade(server)).status).toBe(409);
    first.close();
  });

  it("sets a restrictive CSP and no CORS or referrer leakage", async () => {
    const { server } = await start();
    const response = await fetch(`${server.urlForBrowser}healthz`);
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("redacts live secrets and tokens from warnings and protocol errors", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    fixture.warn({ kind: "compaction_failed", message: `${fixture.apiKey} ${server.token}` });
    const warning = await client.waitFor((message) => message.type === "warning");
    expect(JSON.stringify(warning)).not.toContain(fixture.apiKey);
    expect(JSON.stringify(warning)).not.toContain(server.token);
    client.socket.send(JSON.stringify({ v: 1, type: "run.cancel", requestId: "bad", extra: fixture.apiKey }));
    const error = await client.waitFor((message) => message.type === "error");
    expect(error).toMatchObject({ type: "error", payload: { code: "INVALID_MESSAGE" } });
    expect(JSON.stringify(error)).not.toContain(fixture.apiKey);
    expect(JSON.stringify(error)).not.toContain(server.token);
    expect(JSON.stringify(error)).not.toContain("stack");
    client.close();
  });
});
