import { z } from "zod";
import type { BusEvent } from "../core/events.js";
import type { ControllerSnapshot } from "../core/state.js";
import type { RuntimeWarning } from "../application.js";
import type { SessionHistory } from "../sessions/session-store.js";

export const PROTOCOL_VERSION = 1 as const;
export const AUTH_SUBPROTOCOL = "shana-token.v1";
export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_PROMPT_BYTES = 256 * 1024;

export const ERROR_CODES = [
  "INVALID_MESSAGE",
  "VERSION_MISMATCH",
  "UNAUTHORIZED",
  "FORBIDDEN_ORIGIN",
  "BUSY",
  "INVALID_STATE",
  "NOT_IMPLEMENTED",
  "NOT_FOUND",
  "PAYLOAD_TOO_LARGE",
  "SYNC_REQUIRED",
  "INTERNAL_ERROR",
] as const;
export type ProtocolErrorCode = (typeof ERROR_CODES)[number];

export class ProtocolError extends Error {
  constructor(
    readonly code: ProtocolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const serviceRequest = z.object({ v: z.literal(1), requestId }).strict();
// A missing generation reaches the command gate so the error can be correlated to the request.
const sessionRequest = serviceRequest.extend({
  sessionGeneration: z.number().int().nonnegative().optional(),
});
const boundedText = z
  .string()
  .min(1)
  .refine((text) => Buffer.byteLength(text) <= MAX_PROMPT_BYTES, {
    message: "Text is too large",
  });
const clientRequestSchema = z.discriminatedUnion("type", [
  sessionRequest.extend({
    type: z.literal("prompt.submit"),
    payload: z.object({ text: boundedText }).strict(),
  }),
  sessionRequest.extend({ type: z.literal("run.cancel") }),
  sessionRequest.extend({
    type: z.literal("approval.resolve"),
    payload: z
      .object({
        approvalId: z.string().min(1).max(256),
        decision: z.enum(["once", "session", "deny", "cancelled"]),
      })
      .strict(),
  }),
  sessionRequest.extend({
    type: z.literal("approval.preview"),
    payload: z
      .object({ approvalId: z.string().min(1).max(256), offset: z.number().int().nonnegative().optional() })
      .strict(),
  }),
  sessionRequest.extend({ type: z.literal("session.new") }),
  sessionRequest.extend({
    type: z.literal("session.resume"),
    payload: z
      .object({ workspaceId: z.string().min(1).max(256), sessionId: z.string().min(1).max(256) })
      .strict(),
  }),
  serviceRequest.extend({ type: z.literal("session.list") }),
  sessionRequest.extend({
    type: z.literal("model.switch"),
    payload: z
      .object({ providerId: z.string().min(1).max(256), modelId: z.string().min(1).max(256) })
      .strict(),
  }),
  sessionRequest.extend({
    type: z.literal("mode.set"),
    payload: z.object({ mode: z.enum(["confirm", "auto", "full"]) }).strict(),
  }),
  sessionRequest.extend({
    type: z.literal("effort.set"),
    payload: z.object({ effort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]) }).strict(),
  }),
  sessionRequest.extend({
    type: z.literal("compact"),
    payload: z.object({ focus: boundedText.optional() }).strict().optional(),
  }),
  sessionRequest.extend({ type: z.literal("unknown.acknowledge") }),
  serviceRequest.extend({ type: z.literal("service.exit") }),
  serviceRequest.extend({ type: z.literal("state.resync") }),
  sessionRequest.extend({
    type: z.literal("history.load"),
    payload: z
      .object({
        fromRecordSeq: z.number().int().positive().optional(),
        beforeRecordSeq: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(200).default(200),
      })
      .strict()
      .refine(
        ({ fromRecordSeq, beforeRecordSeq }) => fromRecordSeq === undefined || beforeRecordSeq === undefined,
      )
      .optional(),
  }),
  sessionRequest.extend({
    type: z.literal("history.record"),
    payload: z
      .object({
        recordSeq: z.number().int().positive(),
        part: z.enum(["record", "priorContent", "image"]),
        offset: z.number().int().nonnegative(),
      })
      .strict(),
  }),
]);

export type ClientRequest = z.infer<typeof clientRequestSchema>;

export function decodeClientMessage(input: string | Buffer): ClientRequest {
  const size = typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
  if (size > MAX_FRAME_BYTES) throw new ProtocolError("PAYLOAD_TOO_LARGE", "Message exceeds the frame limit");
  let value: unknown;
  try {
    value = JSON.parse(typeof input === "string" ? input : input.toString("utf8"));
  } catch {
    throw new ProtocolError("INVALID_MESSAGE", "Message must be valid JSON");
  }
  if (value && typeof value === "object" && "v" in value && value.v !== PROTOCOL_VERSION) {
    throw new ProtocolError("VERSION_MISMATCH", "Unsupported protocol version");
  }
  const parsed = clientRequestSchema.safeParse(value);
  if (!parsed.success) throw new ProtocolError("INVALID_MESSAGE", "Invalid command message");
  return parsed.data;
}

interface Envelope {
  v: typeof PROTOCOL_VERSION;
}

export interface HelloMessage extends Envelope {
  type: "hello";
  payload: { protocolVersion: 1; capabilities: readonly string[]; role: "controller" };
}
export interface SnapshotMessage extends Envelope {
  type: "snapshot";
  revision: number;
  sessionGeneration: number;
  throughSeq: number;
  workspacePath: string;
  payload: ControllerSnapshot & { streamingTailOnly?: boolean };
}
export interface HistoryMessage extends Envelope {
  type: "history";
  requestId: string;
  sessionGeneration: number;
  payload: {
    meta: SessionHistory["meta"] | null;
    records: import("./history.js").HistoryRecord[];
    warnings: SessionHistory["warnings"];
    fromRecordSeq: number;
    hasMore: boolean;
    nextFromRecordSeq?: number;
    nextBeforeRecordSeq?: number;
    hasOlder?: boolean;
    partialBeforeRunId?: string;
    partialBeforeTurnOffset?: number;
  };
}
export interface EventMessage extends Envelope {
  type: "event";
  seq: number;
  revision: number;
  sessionGeneration: number;
  payload: BusEvent & { occurrence?: number; turn?: number };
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
interface LiveToolsMessage extends Envelope {
  type: "live.tools";
  sessionGeneration: number;
  payload: { tools: LiveTool[] };
}
interface SyncStatusMessage extends Envelope {
  type: "sync.status";
  sessionGeneration: number;
  payload: { status: "syncing" } | { status: "failed"; message: string };
}
export interface WarningMessage extends Envelope {
  type: "warning";
  payload: RuntimeWarning;
}
export interface ResultMessage extends Envelope {
  type: "result";
  requestId: string;
  payload: unknown;
}
export interface ErrorMessage extends Envelope {
  type: "error";
  requestId?: string;
  payload: { code: ProtocolErrorCode; message: string };
}
export type ServerMessage =
  | HelloMessage
  | SnapshotMessage
  | HistoryMessage
  | EventMessage
  | LiveToolsMessage
  | SyncStatusMessage
  | WarningMessage
  | ResultMessage
  | ErrorMessage;

export function encodeServerMessage(message: ServerMessage): string {
  return JSON.stringify(message);
}
