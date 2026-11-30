import { describe, expect, it, vi } from "vitest";
import type { BusEvent } from "../../src/core/events.js";
import { WebConnection } from "../../src/web/connection.js";
import type { EventMessage, ServerMessage } from "../../src/web/protocol.js";

function harness(options: { maxMessages?: number; maxBytes?: number } = {}) {
  const sent: ServerMessage[] = [];
  const close = vi.fn();
  const connection = new WebConnection(
    (message) => {
      sent.push(message);
      return true;
    },
    close,
    { revision: () => 7, sessionGeneration: () => 2, ...options },
  );
  return { connection, sent, close };
}

describe("WebConnection", () => {
  it("buffers synchronization events and releases them in sequence", () => {
    const { connection, sent } = harness();
    connection.publishEvent({ type: "run.started", runId: "r" });
    connection.publishEvent({ type: "llm.text.delta", runId: "r", turn: 1, attempt: 1, delta: "a" });
    expect(sent).toEqual([]);
    connection.finishSync(2);
    expect(sent.map((message) => message.type === "event" && message.seq)).toEqual([1, 2]);
    expect(connection.state).toBe("ready");
  });

  it("drops streaming events under pressure while preserving sequence gaps", () => {
    const { connection, sent } = harness({ maxMessages: 2 });
    connection.publishEvent({ type: "run.started", runId: "r" });
    connection.publishEvent({ type: "llm.text.delta", runId: "r", turn: 1, attempt: 1, delta: "a" });
    connection.publishEvent({ type: "llm.thinking.delta", runId: "r", turn: 1, attempt: 1, delta: "b" });
    connection.finishSync(2);
    const events = sent.filter((message): message is EventMessage => message.type === "event");
    expect(events).toHaveLength(2);
    expect(events.at(-1)?.seq).toBe(3);
    expect(events.some((event) => event.seq === 2)).toBe(false);
  });

  it("keeps only the latest Bash tail snapshot for each tool call", () => {
    const { connection, sent } = harness();
    connection.publishEvent({ type: "tool.output.delta", runId: "r", toolCallId: "c", delta: "old" });
    connection.publishEvent({ type: "tool.output.delta", runId: "r", toolCallId: "c", delta: "latest" });
    connection.finishSync(2);
    const events = sent.filter((message): message is EventMessage => message.type === "event");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ seq: 2, payload: { type: "tool.output.delta", delta: "latest" } });
  });

  it("keeps separate queued deltas for retries of the same Turn", () => {
    const { connection, sent } = harness();
    connection.publishEvent({ type: "llm.text.delta", runId: "r", turn: 2, attempt: 1, delta: "first" });
    connection.publishEvent({ type: "llm.text.delta", runId: "r", turn: 2, attempt: 2, delta: "retry" });
    connection.finishSync(2);
    const events = sent.filter((message): message is EventMessage => message.type === "event");
    expect(events.map((event) => event.payload)).toMatchObject([
      { turn: 2, attempt: 1, delta: "first" },
      { turn: 2, attempt: 2, delta: "retry" },
    ]);
  });

  it("closes a persistently slow connection instead of growing without bound", () => {
    const { connection, close } = harness({ maxMessages: 1 });
    connection.publishEvent({ type: "run.started", runId: "r1" });
    connection.publishEvent({ type: "run.started", runId: "r2" });
    expect(close).toHaveBeenCalledWith(1008, "Slow connection");
    expect(connection.state).toBe("closed");
  });

  it("uses byte limits and discards events from stale Session generations", () => {
    const { connection, sent, close } = harness({ maxBytes: 100 });
    connection.publishEvent({
      type: "llm.text.delta",
      runId: "r",
      turn: 1,
      attempt: 1,
      delta: "x".repeat(200),
    });
    connection.finishSync(1);
    expect(sent).toEqual([]);
    expect(close).toHaveBeenCalledWith(1008, "Slow connection");
  });

  it("buffers events again when a ready connection starts resynchronization", () => {
    const { connection, sent } = harness();
    connection.finishSync(2);
    connection.beginSync();
    connection.publishEvent({ type: "run.started", runId: "r" });
    expect(sent).toEqual([]);
    connection.finishSync(2);
    expect(sent).toHaveLength(1);
  });

  it("discards queued events on sync failure and resumes from a new barrier", () => {
    const { connection, sent, close } = harness({ maxMessages: 1 });
    connection.publishEvent({ type: "run.started", runId: "before-failure" });
    connection.failSync();
    connection.publishEvent({ type: "run.started", runId: "during-failure" });
    connection.publishEvent({ type: "run.started", runId: "still-failed" });
    expect(connection.getQueuedCount()).toBe(0);
    expect(close).not.toHaveBeenCalled();
    connection.beginSync();
    connection.finishSync(2, connection.getLastSeq());
    connection.publishEvent({ type: "run.started", runId: "after-recovery" });
    expect(sent).toMatchObject([{ payload: { runId: "after-recovery" } }]);
  });

  it("does not publish after close", () => {
    const { connection, sent } = harness();
    connection.finishSync(2);
    connection.close(1000, "Done");
    connection.publishEvent({ type: "run.started", runId: "r" } satisfies BusEvent);
    expect(sent).toEqual([]);
  });
});
