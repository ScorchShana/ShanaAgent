import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentRuntime, RuntimeWarning } from "../application.js";
import type { BusEvent } from "../core/events.js";
import { BusyError, InvalidStateError, NotImplementedCommandError } from "../core/state.js";
import { DEFAULT_EDIT_MAX_FILE_BYTES } from "../llm/settings-store.js";
import { buildDiff } from "../presentation/diff.js";
import { loadApprovalPreview } from "../tools/approval-preview.js";
import { WebConnection } from "./connection.js";
import { encodeChunk, historyPage, historyRecord, PAGE_BYTES } from "./history.js";
import {
  AUTH_SUBPROTOCOL,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeClientMessage,
  encodeServerMessage,
  type ClientRequest,
  type ErrorMessage,
  type EventMessage,
  type LiveTool,
  type SnapshotMessage,
  type ProtocolErrorCode,
  type ServerMessage,
} from "./protocol.js";

const MAX_CONNECTION_BYTES = 4 * 1024 * 1024;
const CAPABILITIES = ["commands.v1", "snapshot.v1", "history.v1", "events.v1"] as const;

export interface WebServerOptions {
  port?: number;
  token?: string;
  clientAssetsDirectory?: string;
  workspacePath: string;
  editMaxFileBytes?: number;
}

interface ClientBinding {
  socket: WebSocket;
  connection: WebConnection;
  syncPromise?: Promise<boolean>;
  syncGeneration?: number;
  preview?: {
    approvalId: string;
    generation: number;
    bytes?: Buffer;
    nextOffset: number | null;
  };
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
  if (event.type === "permission.requested" && event.summary) {
    const { parameters: _parameters, ...summary } = event.summary;
    return { ...event, summary };
  }
  return event;
}

function boundedSnapshot(snapshot: SnapshotMessage["payload"]): SnapshotMessage["payload"] {
  if (snapshot.pendingApproval?.summary) {
    const { parameters: _parameters, ...summary } = snapshot.pendingApproval.summary;
    snapshot = { ...snapshot, pendingApproval: { ...snapshot.pendingApproval, summary } };
  }
  if (Buffer.byteLength(JSON.stringify(snapshot)) <= PAGE_BYTES) return snapshot;
  const compact = { ...snapshot, accumulatedText: "", accumulatedThinking: "" };
  if (Buffer.byteLength(JSON.stringify(compact)) <= PAGE_BYTES) return compact;
  if (snapshot.status.kind === "idle" && snapshot.lastRun?.persisted)
    return { ...compact, streamingAttempts: [] };
  return {
    ...compact,
    streamingTailOnly: true,
    streamingAttempts: compact.streamingAttempts.slice(-6).map((attempt) => ({
      ...attempt,
      text: attempt.text.slice(-4096),
      thinking: attempt.thinking.slice(-4096),
    })),
  };
}

