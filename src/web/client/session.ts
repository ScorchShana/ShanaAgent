import type {
  BusEvent,
  ControllerSnapshot,
  HistoryPayload,
  ServerMessage,
  SessionRecord,
  StreamingAttempt,
} from "./protocol.js";

export type BrowserStreamingAttempt = Omit<StreamingAttempt, "status"> & {
  runId: string;
  occurrence: number;
  status: StreamingAttempt["status"] | "unknown";
};

export interface BrowserStreamingTool {
  runId: string;
  toolCallId: string;
  assistantRecordSeq: number;
  occurrence: number;
  toolName: string;
  turn?: number;
  status: "running" | "finalizing" | "cancelled" | "unknown";
  liveOutput?: string;
}

export interface BrowserSessionState {
  connected: boolean;
  synchronized: boolean;
  syncError: string | null;
  sessionGeneration: number;
  sessionEpoch: number;
  protocolVersion: number | null;
  snapshot: ControllerSnapshot | null;
  records: SessionRecord[];
  lastRecordSeq: number;
  beforeRecordSeq: number | null;
  partialBeforeRunId: string | null;
  partialBeforeTurnOffset: number;
  historyRevision: number;
  ignoredTerminalEvents: number;
  meta: HistoryPayload["meta"];
  warnings: string[];
  streamingAttempts: BrowserStreamingAttempt[];
  streamingTools: BrowserStreamingTool[];
  workspacePath: string;
  lastRunError: string | null;
}

export class BrowserSession {
  private state: BrowserSessionState = {
    connected: false,
    synchronized: false,
    syncError: null,
    sessionGeneration: 0,
    sessionEpoch: 0,
    protocolVersion: null,
    snapshot: null,
    records: [],
    lastRecordSeq: 0,
    beforeRecordSeq: null,
    partialBeforeRunId: null,
    partialBeforeTurnOffset: 0,
    historyRevision: 0,
    ignoredTerminalEvents: 0,
    meta: null,
    warnings: [],
    streamingAttempts: [],
    streamingTools: [],
    workspacePath: "",
    lastRunError: null,
  };
  private lastSeq = 0;
  private barrierSeq = 0;
  private readonly terminalRuns = new Set<string>();
  private newConnection = true;
  private replaceHistory = true;
  private buffered: Extract<ServerMessage, { type: "event" }>[] = [];

  get view(): Readonly<BrowserSessionState> {
    return this.state;
  }

  setConnected(connected: boolean): void {
    this.state = {
      ...this.state,
      connected,
      synchronized: false,
      syncError: null,
      streamingAttempts: [],
      streamingTools: [],
    };
    if (connected) {
      this.lastSeq = 0;
      this.barrierSeq = 0;
      this.newConnection = true;
      this.buffered = [];
    }
  }

