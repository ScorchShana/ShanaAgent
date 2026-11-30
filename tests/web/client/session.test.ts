import { describe, expect, it } from "vitest";
import type {
  BusEvent,
  ControllerSnapshot,
  HistoryPayload,
  ServerMessage,
  SessionRecord,
  StreamingAttempt,
} from "../../../src/web/client/protocol.js";
import { BrowserSession } from "../../../src/web/client/session.js";

function snapshot(runId = "run-1", text = "", attempts: StreamingAttempt[] = []): ControllerSnapshot {
  return {
    status: { kind: "running", runId, phase: "streaming" },
    session: {
      title: "测试会话",
      ref: { workspaceId: "workspace", sessionId: "session" },
      approvalMode: "auto",
      model: {
        providerId: "test",
        providerName: "test",
        modelId: "flash",
        modelName: "flash",
        thinking: false,
        reasoningEffort: "medium",
        input: [],
        contextWindow: 1000,
        maxTokens: 100,
      },
      models: [],
      runModel: null,
      contextTokens: 10,
      contextEstimated: true,
    },
    sessionOperation: false,
    streamingAttempts: attempts,
    pendingApproval: null,
    accumulatedText: text,
    accumulatedThinking: "",
    lastRun: null,
  };
}

function receive(session: BrowserSession, message: ServerMessage): "resync" | null {
  return session.receive(JSON.stringify(message));
}

function start(session: BrowserSession): void {
  receive(session, {
    v: 1,
    type: "hello",
    payload: { protocolVersion: 1, capabilities: [], role: "controller" },
  });
  receive(session, {
    v: 1,
    type: "snapshot",
    revision: 0,
    sessionGeneration: 1,
    throughSeq: 0,
    workspacePath: "/workspace/project",
    payload: snapshot(),
  });
  receive(session, {
    v: 1,
    type: "history",
    requestId: "sync",
    sessionGeneration: 1,
    payload: {
      meta: { workspaceId: "workspace", sessionId: "session" },
      records: [],
      warnings: [],
      fromRecordSeq: 1,
      hasMore: false,
    },
  });
}

