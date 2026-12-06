export interface ConversationRecordBase {
  recordSeq: number;
  ts: string;
}

export interface ConversationToolCall {
  type: "toolCall";
  id: string;
  name: string;
  rawArguments: string;
  parse?: { status: string; arguments?: Record<string, unknown>; error?: string };
}

export type ConversationRecord =
  | (ConversationRecordBase & { type: "user_prompt"; text: string; runId?: string })
  | (ConversationRecordBase & {
      type: "assistant_message";
      runId: string;
      message: {
        stopReason?: string;
        content: Array<{ type: string; text?: string; thinking?: string } | ConversationToolCall>;
      };
    })
  | (ConversationRecordBase & {
      type: "tool_result";
      runId: string;
      assistantRecordSeq: number;
      toolCallId: string;
      toolName: string;
      status: string;
      content: string;
      hasPriorContent?: boolean;
      image?: { mimeType: string; width: number; height: number };
    })
  | (ConversationRecordBase & { type: "record_ref"; runId?: string; recordType: string })
  | (ConversationRecordBase & { type: "run_finished"; runId: string; outcome: string; error?: string })
  | (ConversationRecordBase & { type: "checkpoint"; summary: string })
  | (ConversationRecordBase & {
      type: "interruption";
      reason: string;
      detail?: string;
      runId?: string;
      toolCallId?: string;
    })
  | (ConversationRecordBase & { type: "run_started"; runId: string });

export interface ConversationAttempt {
  runId: string;
  turn: number;
  attempt: number;
  occurrence?: number;
  status: "streaming" | "failed" | "completed" | "cancelled" | "unknown";
  text: string;
  thinking: string;
}

interface ItemBase {
  id: string;
  runId?: string;
  turn?: number;
}

export interface ConversationToolExecution {
  runId: string;
  toolCallId: string;
  assistantRecordSeq: number;
  toolName: string;
  turn?: number;
  status: "running" | "finalizing" | "cancelled" | "unknown";
  liveOutput?: string;
}

export interface ConversationTool {
  id: string;
  call?: ConversationToolCall;
  toolName: string;
  status: string;
  argumentsText: string;
  command?: string;
  commandPreview?: string;
  result?: string;
  liveOutput?: string;
  recordSeq?: number;
  hasPriorContent?: boolean;
  image?: { mimeType: string; width: number; height: number };
}

export interface ConversationTurn extends ItemBase {
  kind: "assistant" | "attempt";
  ts?: string;
  text: string;
  thinking: string;
  tools: ConversationTool[];
  status: string;
  attempt?: number;
  failed: boolean;
  cancelled: boolean;
}

export type ConversationItem =
  | (ItemBase & { kind: "user"; text: string; ts: string })
  | ConversationTurn
  | (ItemBase & { kind: "tool"; tool: ConversationTool })
  | (ItemBase & { kind: "record_ref"; recordSeq: number })
  | (ItemBase & { kind: "notice" | "outcome"; text: string; failed?: boolean });

export interface ConversationProjectionOptions {
  currentRunId?: string | null;
  lastRunId?: string | null;
  lastRunOutcome?: string;
  partialBeforeRunId?: string | null;
  partialBeforeTurnOffset?: number;
}

export interface ConversationGroupingOptions {
  currentRunId?: string | null;
}

export type ConversationBlock =
  { kind: "item"; item: ConversationItem } | { kind: "run"; runId: string; items: ConversationItem[] };

function isToolCall(block: { type: string }): block is ConversationToolCall {
  return block.type === "toolCall" && "id" in block && "name" in block && "rawArguments" in block;
}

const TOOL_SUMMARY_FIELDS: Record<string, readonly string[]> = {
  read: ["path", "offset", "limit"],
  glob: ["pattern", "path"],
  grep: ["pattern", "path", "glob", "limit"],
  write: ["path"],
  edit: ["path"],
  view_image: ["path"],
};
const TOOL_ARGUMENT_DEFAULTS: Record<string, Record<string, unknown>> = {
  read: { offset: 1, limit: 2000 },
  grep: { limit: 100 },
};

