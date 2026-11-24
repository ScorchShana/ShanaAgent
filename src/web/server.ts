import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentRuntime, RuntimeWarning } from "../application.js";
import type { BusEvent } from "../core/events.js";
import type { SessionController } from "../core/session-controller.js";
import { BusyError, InvalidStateError, NotImplementedCommandError } from "../core/state.js";
import { WebConnection } from "./connection.js";
import {
  AUTH_SUBPROTOCOL,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeClientMessage,
  encodeServerMessage,
  type ClientRequest,
  type ErrorMessage,
  type HistoryMessage,
  type ProtocolErrorCode,
  type ServerMessage,
} from "./protocol.js";

const MAX_CONNECTION_BYTES = 4 * 1024 * 1024;
const CAPABILITIES = ["commands.v1", "snapshot.v1", "history.v1", "events.v1"] as const;

export interface WebServerOptions {
  port?: number;
  token?: string;
}

interface ClientBinding {
  socket: WebSocket;
  connection: WebConnection;
  syncPromise?: Promise<void>;
}

const SECURITY_HEADERS = [
  [
    "Content-Security-Policy",
    "default-src 'none'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  ],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "no-referrer"],
  ["Cross-Origin-Resource-Policy", "same-origin"],
] as const;

function securityHeaders(response: ServerResponse): void {
  for (const [name, value] of SECURITY_HEADERS) response.setHeader(name, value);
}

function equalToken(left: string, right: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(left).digest(),
    createHash("sha256").update(right).digest(),
  );
}

function sanitizeWarning(warning: RuntimeWarning, redact: (text: string) => string): RuntimeWarning {
  return JSON.parse(redact(JSON.stringify(warning))) as RuntimeWarning;
}

function sanitizeEvent(event: BusEvent, redact: (text: string) => string): BusEvent {
  if ((event.type === "run.finished" || event.type === "compaction.finished") && event.error !== undefined) {
    return { ...event, error: redact(event.error) };
  }
  return event;
}

export class WebServer {
  readonly token: string;
  readonly authSubprotocol = AUTH_SUBPROTOCOL;
  private readonly http: HttpServer;
  private readonly wss: WebSocketServer;
  private readonly bindings = new Set<ClientBinding>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly startupWarnings: readonly RuntimeWarning[];
  private active?: ClientBinding;
  private unsubscribe?: () => void;
  private port = 0;
  private revision = 0;
  private sessionGeneration = 0;
  private started = false;
  private closing = false;
  private closePromise?: Promise<void>;
  private historyRefresh?: Promise<void>;
  private historyRefreshPending = false;
  private resolveClosed!: () => void;
  private readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  constructor(
    private readonly runtime: AgentRuntime,
    private readonly options: WebServerOptions = {},
  ) {
    const port = options.port ?? 7373;
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Web port");
    this.port = port;
    this.token = options.token ?? randomBytes(32).toString("base64url");
    this.http = createServer((request, response) => this.handleHttp(request, response));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
    this.runtime.setWarningHandler((warning) => {
      if (this.closing) return;
      const message = sanitizeWarning(warning, this.redact);
      for (const binding of this.bindings)
        binding.connection.sendControl({ v: 1, type: "warning", payload: message });
    });
    this.startupWarnings = this.runtime.startupWarnings.map((warning) =>
      sanitizeWarning(warning, this.redact),
    );
    this.http.on("upgrade", (request, socket, head) => this.handleUpgrade(request, socket, head));
    this.wss.on("connection", (socket) => this.handleConnection(socket));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/#token=${this.token}`;
  }

  get urlForBrowser(): string {
    return `http://127.0.0.1:${this.port}/`;
  }