describe("BrowserSession", () => {
  it("keeps prior history while sync fails and waits for a fresh history barrier", () => {
    const session = new BrowserSession();
    start(session);
    const history = {
      v: 1,
      type: "history",
      requestId: "page",
      sessionGeneration: 1,
      payload: {
        meta: null,
        records: [{ type: "user_prompt", recordSeq: 5, ts: "", text: "retained history" }],
        warnings: [],
        fromRecordSeq: 1,
        hasMore: false,
      },
    } as const;
    receive(session, {
      ...history,
      payload: { ...history.payload, records: [...history.payload.records], warnings: [] },
    });
    session.receive(
      JSON.stringify({
        v: 1,
        type: "sync.status",
        sessionGeneration: 1,
        payload: { status: "failed", message: "read failed" },
      }),
    );
    expect(session.view).toMatchObject({
      synchronized: false,
      syncError: "read failed",
      records: history.payload.records,
    });
    session.receive(
      JSON.stringify({ v: 1, type: "sync.status", sessionGeneration: 0, payload: { status: "syncing" } }),
    );
    expect(session.view).toMatchObject({ syncError: "read failed" });
    session.receive(
      JSON.stringify({ v: 1, type: "sync.status", sessionGeneration: 1, payload: { status: "syncing" } }),
    );
    expect(session.view).toMatchObject({ synchronized: false, syncError: null });
    session.receive(JSON.stringify({ ...history, requestId: "sync" }));
    expect(session.view).toMatchObject({
      synchronized: true,
      syncError: null,
      records: history.payload.records,
    });
  });
  it("retains older pages and the contiguous forward cursor while merging a reconnect window", () => {
    const session = new BrowserSession();
    const prompt = (recordSeq: number): SessionRecord => ({
      recordSeq,
      ts: "",
      type: "user_prompt",
      text: String(recordSeq),
    });
    const history = (requestId: string, records: SessionRecord[], extra: Partial<HistoryPayload> = {}) =>
      receive(session, {
        v: 1,
        type: "history",
        requestId,
        sessionGeneration: 1,
        payload: { meta: null, records, warnings: [], fromRecordSeq: 1, hasMore: false, ...extra },
      });
    start(session);
    history("sync", [prompt(10)], { hasOlder: true, nextBeforeRecordSeq: 10 });
    history("older", [prompt(3)], { hasOlder: true, nextBeforeRecordSeq: 3 });
    history("newer", [prompt(11)]);
    session.setConnected(false);
    session.setConnected(true);
    receive(session, {
      v: 1,
      type: "snapshot",
      sessionGeneration: 1,
      throughSeq: 0,
      revision: 2,
      workspacePath: "/",
      payload: snapshot(),
    });
    history("sync", [prompt(15)], { hasOlder: true, nextBeforeRecordSeq: 15 });
    expect(session.view.records.map((record) => record.recordSeq)).toEqual([3, 10, 11, 15]);
    expect(session.view.beforeRecordSeq).toBe(3);
    expect(session.view.lastRecordSeq).toBe(11);
    history("catch-up", [prompt(12), prompt(13), prompt(14), prompt(15)]);
    expect(session.view.lastRecordSeq).toBe(15);
  });
  it("buffers events during synchronization and applies them after the barrier", () => {
    const session = new BrowserSession();
    session.setConnected(true);
    receive(session, {
      v: 1,
      type: "hello",
      payload: { protocolVersion: 1, capabilities: [], role: "controller" },
    });
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 0,
      sessionGeneration: 1,
      throughSeq: 0,
      workspacePath: "/workspace/project",
      payload: snapshot(),
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "hello" },
    });
    expect(session.view.streamingAttempts.map((attempt) => attempt.text).join("")).toBe("");
    receive(session, {
      v: 1,
      type: "history",
      requestId: "sync",
      sessionGeneration: 1,
      payload: { meta: null, records: [], warnings: [], fromRecordSeq: 1, hasMore: false },
    });
    expect(session.view.synchronized).toBe(true);
    expect(session.view.streamingAttempts.map((attempt) => attempt.text).join("")).toBe("hello");
  });

  it("stays synchronized across a same-generation barrier snapshot", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 0,
      sessionGeneration: 1,
      throughSeq: 0,
      workspacePath: "/workspace/project",
      payload: snapshot(),
    });
    expect(session.view.synchronized).toBe(true);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "ready" },
    });
    expect(session.view.streamingAttempts[0]?.text).toBe("ready");
  });

  it("preserves synchronization when loading an older history page", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "history",
      requestId: "page",
      sessionGeneration: 1,
      payload: {
        meta: { sessionId: "session", workspaceId: "workspace" },
        records: [{ recordSeq: 1, ts: "", type: "user_prompt", text: "older" }],
        warnings: [],
        fromRecordSeq: 1,
        hasMore: true,
      },
    });
    expect(session.view.synchronized).toBe(true);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "live" },
    });
    expect(session.view.streamingAttempts[0]?.text).toBe("live");
  });

  it("continues from snapshot text after reconnect without duplicating the prefix", () => {
    const session = new BrowserSession();
    session.setConnected(true);
    receive(session, {
      v: 1,
      type: "hello",
      payload: { protocolVersion: 1, capabilities: [], role: "controller" },
    });
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 4,
      sessionGeneration: 1,
      throughSeq: 4,
      workspacePath: "/workspace/project",
      payload: snapshot("run-1", "prefix", [
        { turn: 1, attempt: 1, status: "streaming", text: "prefix", thinking: "" },
      ]),
    });
    receive(session, {
      v: 1,
      type: "history",
      requestId: "sync",
      sessionGeneration: 1,
      payload: { meta: null, records: [], warnings: [], fromRecordSeq: 1, hasMore: false },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 5,
      revision: 5,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: " suffix" },
    });
    expect(session.view.streamingAttempts.map((attempt) => attempt.text).join("")).toBe("prefix suffix");
  });

  it("removes the transient assistant after authoritative terminal history arrives", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "answer" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 2,
      revision: 2,
      sessionGeneration: 1,
      payload: { type: "run.finished", runId: "run-1", outcome: "completed" },
    });
    receive(session, {
      v: 1,
      type: "history",
      requestId: "history:3",
      sessionGeneration: 1,
      payload: {
        meta: null,
        records: [
          {
            recordSeq: 3,
            ts: new Date().toISOString(),
            type: "assistant_message",
            runId: "run-1",
            message: { content: [{ type: "text", text: "answer" }] },
          },
        ],
        warnings: [],
        fromRecordSeq: 1,
        hasMore: false,
      },
    });
    expect(session.view.streamingAttempts).toMatchObject([{ status: "unknown" }]);
    expect(session.view.records).toHaveLength(1);
  });

  it("marks cancelled streaming attempts for projection to hide fragments", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "partial" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 2,
      revision: 2,
      sessionGeneration: 1,
      payload: { type: "run.finished", runId: "run-1", outcome: "cancelled" },
    });
    expect(session.view.snapshot?.status).toEqual({ kind: "idle" });
    expect(session.view.streamingAttempts).toMatchObject([{ status: "cancelled" }]);
    expect(session.view.streamingAttempts.map((attempt) => attempt.text).join("")).toBe("partial");
    expect(session.view.streamingAttempts.map((attempt) => attempt.thinking).join("")).toBe("");
  });

  it.each(["completed", "failed", "turn_limit", "cancelled"] as const)(
    "closes active attempts and tools when a Run ends with %s",
    (outcome) => {
      const session = new BrowserSession();
      start(session);
      let seq = 0;
      const event = (payload: BusEvent) =>
        receive(session, {
          v: 1,
          type: "event",
          seq: ++seq,
          revision: seq,
          sessionGeneration: 1,
          payload,
        });
      event({ type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "partial" });
      event({
        type: "tool.started",
        runId: "run-1",
        toolCallId: "running",
        toolName: "read",
        assistantRecordSeq: 2,
        occurrence: 1,
      });
      event({
        type: "tool.started",
        runId: "run-1",
        toolCallId: "finishing",
        toolName: "read",
        assistantRecordSeq: 2,
        occurrence: 1,
      });
      event({ type: "tool.completed", runId: "run-1", toolCallId: "finishing", occurrence: 1 });
      event({ type: "run.finished", runId: "run-1", outcome });
      const expected = outcome === "cancelled" ? "cancelled" : "unknown";
      expect(session.view.streamingAttempts).toMatchObject([{ status: expected }]);
      expect(session.view.streamingTools).toMatchObject([
        { toolCallId: "running", status: expected, liveOutput: undefined },
        { toolCallId: "finishing", status: expected, liveOutput: undefined },
      ]);
      event({ type: "tool.output.delta", runId: "run-1", toolCallId: "running", delta: "late" });
      event({
        type: "tool.started",
        runId: "run-1",
        toolCallId: "late",
        toolName: "read",
        assistantRecordSeq: 3,
        occurrence: 1,
      });
      event({ type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "late" });
      expect(session.view.streamingAttempts).toMatchObject([{ status: expected, text: "partial" }]);
      expect(session.view.streamingTools).toHaveLength(2);
      expect(session.view.streamingTools.every((tool) => tool.status === expected)).toBe(true);
      expect(session.view.ignoredTerminalEvents).toBe(3);
    },
  );

  it("requests resynchronization on a sequence gap and resets ordering on reconnect", () => {
    const session = new BrowserSession();
    start(session);
    expect(
      receive(session, {
        v: 1,
        type: "event",
        seq: 2,
        revision: 2,
        sessionGeneration: 1,
        payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "lost" },
      }),
    ).toBe("resync");
    expect(session.view.synchronized).toBe(false);
    session.setConnected(true);
    receive(session, {
      v: 1,
      type: "hello",
      payload: { protocolVersion: 1, capabilities: [], role: "controller" },
    });
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 0,
      sessionGeneration: 2,
      throughSeq: 0,
      workspacePath: "/workspace/project",
      payload: snapshot("run-2"),
    });
    receive(session, {
      v: 1,
      type: "history",
      requestId: "sync",
      sessionGeneration: 2,
      payload: { meta: null, records: [], warnings: [], fromRecordSeq: 1, hasMore: false },
    });
    expect(
      receive(session, {
        v: 1,
        type: "event",
        seq: 1,
        revision: 1,
        sessionGeneration: 2,
        payload: { type: "llm.text.delta", runId: "run-2", turn: 1, attempt: 1, delta: "fresh" },
      }),
    ).toBeNull();
    expect(session.view.streamingAttempts.map((attempt) => attempt.text).join("")).toBe("fresh");
  });

  it("keeps streaming attempts from different Turns and retries separate", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "first" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 2,
      revision: 2,
      sessionGeneration: 1,
      payload: { type: "llm.attempt.finished", runId: "run-1", turn: 1, attempt: 1, status: "completed" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 3,
      revision: 3,
      sessionGeneration: 1,
      payload: { type: "llm.thinking.delta", runId: "run-1", turn: 2, attempt: 1, delta: "next" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 4,
      revision: 4,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 2, attempt: 1, delta: "answer" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 5,
      revision: 5,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 2, attempt: 2, delta: "retry" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 6,
      revision: 6,
      sessionGeneration: 1,
      payload: { type: "llm.attempt.finished", runId: "run-1", turn: 2, attempt: 2, status: "completed" },
    });
    expect(
      session.view.streamingAttempts.map(({ runId, turn, attempt, status, text, thinking }) => ({
        runId,
        turn,
        attempt,
        status,
        text,
        thinking,
      })),
    ).toEqual([
      { runId: "run-1", turn: 1, attempt: 1, status: "completed", text: "first", thinking: "" },
      { runId: "run-1", turn: 2, attempt: 1, status: "streaming", text: "answer", thinking: "next" },
      { runId: "run-1", turn: 2, attempt: 2, status: "completed", text: "retry", thinking: "" },
    ]);
  });

  it("keeps a repeated Attempt number after overflow as a separate occurrence", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "overflow" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 2,
      revision: 2,
      sessionGeneration: 1,
      payload: { type: "llm.attempt.finished", runId: "run-1", turn: 1, attempt: 1, status: "failed" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 3,
      revision: 3,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "retry" },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 4,
      revision: 4,
      sessionGeneration: 1,
      payload: { type: "llm.attempt.finished", runId: "run-1", turn: 1, attempt: 1, status: "completed" },
    });
    expect(session.view.streamingAttempts).toMatchObject([
      { turn: 1, attempt: 1, status: "failed", text: "overflow" },
      { turn: 1, attempt: 1, status: "completed", text: "retry" },
    ]);
  });

  it("does not overwrite terminal Attempt statuses when a cancelled Run finishes", () => {
    const session = new BrowserSession();
    start(session);
    let seq = 0;
    for (const [index, status] of (["failed", "completed", "streaming"] as const).entries()) {
      receive(session, {
        v: 1,
        type: "event",
        seq: ++seq,
        revision: seq,
        sessionGeneration: 1,
        payload: { type: "llm.text.delta", runId: "run-1", turn: index + 1, attempt: 1, delta: status },
      });
      if (status !== "streaming") {
        receive(session, {
          v: 1,
          type: "event",
          seq: ++seq,
          revision: seq,
          sessionGeneration: 1,
          payload: {
            type: "llm.attempt.finished",
            runId: "run-1",
            turn: index + 1,
            attempt: 1,
            status,
          },
        });
      }
    }
    receive(session, {
      v: 1,
      type: "event",
      seq: ++seq,
      revision: seq,
      sessionGeneration: 1,
      payload: { type: "run.finished", runId: "run-1", outcome: "cancelled" },
    });
    expect(session.view.streamingAttempts.map((attempt) => attempt.status)).toEqual([
      "failed",
      "completed",
      "cancelled",
    ]);
  });

  it("uses snapshot attempts as the reconnect baseline without duplicating accumulated text", () => {
    const session = new BrowserSession();
    session.setConnected(true);
    receive(session, {
      v: 1,
      type: "hello",
      payload: { protocolVersion: 1, capabilities: [], role: "controller" },
    });
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 4,
      sessionGeneration: 1,
      throughSeq: 4,
      workspacePath: "/workspace/project",
      payload: snapshot("run-1", "prefix", [
        { turn: 1, attempt: 1, status: "streaming", text: "prefix", thinking: "" },
      ]),
    });
    receive(session, {
      v: 1,
      type: "history",
      requestId: "sync",
      sessionGeneration: 1,
      payload: { meta: null, records: [], warnings: [], fromRecordSeq: 1, hasMore: false },
    });
    receive(session, {
      v: 1,
      type: "event",
      seq: 5,
      revision: 5,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: " suffix" },
    });
    expect(session.view.streamingAttempts[0]?.text).toBe("prefix suffix");
  });

  it("clears old Session display as soon as a new generation snapshot arrives", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 1,
      payload: { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "old" },
    });
    receive(session, {
      v: 1,
      type: "history",
      requestId: "page",
      sessionGeneration: 1,
      payload: {
        meta: { sessionId: "old", workspaceId: "workspace" },
        records: [{ recordSeq: 1, ts: "", type: "user_prompt", text: "old" }],
        warnings: [],
        fromRecordSeq: 1,
        hasMore: false,
      },
    });
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 0,
      sessionGeneration: 2,
      throughSeq: 0,
      workspacePath: "",
      payload: snapshot("run-2"),
    });
    expect(session.view.synchronized).toBe(false);
    expect(session.view.records).toEqual([]);
    expect(session.view.meta).toBeNull();
    expect(session.view.streamingAttempts).toEqual([]);
    expect(session.view.workspacePath).toBe("/workspace/project");
    receive(session, {
      v: 1,
      type: "history",
      requestId: "sync",
      sessionGeneration: 1,
      payload: { meta: null, records: [], warnings: [], fromRecordSeq: 1, hasMore: false },
    });
    expect(session.view.synchronized).toBe(false);
  });

  it("ignores stale Session generations", () => {
    const session = new BrowserSession();
    start(session);
    receive(session, {
      v: 1,
      type: "event",
      seq: 1,
      revision: 1,
      sessionGeneration: 0,
      payload: { type: "llm.text.delta", runId: "old", delta: "stale" },
    });
    expect(session.view.streamingAttempts.map((attempt) => attempt.text).join("")).toBe("");
  });
});

