import {
  AUTH_SUBPROTOCOL,
  MAX_PROMPT_BYTES,
  type ClientRequest,
  type ServerMessage,
  parseServerMessage,
} from "./protocol.js";

interface ConnectionHandlers {
  onConnected(connected: boolean): void;
  onMessage(message: ServerMessage): "resync" | null;
  onError(message: string): void;
}

type SocketFactory = (url: string, protocols: string[]) => WebSocket;

export class WebRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class WebRequestUnknownError extends Error {
  readonly code = "UNKNOWN";

  constructor(message = "命令结果未确认") {
    super(message);
  }
}

const REQUEST_TIMEOUT_MS = 10_000;
const RESYNC_TIMEOUT_MS = 30_000;

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class BrowserConnection {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private stopped = false;
  private connectionEpoch = 0;
  private requestCounter = 0;
  private syncRequest?: Promise<unknown>;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly handlers: ConnectionHandlers,
    private readonly createSocket: SocketFactory = (url, protocols) => new WebSocket(url, protocols),
  ) {}

  connect(): void {
    if (this.stopped || this.socket) return;
    this.connectionEpoch++;
    this.requestCounter = 0;
    const socket = this.createSocket(this.url, [AUTH_SUBPROTOCOL, this.token]);
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.attempts = 0;
      this.handlers.onConnected(true);
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || typeof event.data !== "string") return;
      let message: ServerMessage;
      try {
        message = parseServerMessage(event.data);
      } catch (error) {
        this.handlers.onError(error instanceof Error ? error.message : "服务端消息无效");
        return;
      }
      if (message.type === "result") {
        this.resolvePending(message.requestId, message.payload);
        return;
      }
      if (message.type === "error") {
        const error = new WebRequestError(message.payload.code, message.payload.message);
        if (message.requestId) {
          this.rejectPending(message.requestId, error);
        } else {
          this.handlers.onError(message.payload.message);
        }
        if (error.code !== "SYNC_REQUIRED") return;
      }
      try {
        if (this.handlers.onMessage(message) === "resync") {
          void this.resynchronize().catch((error: unknown) => this.handlers.onError(this.errorText(error)));
        }
      } catch (error) {
        this.handlers.onError(this.errorText(error));
      }
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) this.handlers.onError("无法连接本机 ShanaAgent 服务");
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.handlers.onConnected(false);
      this.rejectAllPending(new WebRequestUnknownError("连接已断开，命令结果未确认"));
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  allocateRequestId(): string {
    return `web-${this.connectionEpoch}-${(++this.requestCounter).toString(36)}`;
  }

  resynchronize(): Promise<unknown> {
    this.syncRequest ??= this.send({
      v: 1,
      type: "state.resync",
      requestId: this.allocateRequestId(),
    }).finally(() => {
      this.syncRequest = undefined;
    });
    return this.syncRequest;
  }

  send(request: ClientRequest): Promise<unknown> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("服务尚未连接"));
    }
    if (
      request.type === "prompt.submit" &&
      new TextEncoder().encode(request.payload.text).byteLength > MAX_PROMPT_BYTES
    ) {
      return Promise.reject(new Error("消息超过 256 KiB 上限"));
    }
    const raw = JSON.stringify(request);
    if (new TextEncoder().encode(raw).byteLength > 1024 * 1024) {
      return Promise.reject(new Error("消息超过协议上限"));
    }
    if (this.pending.has(request.requestId)) {
      return Promise.reject(new Error("请求 ID 重复"));
    }
    return new Promise<unknown>((resolve, reject) => {
      const timeout = request.type === "state.resync" ? RESYNC_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
      const timer = setTimeout(() => {
        this.rejectPending(request.requestId, new WebRequestUnknownError("命令结果未确认"));
        if (request.type === "state.resync") {
          this.socket?.close();
        } else if (request.type !== "service.exit" && this.socket?.readyState === WebSocket.OPEN) {
          void this.resynchronize().catch((error: unknown) => this.handlers.onError(this.errorText(error)));
        }
      }, timeout);
      this.pending.set(request.requestId, { resolve, reject, timer });
      try {
        this.socket?.send(raw);
      } catch (error) {
        this.rejectPending(request.requestId, error instanceof Error ? error : new Error("发送失败"));
      }
    });
  }

  close(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = null;
    this.rejectAllPending(new WebRequestUnknownError("连接已关闭，命令结果未确认"));
  }

  private scheduleReconnect(): void {
    const delay = Math.min(500 * 2 ** this.attempts++, 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private resolvePending(requestId: string, value: unknown): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    pending.resolve(value);
  }

  private rejectPending(requestId: string, error: Error): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    pending.reject(error);
  }

  private rejectAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : "操作失败";
  }
}
