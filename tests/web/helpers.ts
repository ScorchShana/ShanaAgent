import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { bootstrap } from "../../src/bootstrap.js";
import { createAgentSession } from "../../src/core/agent-loop.js";
import type { BusEvent } from "../../src/core/events.js";
import type { AgentRuntime, RuntimeWarning } from "../../src/application.js";
import type { StreamTurnOptions, TurnResult } from "../../src/llm/model-service.js";
import { SessionStore } from "../../src/sessions/session-store.js";
import type { ServerMessage } from "../../src/web/protocol.js";
import type { WebServer } from "../../src/web/server.js";
import { makeAssistantMessage } from "../sessions/helpers.js";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function doneTurn(text = "done"): TurnResult {
  const message = makeAssistantMessage([], text);
  return {
    attempts: 1,
    message,
    stopReason: message.stopReason,
    usage: message.usage,
    text,
    thinking: "",
    truncated: false,
    toolCalls: [],
  };
}

export async function makeRuntime(options: { maxTokens?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shana-web-"));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(home, ".shana"), { recursive: true });
  const apiKey = "sk-web-test-key-000000000000";
  fs.writeFileSync(
    path.join(home, ".shana", "model.json"),
    JSON.stringify({
      current: { provider: "fake", model: "fake-model" },
      providers: {
        fake: {
          api: "openai-completions",
          baseUrl: "https://fake.test",
          apiKey,
          models: [{ id: "fake-model", contextWindow: 10000, maxTokens: options.maxTokens ?? 1000 }],
        },
      },
    }),
  );
  const result = bootstrap({ homeDir: home, cwd: workspace });
  const warnings: RuntimeWarning[] = [{ kind: "settings_warning", message: `startup ${apiKey}` }];
  let warningHandler: ((warning: RuntimeWarning) => void) | undefined;
  let stream: (options: StreamTurnOptions) => Promise<TurnResult> = async () => doneTurn();
  const session = await createAgentSession({
    store: new SessionStore({ sessionsDir: result.sessionsDir }),
    workspaceId: result.workspace.id,
    workspaceRoot: workspace,
    skillsRoot: path.join(result.shanaDir, "skills"),
    modelConfigPath: path.join(result.shanaDir, "model.json"),
    getModel: () => {
      if (result.modelConfig.status !== "ok") throw new Error(result.modelConfig.message);
      return result.modelConfig.current;
    },
    getSettings: () => result.settings,
    modelService: { streamTurn: (options) => stream(options) },
    diagnostics: result.diagnostics,
    systemPrompt: result.prompts.system,
    environment: `Workspace: ${workspace}`,
  });
  const redact = (text: string): string => text.replaceAll(apiKey, "[redacted]");
  const runtime: AgentRuntime = {
    controller: session.controller,
    acknowledgeUnknownSideEffects: session.acknowledgeUnknownSideEffects,
    redact,
    startupWarnings: warnings,
    setWarningHandler(handler) {
      if (warningHandler) throw new Error("Warning handler already set");
      warningHandler = handler;
    },
  };
  return {
    runtime,
    root,
    workspacePath: workspace,
    apiKey,
    events: [] as BusEvent[],
    setStream(next: (options: StreamTurnOptions) => Promise<TurnResult>) {
      stream = next;
    },
    warn(next: RuntimeWarning) {
      warningHandler?.(next);
    },
    async cleanup(server?: WebServer) {
      await server?.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export class TestClient {
  readonly socket: WebSocket;
  readonly messages: ServerMessage[] = [];
  private cursor = 0;
  private readonly opened: Promise<void>;

  constructor(
    server: WebServer,
    options: { token?: string; protocols?: string[]; headers?: Record<string, string>; query?: string } = {},
  ) {
    this.socket = new WebSocket(
      `${server.webUrl}${options.query ?? ""}`,
      options.protocols ?? [server.authSubprotocol, options.token ?? server.token],
      {
        headers: { Origin: `http://127.0.0.1:${server.port}`, ...options.headers },
      },
    );
    this.opened = new Promise((resolve, reject) => {
      this.socket.once("open", resolve);
      this.socket.once("error", reject);
    });
    this.socket.on("message", (data) => this.messages.push(JSON.parse(data.toString()) as ServerMessage));
  }

  async ready(): Promise<void> {
    await this.opened;
    await this.waitFor((message) => message.type === "history" && message.requestId === "sync");
  }

  send(type: string, requestId: string, payload?: unknown, generation?: number | null): void {
    const sessionGeneration = ["state.resync", "session.list", "service.exit"].includes(type)
      ? undefined
      : generation === null
        ? undefined
        : (generation ??
          this.messages.findLast((message) => message.type === "snapshot")?.sessionGeneration ??
          0);
    this.socket.send(
      JSON.stringify({
        v: 1,
        type,
        requestId,
        sessionGeneration,
        ...(payload === undefined ? {} : { payload }),
      }),
    );
  }

  async waitFor(predicate: (message: ServerMessage) => boolean): Promise<ServerMessage> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      while (this.cursor < this.messages.length) {
        const message = this.messages[this.cursor++]!;
        if (predicate(message)) return message;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for WebSocket message; received ${JSON.stringify(this.messages)}`);
  }

  async result(requestId: string): Promise<ServerMessage & { type: "result" | "error" }> {
    return (await this.waitFor(
      (message) => (message.type === "result" || message.type === "error") && message.requestId === requestId,
    )) as ServerMessage & { type: "result" | "error" };
  }

  close(): void {
    this.socket.close();
  }
}
