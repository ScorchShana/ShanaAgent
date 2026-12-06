export const PROTOCOL_VERSION = 1 as const;
export const AUTH_SUBPROTOCOL = "shana-token.v1";
export const MAX_PROMPT_BYTES = 256 * 1024;

export type ClientCommand =
  | { v: 1; type: "prompt.submit"; requestId: string; payload: { text: string } }
  | { v: 1; type: "run.cancel"; requestId: string }
  | {
      v: 1;
      type: "approval.resolve";
      requestId: string;
      payload: { approvalId: string; decision: "once" | "session" | "deny" | "cancelled" };
    }
  | { v: 1; type: "session.new"; requestId: string }
  | { v: 1; type: "session.resume"; requestId: string; payload: SessionRef }
  | { v: 1; type: "session.list"; requestId: string }
  | { v: 1; type: "model.switch"; requestId: string; payload: { providerId: string; modelId: string } }
  | { v: 1; type: "mode.set"; requestId: string; payload: { mode: "confirm" | "auto" | "full" } }
  | {
      v: 1;
      type: "effort.set";
      requestId: string;
      payload: { effort: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" };
    }
  | { v: 1; type: "compact"; requestId: string; payload?: { focus?: string } }
  | {
      v: 1;
      type: "history.load";
      requestId: string;
      payload: { fromRecordSeq: number; limit?: number } | { beforeRecordSeq: number; limit?: number };
    }
  | {
      v: 1;
      type: "history.record";
      requestId: string;
      payload: {
        recordSeq: number;
        part: "record" | "priorContent" | "image";
        offset: number;
      };
    }
  | {
      v: 1;
      type: "approval.preview";
      requestId: string;
      payload: { approvalId: string; offset?: number };
    }
  | { v: 1; type: "service.exit"; requestId: string }
  | { v: 1; type: "state.resync"; requestId: string };

type ServiceCommand = Extract<ClientCommand, { type: "session.list" | "service.exit" | "state.resync" }>;
export type ClientRequest =
  ServiceCommand | (Exclude<ClientCommand, ServiceCommand> & { sessionGeneration: number });

export interface SessionRef {
  workspaceId: string;
  sessionId: string;
}

export interface ModelSnapshot {
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
  reasoning?: boolean;
  thinking: boolean;
  reasoningEffort: string;
  input: string[];
  contextWindow: number;
  maxTokens: number;
}

export interface StreamingAttempt {
  turn: number;
  attempt: number;
  status: "streaming" | "failed" | "completed" | "cancelled";
  text: string;
  thinking: string;
}

export interface ControllerSnapshot {
  streamingTailOnly?: boolean;
  status: { kind: "idle" } | { kind: "running"; runId: string; phase: string } | { kind: "compacting" };
  session: {
    title: string | null;
    ref: SessionRef | null;
    approvalMode: "confirm" | "auto" | "full";
    model: ModelSnapshot | null;
    models: ModelSnapshot[];
    runModel: ModelSnapshot | null;
    contextTokens: number | null;
    contextEstimated: boolean;
  };
  sessionOperation: boolean;
  streamingAttempts: StreamingAttempt[];
  pendingApproval: {
    id: string;
    toolCallId: string;
    toolName: string;
    onceOnly?: boolean;
    summary?: {
      paths: string[];
      displayPaths?: string[];
      touchesOutsideWorkspace: boolean;
      operation?: string;
      command?: string;
      parameters?: Record<string, unknown>;
    };
  } | null;
  accumulatedText: string;
  accumulatedThinking: string;
  lastRun: {
    runId: string;
    outcome: "completed" | "cancelled" | "failed" | "turn_limit";
    persisted: boolean;
    elapsedMs: number;
    error?: string;
  } | null;
}

export interface SessionListEntry {
  version: number;
  sessionId: string;
  workspaceId: string;
  createdAt: string;
  sourceSessionId?: string;
  approvalMode?: "confirm" | "auto" | "full";
  title: string;
  preview: string;
  lastActiveAt: string;
  occupied: boolean;
  runCount: number;
}

interface RecordBase {
  recordSeq: number;
  ts: string;
}

export type ArgumentParse =
  { status: "parsed"; arguments: Record<string, unknown> } | { status: "invalid"; error: string };

export interface AssistantContent {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  rawArguments?: string;
  parse?: ArgumentParse;
}

export interface StoredToolCall {
  type: "toolCall";
  id: string;
  name: string;
  rawArguments: string;
  parse: ArgumentParse;
}

export type SessionRecord =
  | (RecordBase & { type: "user_prompt"; text: string; runId?: string })
  | (RecordBase & {
      type: "assistant_message";
      runId: string;
      message: { content: AssistantContent[]; stopReason?: string };
    })
  | (RecordBase & {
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
  | (RecordBase & { type: "record_ref"; runId?: string; recordType: string })
  | (RecordBase & {
      type: "run_finished";
      runId: string;
      outcome: string;
      persisted?: boolean;
      error?: string;
    })
  | (RecordBase & { type: "checkpoint"; summary: string; coveredUpTo: number })
  | (RecordBase & {
      type: "interruption";
      reason: string;
      detail?: string;
      runId?: string;
      toolCallId?: string;
    })
  | (RecordBase & { type: "run_started"; runId: string });

export interface HistoryPayload {
  meta: { sessionId: string; workspaceId: string } | null;
  records: SessionRecord[];
  warnings: unknown[];
  fromRecordSeq: number;
  hasMore: boolean;
  nextFromRecordSeq?: number;
  nextBeforeRecordSeq?: number;
  hasOlder?: boolean;
  partialBeforeRunId?: string;
  partialBeforeTurnOffset?: number;
}

export interface BusEvent {
  type: string;
  runId?: string;
  turn?: number;
  attempt?: number;
  delta?: string;
  toolCallId?: string;
  assistantRecordSeq?: number;
  toolName?: string;
  outcome?: string;
  error?: string;
  status?: string;
  occurrence?: number;
  phase?: string;
}

export interface LiveTool {
  runId: string;
  toolCallId: string;
  assistantRecordSeq: number;
  toolName: string;
  occurrence: number;
  turn?: number;
  liveOutput?: string;
}

export type ServerMessage =
  | { v: 1; type: "hello"; payload: { protocolVersion: number; capabilities: string[]; role: string } }
  | {
      v: 1;
      type: "snapshot";
      revision: number;
      sessionGeneration: number;
      throughSeq: number;
      workspacePath: string;
      payload: ControllerSnapshot;
    }
  | { v: 1; type: "history"; requestId: string; sessionGeneration: number; payload: HistoryPayload }
  | { v: 1; type: "live.tools"; sessionGeneration: number; payload: { tools: LiveTool[] } }
  | {
      v: 1;
      type: "sync.status";
      sessionGeneration: number;
      payload: { status: "syncing" } | { status: "failed"; message: string };
    }
  | { v: 1; type: "event"; seq: number; revision: number; sessionGeneration: number; payload: BusEvent }
  | { v: 1; type: "warning"; payload: { message: string } }
  | { v: 1; type: "result"; requestId: string; payload: unknown }
  | { v: 1; type: "error"; requestId?: string; payload: { code: string; message: string } };

export function parseServerMessage(input: string): ServerMessage {
  const value: unknown = JSON.parse(input);
  if (!value || typeof value !== "object" || !("v" in value) || value.v !== PROTOCOL_VERSION) {
    throw new Error("服务端协议版本不兼容");
  }
  if (!("type" in value) || typeof value.type !== "string") throw new Error("服务端消息无效");
  return value as ServerMessage;
}
