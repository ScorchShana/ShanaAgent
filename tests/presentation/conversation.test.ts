import { describe, expect, it } from "vitest";
import {
  groupConversationByRun,
  projectConversation,
  type ConversationItem,
  type ConversationRecord,
  type ConversationToolExecution,
} from "../../src/presentation/conversation.js";

const ts = "2026-11-25T00:00:00.000Z";
const assistant = (
  recordSeq: number,
  runId: string,
  content: Array<Record<string, unknown>>,
  stopReason = "stop",
): ConversationRecord =>
  ({
    recordSeq,
    ts,
    type: "assistant_message",
    runId,
    message: { stopReason, content },
  }) as ConversationRecord;
const result = (
  recordSeq: number,
  assistantRecordSeq: number,
  toolCallId: string,
  content = "file body",
  runId = "r1",
  toolName = "read",
): ConversationRecord => ({
  recordSeq,
  ts,
  type: "tool_result",
  runId,
  assistantRecordSeq,
  toolCallId,
  toolName,
  status: "success",
  content,
});

describe("projectConversation", () => {
  it("retains completed thinking inside its assistant block", () => {
    const items = projectConversation([
      assistant(1, "r1", [
        { type: "thinking", thinking: "reason" },
        { type: "text", text: "answer" },
      ]),
    ]);
    expect(items).toMatchObject([{ kind: "assistant", thinking: "reason", text: "answer" }]);
  });

  it("pairs tool-only assistants with results and does not duplicate them", () => {
    const call = {
      type: "toolCall",
      id: "c1",
      name: "read",
      rawArguments: '{"path":"a.txt"}',
      parse: { status: "parsed", arguments: { path: "a.txt" } },
    };
    const items = projectConversation([assistant(1, "r1", [call]), result(2, 1, "c1")]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "assistant",
      text: "",
      tools: [
        {
          id: "tool-1-c1",
          argumentsText: "path=a.txt offset=1 limit=2000",
          result: "file body",
          status: "success",
        },
      ],
    });
  });

  it("keeps cross-Run call ids separate and renders orphan results", () => {
    const call = {
      type: "toolCall",
      id: "same",
      name: "read",
      rawArguments: "{}",
      parse: { status: "parsed", arguments: {} },
    };
    const items = projectConversation([
      assistant(1, "r1", [call]),
      result(2, 1, "same", "first"),
      assistant(3, "r2", [call]),
      result(4, 3, "same", "second", "r2"),
      result(5, 99, "orphan", "lost owner"),
    ]);
    expect(items.filter((item) => item.kind === "assistant").map((item) => item.tools[0]?.result)).toEqual([
      "first",
      "second",
    ]);
    expect(items.at(-1)).toMatchObject({ kind: "tool", tool: { result: "lost owner" } });
  });

  it("inserts the next Turn attempt after prior tools and before the next persisted Turn", () => {
    const call = {
      type: "toolCall",
      id: "c1",
      name: "read",
      rawArguments: "{}",
      parse: { status: "parsed", arguments: {} },
    };
    const items = projectConversation(
      [assistant(1, "r1", [call]), result(2, 1, "c1"), assistant(3, "r1", [{ type: "text", text: "old" }])],
      [{ runId: "r1", turn: 2, attempt: 1, status: "streaming", text: "new", thinking: "" }],
      { currentRunId: "r1" },
    );
    expect(
      items.map((item) =>
        item.kind === "assistant"
          ? `assistant-${item.turn}`
          : item.kind === "attempt"
            ? `attempt-${item.turn}`
            : item.kind,
      ),
    ).toEqual(["assistant-1", "attempt-2", "assistant-2"]);
  });

  it("orders failed retries before the authoritative answer and preserves explicit occurrence ids", () => {
    const items = projectConversation(
      [assistant(1, "r1", [{ type: "text", text: "saved" }])],
      [
        { runId: "r1", turn: 1, attempt: 1, occurrence: 1, status: "completed", text: "saved", thinking: "" },
        {
          runId: "r1",
          turn: 1,
          attempt: 1,
          occurrence: 2,
          status: "failed",
          text: "bad",
          thinking: "",
        },
        {
          runId: "r1",
          turn: 1,
          attempt: 1,
          occurrence: 3,
          status: "streaming",
          text: "good",
          thinking: "",
        },
      ],
      { currentRunId: "r1" },
    );
    expect(items.map((item) => item.id)).toEqual(["attempt-r1-1-1-2", "attempt-r1-1-1-3", "assistant-1"]);
    expect(items[0]).toMatchObject({ kind: "attempt", failed: true, text: "bad" });
  });

  it("keeps unknown terminal fragments visible until History can supersede them", () => {
    const items = projectConversation(
      [],
      [{ runId: "r1", turn: 1, attempt: 1, occurrence: 1, status: "unknown", text: "partial", thinking: "" }],
      {},
      [
        {
          runId: "r1",
          toolCallId: "c1",
          assistantRecordSeq: 2,
          toolName: "read",
          occurrence: 1,
          status: "unknown",
          liveOutput: "stale",
        },
      ],
    );
    expect(items).toMatchObject([
      {
        kind: "tool",
        tool: { id: "tool-2-c1", status: "unknown", liveOutput: undefined },
      },
      { kind: "attempt", id: "attempt-r1-1-1-1", status: "unknown", text: "partial" },
    ]);
    expect(
      projectConversation(
        [assistant(2, "r1", [{ type: "text", text: "authoritative" }])],
        [
          {
            runId: "r1",
            turn: 1,
            attempt: 1,
            occurrence: 1,
            status: "unknown",
            text: "partial",
            thinking: "",
          },
        ],
      ).map((item) => item.id),
    ).toEqual(["assistant-2"]);
  });

  it("hides aborted and cancelled thinking and drops empty cancelled attempts", () => {
    const items = projectConversation(
      [
        assistant(
          1,
          "r1",
          [
            { type: "thinking", thinking: "secret" },
            { type: "text", text: "partial" },
          ],
          "aborted",
        ),
        { recordSeq: 2, ts, type: "run_finished", runId: "r1", outcome: "cancelled" },
      ],
      [{ runId: "r1", turn: 2, attempt: 1, status: "cancelled", text: "", thinking: "secret" }],
      { lastRunId: "r1", lastRunOutcome: "cancelled" },
    );
    expect(items[0]).toMatchObject({ kind: "assistant", thinking: "", cancelled: true });
    expect(items.some((item) => item.kind === "attempt")).toBe(false);
    expect(items.at(-1)).toMatchObject({ kind: "outcome", text: "已取消" });
  });

  it("deduplicates records and keeps stable ordering", () => {
    const user: ConversationRecord = { recordSeq: 1, ts, type: "user_prompt", text: "hello" };
    const items = projectConversation([user, assistant(2, "r1", [{ type: "text", text: "answer" }]), user]);
    expect(items.map((item) => item.id)).toEqual(["user-1", "assistant-2"]);
  });
});

