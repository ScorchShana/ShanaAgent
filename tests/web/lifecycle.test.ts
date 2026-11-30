import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunFinishedEvent } from "../../src/core/events.js";
import { TurnError, type TurnResult } from "../../src/llm/model-service.js";
import type { StoredToolCall } from "../../src/sessions/records.js";
import { WebServer } from "../../src/web/server.js";
import { deferred, doneTurn, makeRuntime, TestClient } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(options: { maxTokens?: number } = {}) {
  const fixture = await makeRuntime(options);
  const server = new WebServer(fixture.runtime, {
    port: 0,
    token: "lifecycle-test-token-0123456789abcdef",
    workspacePath: fixture.workspacePath,
  });
  cleanups.push(() => fixture.cleanup(server));
  await server.start();
  fixture.runtime.controller.eventBus.subscribe((event) => fixture.events.push(event));
  return { fixture, server };
}

function waitForClose(socket: TestClient["socket"]): Promise<void> {
  if (socket.readyState === 3) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

describe("Web lifecycle", () => {
  it("does not cancel a Run on disconnect and reconnects without duplicate submission", async () => {
    const { fixture, server } = await start();
    const gate = deferred<void>();
    fixture.setStream(async () => {
      await gate.promise;
      return doneTurn();
    });
    const first = new TestClient(server);
    await first.ready();
    first.send("prompt.submit", "p", { text: "continue after refresh" });
    await first.waitFor((message) => message.type === "event" && message.payload.type === "run.started");
    first.close();
    await waitForClose(first.socket);
    expect(fixture.runtime.controller.getSnapshot().status.kind).toBe("running");

    const second = new TestClient(server);
    await second.ready();
    expect(second.messages.find((message) => message.type === "snapshot")?.payload.status.kind).toBe(
      "running",
    );
    gate.resolve();
    await second.waitFor((message) => message.type === "event" && message.payload.type === "run.finished");
    const history = await fixture.runtime.controller.readHistory();
    expect(history?.records.filter((record) => record.type === "user_prompt")).toHaveLength(1);
    second.close();
  });

  it("cancels through the protocol and persists one terminal outcome", async () => {
    const { fixture, server } = await start();
    fixture.setStream(
      ({ signal }) =>
        new Promise<import("../../src/llm/model-service.js").TurnResult>((_resolve, reject) => {
          const abort = () => reject(new Error("cancelled"));
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        }),
    );
    const client = new TestClient(server);
    await client.ready();
    client.send("prompt.submit", "p", { text: "long run" });
    await client.waitFor((message) => message.type === "event" && message.payload.type === "run.started");
    client.send("run.cancel", "cancel");
    expect(await client.result("cancel")).toMatchObject({ type: "result" });
    const finished = await client.waitFor(
      (message) => message.type === "event" && message.payload.type === "run.finished",
    );
    expect(finished).toMatchObject({ type: "event", payload: { outcome: "cancelled" } });
    expect(await client.result("p")).toMatchObject({ type: "result", payload: "cancelled" });
    expect(fixture.events.filter((event) => event.type === "run.finished")).toHaveLength(1);
    const history = await fixture.runtime.controller.readHistory();
    expect(history?.records.filter((record) => record.type === "run_finished")).toHaveLength(1);
    client.close();
  });

  it("waits for active Run cleanup on shutdown and releases the Session lock", async () => {
    const { fixture, server } = await start();
    const finished = deferred<RunFinishedEvent>();
    fixture.runtime.controller.eventBus.subscribe((event) => {
      if (event.type === "run.finished") finished.resolve(event);
    });
    fixture.setStream(
      ({ signal }) =>
        new Promise<import("../../src/llm/model-service.js").TurnResult>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("shutdown")), { once: true });
        }),
    );
    const client = new TestClient(server);
    await client.ready();
    client.send("prompt.submit", "p", { text: "shutdown during run" });
    await client.waitFor((message) => message.type === "event" && message.payload.type === "run.started");
    await server.close();
    expect((await finished.promise).outcome).toBe("cancelled");
    expect(fixture.events.filter((event) => event.type === "run.finished")).toHaveLength(1);
    expect(
      fs
        .readdirSync(fixture.root, { recursive: true })
        .some((name) => String(name).endsWith(".session.lock")),
    ).toBe(false);
    await server.close();
  });

  it("waits for active compaction cleanup on shutdown", async () => {
    const { fixture, server } = await start({ maxTokens: 8192 });
    const entered = deferred<void>();
    let calls = 0;
    fixture.setStream(({ signal }) => {
      if (calls++ < 2) return Promise.resolve(doneTurn("compressible"));
      entered.resolve();
      return new Promise<TurnResult>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new TurnError("cancelled", "shutdown")), {
          once: true,
        });
      });
    });
    const client = new TestClient(server);
    await client.ready();
    client.send("prompt.submit", "p", { text: "create history" });
    expect(await client.result("p")).toMatchObject({ type: "result" });
    client.send("prompt.submit", "p2", { text: "create a retained turn" });
    expect(await client.result("p2")).toMatchObject({ type: "result" });
    client.send("compact", "compact");
    await client.waitFor(
      (message) => message.type === "event" && message.payload.type === "compaction.started",
    );
    await entered.promise;
    await server.close();
    expect(fixture.events.find((event) => event.type === "compaction.finished")).toMatchObject({
      type: "compaction.finished",
      status: "cancelled",
    });
    expect(
      fs
        .readdirSync(fixture.root, { recursive: true })
        .some((name) => String(name).endsWith(".session.lock")),
    ).toBe(false);
  });

  it("terminates a managed Shell child when the service closes", async () => {
    const timings: Record<string, number> = {};
    const { fixture, server } = await start();
    const args = {
      command: `node -e "require('fs').writeFileSync('child.pid', String(process.pid)); setInterval(() => {}, 1000)"`,
    };
    const call: StoredToolCall = {
      type: "toolCall",
      id: "bash-child",
      name: "bash",
      rawArguments: JSON.stringify(args),
      parse: { status: "parsed", arguments: args },
    };
    fixture.setStream(async () => {
      const turn = doneTurn();
      turn.message.content = [call];
      turn.message.stopReason = "toolUse";
      turn.stopReason = "toolUse";
      turn.toolCalls = [call];
      return turn;
    });
    const client = new TestClient(server);
    await client.ready();
    client.send("mode.set", "full", { mode: "full" });
    expect(await client.result("full")).toMatchObject({ type: "result" });
    const pidPath = path.join(fixture.root, "workspace", "child.pid");
    try {
      const launch = performance.now();
      client.send("prompt.submit", "p", { text: "start a managed child" });
      await client.waitFor((message) => message.type === "event" && message.payload.type === "tool.started");
      timings.toolStarted = Math.round(performance.now() - launch);
      await vi.waitFor(() => expect(fs.existsSync(pidPath)).toBe(true));
      timings.childStarted = Math.round(performance.now() - launch);
      const pid = Number(fs.readFileSync(pidPath, "utf8"));
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      const close = performance.now();
      await server.close();
      timings.serverClose = Math.round(performance.now() - close);
      expect(fixture.events.find((event) => event.type === "run.finished")).toMatchObject({
        type: "run.finished",
        outcome: "cancelled",
      });
      expect(fixture.events.some((event) => event.type === "tool.completed")).toBe(true);
      const confirm = performance.now();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      timings.exitConfirmation = Math.round(performance.now() - confirm);
    } finally {
      if (process.env.SHANA_WEB_LIFECYCLE_TIMINGS)
        process.stdout.write(`Web lifecycle timing (ms) ${JSON.stringify(timings)}\n`);
      await server.close();
    }
  });

  it("cleans up once when listening fails", async () => {
    const fixture = await makeRuntime();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("missing blocker address");
    const exit = vi.spyOn(fixture.runtime.controller, "exit");
    const server = new WebServer(fixture.runtime, {
      port: address.port,
      workspacePath: fixture.workspacePath,
    });
    cleanups.push(() => fixture.cleanup(server));
    try {
      await expect(server.start()).rejects.toThrow();
      expect(exit).toHaveBeenCalledTimes(1);
      expect(() => fixture.runtime.controller.readHistory()).toThrow("Session is closed");
      await server.close();
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("closes the service through the protocol after returning a result", async () => {
    const { fixture, server } = await start();
    const client = new TestClient(server);
    await client.ready();
    client.send("service.exit", "exit");
    expect(await client.result("exit")).toMatchObject({ type: "result", payload: null });
    await server.waitUntilClose();
    await waitForClose(client.socket);
    expect(() => fixture.runtime.controller.readHistory()).toThrow("Session is closed");
    expect(
      fs
        .readdirSync(fixture.root, { recursive: true })
        .some((name) => String(name).endsWith(".session.lock")),
    ).toBe(false);
  });

  it("takes over warnings once and replays startup warnings once per connection", async () => {
    const { fixture, server } = await start();
    const first = new TestClient(server);
    await first.ready();
    expect(first.messages.filter((message) => message.type === "warning")).toHaveLength(1);
    fixture.warn({ kind: "compaction_failed", message: "live warning" });
    await first.waitFor((message) => message.type === "warning");
    expect(first.messages.filter((message) => message.type === "warning")).toHaveLength(2);
    expect(() => fixture.runtime.setWarningHandler(() => {})).toThrow("already set");
    first.close();
    await waitForClose(first.socket);

    const second = new TestClient(server);
    await second.ready();
    expect(second.messages.filter((message) => message.type === "warning")).toHaveLength(1);
    second.close();
  });
});