  get webUrl(): string {
    return `ws://127.0.0.1:${this.port}/ws`;
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closing) throw new Error("Web server is closed");
    this.unsubscribe = this.runtime.controller.eventBus.subscribe((event) => this.onEvent(event));
    try {
      await new Promise<void>((resolve, reject) => {
        this.http.once("error", reject);
        this.http.listen(this.port, "127.0.0.1", () => {
          this.http.off("error", reject);
          resolve();
        });
      });
      const address = this.http.address() as AddressInfo;
      this.port = address.port;
      this.started = true;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async waitUntilClose(): Promise<void> {
    await this.closed;
    await this.closePromise;
  }

  dispose(): Promise<void> {
    return this.close();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      for (const binding of this.bindings) binding.connection.close(1001, "Server shutting down");
      this.bindings.clear();
      this.active = undefined;
      if (this.http.listening) {
        await new Promise<void>((resolve) => this.http.close(() => resolve()));
      }
      await new Promise<void>((resolve) => this.wss.close(() => resolve()));
      await this.runtime.controller.exit();
      await Promise.allSettled([...this.tasks]);
      this.historyRefresh = undefined;
    })().finally(() => this.resolveClosed());
    return this.closePromise;
  }

  private get redact(): (text: string) => string {
    return (text) => this.runtime.redact(text).replaceAll(this.token, "[redacted]");
  }

  private handleHttp(request: IncomingMessage, response: ServerResponse): void {
    securityHeaders(response);
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"status":"ok"}');
      return;
    }
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }

  private handleUpgrade(request: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    const reject = (status: number, reason: string): void => {
      const headers = SECURITY_HEADERS.map(([name, value]) => `${name}: ${value}\r\n`).join("");
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n${headers}\r\n`);
    };
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${this.port}`);
    if (url.pathname !== "/ws" || url.search || request.headers.host !== `127.0.0.1:${this.port}`) {
      reject(403, "Forbidden");
      return;
    }
    if (request.headers.origin !== `http://127.0.0.1:${this.port}`) {
      reject(403, "Forbidden");
      return;
    }
    const protocols = (request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((value) => value.trim());
    if (
      protocols.length !== 2 ||
      protocols[0] !== AUTH_SUBPROTOCOL ||
      !equalToken(protocols[1] ?? "", this.token)
    ) {
      reject(401, "Unauthorized");
      return;
    }
    if (this.active && this.active.socket.readyState !== WebSocket.CLOSED) {
      reject(409, "Controller already connected");
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (websocket) => {
      const binding: ClientBinding = {
        socket: websocket,
        connection: new WebConnection(
          (message) => this.send(binding, message),
          (code, reason) => {
            if (websocket.readyState === WebSocket.OPEN) websocket.close(code, reason);
            websocket.terminate();
          },
          { revision: () => this.revision, sessionGeneration: () => this.sessionGeneration },
        ),
      };
      this.active = binding;
      this.bindings.add(binding);
      this.wss.emit("connection", websocket, request);
    });
  }

  private handleConnection(socket: WebSocket): void {
    const binding = [...this.bindings].find((item) => item.socket === socket);
    if (!binding) {
      socket.close(1011, "Missing connection state");
      return;
    }
    socket.on("message", (data, isBinary) => {
      void this.track(this.handleMessage(binding, data, isBinary));
    });
    socket.on("error", () => binding.connection.close(1011, "Connection failed"));
    socket.on("close", () => {
      binding.connection.close();
      this.bindings.delete(binding);
      if (this.active === binding) this.active = undefined;
    });
    this.track(this.synchronize(binding, true));
  }

  private send(binding: ClientBinding, message: ServerMessage): boolean {
    const raw = encodeServerMessage(message);
    if (this.closing || this.active !== binding || binding.socket.readyState !== WebSocket.OPEN) return false;
    if (binding.socket.bufferedAmount + Buffer.byteLength(raw) > MAX_CONNECTION_BYTES) return false;
    binding.socket.send(raw);
    return true;
  }

  private async synchronize(binding: ClientBinding, initial: boolean): Promise<void> {
    if (binding.syncPromise) return binding.syncPromise;
    const task = (async () => {
      if (!this.isActive(binding)) return;
      binding.connection.beginSync();
      if (initial) {
        binding.connection.sendControl({
          v: 1,
          type: "hello",
          payload: { protocolVersion: PROTOCOL_VERSION, capabilities: CAPABILITIES, role: "controller" },
        });
        for (const warning of this.startupWarnings) {
          binding.connection.sendControl({ v: 1, type: "warning", payload: warning });
        }
      }
      while (this.isActive(binding)) {
        const generation = this.sessionGeneration;
        this.sendSnapshot(binding);
        const history = await this.runtime.controller.readHistory();
        if (!this.isActive(binding) || generation !== this.sessionGeneration) continue;
        this.sendHistory(binding, "sync", history, 1, Number.MAX_SAFE_INTEGER);
        this.sendSnapshot(binding);
        binding.connection.finishSync(generation);
        return;
      }
    })();
    binding.syncPromise = task;
    try {
      await task;
    } finally {
      if (binding.syncPromise === task) binding.syncPromise = undefined;
    }
  }

  private sendSnapshot(binding: ClientBinding): void {
    binding.connection.sendControl({
      v: 1,
      type: "snapshot",
      revision: this.revision,
      sessionGeneration: this.sessionGeneration,
      throughSeq: binding.connection.getLastSeq(),
      payload: this.runtime.controller.getSnapshot(),
    });
  }

  private sendHistory(
    binding: ClientBinding,
    requestId: string,
    history: Awaited<ReturnType<SessionController["readHistory"]>>,
    fromRecordSeq: number,
    limit: number,
  ): boolean {
    const records = history?.records ?? [];
    const end = Math.min(records.length, fromRecordSeq - 1 + limit);
    const message: HistoryMessage = {
      v: 1,
      type: "history",
      requestId,
      sessionGeneration: this.sessionGeneration,
      payload: {
        meta: history?.meta ?? null,
        records: records.slice(fromRecordSeq - 1, end),
        warnings: history?.warnings ?? [],
        fromRecordSeq,
        hasMore: end < records.length,
      },
    };
    binding.connection.sendControl(message);
    return message.payload.hasMore;
  }

  private async loadHistory(
    binding: ClientBinding,
    requestId: string,
    fromRecordSeq: number,
    limit: number,
  ): Promise<boolean | null> {
    const generation = this.sessionGeneration;
    const history = await this.runtime.controller.readHistory();
    if (!this.isActive(binding) || generation !== this.sessionGeneration) return null;
    return this.sendHistory(binding, requestId, history, fromRecordSeq, limit);
  }

  private async handleMessage(binding: ClientBinding, data: unknown, isBinary: boolean): Promise<void> {
    let request: ClientRequest;
    try {
      const frame = Array.isArray(data)
        ? Buffer.concat(data)
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Buffer.from(data as Buffer);
      request = decodeClientMessage(isBinary ? frame : frame.toString("utf8"));
    } catch (error) {
      this.sendError(binding, undefined, this.errorCode(error), this.errorMessage(error));
      return;
    }
    try {
      if (!this.isActive(binding)) return;
      if (request.type === "service.exit") {
        this.sendResult(binding, request.requestId, null);
        // 先让当前消息任务退出，避免 close() 等待自身形成死锁。
        setTimeout(() => {
          void this.close().catch(() => {});
        }, 0);
        return;
      }
      if (request.type === "history.load") {
        const fromRecordSeq = request.payload?.fromRecordSeq ?? 1;
        const limit = request.payload?.limit ?? 200;
        const current = await this.loadHistory(binding, request.requestId, fromRecordSeq, limit);
        this.sendResult(binding, request.requestId, {
          current: current !== null,
          fromRecordSeq,
          hasMore: current === true,
        });
        return;
      }
      if (request.type === "state.resync") {
        await this.synchronize(binding, false);
        this.sendResult(binding, request.requestId, { resynchronized: true });
        return;
      }
      const value = await this.execute(request);
      if (!this.isActive(binding)) return;
      this.sendResult(binding, request.requestId, value);
      if (request.type === "session.new" || request.type === "session.resume") {
        this.sessionGeneration++;
        this.revision++;
        this.track(this.synchronize(binding, false));
      } else if (request.type !== "session.list") {
        this.revision++;
        this.sendSnapshot(binding);
      }
    } catch (error) {
      if (this.isActive(binding))
        this.sendError(binding, request.requestId, this.errorCode(error), this.errorMessage(error));
    }
  }

  private async execute(
    request: Exclude<ClientRequest, { type: "history.load" | "state.resync" | "service.exit" }>,
  ): Promise<unknown> {
    const controller = this.runtime.controller;
    switch (request.type) {
      case "prompt.submit":
        return controller.submitPrompt(request.payload.text);
      case "run.cancel":
        return controller.cancel() ?? null;
      case "approval.resolve":
        controller.resolveApproval(request.payload.approvalId, request.payload.decision);
        return null;
      case "session.new":
        return controller.newSession();
      case "session.resume":
        return controller.resumeSession(request.payload);
      case "session.list":
        return controller.listSessions();
      case "model.switch":
        return controller.switchModel(request.payload.providerId, request.payload.modelId);
      case "mode.set":
        return controller.setApprovalMode(request.payload.mode);
      case "effort.set":
        return controller.setReasoningEffort(request.payload.effort);
      case "compact":
        return controller.compact(request.payload?.focus);
      case "unknown.acknowledge":
        this.runtime.acknowledgeUnknownSideEffects();
        return null;
    }
  }

  private onEvent(event: BusEvent): void {
    if (this.closing) return;
    this.revision++;
    const safeEvent = sanitizeEvent(event, this.redact);
    for (const binding of this.bindings) binding.connection.publishEvent(safeEvent);
    if (event.type === "run.finished") {
      this.revision++;
      for (const binding of this.bindings) this.sendSnapshot(binding);
      this.historyRefreshPending = true;
      this.track(this.refreshHistories());
    }
  }

  private refreshHistories(): Promise<void> {
    if (this.historyRefresh) return this.historyRefresh;
    const task = (async () => {
      do {
        this.historyRefreshPending = false;
        const generation = this.sessionGeneration;
        const history = await this.runtime.controller.readHistory();
        if (this.closing || generation !== this.sessionGeneration) return;
        for (const binding of this.bindings) {
          if (this.isActive(binding))
            this.sendHistory(
              binding,
              `history:${history?.records.at(-1)?.recordSeq ?? 0}`,
              history,
              1,
              Number.MAX_SAFE_INTEGER,
            );
        }
      } while (this.historyRefreshPending && !this.closing);
    })()
      .catch((error: unknown) => {
        if (this.closing) return;
        for (const binding of this.bindings)
          this.sendError(binding, undefined, this.errorCode(error), this.errorMessage(error));
      })
      .finally(() => {
        this.historyRefresh = undefined;
        this.historyRefreshPending = false;
      });
    this.historyRefresh = task;
    return task;
  }

  private sendResult(binding: ClientBinding, requestId: string, payload: unknown): void {
    binding.connection.sendControl({ v: 1, type: "result", requestId, payload });
  }

  private sendError(
    binding: ClientBinding,
    requestId: string | undefined,
    code: ProtocolErrorCode,
    message: string,
  ): void {
    const error: ErrorMessage = {
      v: 1,
      type: "error",
      ...(requestId ? { requestId } : {}),
      payload: { code, message },
    };
    binding.connection.sendControl(error);
  }

  private errorCode(error: unknown): ProtocolErrorCode {
    if (error instanceof ProtocolError) return error.code;
    if (error instanceof BusyError) return "BUSY";
    if (error instanceof InvalidStateError) return "INVALID_STATE";
    if (error instanceof NotImplementedCommandError) return "NOT_IMPLEMENTED";
    if (error && typeof error === "object" && "code" in error && error.code === "not_found")
      return "NOT_FOUND";
    return "INTERNAL_ERROR";
  }

  private errorMessage(error: unknown): string {
    if (error instanceof ProtocolError) return error.message;
    return this.redact(error instanceof Error ? error.message : String(error));
  }

  private isActive(binding: ClientBinding): boolean {
    return !this.closing && this.active === binding && binding.socket.readyState === WebSocket.OPEN;
  }

  private track(task: Promise<void>): Promise<void> {
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
    return task;
  }
}