describe("projectConversation tool executions", () => {
  const call = (
    id: string,
    name: string,
    args: Record<string, unknown> = {},
    rawArguments = JSON.stringify(args),
  ): Record<string, unknown> => ({
    type: "toolCall",
    id,
    name,
    rawArguments,
    parse: { status: "parsed", arguments: args },
  });
  const execution = (overrides: Partial<ConversationToolExecution> = {}): ConversationToolExecution => ({
    runId: "r1",
    toolCallId: "c1",
    assistantRecordSeq: 1,
    toolName: "read",
    turn: 1,
    status: "running",
    ...overrides,
  });

  it("keeps the later call's expansion key through result arrival, resync and earlier pagination", () => {
    const first = assistant(1, "r1", [call("same", "read")]);
    const second = assistant(3, "r1", [call("same", "read")]);
    const outcome = result(4, 3, "same", "second result");
    const active = execution({ toolCallId: "same", assistantRecordSeq: 3, turn: 2 });
    const options = { partialBeforeRunId: "r1", partialBeforeTurnOffset: 1 };
    const tools = (items: ReturnType<typeof projectConversation>) =>
      items.flatMap((item) =>
        item.kind === "tool" ? [item.tool] : item.kind === "assistant" ? item.tools : [],
      );
    const [live] = tools(projectConversation([], [], options, [active]));
    const expanded = new Map([[live!.id, true]]);
    for (const items of [
      projectConversation([outcome], [], options, [active]),
      projectConversation([second, outcome], [], options),
    ]) {
      expect(tools(items)).toHaveLength(1);
      expect(expanded.get(tools(items)[0]!.id)).toBe(true);
    }
    const [earlier, later] = tools(
      projectConversation([first, result(2, 1, "same", "first result"), second, outcome]),
    );
    expect(expanded.has(earlier!.id)).toBe(false);
    expanded.set(earlier!.id, false);
    expect(expanded.get(later!.id)).toBe(true);
  });

  it("merges a transient occurrence into its persisted assistant without duplicating it", () => {
    const items = projectConversation([assistant(1, "r1", [call("c1", "read", { path: "a.txt" })])], [], {}, [
      execution({ liveOutput: "tail" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "assistant",
      tools: [
        {
          id: "tool-1-c1",
          status: "running",
          liveOutput: "tail",
        },
      ],
    });
  });

  it("matches repeated call ids by assistant record across Turns and Runs", () => {
    const items = projectConversation(
      [
        assistant(1, "r1", [call("same", "read")]),
        result(2, 1, "same", "first"),
        assistant(3, "r1", [call("same", "read")]),
        assistant(4, "r2", [call("same", "read")]),
      ],
      [],
      {},
      [
        execution({ toolCallId: "same", turn: 1, status: "finalizing" }),
        execution({ toolCallId: "same", assistantRecordSeq: 3, turn: 2, liveOutput: "second" }),
        execution({
          runId: "r2",
          toolCallId: "same",
          assistantRecordSeq: 4,
          turn: 1,
          liveOutput: "other run",
        }),
      ],
    );
    const tools = items.flatMap((item) => (item.kind === "assistant" ? item.tools : []));
    expect(tools).toMatchObject([
      { id: "tool-1-same", result: "first", liveOutput: undefined },
      { id: "tool-3-same", liveOutput: "second" },
      { id: "tool-4-same", liveOutput: "other run" },
    ]);
    expect(items.filter((item) => item.kind === "tool")).toEqual([]);
  });

  it("matches by assistant record when the inferred Turn is missing", () => {
    const items = projectConversation(
      [assistant(1, "r1", [call("same", "read")]), assistant(3, "r1", [call("same", "read")])],
      [],
      {},
      [
        execution({ toolCallId: "same", turn: undefined, status: "finalizing" }),
        execution({ toolCallId: "same", assistantRecordSeq: 3, turn: undefined, liveOutput: "second" }),
      ],
    );
    const tools = items.flatMap((item) => (item.kind === "assistant" ? item.tools : []));
    expect(tools).toMatchObject([
      { id: "tool-1-same", status: "finalizing" },
      { id: "tool-3-same", liveOutput: "second" },
    ]);
  });

  it("lets an empty persisted result override live output and keeps finalizing non-success", () => {
    const items = projectConversation(
      [assistant(1, "r1", [call("done", "read"), call("finishing", "read")]), result(2, 1, "done", "")],
      [],
      {},
      [
        execution({ toolCallId: "done", liveOutput: "stale" }),
        execution({ toolCallId: "finishing", status: "finalizing", liveOutput: "stale" }),
      ],
    );
    expect(items[0]).toMatchObject({
      kind: "assistant",
      tools: [
        { status: "success", result: "", liveOutput: undefined },
        { status: "finalizing", result: undefined, liveOutput: undefined },
      ],
    });
  });

  it("does not consume a started occurrence for truncated or aborted calls", () => {
    const items = projectConversation(
      [
        assistant(1, "r1", [call("same", "read")], "length"),
        assistant(2, "r1", [call("same", "read")], "aborted"),
        assistant(3, "r1", [call("same", "read")]),
      ],
      [],
      {},
      [execution({ toolCallId: "same", assistantRecordSeq: 3, turn: 3, liveOutput: "real" })],
    );
    const tools = items.flatMap((item) => (item.kind === "assistant" ? item.tools : []));
    expect(tools).toMatchObject([
      { id: "tool-1-same", status: "queued", liveOutput: undefined },
      { id: "tool-2-same", status: "queued", liveOutput: undefined },
      { id: "tool-3-same", status: "running", liveOutput: "real" },
    ]);
    expect(items.filter((item) => item.kind === "tool")).toEqual([]);
  });

  it("creates a transient tool item until authoritative History arrives", () => {
    const items = projectConversation([], [], { currentRunId: "r1" }, [execution({ liveOutput: "working" })]);
    expect(items).toMatchObject([
      {
        kind: "tool",
        runId: "r1",
        turn: 1,
        tool: {
          id: "tool-1-c1",
          toolName: "read",
          status: "running",
          argumentsText: "等待同步",
          liveOutput: "working",
        },
      },
    ]);
  });

  it("uses TUI field defaults and quoting instead of a generic JSON dump", () => {
    const items = projectConversation([
      assistant(1, "r1", [
        call("read", "read", { path: "a b.txt" }),
        call("glob", "glob", { pattern: "*.ts" }),
        call("grep", "grep", { pattern: 'say "hi"', path: "src", glob: "*.ts" }),
        call("custom", "custom", { count: 2, query: "two words" }),
      ]),
    ]);
    expect(items[0]).toMatchObject({
      kind: "assistant",
      tools: [
        { argumentsText: 'path="a b.txt" offset=1 limit=2000' },
        { argumentsText: "pattern=*.ts path=." },
        { argumentsText: 'pattern="say \\"hi\\"" path=src glob=*.ts limit=100' },
        { argumentsText: 'count=2 query="two words"' },
      ],
    });
  });

  it("keeps bash commands separate from generic summaries and reports parse failures", () => {
    const invalid = {
      type: "toolCall",
      id: "bad",
      name: "read",
      rawArguments: "{bad",
      parse: { status: "invalid", error: "invalid JSON" },
    };
    const items = projectConversation([
      assistant(1, "r1", [call("bash", "bash", { command: "printf 'a\\nb'\necho done" }), invalid]),
    ]);
    expect(items[0]).toMatchObject({
      kind: "assistant",
      tools: [
        {
          argumentsText: "",
          command: "printf 'a\\nb'\necho done",
          commandPreview: "printf 'a\\nb' echo done",
        },
        { argumentsText: "参数解析失败", command: undefined },
      ],
    });
  });

  it("does not apply an old Run outcome to a new Run attempt", () => {
    const items = projectConversation(
      [],
      [{ runId: "r2", turn: 1, attempt: 1, status: "streaming", text: "new", thinking: "" }],
      { currentRunId: "r2", lastRunId: "r1", lastRunOutcome: "failed" },
    );
    expect(items[0]).toMatchObject({ kind: "attempt", runId: "r2", failed: false });
  });
});

describe("groupConversationByRun", () => {
  const turn = (id: string, runId: string, number: number): ConversationItem => ({
    id,
    kind: "assistant",
    runId,
    turn: number,
    text: `turn ${number}`,
    thinking: "",
    tools: [],
    status: "stop",
    failed: false,
    cancelled: false,
  });

  it("groups all Turns of one Run while keeping user bubbles and other Runs separate", () => {
    const blocks = groupConversationByRun([
      { id: "user-1", kind: "user", runId: "r1", text: "hello", ts },
      turn("a1", "r1", 1),
      {
        id: "attempt-r1-2-1-1",
        kind: "attempt",
        runId: "r1",
        turn: 2,
        attempt: 1,
        text: "working",
        thinking: "",
        tools: [],
        status: "streaming",
        failed: false,
        cancelled: false,
      },
      { id: "outcome-2", kind: "outcome", runId: "r1", text: "已取消" },
      turn("a2", "r2", 1),
    ]);
    expect(blocks.map((block) => block.kind)).toEqual(["item", "run", "run"]);
    expect(blocks[0]).toMatchObject({ kind: "item", item: { kind: "user" } });
    expect(blocks[1]).toMatchObject({
      kind: "run",
      runId: "r1",
      items: [{ id: "a1" }, { id: "attempt-r1-2-1-1" }, { id: "outcome-2" }],
    });
    expect(blocks[2]).toMatchObject({ kind: "run", runId: "r2", items: [{ id: "a2" }] });
  });

  it("groups owned interruptions but leaves unowned notices and checkpoints standalone", () => {
    const blocks = groupConversationByRun([
      { id: "owned", kind: "notice", runId: "r1", text: "interrupted" },
      { id: "global", kind: "notice", text: "warning" },
      { id: "checkpoint", kind: "notice", text: "compacted" },
    ]);
    expect(blocks).toMatchObject([
      { kind: "run", runId: "r1", items: [{ id: "owned" }] },
      { kind: "item", item: { id: "global" } },
      { kind: "item", item: { id: "checkpoint" } },
    ]);
  });

  it("appends one active empty Run when no assistant or tool has arrived", () => {
    const blocks = groupConversationByRun([{ id: "user-1", kind: "user", text: "hello", ts }], {
      currentRunId: "r1",
    });
    expect(blocks).toMatchObject([
      { kind: "item", item: { kind: "user" } },
      { kind: "run", runId: "r1", items: [] },
    ]);
  });
});