  receive(raw: string): "resync" | null {
    const message = JSON.parse(raw) as ServerMessage;
    if (message.type === "hello") {
      if (message.payload.protocolVersion !== 1 || message.payload.role !== "controller") {
        throw new Error("服务端角色或协议版本不兼容");
      }
      this.state = { ...this.state, protocolVersion: message.payload.protocolVersion, synchronized: false };
      return null;
    }
    if (message.type === "warning") {
      this.state = { ...this.state, warnings: [...this.state.warnings, message.payload.message] };
      return null;
    }
    if (message.type === "error" && message.payload.code === "SYNC_REQUIRED") {
      if (this.state.syncError !== null) return null;
      this.state = { ...this.state, synchronized: false };
      return "resync";
    }
    if (message.type === "sync.status") {
      if (message.sessionGeneration !== this.state.sessionGeneration) return null;
      const syncError = message.payload.status === "failed" ? message.payload.message : null;
      if (syncError !== null) this.buffered = [];
      this.state = { ...this.state, synchronized: false, syncError };
      return null;
    }
    if (message.type === "snapshot") {
      if (!this.newConnection && message.sessionGeneration < this.state.sessionGeneration) return null;
      const oldRef = this.state.snapshot?.session.ref;
      const ref = message.payload.session.ref;
      const sameRef = oldRef?.sessionId === ref?.sessionId && oldRef?.workspaceId === ref?.workspaceId;
      const changed =
        message.sessionGeneration !== this.state.sessionGeneration ||
        (this.newConnection && (!sameRef || !this.state.snapshot));
      this.newConnection = false;
      if (changed) {
        this.replaceHistory = true;
        this.terminalRuns.clear();
      }
      this.barrierSeq = message.throughSeq;
      if (changed) this.buffered = [];
      const runId = this.snapshotRunId(message.payload);
      if (message.payload.lastRun?.runId) this.terminalRuns.add(message.payload.lastRun.runId);
      const occurrences = new Map<string, number>();
      const streamingAttempts = runId
        ? message.payload.streamingAttempts.map((attempt) => {
            const key = `${attempt.turn}:${attempt.attempt}`;
            const occurrence = (occurrences.get(key) ?? 0) + 1;
            occurrences.set(key, occurrence);
            return { ...attempt, runId, occurrence };
          })
        : [];
      this.state = {
        ...this.state,
        ...(changed
          ? {
              records: [],
              lastRecordSeq: 0,
              beforeRecordSeq: null,
              partialBeforeRunId: null,
              partialBeforeTurnOffset: 0,
              historyRevision: 0,
              ignoredTerminalEvents: 0,
              meta: null,
              lastRunError: null,
              syncError: null,
              sessionEpoch: this.state.sessionEpoch + 1,
            }
          : {}),
        synchronized: changed ? false : this.state.synchronized,
        sessionGeneration: message.sessionGeneration,
        snapshot: message.payload,
        streamingAttempts,
        streamingTools: changed ? [] : this.state.streamingTools,
        workspacePath: message.workspacePath || this.state.workspacePath,
      };
      return null;
    }
    if (message.type === "history") {
      if (message.sessionGeneration !== this.state.sessionGeneration) return null;
      const sync = message.requestId === "sync";
      if (!sync && !this.state.synchronized) return null;
      const replace = sync && (this.replaceHistory || message.payload.hasOlder === undefined);
      const older = !sync && message.payload.hasOlder !== undefined;
      // A reconnect can inject a recent page beyond the last contiguous record.
      // Only a forward page may advance that cursor after the initial seed.
      let records = this.state.records;
      if (replace || message.payload.records.length) {
        const merged = new Map(
          (replace ? [] : this.state.records).map((record) => [record.recordSeq, record]),
        );
        for (const record of message.payload.records) {
          if (record.type !== "record_ref" || !merged.has(record.recordSeq))
            merged.set(record.recordSeq, record);
        }
        records = [...merged.values()].sort((left, right) => left.recordSeq - right.recordSeq);
      }
      if (sync) this.replaceHistory = false;
      this.state = {
        ...this.state,
        records,
        lastRecordSeq:
          replace || (!sync && !older)
            ? Math.max(replace ? 0 : this.state.lastRecordSeq, message.payload.records.at(-1)?.recordSeq ?? 0)
            : this.state.lastRecordSeq,
        ...(replace || older
          ? {
              beforeRecordSeq: message.payload.hasOlder
                ? (message.payload.nextBeforeRecordSeq ?? null)
                : null,
              partialBeforeRunId: message.payload.partialBeforeRunId ?? null,
              partialBeforeTurnOffset: message.payload.partialBeforeTurnOffset ?? 0,
            }
          : {}),
        meta: message.payload.meta ?? this.state.meta,
        synchronized: sync ? true : this.state.synchronized,
        syncError: sync ? null : this.state.syncError,
      };
      if (!sync) return null;
      this.lastSeq = Math.max(this.lastSeq, this.barrierSeq);
      const buffered = this.buffered;
      this.buffered = [];
      for (const event of buffered) {
        if (this.applyEvent(event)) return "resync";
      }
      return null;
    }
    if (message.type === "live.tools") {
      if (message.sessionGeneration === this.state.sessionGeneration) {
        this.state = {
          ...this.state,
          streamingTools: message.payload.tools.map((tool) => ({ ...tool, status: "running" })),
        };
      }
      return null;
    }
    if (message.type === "event") {
      if (message.sessionGeneration !== this.state.sessionGeneration || this.state.syncError !== null)
        return null;
      if (!this.state.synchronized) {
        this.buffered.push(message);
        return null;
      }
      return this.applyEvent(message);
    }
    return null;
  }

