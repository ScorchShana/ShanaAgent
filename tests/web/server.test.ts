import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventMessage, HistoryMessage, SnapshotMessage } from "../../src/web/protocol.js";
import { WebServer } from "../../src/web/server.js";
import { deferred, doneTurn, makeRuntime, TestClient } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
  const fixture = await makeRuntime();
  const server = new WebServer(fixture.runtime, { port: 0, token: "test-web-token-0123456789abcdef" });
  cleanups.push(() => fixture.cleanup(server));
  await server.start();
  fixture.runtime.controller.eventBus.subscribe((event) => fixture.events.push(event));
  return { fixture, server };
}

describe("WebServer integration", () => {
  it("synchronizes hello, warnings, snapshot, history and a barrier", async () => {
    const { server } = await start();
    const client = new TestClient(server);
    await client.ready();
    expect(client.messages.slice(0, 5).map((message) => message.type)).toEqual([
      "hello",
      "warning",
      "snapshot",
      "history",
      "snapshot",
    ]);
    expect(JSON.stringify(client.messages)).not.toContain(server.token);
    expect(JSON.stringify(client.messages)).toContain("[redacted]");
    expect(server.url).toContain(`#token=${server.token}`);
    expect(server.webUrl).not.toContain(server.token);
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
    expect(delta.payload).toMatchObject({ type: "llm.text.delta", delta: "hello web" });
    const history = (await client.waitFor(
      (message) => message.type === "history" && message.requestId !== "sync",
    )) as HistoryMessage;
    expect(history.payload.records.some((record) => record.type === "assistant_message")).toBe(true);
    expect(await client.result("p")).toMatchObject({ type: "result", payload: "completed" });
    const snapshot = client.messages.find(
      (message) => message.type === "snapshot" && message.payload.lastRun?.outcome === "completed",
    );
    expect(snapshot).toMatchObject({ type: "snapshot", payload: { accumulatedText: "hello web" } });
    client.close();
  });

  it("resolves a real pending write approval exactly once", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    client.send("mode.set", "mode", { mode: "confirm" });
    await client.result("mode");
    let turn = 0;
    fixture.setStream(async () => {
      if (turn++ === 0) {
        const message = makeWriteTurn();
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
    client.send("approval.resolve", "allow", { approvalId: requested.payload.approvalId, decision: "once" });
    expect(await client.result("allow")).toMatchObject({ type: "result" });
    expect(await client.result("p")).toMatchObject({ type: "result", payload: "completed" });
    client.send("approval.resolve", "late", { approvalId: requested.payload.approvalId, decision: "once" });
    expect(await client.result("late")).toMatchObject({ type: "error", payload: { code: "INVALID_STATE" } });
    expect(fixture.events.filter((event) => event.type === "permission.resolved")).toHaveLength(1);
    client.close();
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

  it("refreshes again when a second Run finishes during a history read", async () => {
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
    await vi.waitFor(() => expect(reads).toBe(1));
    client.send("prompt.submit", "second", { text: "second" });
    expect(await client.result("second")).toMatchObject({ type: "result" });
    gate.resolve();
    const history = (await client.waitFor(
      (message) => message.type === "history" && message.requestId === "history:8",
    )) as HistoryMessage;
    expect(history.payload.records.filter((record) => record.type === "user_prompt")).toHaveLength(2);
    expect(history.payload.records.filter((record) => record.type === "assistant_message")).toHaveLength(2);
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

function makeWriteTurn() {
  const message = doneTurn().message;
  message.content = [
    {
      type: "toolCall",
      id: "write-1",
      name: "write",
      rawArguments: JSON.stringify({ path: "created.txt", content: "web" }),
      parse: { status: "parsed", arguments: { path: "created.txt", content: "web" } },
    },
  ];
  message.stopReason = "toolUse";
  return message;
}