export class WebServer {
  readonly token: string;
  readonly authSubprotocol = AUTH_SUBPROTOCOL;
  private readonly http: HttpServer;
  private readonly wss: WebSocketServer;
  private readonly bindings = new Set<ClientBinding>();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly startupWarnings: readonly RuntimeWarning[];
  private readonly clientAssetsDirectory: string;
  private active?: ClientBinding;
  private unsubscribe?: () => void;
  private port = 0;
  private revision = 0;
  private sessionGeneration = 0;
  private started = false;
  private closing = false;
  private closePromise?: Promise<void>;
  private readonly toolOccurrences = new Map<string, number>();
  private readonly liveTools = new Map<string, LiveTool>();
  private resolveClosed!: () => void;
  private readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  constructor(
    private readonly runtime: AgentRuntime,
    private readonly options: WebServerOptions,
  ) {
    const port = options.port ?? 7373;
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Web port");
    this.port = port;
    this.token = options.token ?? randomBytes(32).toString("base64url");
    this.clientAssetsDirectory =
      options.clientAssetsDirectory ?? fileURLToPath(new URL("../../dist/web/", import.meta.url));
    this.http = createServer((request, response) => this.handleHttp(request, response));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_FRAME_BYTES,
      handleProtocols: (protocols) => (protocols.has(AUTH_SUBPROTOCOL) ? AUTH_SUBPROTOCOL : false),
    });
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
    if (request.method === "GET" && this.serveClient(request.url ?? "", response)) return;
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }

  private serveClient(url: string, response: ServerResponse): boolean {
    const parsed = new URL(url, "http://127.0.0.1");
    if (parsed.search) return false;
    const index = parsed.pathname === "/" || parsed.pathname === "/index.html";
    const asset = /^\/assets\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
    if (!index && !asset) return false;
    const name = index ? "index.html" : parsed.pathname.slice(1);
    let body: Buffer;
    try {
      body = readFileSync(join(this.clientAssetsDirectory, name));
    } catch {
      return false;
    }
    const contentType = name.endsWith(".html")
      ? "text/html; charset=utf-8"
      : name.endsWith(".css")
        ? "text/css; charset=utf-8"
        : name.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : "application/octet-stream";
    response.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": body.byteLength,
      "Cache-Control": index ? "no-cache" : "public, max-age=31536000, immutable",
    });
    response.end(body);
    return true;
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
      this.track(this.handleMessage(binding, data, isBinary));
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

  private async synchronize(binding: ClientBinding, initial: boolean): Promise<boolean> {
    if (!this.isActive(binding)) return false;
    if (binding.syncPromise) {
      if (binding.syncGeneration !== this.sessionGeneration) this.beginSync(binding);
      return binding.syncPromise;
    }
    const task = (async () => {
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
      let retryGeneration: number | undefined;
      while (this.isActive(binding)) {
        const generation = this.sessionGeneration;
        if (binding.syncGeneration !== generation) this.beginSync(binding);
        let history;
        try {
          history = await this.runtime.controller.readHistory();
        } catch (error) {
          if (!this.isActive(binding) || generation !== this.sessionGeneration) continue;
          if (retryGeneration !== generation) {
            retryGeneration = generation;
            await delay(500);
            continue;
          }
          binding.connection.failSync();
          binding.connection.sendControl({
            v: 1,
            type: "sync.status",
            sessionGeneration: generation,
            payload: {
              status: "failed",
              message: this.redact(error instanceof Error ? error.message : String(error)).slice(0, 1024),
            },
          });
          return false;
        }
        if (!this.isActive(binding) || generation !== this.sessionGeneration) continue;
        const throughSeq = binding.connection.getLastSeq();
        const snapshot = this.runtime.controller.getSnapshot();
        this.sendSnapshot(binding, snapshot);
        binding.connection.sendControl({
          v: 1,
          type: "live.tools",
          sessionGeneration: generation,
          payload: { tools: [...this.liveTools.values()] },
        });
        binding.connection.sendControl(
          historyPage(history, generation, "sync", {
            activeRunId: snapshot.status.kind === "running" ? snapshot.status.runId : undefined,
          }),
        );
        binding.connection.finishSync(generation, throughSeq);
        return binding.connection.state === "ready";
      }
      return false;
    })();
    binding.syncPromise = task;
    try {
      return await task;
    } finally {
      binding.syncPromise = undefined;
      binding.syncGeneration = undefined;
    }
  }

  private beginSync(binding: ClientBinding): void {
    binding.connection.beginSync();
    binding.syncGeneration = this.sessionGeneration;
    this.sendSnapshot(binding);
    binding.connection.sendControl({
      v: 1,
      type: "sync.status",
      sessionGeneration: this.sessionGeneration,
      payload: { status: "syncing" },
    });
  }

  private sendSnapshot(binding: ClientBinding, snapshot = this.runtime.controller.getSnapshot()): void {
    binding.connection.sendControl({
      v: 1,
      type: "snapshot",
      revision: this.revision,
      sessionGeneration: this.sessionGeneration,
      throughSeq: binding.connection.getLastSeq(),
      workspacePath: this.options.workspacePath,
      payload: boundedSnapshot(snapshot),
    });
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
    const switchesSession = request.type === "session.new" || request.type === "session.resume";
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
      if (request.type === "state.resync") {
        const resynchronized = await this.synchronize(binding, false);
        this.sendResult(binding, request.requestId, { resynchronized });
        return;
      }
      if (
        request.type !== "session.list" &&
        (binding.connection.state !== "ready" || request.sessionGeneration !== this.sessionGeneration)
      ) {
        throw new ProtocolError("SYNC_REQUIRED", "Session synchronization required");
      }
      if (request.type === "history.load") {
        const generation = this.sessionGeneration;
        const history = await this.runtime.controller.readHistory();
        if (!this.isActive(binding)) return;
        const fromRecordSeq = request.payload?.fromRecordSeq ?? 1;
        const range = request.payload?.beforeRecordSeq
          ? { beforeRecordSeq: request.payload.beforeRecordSeq, limit: request.payload.limit }
          : { fromRecordSeq, limit: request.payload?.limit };
        const page =
          generation === this.sessionGeneration && binding.connection.state === "ready"
            ? historyPage(history, generation, request.requestId, range)
            : null;
        if (page) binding.connection.sendControl(page);
        this.sendResult(binding, request.requestId, {
          current: page !== null,
          fromRecordSeq,
          hasMore: page?.payload.hasMore ?? false,
          nextFromRecordSeq: page?.payload.nextFromRecordSeq,
        });
        return;
      }
      if (request.type === "history.record") {
        const history = await this.runtime.controller.readHistory();
        if (!this.isActive(binding)) return;
        if (request.sessionGeneration !== this.sessionGeneration || binding.connection.state !== "ready")
          throw new ProtocolError("SYNC_REQUIRED", "Session synchronization required");
        const chunk = historyRecord(history, request.payload);
        if (!chunk) throw new ProtocolError("NOT_FOUND", "History record content not found");
        this.sendResult(binding, request.requestId, chunk);
        return;
      }
      if (request.type === "approval.preview") {
        await this.sendApprovalPreview(binding, request);
        return;
      }
      const value = await this.execute(binding, request);
      if (switchesSession) {
        this.sessionGeneration++;
        this.revision++;
        this.liveTools.clear();
        this.toolOccurrences.clear();
        if (this.active) {
          this.active.preview = undefined;
          this.track(this.synchronize(this.active, false));
        }
      }
      if (!this.isActive(binding)) return;
      this.sendResult(binding, request.requestId, value);
      if (!switchesSession && request.type !== "session.list" && binding.connection.state === "ready") {
        this.revision++;
        this.sendSnapshot(binding);
      }
    } catch (error) {
      if (switchesSession && !(error instanceof ProtocolError) && this.active?.connection.state === "ready") {
        this.revision++;
        this.sendSnapshot(this.active);
      }
      if (this.isActive(binding))
        this.sendError(binding, request.requestId, this.errorCode(error), this.errorMessage(error));
    }
  }

  private async sendApprovalPreview(
    binding: ClientBinding,
    request: Extract<ClientRequest, { type: "approval.preview" }>,
  ): Promise<void> {
    const { approvalId, offset = 0 } = request.payload;
    const approval = this.runtime.controller.getSnapshot().pendingApproval;
    if (approval?.id !== approvalId || !["write", "edit"].includes(approval.toolName))
      throw new InvalidStateError("No matching write or edit approval");
    let preview = binding.preview;
    if (offset === 0) {
      if (preview?.approvalId === approvalId && !preview.bytes && preview.nextOffset === 0)
        throw new BusyError("Diff preview is loading");
      preview = { approvalId, generation: this.sessionGeneration, nextOffset: 0 };
      binding.preview = preview;
      try {
        const output = await loadApprovalPreview(approval, {
          editMaxFileBytes: this.options.editMaxFileBytes ?? DEFAULT_EDIT_MAX_FILE_BYTES,
        });
        if (
          !this.isActive(binding) ||
          binding.preview !== preview ||
          this.runtime.controller.getSnapshot().pendingApproval?.id !== approvalId
        )
          throw new InvalidStateError("Approval changed");
        if (output.status !== "ready") {
          throw new InvalidStateError(
            output.status === "unavailable" ? (output.reason ?? "无法生成 Diff") : "无法生成 Diff",
          );
        }
        preview.bytes = Buffer.from(JSON.stringify(buildDiff(output.before, output.after)));
      } catch (error) {
        if (binding.preview === preview) binding.preview = undefined;
        throw error;
      }
    }
    if (
      !preview?.bytes ||
      preview.approvalId !== approvalId ||
      preview.generation !== this.sessionGeneration ||
      preview.nextOffset !== offset
    )
      throw new InvalidStateError("Invalid Diff preview offset");
    const chunk = encodeChunk(preview.bytes, offset)!;
    if (this.sendResult(binding, request.requestId, chunk)) {
      preview.nextOffset = chunk.nextOffset;
      if (chunk.nextOffset === null) preview.bytes = undefined;
    }
  }

  private async execute(
    binding: ClientBinding,
    request: Exclude<
      ClientRequest,
      { type: "history.load" | "history.record" | "approval.preview" | "state.resync" | "service.exit" }
    >,
  ): Promise<unknown> {
    const controller = this.runtime.controller;
    switch (request.type) {
      case "prompt.submit":
        return controller.submitPrompt(request.payload.text);
      case "run.cancel":
        return controller.cancel() ?? null;
      case "approval.resolve": {
        const approval = controller.getSnapshot().pendingApproval;
        if (
          approval?.id === request.payload.approvalId &&
          (request.payload.decision === "once" || request.payload.decision === "session")
        ) {
          if (request.payload.decision === "session" && approval.onceOnly)
            throw new InvalidStateError("Approval can only be granted once");
          const preview = binding.preview;
          if (
            ["write", "edit"].includes(approval.toolName) &&
            (preview?.approvalId !== approval.id ||
              preview.generation !== this.sessionGeneration ||
              preview.nextOffset !== null)
          )
            throw new InvalidStateError("请先成功加载当前审批的 Diff");
        }
        controller.resolveApproval(request.payload.approvalId, request.payload.decision);
        return null;
      }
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
    const safeEvent = this.trackLiveTool(sanitizeEvent(event, this.redact));
    if (event.type === "permission.resolved" || event.type === "permission.requested") {
      for (const binding of this.bindings) binding.preview = undefined;
    }
    for (const binding of this.bindings) binding.connection.publishEvent(safeEvent);
    if (
      event.type === "run.finished" ||
      event.type === "permission.requested" ||
      event.type === "permission.resolved"
    ) {
      this.revision++;
      for (const binding of this.bindings) {
        if (binding.connection.state === "ready") this.sendSnapshot(binding);
      }
    }
  }

  private trackLiveTool(event: BusEvent): EventMessage["payload"] {
    if (event.type === "run.started") {
      this.liveTools.clear();
      this.toolOccurrences.clear();
    } else if (
      event.type === "run.finished" ||
      (event.type === "run.state_changed" && event.phase === "cancelling")
    ) {
      this.liveTools.clear();
      this.toolOccurrences.clear();
    } else if (event.type === "tool.started") {
      const identity = JSON.stringify([event.runId, event.toolCallId]);
      const occurrence = (this.toolOccurrences.get(identity) ?? 0) + 1;
      this.toolOccurrences.set(identity, occurrence);
      const turn = this.runtime.controller
        .getSnapshot()
        .streamingAttempts.findLast((attempt) => attempt.status === "completed")?.turn;
      const key = JSON.stringify([event.runId, event.toolCallId, occurrence]);
      this.liveTools.set(key, {
        runId: event.runId,
        toolCallId: event.toolCallId,
        assistantRecordSeq: event.assistantRecordSeq,
        toolName: event.toolName,
        occurrence,
        turn,
      });
      return { ...event, occurrence, turn };
    } else if (
      (event.type === "tool.output.delta" || event.type === "tool.completed") &&
      event.runId &&
      event.toolCallId
    ) {
      const liveTool = [...this.liveTools.values()].findLast(
        (tool) => tool.runId === event.runId && tool.toolCallId === event.toolCallId,
      );
      if (liveTool) {
        const key = JSON.stringify([liveTool.runId, liveTool.toolCallId, liveTool.occurrence]);
        if (event.type === "tool.output.delta")
          this.liveTools.set(key, { ...liveTool, liveOutput: event.delta });
        else this.liveTools.delete(key);
        return { ...event, occurrence: liveTool.occurrence };
      }
    }
    return event;
  }

  private sendResult(binding: ClientBinding, requestId: string, payload: unknown): boolean {
    return binding.connection.sendControl({ v: 1, type: "result", requestId, payload });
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

  private track(task: Promise<unknown>): void {
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
  }
}