function formatArgumentValue(value: unknown): string {
  const text = typeof value === "string" ? value : String(value);
  return /[\s"]/u.test(text) ? `"${text.replaceAll('"', '\\"')}"` : text;
}

// 浏览器端不得依赖 Node/workspace；只把无歧义的盘符路径转为 /d/...，其余原样。
function displayPathArgument(value: string): string {
  const match = /^([A-Za-z]):[\\/]/.exec(value);
  return match ? `/${match[1]!.toLowerCase()}${value.slice(2).replace(/\\/g, "/")}` : value;
}

function toolArguments(call: ConversationToolCall): string {
  if (call.parse?.status !== "parsed") return "参数解析失败";
  if (call.name === "bash") return "";
  const args = call.parse.arguments ?? {};
  const fields = TOOL_SUMMARY_FIELDS[call.name] ?? Object.keys(args);
  const defaults = TOOL_ARGUMENT_DEFAULTS[call.name] ?? {};
  const parts: string[] = [];
  for (const field of fields) {
    let value = args[field] ?? defaults[field];
    if (field === "path") value ??= ".";
    if (value === undefined) continue;
    if (field === "path" && typeof value === "string") value = displayPathArgument(value);
    parts.push(`${field}=${formatArgumentValue(value)}`);
  }
  return parts.join(" ");
}

function toolCommand(call: ConversationToolCall): string | undefined {
  if (call.name !== "bash" || call.parse?.status !== "parsed") return undefined;
  const command = call.parse.arguments?.command;
  return typeof command === "string" ? command : undefined;
}

function uniqueRecords(records: readonly ConversationRecord[]): ConversationRecord[] {
  const bySeq = new Map<number, ConversationRecord>();
  for (const record of records) bySeq.set(record.recordSeq, record);
  return [...bySeq.values()].sort((left, right) => left.recordSeq - right.recordSeq);
}

function toolId(assistantRecordSeq: number, toolCallId: string): string {
  return `tool-${assistantRecordSeq}-${toolCallId}`;
}

export function projectConversation(
  inputRecords: readonly ConversationRecord[],
  attempts: readonly ConversationAttempt[] = [],
  options: ConversationProjectionOptions = {},
  executions: readonly ConversationToolExecution[] = [],
): ConversationItem[] {
  const records = uniqueRecords(inputRecords);
  const results = new Map<string, Extract<ConversationRecord, { type: "tool_result" }>>();
  for (const record of records) {
    if (record.type === "tool_result")
      results.set(toolId(record.assistantRecordSeq, record.toolCallId), record);
  }
  const usedResults = new Set<number>();
  const liveTools = new Map(
    executions.map((execution) => [toolId(execution.assistantRecordSeq, execution.toolCallId), execution]),
  );
  const turns = new Map<string, number>();
  if (options.partialBeforeRunId) turns.set(options.partialBeforeRunId, options.partialBeforeTurnOffset ?? 0);
  const items: ConversationItem[] = [];

  for (const record of records) {
    if (record.type === "record_ref") {
      if (record.runId && record.recordType === "assistant_message")
        turns.set(record.runId, (turns.get(record.runId) ?? 0) + 1);
      items.push({
        kind: "record_ref",
        id: `record-${record.recordSeq}`,
        recordSeq: record.recordSeq,
        runId: record.runId,
      });
      continue;
    }
    if (record.type === "user_prompt") {
      items.push({ id: `user-${record.recordSeq}`, kind: "user", text: record.text, ts: record.ts });
      continue;
    }
    if (record.type === "assistant_message") {
      const turn = (turns.get(record.runId) ?? 0) + 1;
      turns.set(record.runId, turn);
      const text = record.message.content
        .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
        .join("");
      const thinking =
        record.message.stopReason === "aborted"
          ? ""
          : record.message.content
              .flatMap((block) => (block.type === "thinking" ? [block.thinking ?? ""] : []))
              .join("");
      const tools: ConversationTool[] = [];
      for (const block of record.message.content) {
        if (!isToolCall(block)) continue;
        const id = toolId(record.recordSeq, block.id);
        const matched = results.get(id);
        const result =
          matched?.runId === record.runId && matched.toolName === block.name ? matched : undefined;
        if (result) usedResults.add(result.recordSeq);
        const execution = liveTools.get(id);
        if (execution) liveTools.delete(id);
        const command = toolCommand(block);
        tools.push({
          id,
          call: block,
          toolName: block.name,
          status:
            result?.status ??
            execution?.status ??
            (record.runId === options.partialBeforeRunId ? "partial" : "queued"),
          argumentsText: toolArguments(block),
          command,
          commandPreview: command?.replaceAll("\n", " "),
          result: result?.content,
          ...(result
            ? { recordSeq: result.recordSeq, hasPriorContent: result.hasPriorContent, image: result.image }
            : {}),
          liveOutput: !result && execution?.status === "running" ? execution.liveOutput : undefined,
        });
      }
      if (text || thinking || tools.length > 0 || record.message.stopReason === "aborted") {
        items.push({
          id: `assistant-${record.recordSeq}`,
          kind: "assistant",
          runId: record.runId,
          turn,
          ts: record.ts,
          text,
          thinking,
          tools,
          status: record.message.stopReason ?? "stop",
          failed: record.message.stopReason === "error",
          cancelled: record.message.stopReason === "aborted",
        });
      }
      continue;
    }
    if (record.type === "tool_result") {
      if (usedResults.has(record.recordSeq)) continue;
      const id = toolId(record.assistantRecordSeq, record.toolCallId);
      const turn = liveTools.get(id)?.turn;
      liveTools.delete(id);
      items.push({
        id,
        kind: "tool",
        runId: record.runId,
        turn,
        tool: {
          id,
          toolName: record.toolName,
          status: record.status,
          argumentsText: "",
          result: record.content,
          recordSeq: record.recordSeq,
          hasPriorContent: record.hasPriorContent,
          image: record.image,
        },
      });
      continue;
    }
    if (record.type === "checkpoint") {
      items.push({
        id: `checkpoint-${record.recordSeq}`,
        kind: "notice",
        text: `已压缩较早历史：${record.summary}`,
      });
      continue;
    }
    if (record.type === "interruption") {
      items.push({
        id: `interruption-${record.recordSeq}`,
        kind: "notice",
        runId: record.runId,
        text: record.detail ?? record.reason,
      });
      continue;
    }
    if (record.type === "run_finished") {
      if (record.outcome === "completed") continue;
      const text =
        record.outcome === "cancelled"
          ? "已取消"
          : record.outcome === "turn_limit"
            ? "已达 Turn 上限"
            : record.error || "运行失败";
      items.push({
        id: `outcome-${record.recordSeq}`,
        kind: "outcome",
        runId: record.runId,
        text,
        failed: record.outcome !== "cancelled",
      });
    }
  }

  for (const [id, execution] of liveTools) {
    const item: ConversationItem = {
      id,
      kind: "tool",
      runId: execution.runId,
      turn: execution.turn,
      tool: {
        id,
        toolName: execution.toolName,
        status: execution.status,
        argumentsText: "等待同步",
        liveOutput: execution.status === "running" ? execution.liveOutput : undefined,
      },
    };
    const insertion = items.findIndex(
      (existing) =>
        existing.runId === execution.runId &&
        ((existing.kind === "assistant" && (existing.turn ?? 0) > (execution.turn ?? 0)) ||
          existing.kind === "outcome"),
    );
    items.splice(insertion === -1 ? items.length : insertion, 0, item);
  }

  const activeRunIds = new Set(
    [options.currentRunId, options.lastRunId].filter((id): id is string => Boolean(id)),
  );
  const ordinals = new Map<string, number>();
  const transient: ConversationTurn[] = [];
  for (const attempt of attempts) {
    if (activeRunIds.size > 0 && !activeRunIds.has(attempt.runId)) continue;
    const persisted = attempt.turn <= (turns.get(attempt.runId) ?? 0);
    if (attempt.status === "completed" && persisted) continue;
    if (attempt.status === "unknown" && persisted) continue;
    if (attempt.status === "cancelled" && (persisted || !attempt.text)) continue;
    const identity = `${attempt.runId}:${attempt.turn}:${attempt.attempt}`;
    const ordinal = (ordinals.get(identity) ?? 0) + 1;
    ordinals.set(identity, ordinal);
    const occurrence = attempt.occurrence ?? ordinal;
    transient.push({
      id: `attempt-${attempt.runId}-${attempt.turn}-${attempt.attempt}-${occurrence}`,
      kind: "attempt",
      runId: attempt.runId,
      turn: attempt.turn,
      text: attempt.text,
      thinking: attempt.status === "cancelled" ? "" : attempt.thinking,
      tools: [],
      status: attempt.status,
      attempt: attempt.attempt,
      failed:
        attempt.status === "failed" ||
        (options.lastRunId === attempt.runId &&
          options.lastRunOutcome !== undefined &&
          options.lastRunOutcome !== "completed" &&
          options.lastRunOutcome !== "cancelled" &&
          attempt.status !== "cancelled"),
      cancelled: attempt.status === "cancelled",
    });
  }
  for (const attempt of transient) {
    const index = items.findIndex(
      (item) =>
        item.runId === attempt.runId &&
        ((item.kind === "assistant" && (item.turn ?? 0) >= (attempt.turn ?? 0)) || item.kind === "outcome"),
    );
    items.splice(index === -1 ? items.length : index, 0, attempt);
  }
  return items;
}

export function groupConversationByRun(
  items: readonly ConversationItem[],
  options: ConversationGroupingOptions = {},
): ConversationBlock[] {
  const blocks: ConversationBlock[] = [];
  const runs = new Map<string, Extract<ConversationBlock, { kind: "run" }>>();
  const runsWithContent = new Set<string>();
  for (const item of items) {
    if (item.kind === "user" || !item.runId) {
      blocks.push({ kind: "item", item });
      continue;
    }
    let run = runs.get(item.runId);
    if (!run) {
      run = { kind: "run", runId: item.runId, items: [] };
      runs.set(item.runId, run);
      blocks.push(run);
    }
    run.items.push(item);
    if (item.kind === "assistant" || item.kind === "attempt" || item.kind === "tool")
      runsWithContent.add(item.runId);
  }
  if (options.currentRunId && !runsWithContent.has(options.currentRunId) && !runs.has(options.currentRunId)) {
    blocks.push({ kind: "run", runId: options.currentRunId, items: [] });
  }
  return blocks;
}