  hydrateRecord(record: SessionRecord, generation: number): boolean {
    if (generation !== this.state.sessionGeneration || record.type === "record_ref") return false;
    const index = this.state.records.findIndex((item) => item.recordSeq === record.recordSeq);
    if (this.state.records[index]?.type !== "record_ref") return false;
    const records = [...this.state.records];
    records[index] = record;
    this.state = { ...this.state, records };
    return true;
  }

  private applyEvent(message: Extract<ServerMessage, { type: "event" }>): "resync" | null {
    if (message.seq <= this.lastSeq) return null;
    if (message.seq !== this.lastSeq + 1) {
      this.state = { ...this.state, synchronized: false };
      this.buffered = [];
      return "resync";
    }
    this.lastSeq = message.seq;
    this.applyBusEvent(message.payload);
    return null;
  }

  private snapshotRunId(snapshot: ControllerSnapshot): string | null {
    if (snapshot.status.kind === "running") return snapshot.status.runId;
    return snapshot.lastRun?.runId ?? null;
  }

  private applyBusEvent(event: BusEvent): void {
    if (
      event.runId &&
      this.terminalRuns.has(event.runId) &&
      (event.type.startsWith("tool.") || event.type.startsWith("llm."))
    ) {
      this.state = {
        ...this.state,
        ignoredTerminalEvents: this.state.ignoredTerminalEvents + 1,
      };
      return;
    }
    if (
      event.type === "tool.started" &&
      event.runId &&
      event.toolCallId &&
      event.toolName &&
      event.assistantRecordSeq !== undefined
    ) {
      const occurrence =
        event.occurrence ??
        this.state.streamingTools.filter(
          (tool) => tool.runId === event.runId && tool.toolCallId === event.toolCallId,
        ).length + 1;
      const turn =
        event.turn ??
        this.state.streamingAttempts.findLast(
          (attempt) => attempt.runId === event.runId && attempt.status === "completed",
        )?.turn;
      this.state = {
        ...this.state,
        streamingTools: [
          ...this.state.streamingTools,
          {
            runId: event.runId,
            toolCallId: event.toolCallId,
            assistantRecordSeq: event.assistantRecordSeq,
            occurrence,
            toolName: event.toolName,
            turn,
            status: "running",
          },
        ],
        historyRevision: this.state.historyRevision + 1,
      };
      return;
    }
    if (
      event.type === "tool.output.delta" &&
      event.runId &&
      event.toolCallId &&
      this.state.snapshot?.status.kind === "running" &&
      this.state.snapshot.status.runId === event.runId
    ) {
      const index = this.state.streamingTools.findLastIndex(
        (tool) =>
          tool.runId === event.runId &&
          tool.toolCallId === event.toolCallId &&
          tool.status === "running" &&
          (event.occurrence === undefined || event.occurrence === tool.occurrence),
      );
      if (index === -1) return;
      const tools = [...this.state.streamingTools];
      tools[index] = { ...tools[index]!, liveOutput: event.delta ?? "" };
      this.state = { ...this.state, streamingTools: tools };
      return;
    }
    if (event.type === "tool.completed" && event.runId && event.toolCallId) {
      const index = this.state.streamingTools.findLastIndex(
        (tool) =>
          tool.runId === event.runId &&
          tool.toolCallId === event.toolCallId &&
          tool.status === "running" &&
          (event.occurrence === undefined || event.occurrence === tool.occurrence),
      );
      const tools = [...this.state.streamingTools];
      if (index !== -1) {
        tools[index] = { ...tools[index]!, status: "finalizing", liveOutput: undefined };
      }
      this.state = {
        ...this.state,
        streamingTools: tools,
        historyRevision: this.state.historyRevision + 1,
      };
      return;
    }
    if (event.type === "run.started") {
      const runId = event.runId ?? "";
      this.terminalRuns.delete(runId);
      this.state = {
        ...this.state,
        snapshot: this.state.snapshot
          ? { ...this.state.snapshot, status: { kind: "running", runId, phase: "preparing" } }
          : null,
        streamingAttempts: [],
        streamingTools: [],
        lastRunError: null,
      };
      return;
    }
    if (event.type === "run.state_changed" && event.runId && event.phase && this.state.snapshot) {
      this.state = {
        ...this.state,
        snapshot: {
          ...this.state.snapshot,
          status: { kind: "running", runId: event.runId, phase: event.phase },
        },
        streamingTools:
          event.phase === "cancelling"
            ? this.state.streamingTools.map((tool) =>
                tool.status === "running" ? { ...tool, status: "cancelled", liveOutput: undefined } : tool,
              )
            : this.state.streamingTools,
      };
      return;
    }
    if (
      (event.type === "llm.text.delta" || event.type === "llm.thinking.delta") &&
      event.runId &&
      event.turn !== undefined &&
      event.attempt !== undefined
    ) {
      const index = this.state.streamingAttempts.findLastIndex(
        (attempt) =>
          attempt.runId === event.runId &&
          attempt.turn === event.turn &&
          attempt.attempt === event.attempt &&
          attempt.status === "streaming",
      );
      const attempts = [...this.state.streamingAttempts];
      const current = attempts[index];
      if (current) {
        const field = event.type === "llm.text.delta" ? "text" : "thinking";
        attempts[index] = { ...current, [field]: current[field] + (event.delta ?? "") };
      } else {
        const occurrence =
          attempts.reduce(
            (maximum, attempt) =>
              attempt.runId === event.runId &&
              attempt.turn === event.turn &&
              attempt.attempt === event.attempt
                ? Math.max(maximum, attempt.occurrence)
                : maximum,
            0,
          ) + 1;
        attempts.push({
          runId: event.runId,
          turn: event.turn,
          attempt: event.attempt,
          occurrence,
          status: "streaming",
          text: event.type === "llm.text.delta" ? (event.delta ?? "") : "",
          thinking: event.type === "llm.thinking.delta" ? (event.delta ?? "") : "",
        });
      }
      this.state = { ...this.state, streamingAttempts: attempts };
      return;
    }
    if (
      event.type === "llm.attempt.finished" &&
      event.runId &&
      event.turn !== undefined &&
      event.attempt !== undefined
    ) {
      const index = this.state.streamingAttempts.findLastIndex(
        (attempt) =>
          attempt.runId === event.runId &&
          attempt.turn === event.turn &&
          attempt.attempt === event.attempt &&
          attempt.status === "streaming",
      );
      this.state = {
        ...this.state,
        streamingAttempts: this.state.streamingAttempts.map((attempt, attemptIndex) =>
          attemptIndex === index && attempt.status === "streaming"
            ? { ...attempt, status: event.status as StreamingAttempt["status"] }
            : attempt,
        ),
      };
      return;
    }
    if (event.type === "run.finished") {
      const runId = event.runId ?? "";
      const cancelled = event.outcome === "cancelled";
      this.terminalRuns.add(runId);
      this.state = {
        ...this.state,
        snapshot: this.state.snapshot
          ? {
              ...this.state.snapshot,
              status: { kind: "idle" },
            }
          : null,
        streamingAttempts: this.state.streamingAttempts.map((attempt) =>
          attempt.runId === runId && attempt.status === "streaming"
            ? { ...attempt, status: cancelled ? "cancelled" : "unknown" }
            : attempt,
        ),
        streamingTools: this.state.streamingTools.map((tool) =>
          tool.runId === runId && (tool.status === "running" || tool.status === "finalizing")
            ? { ...tool, status: cancelled ? "cancelled" : "unknown", liveOutput: undefined }
            : tool,
        ),
        historyRevision: this.state.historyRevision + 1,
        lastRunError: event.error ?? null,
      };
    }
    if (event.type === "compaction.finished") {
      this.state = { ...this.state, historyRevision: this.state.historyRevision + 1 };
    }
  }
}
