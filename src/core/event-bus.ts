import type {
  BusEvent,
  FormalEvent,
  LlmTextDeltaEvent,
  LlmThinkingDeltaEvent,
  StreamingEvent,
  ToolOutputDeltaEvent,
} from "./events.js";

export type EventListener = (event: BusEvent) => void;

type BufferedDelta =
  | (Omit<LlmTextDeltaEvent | LlmThinkingDeltaEvent, "delta"> & { delta: string })
  | (Omit<ToolOutputDeltaEvent, "delta"> & { delta: string });

function deltaKey(event: StreamingEvent): string {
  if (event.type === "tool.output.delta") return `${event.runId}:tool:${event.toolCallId}`;
  return `${event.runId}:${event.turn}:${event.attempt}:${event.type}`;
}

export class EventBus {
  private readonly listeners = new Set<EventListener>();
  private readonly deltaBuffer = new Map<string, BufferedDelta>();
  private readonly onListenerError?: (error: unknown) => void;

  constructor(options: { onListenerError?: (error: unknown) => void } = {}) {
    this.onListenerError = options.onListenerError;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: FormalEvent): void {
    this.flushDeltas();
    this.broadcast(event);
  }

  // 全量尾快照自带替换语义，不能进按 runId:type 拼接的 deltaBuffer。
  publishStreaming(event: StreamingEvent): void {
    this.flushDeltas();
    this.broadcast(event);
  }

  offerDelta(event: StreamingEvent): void {
    const key = deltaKey(event);
    const buffered = this.deltaBuffer.get(key);
    if (buffered) {
      buffered.delta += event.delta;
    } else {
      const base = { type: event.type, runId: event.runId, delta: event.delta };
      this.deltaBuffer.set(
        key,
        event.type === "tool.output.delta"
          ? { ...base, type: event.type, toolCallId: event.toolCallId }
          : { ...base, type: event.type, turn: event.turn, attempt: event.attempt },
      );
    }
  }

  flushDeltas(): void {
    if (this.deltaBuffer.size === 0) return;
    const pending = [...this.deltaBuffer.values()];
    this.deltaBuffer.clear();
    for (const buffered of pending) {
      if (buffered.type === "tool.output.delta") {
        this.broadcast({
          type: buffered.type,
          runId: buffered.runId,
          toolCallId: buffered.toolCallId,
          delta: buffered.delta,
        });
      } else {
        this.broadcast({
          type: buffered.type,
          runId: buffered.runId,
          turn: buffered.turn,
          attempt: buffered.attempt,
          delta: buffered.delta,
        });
      }
    }
  }

  get pendingDeltaCount(): number {
    return this.deltaBuffer.size;
  }

  private broadcast(event: BusEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.onListenerError?.(error);
      }
    }
  }
}
