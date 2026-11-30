import fs from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventMessage, HistoryMessage, ServerMessage, SnapshotMessage } from "../../src/web/protocol.js";
import { WebServer } from "../../src/web/server.js";
import { deferred, doneTurn, makeRuntime, TestClient } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
  const fixture = await makeRuntime();
  const server = new WebServer(fixture.runtime, {
    port: 0,
    token: "test-web-token-0123456789abcdef",
    workspacePath: fixture.workspacePath,
  });
  cleanups.push(() => fixture.cleanup(server));
  await server.start();
  fixture.runtime.controller.eventBus.subscribe((event) => fixture.events.push(event));
  return { fixture, server };
}

describe("WebServer integration", () => {
  it.each(["session.resume", "session.new"])(
    "commits %s after the initiating socket closes",
    async (type) => {
      const { fixture, server } = await start();
      const controller = fixture.runtime.controller;
      await controller.submitPrompt("session B");
      const target = controller.getSnapshot().session.ref!;
      await controller.newSession();
      await controller.submitPrompt("session A");
      const source = controller.getSnapshot().session.ref!;
      const first = new TestClient(server);
      await first.ready();
      const entered = deferred<void>();
      const release = deferred<void>();
      const method = type === "session.resume" ? "resumeSession" : "newSession";
      const original = controller[method].bind(controller);
      vi.spyOn(controller, method).mockImplementationOnce(async (ref?: typeof target) => {
        entered.resolve();
        await release.promise;
        await original(ref);
      });
      try {
        first.send(type, "switch", type === "session.resume" ? target : undefined);
        await entered.promise;
        const closed = new Promise<void>((resolve) => first.socket.once("close", () => resolve()));
        first.close();
        await closed;
        const second = new TestClient(server);
        await second.ready();
        expect(second.messages.filter((message) => message.type === "snapshot").at(-1)).toMatchObject({
          sessionGeneration: 0,
          payload: { session: { ref: source } },
        });
        release.resolve();
        await second.waitFor(
          (message) =>
            message.type === "history" && message.requestId === "sync" && message.sessionGeneration === 1,
        );
        expect(
          second.messages.some((message) => message.type === "result" && message.requestId === "switch"),
        ).toBe(false);
        second.send("prompt.submit", "stale", { text: "stale draft" }, 0);
        expect(await second.result("stale")).toMatchObject({ payload: { code: "SYNC_REQUIRED" } });
        second.send("prompt.submit", "missing", { text: "missing generation" }, null);
        expect(await second.result("missing")).toMatchObject({ payload: { code: "SYNC_REQUIRED" } });
        second.send("prompt.submit", "current", { text: "stale draft" });
        expect(await second.result("current")).toMatchObject({ type: "result", payload: "completed" });
        const history = await controller.readHistory();
        expect(
          history?.records.filter((record) => record.type === "user_prompt").map((record) => record.text),
        ).toEqual(type === "session.resume" ? ["session B", "stale draft"] : ["stale draft"]);
        if (type === "session.resume") expect(controller.getSnapshot().session.ref).toEqual(target);
        await controller.resumeSession(source);
        expect(
          (await controller.readHistory())?.records.filter((record) => record.type === "user_prompt"),
        ).toHaveLength(1);
      } finally {
        release.resolve();
      }
    },
  );

  it("keeps the original generation after a rejected switch", async () => {
    const { fixture, server } = await start();
    const controller = fixture.runtime.controller;
    await controller.submitPrompt("session A");
    const source = controller.getSnapshot().session.ref!;
    const client = new TestClient(server);
    await client.ready();
    client.send("session.resume", "switch", { ...source, sessionId: "missing" });
    expect(await client.result("switch")).toMatchObject({ type: "error" });
    expect(controller.getSnapshot().session.ref).toEqual(source);
    client.send("prompt.submit", "prompt", { text: "still in A" }, 0);
    expect(await client.result("prompt")).toMatchObject({ type: "result" });
    expect(controller.getSnapshot().session.ref).toEqual(source);
    expect(
      client.messages.every(
        (message) => !("sessionGeneration" in message) || message.sessionGeneration === 0,
      ),
    ).toBe(true);
  });

  it("automatically retries a failed first history read", async () => {
    const { fixture, server } = await start();
    const read = vi
      .spyOn(fixture.runtime.controller, "readHistory")
      .mockRejectedValueOnce(new Error("temporary"));
    const client = new TestClient(server);
    await client.ready();
    expect(read).toHaveBeenCalledTimes(2);
    expect(client.messages).toContainEqual({
      v: 1,
      type: "sync.status",
      sessionGeneration: 0,
      payload: { status: "syncing" },
    });
  });

  it("reports a redacted sync failure, gates commands and accepts a shared manual retry", async () => {
    const { fixture, server } = await start();
    const fault = new Error(`read failed ${fixture.apiKey} ${server.token}`);
    const read = vi
      .spyOn(fixture.runtime.controller, "readHistory")
      .mockRejectedValueOnce(fault)
      .mockRejectedValueOnce(fault);
    const client = new TestClient(server);
    await client.waitFor((message) => message.type === "sync.status" && message.payload.status === "failed");
    expect(client.messages.at(-1)).toMatchObject({
      sessionGeneration: 0,
      payload: { message: "read failed [redacted] [redacted]" },
    });
    expect(read).toHaveBeenCalledTimes(2);
    client.send("prompt.submit", "blocked", { text: "draft" });
    expect(await client.result("blocked")).toMatchObject({ payload: { code: "SYNC_REQUIRED" } });
    const release = deferred<void>();
    const original = read.getMockImplementation()!;
    read.mockImplementationOnce(async () => {
      await release.promise;
      return original.call(fixture.runtime.controller);
    });
    client.send("state.resync", "retry");
    client.send("state.resync", "same-retry");
    client.send("history.load", "blocked-history", { fromRecordSeq: 1 });
    try {
      expect(await client.result("blocked-history")).toMatchObject({ payload: { code: "SYNC_REQUIRED" } });
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      release.resolve();
    }
    await client.ready();
    expect(await client.result("retry")).toMatchObject({ payload: { resynchronized: true } });
    expect(await client.result("same-retry")).toMatchObject({ payload: { resynchronized: true } });
    client.send("prompt.submit", "after-retry", { text: "recovered" });
    expect(await client.result("after-retry")).toMatchObject({ type: "result", payload: "completed" });
  });

  it("discards a late read failure from the previous generation", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    const entered = deferred<void>();
    const read = deferred<never>();
    const switchEntered = deferred<void>();
    const releaseSwitch = deferred<void>();
    const controller = fixture.runtime.controller;
    const original = controller.newSession.bind(controller);
    vi.spyOn(controller, "newSession").mockImplementationOnce(async () => {
      switchEntered.resolve();
      await releaseSwitch.promise;
      await original();
    });
    client.send("session.new", "new");
    await switchEntered.promise;
    vi.spyOn(fixture.runtime.controller, "readHistory").mockImplementationOnce(() => {
      entered.resolve();
      return read.promise;
    });
    client.send("state.resync", "resync");
    try {
      await entered.promise;
      releaseSwitch.resolve();
      expect(await client.result("new")).toMatchObject({ type: "result" });
      expect(client.messages).toContainEqual({
        v: 1,
        type: "sync.status",
        sessionGeneration: 1,
        payload: { status: "syncing" },
      });
    } finally {
      releaseSwitch.resolve();
      read.reject(new Error("old failure"));
    }
    await client.waitFor(
      (message) =>
        message.type === "history" && message.requestId === "sync" && message.sessionGeneration === 1,
    );
    expect(
      client.messages.some(
        (message) => message.type === "sync.status" && message.payload.status === "failed",
      ),
    ).toBe(false);
  });

  it("synchronizes hello, warnings, snapshot, history and a barrier", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    expect(client.messages.slice(0, 7).map((message) => message.type)).toEqual([
      "hello",
      "warning",
      "snapshot",
      "sync.status",
      "snapshot",
      "live.tools",
      "history",
    ]);
    expect(JSON.stringify(client.messages)).not.toContain(server.token);
    expect(JSON.stringify(client.messages)).toContain("[redacted]");
    expect(server.url).toContain(`#token=${server.token}`);
    expect(server.webUrl).not.toContain(server.token);
    expect(client.messages.filter((message) => message.type === "snapshot")).toSatisfy(
      (snapshots: unknown[]) =>
        snapshots.length > 0 &&
        snapshots.every(
          (message) => (message as { workspacePath: string }).workspacePath === fixture.workspacePath,
        ),
    );
    client.close();
  });

  it("accepts one synchronous submission and rejects the same-tick duplicate as Busy", async () => {
    const { fixture, server } = await start();
    const gate = deferred<void>();
    fixture.setStream(async () => {
      await gate.promise;
      return doneTurn();
    });
    const client = new TestClient(server);
    await client.ready();
    client.send("prompt.submit", "first", { text: "hello" });
    client.send("prompt.submit", "second", { text: "duplicate" });
    const error = await client.result("second");
    expect(error).toMatchObject({ type: "error", payload: { code: "BUSY" } });
    gate.resolve();
    expect(await client.result("first")).toMatchObject({ type: "result", payload: "completed" });
    const history = await controllerHistory(fixture.runtime.controller);
    expect(history?.records.filter((record) => record.type === "user_prompt")).toHaveLength(1);
    client.close();
  });

  it("opens oversized history with the newest five Runs and loads earlier and oversized records", async () => {
    const { fixture, server } = await start();
    const huge = "界".repeat(1_500_000);
    const records = Array.from({ length: 7 }, (_, index) => ({
      type: "user_prompt" as const,
      runId: `run-${index}`,
      recordSeq: index + 1,
      ts: "2026-11-28T00:00:00.000Z",
      text: index === 6 ? huge : `prompt-${index}`,
    }));
    fixture.runtime.controller.readHistory = async () => ({
      records,
      meta: fixtureMeta,
      warnings: [],
      fromRecordSeq: 1,
    });
    const fixtureMeta = {
      version: 6,
      workspaceId: "workspace",
      sessionId: "session",
      createdAt: "2026-11-28T00:00:00.000Z",
    };
    const client = new TestClient(server);
    await client.ready();
    const latest = client.messages.find((message) => message.type === "history") as HistoryMessage;
    expect(latest.payload.records.map((record) => record.recordSeq)).toEqual([3, 4, 5, 6, 7]);
    expect(latest.payload.records.at(-1)).toMatchObject({ type: "record_ref", recordSeq: 7 });
    expect(latest.payload).toMatchObject({ nextBeforeRecordSeq: 3, hasOlder: true });
    client.send("history.load", "older", { beforeRecordSeq: 3 });
    const older = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "older",
    )) as HistoryMessage;
    expect(older.payload.records.map((record) => record.recordSeq)).toEqual([1, 2]);
    expect(older.payload).toMatchObject({ hasOlder: false });
    client.send("history.record", "chunk", { recordSeq: 7, part: "record", offset: 0 });
    const reply = await client.result("chunk");
    expect(reply).toMatchObject({ type: "result", payload: { offset: 0, nextOffset: 262144 } });
    client.close();
  });

  it("keeps synchronization bounded while an uncommitted Run has a large streamed response", async () => {
    const { fixture, server } = await start();
    const snapshot = fixture.runtime.controller.getSnapshot();
    const text = "t".repeat(3 * 1024 * 1024);
    fixture.runtime.controller.getSnapshot = () => ({
      ...snapshot,
      status: { kind: "running", runId: "active", phase: "streaming" },
      streamingAttempts: [{ turn: 1, attempt: 1, status: "streaming", text, thinking: "" }],
      accumulatedText: text,
    });
    fixture.runtime.controller.readHistory = async () => ({
      records: Array.from({ length: 5 }, (_, index) => ({
        type: "user_prompt",
        runId: `run-${index}`,
        recordSeq: index + 1,
        ts: "",
        text: "",
      })),
      meta: { version: 6, workspaceId: "workspace", sessionId: "test", createdAt: "" },
      warnings: [],
      fromRecordSeq: 1,
    });
    const client = new TestClient(server);
    await client.ready();
    const updates = client.messages.filter((message) => message.type === "snapshot");
    expect(updates.at(-1)?.payload.streamingTailOnly).toBe(true);
    expect(updates.every((message) => Buffer.byteLength(JSON.stringify(message)) < 512 * 1024)).toBe(true);
    const latest = client.messages.find((message) => message.type === "history") as HistoryMessage;
    expect(latest.payload.records.map((record) => record.recordSeq)).toEqual([2, 3, 4, 5]);
    client.close();
  });

  it("marks a split Run and counts earlier Turns across an in-Run checkpoint", async () => {
    const { fixture, server } = await start();
    fixture.runtime.controller.readHistory = async () => ({
      records: [
        { type: "user_prompt", runId: "run", recordSeq: 1, ts: "", text: "start" },
        { type: "assistant_message", runId: "run", recordSeq: 2, ts: "", message: doneTurn().message },
        { type: "checkpoint", recordSeq: 3, ts: "", summary: "checkpoint", coveredUpTo: 2 },
        { type: "assistant_message", runId: "run", recordSeq: 4, ts: "", message: doneTurn().message },
        { type: "run_finished", runId: "run", recordSeq: 5, ts: "", outcome: "completed", persisted: true },
      ],
      meta: { version: 6, workspaceId: "workspace", sessionId: "test", createdAt: "" },
      warnings: [],
      fromRecordSeq: 1,
    });
    const client = new TestClient(server);
    await client.ready();
    client.send("history.load", "partial", { beforeRecordSeq: 6, limit: 2 });
    const page = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "partial",
    )) as HistoryMessage;
    expect(page.payload.records.map((record) => record.recordSeq)).toEqual([4, 5]);
    expect(page.payload).toMatchObject({ partialBeforeRunId: "run", partialBeforeTurnOffset: 1 });
    client.close();
  });

  it("streams text and refreshes authoritative history after run.finished", async () => {
    const { fixture, server } = await start();
    fixture.setStream(async (options) => {
      options.onEvent?.({ type: "text_delta", attempt: 1, delta: "hello " });
      options.onEvent?.({ type: "text_delta", attempt: 1, delta: "web" });
      return doneTurn("hello web");
    });
    const client = new TestClient(server);
    await client.ready();
    client.send("prompt.submit", "p", { text: "say hello" });
    const delta = (await client.waitFor(
      (message) => message.type === "event" && message.payload.type === "llm.text.delta",
    )) as EventMessage;
    expect(delta.payload).toMatchObject({ type: "llm.text.delta", turn: 1, attempt: 1, delta: "hello web" });
    expect(await client.result("p")).toMatchObject({ type: "result", payload: "completed" });
    expect(client.messages.filter((message) => message.type === "history")).toHaveLength(1);
    client.send("history.load", "finished", { fromRecordSeq: 1 });
    const history = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "finished",
    )) as HistoryMessage;
    expect(history.payload.records.some((record) => record.type === "assistant_message")).toBe(true);
    const snapshot = client.messages.find(
      (message) => message.type === "snapshot" && message.payload.lastRun?.outcome === "completed",
    );
    expect(snapshot).toMatchObject({ type: "snapshot", payload: { accumulatedText: "hello web" } });
    client.close();
  });

  it.each(["write", "edit"] as const)("gates a pending %s on a successful Diff preview", async (tool) => {
    const { fixture, server } = await start();
    const target = join(fixture.workspacePath, "created.txt");
    fs.writeFileSync(target, "before");
    const client = new TestClient(server);
    await client.ready();
    client.send("mode.set", "mode", { mode: "confirm" });
    await client.result("mode");
    let turn = 0;
    fixture.setStream(async () => {
      if (turn++ === 0) {
        const message = makeFileTurn(tool);
        return {
          attempts: 1,
          message,
          stopReason: "toolUse",
          usage: message.usage,
          text: "",
          thinking: "",
          truncated: false,
          toolCalls: message.content.filter((block) => block.type === "toolCall") as never,
        };
      }
      return doneTurn("written");
    });
    client.send("prompt.submit", "p", { text: "write a file" });
    const requested = await client.waitFor(
      (message) => message.type === "event" && message.payload.type === "permission.requested",
    );
    if (requested.type !== "event" || requested.payload.type !== "permission.requested")
      throw new Error("missing approval");
    const assistant = (await fixture.runtime.controller.readHistory())?.records.find(
      (record) => record.type === "assistant_message",
    );
    expect(assistant).toBeDefined();
    expect(
      client.messages.find((message) => message.type === "event" && message.payload.type === "tool.started"),
    ).toMatchObject({ payload: { assistantRecordSeq: assistant!.recordSeq } });
    client.send("approval.resolve", "too-early", {
      approvalId: requested.payload.approvalId,
      decision: "once",
    });
    expect(await client.result("too-early")).toMatchObject({
      type: "error",
      payload: { code: "INVALID_STATE" },
    });
    // Change only the fixture's target after the executor has entered approval.
    fs.writeFileSync(target, Buffer.from([0xff]));
    client.send("approval.preview", "invalid-preview", { approvalId: requested.payload.approvalId });
    expect(await client.result("invalid-preview")).toMatchObject({
      type: "error",
      payload: { code: "INVALID_STATE" },
    });
    client.send("approval.resolve", "failed-preview", {
      approvalId: requested.payload.approvalId,
      decision: "once",
    });
    expect(await client.result("failed-preview")).toMatchObject({
      type: "error",
      payload: { code: "INVALID_STATE" },
    });
    fs.writeFileSync(target, "before");
    client.send("approval.preview", "preview", { approvalId: requested.payload.approvalId });
    expect(await client.result("preview")).toMatchObject({ type: "result", payload: { nextOffset: null } });
    const closed = new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
    client.close();
    await closed;
    const second = new TestClient(server);
    await second.ready();
    second.send("approval.resolve", "no-preview", {
      approvalId: requested.payload.approvalId,
      decision: "once",
    });
    expect(await second.result("no-preview")).toMatchObject({
      type: "error",
      payload: { code: "INVALID_STATE" },
    });
    second.send("approval.preview", "new-preview", { approvalId: requested.payload.approvalId });
    expect(await second.result("new-preview")).toMatchObject({
      type: "result",
      payload: { nextOffset: null },
    });
    second.send("approval.resolve", "allow", { approvalId: requested.payload.approvalId, decision: "once" });
    expect(await second.result("allow")).toMatchObject({ type: "result" });
    await second.waitFor((message) => message.type === "event" && message.payload.type === "run.finished");
    expect(fs.readFileSync(target, "utf8")).toBe("web");
    second.send("approval.resolve", "late", { approvalId: requested.payload.approvalId, decision: "once" });
    expect(await second.result("late")).toMatchObject({ type: "error", payload: { code: "INVALID_STATE" } });
    expect(fixture.events.filter((event) => event.type === "permission.resolved")).toHaveLength(1);
    second.close();
  });

  it("restores every active tool and keeps repeated call occurrences separate", async () => {
    const { fixture, server } = await start();
    const bus = fixture.runtime.controller.eventBus;
    const client = new TestClient(server);
    await client.ready();
    bus.publish({ type: "run.started", runId: "active" });
    bus.publish({
      type: "tool.started",
      runId: "active",
      assistantRecordSeq: 2,
      toolCallId: "first",
      toolName: "read",
    });
    bus.publish({
      type: "tool.started",
      runId: "active",
      assistantRecordSeq: 2,
      toolCallId: "second",
      toolName: "glob",
    });
    bus.publishStreaming({ type: "tool.output.delta", runId: "active", toolCallId: "first", delta: "one" });
    bus.publishStreaming({ type: "tool.output.delta", runId: "active", toolCallId: "second", delta: "two" });
    bus.publish({
      type: "tool.started",
      runId: "active",
      assistantRecordSeq: 4,
      toolCallId: "first",
      toolName: "read",
    });
    bus.publishStreaming({ type: "tool.output.delta", runId: "active", toolCallId: "first", delta: "new" });
    const liveTools = async (target: TestClient) => {
      const before = target.messages.length;
      target.send("state.resync", `resync-${before}`);
      await target.result(`resync-${before}`);
      return target.messages
        .slice(before)
        .filter(
          (message): message is Extract<ServerMessage, { type: "live.tools" }> =>
            message.type === "live.tools",
        )
        .at(-1)!.payload.tools;
    };
    expect(await liveTools(client)).toMatchObject([
      { toolCallId: "first", occurrence: 1, liveOutput: "one" },
      { toolCallId: "second", occurrence: 1, liveOutput: "two" },
      { toolCallId: "first", occurrence: 2, liveOutput: "new" },
    ]);
    const closed = new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
    client.close();
    await closed;
    const second = new TestClient(server);
    await second.ready();
    const restored = second.messages.find(
      (message): message is Extract<ServerMessage, { type: "live.tools" }> => message.type === "live.tools",
    )!;
    expect(restored.payload.tools).toHaveLength(3);
    bus.publish({ type: "tool.completed", runId: "active", toolCallId: "first" });
    expect(await liveTools(second)).toMatchObject([
      { toolCallId: "first", occurrence: 1 },
      { toolCallId: "second", occurrence: 1 },
    ]);
    bus.publish({ type: "run.finished", runId: "active", outcome: "failed", persisted: false });
    expect(await liveTools(second)).toEqual([]);
    second.close();
  });

  it("resynchronizes on demand and reports real history pagination", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    client.send("prompt.submit", "p", { text: "create history" });
    expect(await client.result("p")).toMatchObject({ type: "result" });
    client.send("history.load", "page", { fromRecordSeq: 1, limit: 1 });
    const page = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "page",
    )) as HistoryMessage;
    expect(page.payload).toMatchObject({ fromRecordSeq: 1, hasMore: true });
    expect(page.payload.records).toHaveLength(1);
    expect(await client.result("page")).toMatchObject({
      type: "result",
      payload: { current: true, hasMore: true },
    });
    client.send("history.load", "tail", { fromRecordSeq: 2, limit: 1 });
    const tail = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "tail",
    )) as HistoryMessage;
    expect(tail.payload).toMatchObject({ fromRecordSeq: 2, hasMore: true });
    expect(tail.payload.records).toHaveLength(1);
    expect(tail.payload.records[0]?.recordSeq).toBe(2);
    expect(tail.payload.records[0]?.recordSeq).not.toBe(page.payload.records[0]?.recordSeq);
    expect(await client.result("tail")).toMatchObject({
      type: "result",
      payload: { current: true, hasMore: true },
    });
    const before = client.messages.length;
    client.send("state.resync", "resync");
    expect(await client.result("resync")).toMatchObject({
      type: "result",
      payload: { resynchronized: true },
    });
    expect(
      client.messages
        .slice(before)
        .filter((message) => message.type === "history" && message.requestId === "sync"),
    ).toHaveLength(1);
    expect(fixture.runtime.controller.getSnapshot().status.kind).toBe("idle");
    client.close();
  });

  it("resends the active tool with its latest output and occurrence on reconnect", async () => {
    const { fixture, server } = await start();
    const first = new TestClient(server);
    await first.ready();
    const bus = fixture.runtime.controller.eventBus;
    bus.publish({ type: "run.started", runId: "fixture" });
    bus.publish({
      type: "tool.started",
      runId: "fixture",
      toolCallId: "same",
      toolName: "bash",
      assistantRecordSeq: 3,
    });
    bus.publish({ type: "tool.completed", runId: "fixture", toolCallId: "same" });
    bus.publish({
      type: "tool.started",
      runId: "fixture",
      toolCallId: "same",
      toolName: "bash",
      assistantRecordSeq: 5,
    });
    bus.publishStreaming({
      type: "tool.output.delta",
      runId: "fixture",
      toolCallId: "same",
      delta: "latest",
    });
    const closed = new Promise<void>((resolve) => first.socket.once("close", () => resolve()));
    first.close();
    await closed;
    const second = new TestClient(server);
    await second.ready();
    expect(second.messages.find((message) => message.type === "live.tools")).toMatchObject({
      payload: {
        tools: [{ toolCallId: "same", assistantRecordSeq: 5, occurrence: 2, liveOutput: "latest" }],
      },
    });
    second.close();
  });

  it("can pull a second Run that finishes during a history read", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    const original = fixture.runtime.controller.readHistory.bind(fixture.runtime.controller);
    const gate = deferred<void>();
    let reads = 0;
    fixture.runtime.controller.readHistory = async () => {
      const history = await original();
      if (++reads === 1) await gate.promise;
      return history;
    };
    client.send("prompt.submit", "first", { text: "first" });
    expect(await client.result("first")).toMatchObject({ type: "result" });
    client.send("history.load", "first-history", { fromRecordSeq: 1 });
    await vi.waitFor(() => expect(reads).toBe(1));
    client.send("prompt.submit", "second", { text: "second" });
    expect(await client.result("second")).toMatchObject({ type: "result" });
    gate.resolve();
    const first = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "first-history",
    )) as HistoryMessage;
    client.send("history.load", "second-history", { fromRecordSeq: first.payload.nextFromRecordSeq });
    const history = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "second-history",
    )) as HistoryMessage;
    expect(history.payload.records.filter((record) => record.type === "user_prompt")).toHaveLength(1);
    expect(history.payload.records.filter((record) => record.type === "assistant_message")).toHaveLength(1);
    client.close();
  });

  it("increments Session generation and discards a stale history response", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    const original = fixture.runtime.controller.readHistory.bind(fixture.runtime.controller);
    const gate = deferred<void>();
    let calls = 0;
    fixture.runtime.controller.readHistory = async () => {
      calls++;
      const history = await original();
      if (calls === 1) await gate.promise;
      return history;
    };
    client.send("history.load", "old", { fromRecordSeq: 1, limit: 10 });
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    client.send("session.new", "new");
    expect(await client.result("new")).toMatchObject({ type: "result" });
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.messages.some((message) => message.type === "history" && message.requestId === "old")).toBe(
      false,
    );
    await client.waitFor((message) => message.type === "snapshot" && message.sessionGeneration === 1);
    const newest = client.messages.filter((message) => message.type === "snapshot").at(-1) as SnapshotMessage;
    expect(newest.sessionGeneration).toBe(1);
    client.close();
  });
});

async function controllerHistory(
  controller: import("../../src/core/session-controller.js").SessionController,
) {
  return controller.readHistory();
}

function makeFileTurn(tool: "write" | "edit") {
  const message = doneTurn().message;
  const args =
    tool === "write"
      ? { path: "created.txt", content: "web" }
      : { path: "created.txt", old_string: "before", new_string: "web" };
  message.content = [
    {
      type: "toolCall",
      id: "write-1",
      name: tool,
      rawArguments: JSON.stringify(args),
      parse: { status: "parsed", arguments: args },
    },
  ];
  message.stopReason = "toolUse";
  return message;
}