describe("BrowserSession tool streaming and history merging", () => {
  function sendEvent(session: BrowserSession, seq: number, payload: BusEvent): "resync" | null {
    return receive(session, {
      v: 1,
      type: "event",
      seq,
      revision: seq,
      sessionGeneration: 1,
      payload,
    });
  }

  function loadHistory(
    session: BrowserSession,
    requestId: string,
    records: SessionRecord[],
    fromRecordSeq = 1,
    hasMore = false,
    meta: HistoryPayload["meta"] = null,
  ): void {
    receive(session, {
      v: 1,
      type: "history",
      requestId,
      sessionGeneration: 1,
      payload: { meta, records, warnings: [], fromRecordSeq, hasMore },
    });
  }

  it("creates a tool occurrence and infers its Turn from the completed Attempt", () => {
    const session = new BrowserSession();
    start(session);
    sendEvent(session, 1, {
      type: "llm.text.delta",
      runId: "run-1",
      turn: 1,
      attempt: 1,
      delta: "using a tool",
    });
    sendEvent(session, 2, {
      type: "llm.attempt.finished",
      runId: "run-1",
      turn: 1,
      attempt: 1,
      status: "completed",
    });
    sendEvent(session, 3, {
      type: "tool.started",
      assistantRecordSeq: 3,
      runId: "run-1",
      toolCallId: "call-1",
      toolName: "bash",
    });
    expect(session.view.streamingTools).toMatchObject([
      { runId: "run-1", toolCallId: "call-1", occurrence: 1, turn: 1, toolName: "bash", status: "running" },
    ]);
    expect(session.view.historyRevision).toBe(1);
  });

  it("replaces live output snapshots and ignores ghost or late output", () => {
    const session = new BrowserSession();
    start(session);
    sendEvent(session, 1, {
      type: "tool.started",
      assistantRecordSeq: 3,
      runId: "run-1",
      toolCallId: "call-1",
      toolName: "bash",
    });
    for (const [index, delta] of ["a", "ab", "abc"].entries()) {
      sendEvent(session, index + 2, {
        type: "tool.output.delta",
        runId: "run-1",
        toolCallId: "call-1",
        delta,
      });
    }
    expect(session.view.streamingTools[0]?.liveOutput).toBe("abc");
    sendEvent(session, 5, {
      type: "tool.output.delta",
      runId: "run-2",
      toolCallId: "call-1",
      delta: "wrong run",
    });
    sendEvent(session, 6, {
      type: "tool.output.delta",
      runId: "run-1",
      toolCallId: "missing",
      delta: "ghost",
    });
    expect(session.view.streamingTools).toHaveLength(1);
    expect(session.view.streamingTools[0]?.liveOutput).toBe("abc");
    sendEvent(session, 7, { type: "tool.completed", runId: "run-1", toolCallId: "call-1" });
    expect(session.view.streamingTools[0]).toMatchObject({ status: "finalizing", liveOutput: undefined });
    sendEvent(session, 8, {
      type: "tool.output.delta",
      runId: "run-1",
      toolCallId: "call-1",
      delta: "late",
    });
    expect(session.view.streamingTools[0]?.liveOutput).toBeUndefined();
    expect(session.view.historyRevision).toBe(2);
  });

  it("keeps repeated call ids as separate occurrences", () => {
    const session = new BrowserSession();
    start(session);
    sendEvent(session, 1, {
      type: "tool.started",
      assistantRecordSeq: 3,
      runId: "run-1",
      toolCallId: "same",
      toolName: "read",
    });
    sendEvent(session, 2, { type: "tool.completed", runId: "run-1", toolCallId: "same" });
    sendEvent(session, 3, {
      type: "llm.text.delta",
      runId: "run-1",
      turn: 2,
      attempt: 1,
      delta: "again",
    });
    sendEvent(session, 4, {
      type: "llm.attempt.finished",
      runId: "run-1",
      turn: 2,
      attempt: 1,
      status: "completed",
    });
    sendEvent(session, 5, {
      type: "tool.started",
      assistantRecordSeq: 5,
      runId: "run-1",
      toolCallId: "same",
      toolName: "read",
    });
    expect(session.view.streamingTools).toMatchObject([
      { occurrence: 1, turn: undefined, status: "finalizing" },
      { occurrence: 2, turn: 2, status: "running" },
    ]);
  });

  it("does not create a ghost occurrence for completed-without-started", () => {
    const session = new BrowserSession();
    start(session);
    sendEvent(session, 1, { type: "tool.completed", runId: "run-1", toolCallId: "synthetic" });
    expect(session.view.streamingTools).toEqual([]);
    expect(session.view.historyRevision).toBe(1);
  });

  it("closes running and finalizing tools on cancellation and clears them on lifecycle boundaries", () => {
    const session = new BrowserSession();
    start(session);
    sendEvent(session, 1, {
      type: "tool.started",
      assistantRecordSeq: 3,
      runId: "run-1",
      toolCallId: "done",
      toolName: "read",
    });
    sendEvent(session, 2, { type: "tool.completed", runId: "run-1", toolCallId: "done" });
    sendEvent(session, 3, {
      type: "tool.started",
      assistantRecordSeq: 5,
      runId: "run-1",
      toolCallId: "active",
      toolName: "bash",
    });
    sendEvent(session, 4, { type: "run.finished", runId: "run-1", outcome: "cancelled" });
    expect(session.view.streamingTools).toMatchObject([
      { toolCallId: "done", status: "cancelled" },
      { toolCallId: "active", status: "cancelled" },
    ]);
    sendEvent(session, 5, { type: "run.started", runId: "run-2" });
    expect(session.view.streamingTools).toEqual([]);
    sendEvent(session, 6, {
      type: "tool.started",
      assistantRecordSeq: 8,
      runId: "run-2",
      toolCallId: "next",
      toolName: "read",
    });
    session.setConnected(false);
    expect(session.view.streamingTools).toEqual([]);
  });

  it("preserves tools across a same-generation snapshot and clears them for a new generation", () => {
    const session = new BrowserSession();
    start(session);
    sendEvent(session, 1, {
      type: "tool.started",
      assistantRecordSeq: 3,
      runId: "run-1",
      toolCallId: "call-1",
      toolName: "read",
    });
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 1,
      sessionGeneration: 1,
      throughSeq: 1,
      workspacePath: "/workspace/project",
      payload: snapshot("run-1"),
    });
    expect(session.view.streamingTools).toHaveLength(1);
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 0,
      sessionGeneration: 2,
      throughSeq: 0,
      workspacePath: "/workspace/project",
      payload: snapshot("run-2"),
    });
    expect(session.view.streamingTools).toEqual([]);
  });

  it("merges incremental and full history pages without moving the record cursor backwards", () => {
    const session = new BrowserSession();
    start(session);
    const first: SessionRecord = { recordSeq: 1, ts: "", type: "user_prompt", text: "first" };
    const second: SessionRecord = {
      recordSeq: 2,
      ts: "",
      type: "assistant_message",
      runId: "run-1",
      message: { content: [{ type: "text", text: "answer" }] },
    };
    const third: SessionRecord = {
      recordSeq: 3,
      ts: "",
      type: "run_finished",
      runId: "run-1",
      outcome: "completed",
    };
    loadHistory(session, "page-2", [second], 2);
    loadHistory(session, "page-1", [first], 1);
    expect(session.view.records.map((record) => record.recordSeq)).toEqual([1, 2]);
    expect(session.view.lastRecordSeq).toBe(2);
    loadHistory(session, "history:3", [first, second, third], 1, false, {
      sessionId: "session",
      workspaceId: "workspace",
    });
    loadHistory(session, "old-page", [second], 2, false);
    expect(session.view.records.map((record) => record.recordSeq)).toEqual([1, 2, 3]);
    expect(session.view.lastRecordSeq).toBe(3);
    expect(session.view.meta).toEqual({ sessionId: "session", workspaceId: "workspace" });
    sendEvent(session, 1, { type: "run.started", runId: "run-2" });
    expect(session.view.lastRecordSeq).toBe(3);
  });

  it("applies buffered tool events after sync and exposes the history refresh revision", () => {
    const session = new BrowserSession();
    session.setConnected(true);
    receive(session, {
      v: 1,
      type: "hello",
      payload: { protocolVersion: 1, capabilities: [], role: "controller" },
    });
    receive(session, {
      v: 1,
      type: "snapshot",
      revision: 0,
      sessionGeneration: 1,
      throughSeq: 0,
      workspacePath: "/workspace/project",
      payload: snapshot("run-1"),
    });
    sendEvent(session, 1, {
      type: "tool.started",
      assistantRecordSeq: 3,
      runId: "run-1",
      toolCallId: "buffered",
      toolName: "read",
    });
    expect(session.view.streamingTools).toEqual([]);
    loadHistory(session, "sync", []);
    expect(session.view.streamingTools).toMatchObject([{ toolCallId: "buffered", status: "running" }]);
    expect(session.view.historyRevision).toBe(1);
  });
});
