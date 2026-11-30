import { encodeServerMessage, type EventMessage, type ServerMessage } from "./protocol.js";

interface ConnectionOptions {
  revision(): number;
  sessionGeneration(): number;
  maxMessages?: number;
  maxBytes?: number;
}

interface QueuedMessage {
  message: ServerMessage;
  bytes: number;
  sessionGeneration?: number;
  streamingKey?: string;
}

export type WebConnectionState = "syncing" | "ready" | "failed" | "closed";

export class WebConnection {
  private currentState: WebConnectionState = "syncing";
  private readonly queue: QueuedMessage[] = [];
  private queuedBytes = 0;
  private seq = 0;
  private readonly maxMessages: number;
  private readonly maxBytes: number;

  constructor(
    private readonly send: (message: ServerMessage) => boolean,
    private readonly closeTransport: (code: number, reason: string) => void,
    private readonly options: ConnectionOptions,
  ) {
    this.maxMessages = options.maxMessages ?? 256;
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  }

  getState(): WebConnectionState {
    return this.currentState;
  }

  get state(): WebConnectionState {
    return this.currentState;
  }

  getQueuedCount(): number {
    return this.queue.length;
  }

  getLastSeq(): number {
    return this.seq;
  }

  sendControl(message: ServerMessage): boolean {
    if (this.currentState === "closed") return false;
    const bytes = Buffer.byteLength(encodeServerMessage(message));
    if (bytes > this.maxBytes) {
      this.close(1008, "Message too large");
      return false;
    }
    try {
      if (this.send(message)) return true;
      this.close(1008, "Slow connection");
    } catch {
      this.close(1011, "Connection failed");
    }
    return false;
  }

  publishEvent(event: EventMessage["payload"]): void {
    if (this.currentState === "closed" || this.currentState === "failed") return;
    const message: EventMessage = {
      v: 1,
      type: "event",
      seq: ++this.seq,
      revision: this.options.revision(),
      sessionGeneration: this.options.sessionGeneration(),
      payload: event,
    };
    const streamingKey =
      event.type === "tool.output.delta"
        ? `${event.runId}:${event.toolCallId}`
        : event.type === "llm.text.delta" || event.type === "llm.thinking.delta"
          ? `${event.runId}:${event.turn}:${event.attempt}:${event.type}`
          : undefined;
    if (streamingKey) {
      const previous = this.queue.findIndex((item) => item.streamingKey === streamingKey);
      if (previous !== -1) {
        this.queuedBytes -= this.queue[previous]!.bytes;
        this.queue.splice(previous, 1);
      }
    }
    const item: QueuedMessage = {
      message,
      bytes: Buffer.byteLength(encodeServerMessage(message)),
      ...(streamingKey ? { streamingKey } : {}),
      sessionGeneration: message.sessionGeneration,
    };
    this.queue.push(item);
    this.queuedBytes += item.bytes;
    this.enforceLimit();
    if (this.currentState === "ready" && item.bytes <= this.maxBytes) this.flush();
  }

  beginSync(): void {
    if (this.currentState !== "closed") this.currentState = "syncing";
  }

  failSync(): void {
    if (this.currentState !== "syncing") return;
    this.currentState = "failed";
    this.queue.length = 0;
    this.queuedBytes = 0;
  }

  finishSync(sessionGeneration: number, throughSeq = 0): void {
    if (this.currentState !== "syncing") return;
    this.currentState = "ready";
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const item = this.queue[index]!;
      if (
        item.sessionGeneration !== sessionGeneration ||
        (item.message.type === "event" && item.message.seq <= throughSeq)
      ) {
        this.queuedBytes -= item.bytes;
        this.queue.splice(index, 1);
      }
    }
    this.flush();
  }

  close(code = 1000, reason = "Closed"): void {
    if (this.currentState === "closed") return;
    this.currentState = "closed";
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.closeTransport(code, reason);
  }

  private flush(): void {
    while (this.currentState === "ready" && this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.queuedBytes -= item.bytes;
      if (item.sessionGeneration !== this.options.sessionGeneration()) continue;
      try {
        if (!this.send(item.message)) {
          this.close(1008, "Slow connection");
          return;
        }
      } catch {
        this.close(1011, "Connection failed");
        return;
      }
    }
  }

  private enforceLimit(): void {
    if (this.queue.some((item) => item.bytes > this.maxBytes)) {
      this.close(1008, "Slow connection");
      return;
    }
    while (
      this.currentState !== "closed" &&
      (this.queue.length > this.maxMessages || this.queuedBytes > this.maxBytes) &&
      this.queue.length > 0
    ) {
      const index = this.queue.findIndex((item) => item.message.type === "event" && item.streamingKey);
      if (index === -1) {
        this.close(1008, "Slow connection");
        return;
      }
      const removed = this.queue.splice(index, 1)[0]!;
      this.queuedBytes -= removed.bytes;
    }
    if (
      this.queue.length > this.maxMessages ||
      this.queuedBytes > this.maxBytes ||
      this.queue.some((item) => item.bytes > this.maxBytes)
    ) {
      this.close(1008, "Slow connection");
    }
  }
}
