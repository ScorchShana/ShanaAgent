import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserConnection } from "../../../src/web/client/connection.js";
import { AUTH_SUBPROTOCOL, type ClientRequest } from "../../../src/web/client/protocol.js";

type Listener = (event: { data?: string }) => void;

class FakeSocket {
  readonly sent: string[] = [];
  readyState = 1;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.readyState = 3;
    this.emit("close");
  }

  message(message: unknown): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  private emit(type: string, event: { data?: string } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function setup(onMessage: (message: unknown) => "resync" | null = () => null) {
  const sockets: FakeSocket[] = [];
  const handlers = {
    onConnected: vi.fn(),
    onMessage,
    onError: vi.fn(),
  };
  const connection = new BrowserConnection(
    "ws://127.0.0.1:7373/ws",
    "connection-test-token-0123456789abcdef",
    handlers,
    (url, protocols) => {
      const socket = new FakeSocket(url, protocols ?? []);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  );
  connection.connect();
  return { connection, handlers, sockets, socket: sockets[0]! };
}

function prompt(requestId = "request-1"): ClientRequest {
  return { v: 1, type: "prompt.submit", requestId, sessionGeneration: 2, payload: { text: "hello" } };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("BrowserConnection", () => {
  it("resynchronizes once for stale-generation commands and never replays the draft", async () => {
    const { connection, socket } = setup(() => "resync");
    const first = connection.send(prompt("first"));
    const second = connection.send(prompt("second"));
    const firstRejection = expect(first).rejects.toMatchObject({ code: "SYNC_REQUIRED" });
    const secondRejection = expect(second).rejects.toMatchObject({ code: "SYNC_REQUIRED" });
    for (const requestId of ["first", "second"]) {
      socket.message({
        v: 1,
        type: "error",
        requestId,
        payload: { code: "SYNC_REQUIRED", message: "sync needed" },
      });
    }
    await Promise.all([firstRejection, secondRejection]);
    const sent = socket.sent.map((raw) => JSON.parse(raw));
    expect(sent.map((request) => request.type)).toEqual(["prompt.submit", "prompt.submit", "state.resync"]);
    socket.message({ v: 1, type: "result", requestId: sent[2].requestId, payload: { resynchronized: true } });
    expect(socket.sent).toHaveLength(3);
  });
  it("authenticates with the public subprotocol and resolves a command result", async () => {
    const { connection, socket } = setup();
    expect(socket.protocols).toEqual([AUTH_SUBPROTOCOL, "connection-test-token-0123456789abcdef"]);
    const pending = connection.send(prompt());
    socket.message({ v: 1, type: "result", requestId: "request-1", payload: { accepted: true } });
    await expect(pending).resolves.toEqual({ accepted: true });
    expect(socket.sent).toHaveLength(1);
  });

  it("rejects an unconfirmed command on disconnect and never replays it after reconnect", async () => {
    vi.useFakeTimers();
    const { connection, sockets, socket } = setup();
    const pending = connection.send(prompt());
    socket.close();
    await expect(pending).rejects.toMatchObject({ code: "UNKNOWN" });
    expect(socket.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.sent).toEqual([]);
  });

  it("sends a resynchronization request when the event sequence has a gap", () => {
    const { socket } = setup(() => "resync");
    socket.message({
      v: 1,
      type: "event",
      seq: 2,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "run.started", runId: "run-1" },
    });
    expect(socket.sent.map((raw) => JSON.parse(raw).type)).toEqual(["state.resync"]);
  });

  it("allocates unique request ids from one monotonic generator", () => {
    const { connection } = setup();
    const first = connection.allocateRequestId();
    const second = connection.allocateRequestId();
    expect(first).not.toBe(second);
    expect(second).toMatch(/^web-1-[12]$/);
  });

  it("rejects duplicate request ids without overwriting the pending request", async () => {
    const { connection, socket } = setup();
    const first = connection.send(prompt("same"));
    await expect(connection.send(prompt("same"))).rejects.toThrow("请求 ID 重复");
    socket.message({ v: 1, type: "result", requestId: "same", payload: { accepted: true } });
    await expect(first).resolves.toEqual({ accepted: true });
  });

  it("settles a timed out command as unknown and resynchronizes without replaying it", async () => {
    vi.useFakeTimers();
    const { connection, socket } = setup();
    const pending = connection.send(prompt());
    const rejected = expect(pending).rejects.toMatchObject({ code: "UNKNOWN" });
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(socket.sent.map((raw) => JSON.parse(raw).type)).toEqual(["prompt.submit", "state.resync"]);
    connection.close();
  });

  it("closes the socket when a resynchronization request times out", async () => {
    vi.useFakeTimers();
    const { connection, socket } = setup();
    const pending = connection.resynchronize();
    const rejected = expect(pending).rejects.toMatchObject({ code: "UNKNOWN" });
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(socket.readyState).toBe(3);
    connection.close();
  });
});
