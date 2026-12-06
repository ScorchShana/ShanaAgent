import "./style.css";
import {
  groupConversationByRun,
  projectConversation,
  type ConversationBlock,
  type ConversationItem,
  type ConversationTool,
  type ConversationTurn,
} from "../../presentation/conversation.js";
import {
  APPROVAL_MODES,
  REASONING_EFFORTS,
  commandEnabled,
  commandOptions,
  parseCommandInput,
  type CommandContext,
  type CommandName,
  type ParsedCommand,
} from "../../presentation/commands.js";
import { BrowserConnection, WebRequestUnknownError } from "./connection.js";
import {
  approvalToken,
  createPendingPrompt,
  isCurrentApprovalToken,
  reconcilePrompt,
  type ApprovalToken,
  type PendingPrompt,
} from "./command-state.js";
import { HistorySync, type HistoryPageResult } from "./history-sync.js";
import { collectChunks } from "./chunks.js";
import { keyed, patchChildren, patchElement } from "./dom.js";
import { buildDiff, reconstructEdit, type DiffRow } from "../../presentation/diff.js";
import type {
  ClientCommand,
  ControllerSnapshot,
  ServerMessage,
  SessionListEntry,
  SessionRecord,
  SessionRef,
} from "./protocol.js";
import { BrowserSession } from "./session.js";

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing element: ${id}`);
  return value as T;
}

const ui = {
  conversation: element("conversation"),
  inner: element("conversationInner"),
  input: element<HTMLTextAreaElement>("promptInput"),
  send: element<HTMLButtonElement>("sendButton"),
  cancel: element<HTMLButtonElement>("cancelButton"),
  title: element("conversationTitle"),
  subtitle: element("conversationSubtitle"),
  status: element("statusPill"),
  model: element("modelName"),
  mode: element("modeName"),
  modeBadge: element("modeBadge"),
  context: element("contextMetric"),
  run: element("runMetric"),
  workspace: element("workspacePath"),
  connection: element("connectionText"),
  connectionDot: element("connectionDot"),
  footerDot: element("footerDot"),
  toast: element("toast"),
  sidebar: element("sidebar"),
  scrim: element("scrim"),
  mobileMenu: element("mobileMenu"),
  sessionList: element("sessionList"),
  newSession: element<HTMLButtonElement>("newSessionButton"),
  commandMenu: element("commandMenu"),
};

interface MenuOption {
  id: string;
  label: string;
  description: string;
}
const session = new BrowserSession();
let connection: BrowserConnection | null = null;
let pendingPrompt: PendingPrompt | null = null;
let pendingCommand: string | null = null;
let sessions: SessionListEntry[] = [];
let sessionsLoading = false;
let everConnected = false;
let renderFrame = 0;
let observedHistoryRevision = 0;
const toolExpansion = new Map<string, boolean>();
const thinkingExpansion = new Map<string, boolean>();
const activeAttemptKeys = new Map<string, string>();
const persistedTurnKeys = new Map<string, string>();
let olderLoading = false;
let olderError = false;
let connectionEpoch = 0;
const historySync = new HistorySync({
  context: () =>
    session.view.connected && session.view.synchronized
      ? { connectionEpoch, sessionGeneration: session.view.sessionGeneration }
      : null,
  lastRecordSeq: () => session.view.lastRecordSeq,
  async load(fromRecordSeq) {
    return (await send({
      v: 1,
      type: "history.load",
      requestId: nextRequestId(),
      payload: { fromRecordSeq, limit: 200 },
    })) as HistoryPageResult;
  },
  resync() {
    void connection
      ?.resynchronize()
      .catch((error: unknown) => toast(error instanceof Error ? error.message : "同步失败"));
  },
  notify(message) {
    toast(message);
  },
});
let pendingAnchor: { key: string; offset: number } | undefined;
let approvalPreview: ({ id: string; rows?: DiffRow[]; error?: string } & ApprovalToken) | undefined;
let approvalSubmitting: { requestId: string; approvalId: string } | undefined;
let approvalUnknownId: string | undefined;
const historicalDetails = new Map<string, { rows?: DiffRow[]; url?: string; error?: string }>();
const recordErrors = new Set<number>();
let contentRevision = 0;
let recordLoading = false;
let renderedApproval:
  | { approval: ControllerSnapshot["pendingApproval"]; preview: typeof approvalPreview; submitting: boolean }
  | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let menu: {
  title: string;
  options: MenuOption[];
  selected: number;
  onSelect: (option: MenuOption) => void;
} | null = null;

function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function node(tag: string, className = "", text?: string): HTMLElement {
  const value = document.createElement(tag);
  value.className = className;
  if (text !== undefined) value.textContent = text;
  return value;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function userMessage(text: string, ts?: string): HTMLElement {
  const message = node("div", "user-message");
  const body = node("div");
  body.append(
    node("div", "user-label", ts ? `你 · ${formatTime(ts)}` : "你"),
    node("div", "user-bubble", text),
  );
  message.append(body);
  return message;
}

function thinkingBlock(text: string, expanded: boolean, id: string): HTMLElement {
  const details = document.createElement("details");
  details.className = "assistant-thinking";
  details.open = thinkingExpansion.get(id) ?? expanded;
  const summary = node("summary", "", "思考过程");
  summary.addEventListener("click", () => queueMicrotask(() => thinkingExpansion.set(id, details.open)));
  details.append(summary, node("div", "thinking-text", text));
  return details;
}

const TOOL_STATUS_LABELS: Record<string, string> = {
  success: "Success",
  error: "Failed",
  denied: "Denied",
  timeout: "Timeout",
  not_executed: "Not executed",
  unknown: "结果未确认",
  running: "Running",
  finalizing: "完成中",
  cancelled: "已取消",
  queued: "Queued",
  partial: "历史未加载完整",
};

function toolCard(tool: ConversationTool): HTMLElement {
  const details = document.createElement("details");
  details.className = "tool-card";
  const expanded = toolExpansion.get(tool.id) ?? tool.liveOutput !== undefined;
  details.open = expanded;
  details.classList.toggle("expanded", expanded);
  const summary = node("summary", "tool-header");
  const toolIcon = node("span", "tool-icon");
  toolIcon.append(icon("terminal"));
  const statusClass = /^[a-z_]+$/u.test(tool.status) ? tool.status : "unknown";
  const status = node("span", `tool-status ${statusClass}`, TOOL_STATUS_LABELS[tool.status] ?? "Unknown");
  summary.append(
    toolIcon,
    node("span", "tool-name", tool.toolName),
    node("span", "tool-target", tool.commandPreview ?? tool.argumentsText),
    status,
    icon("chevron"),
  );
  const content = node("div", "tool-detail");
  if (tool.command !== undefined)
    content.append(node("div", "tool-detail-label", "命令"), node("pre", "", tool.command));
  else if (tool.argumentsText)
    content.append(node("div", "tool-detail-label", "参数"), node("pre", "", tool.argumentsText));
  if (tool.liveOutput !== undefined && tool.result === undefined)
    content.append(
      node("div", "tool-detail-label", "实时输出"),
      node("pre", "tool-live-output", tool.liveOutput),
    );
  if (tool.result !== undefined)
    content.append(node("div", "tool-detail-label", "结果"), node("pre", "", tool.result));
  if (tool.recordSeq !== undefined) {
    if (tool.hasPriorContent && tool.call) content.append(historicalControl(tool, "priorContent"));
    if (tool.image) content.append(historicalControl(tool, "image"));
  }
  details.append(summary, content);
  summary.addEventListener("click", () => {
    queueMicrotask(() => {
      toolExpansion.set(tool.id, details.open);
      details.classList.toggle("expanded", details.open);
    });
  });
  return keyed(details, tool.id);
}

function turnKey(turn: ConversationTurn): string {
  const key = `${turn.runId}:${turn.turn}`;
  if (turn.kind === "attempt") {
    if (turn.status === "streaming" || turn.status === "completed") activeAttemptKeys.set(key, turn.id);
  } else {
    const previous = activeAttemptKeys.get(key);
    if (previous && !persistedTurnKeys.has(turn.id)) {
      persistedTurnKeys.set(turn.id, previous);
      activeAttemptKeys.delete(key);
    }
  }
  return persistedTurnKeys.get(turn.id) ?? turn.id;
}

function assistantTurn(turn: ConversationTurn): HTMLElement {
  const id = turnKey(turn);
  const section = keyed(node("section", "shana-run-turn"), id);
  const state =
    turn.kind === "attempt"
      ? `Attempt ${turn.attempt} · ${turn.status}`
      : turn.status === "aborted"
        ? "已中断"
        : turn.status;
  section.append(node("div", "run-turn-meta", `Turn ${turn.turn ?? "—"} · ${state}`));
  if (turn.thinking) section.append(thinkingBlock(turn.thinking, turn.status === "streaming", id));
  if (turn.text || turn.status === "streaming") {
    const content = node("div", "message-text", turn.text);
    if (turn.status === "streaming") content.append(node("span", "streaming-caret"));
    section.append(content);
  }
  if (turn.tools.length > 0) {
    const stack = node("div", "tool-stack");
    for (const tool of turn.tools) stack.append(toolCard(tool));
    section.append(stack);
  }
  if (turn.failed)
    section.append(
      node("div", "attempt-notice error", turn.status === "failed" ? "本次 Attempt 失败" : "运行失败"),
    );
  if (turn.cancelled) section.append(node("div", "attempt-notice", "已取消"));
  return section;
}

function runStatus(run: Extract<ConversationBlock, { kind: "run" }>, snapshot: ControllerSnapshot): string {
  if (snapshot.status.kind === "running" && snapshot.status.runId === run.runId)
    return snapshot.status.phase || "运行中";
  if (snapshot.lastRun?.runId === run.runId) {
    const labels: Record<string, string> = {
      completed: "已完成",
      cancelled: "已取消",
      failed: "运行失败",
      turn_limit: "已达 Turn 上限",
    };
    return labels[snapshot.lastRun.outcome] ?? snapshot.lastRun.outcome;
  }
  const outcome = run.items.findLast((item) => item.kind === "outcome");
  return outcome && "text" in outcome ? outcome.text : "已完成";
}

function runMessage(
  run: Extract<ConversationBlock, { kind: "run" }>,
  model: string | undefined,
  snapshot: ControllerSnapshot,
): HTMLElement {
  const message = keyed(node("article", "shana-run"), `run:${run.runId}`);
  const avatar = node("div", "shana-run-avatar");
  avatar.append(icon("logo"));
  const body = node("div", "shana-run-body");
  const status = runStatus(run, snapshot);
  const timestamp = run.items.find((item): item is ConversationTurn => item.kind === "assistant")?.ts;
  const meta = node("div", "shana-run-meta");
  meta.append(
    node("span", "shana-run-author", "Shana"),
    node("span", "shana-run-model", model ?? "Assistant"),
    node("span", "shana-run-time", timestamp ? formatTime(timestamp) : status),
    node(
      "span",
      "shana-run-status",
      run.runId === session.view.partialBeforeRunId ? `${status} · 部分历史` : status,
    ),
  );
  body.append(meta);
  if (run.items.length === 0) body.append(node("div", "run-preparing", "准备中"));
  for (const item of run.items) {
    const element = renderItem(item);
    body.append(element.dataset.key ? element : keyed(element, item.id));
  }
  message.append(avatar, body);
  return message;
}

function renderItem(item: ConversationItem): HTMLElement {
  if (item.kind === "record_ref") {
    const failed = recordErrors.has(item.recordSeq);
    const loading = node("div", "notice", failed ? "历史记录加载失败。" : "正在加载较大的历史记录…");
    if (failed)
      loading.append(
        action("重试", () => {
          recordErrors.delete(item.recordSeq);
          void hydrateHistory();
          scheduleRender();
        }),
      );
    return loading;
  }
  if (item.kind === "user") return userMessage(item.text, item.ts);
  if (item.kind === "assistant" || item.kind === "attempt") return assistantTurn(item);
  if (item.kind === "tool") {
    const wrap = node("div", "orphan-tool");
    wrap.append(toolCard(item.tool));
    return wrap;
  }
  return node(
    "div",
    item.kind === "outcome" ? `run-outcome ${item.failed ? "failed" : ""}` : "notice",
    item.text,
  );
}

let conversationCache:
  | {
      records: readonly SessionRecord[];
      runId: string | null;
      lastRunId?: string;
      outcome?: string;
      partialRunId: string | null;
      model?: string;
      pendingText: string | null;
      contentRevision: number;
      activeRecords: SessionRecord[];
    }
  | undefined;
const renderedBlocks = document.createElement("div");
const conversationNotices = document.createElement("div");
const approvalPane = document.createElement("div");
const olderButton = action("加载更早消息", () => void loadOlderHistory());
olderButton.className = "history-more";
olderButton.hidden = true;

function renderConversation(): void {
  const state = session.view;
  const snapshot = state.snapshot;
  const model = snapshot?.session.model?.modelName;
  const currentRunId = snapshot?.status.kind === "running" ? snapshot.status.runId : null;
  const lastRunId = snapshot?.lastRun?.runId;
  const outcome = snapshot?.lastRun?.outcome;
  const pendingText = pendingPrompt?.text ?? null;
  const cache = conversationCache;
  const incremental =
    cache &&
    cache.records === state.records &&
    cache.runId === currentRunId &&
    cache.lastRunId === lastRunId &&
    cache.outcome === outcome &&
    cache.model === model &&
    cache.pendingText === pendingText &&
    cache.partialRunId === state.partialBeforeRunId &&
    cache.contentRevision === contentRevision;
  const activeRun = currentRunId ?? lastRunId;
  const records = incremental && activeRun ? cache.activeRecords : [...state.records];
  if (
    !incremental &&
    pendingText &&
    !records.some((record) => record.type === "user_prompt" && record.text === pendingText)
  ) {
    records.push({
      recordSeq: (records.at(-1)?.recordSeq ?? 0) + 1,
      ts: new Date().toISOString(),
      type: "user_prompt",
      text: pendingText,
    });
  }
  if (!incremental || activeRun) {
    const items = projectConversation(
      records,
      state.streamingAttempts,
      {
        currentRunId,
        lastRunId,
        lastRunOutcome: outcome,
        partialBeforeRunId: state.partialBeforeRunId,
        partialBeforeTurnOffset: state.partialBeforeTurnOffset,
      },
      state.streamingTools,
    );
    const blocks = groupConversationByRun(items, { currentRunId });
    if (incremental && activeRun && snapshot) {
      const block = blocks.find((block) => block.kind === "run" && block.runId === activeRun);
      const existing = [...renderedBlocks.children].find(
        (child) => child.getAttribute("data-key") === `run:${activeRun}`,
      );
      if (block?.kind === "run" && existing) patchElement(existing, runMessage(block, model, snapshot));
    } else {
      patchChildren(
        renderedBlocks,
        blocks.flatMap((block) =>
          block.kind === "item"
            ? [keyed(renderItem(block.item), block.item.id)]
            : snapshot
              ? [runMessage(block, model, snapshot)]
              : block.items.map((item) => keyed(renderItem(item), item.id)),
        ),
      );
      conversationCache = {
        records: state.records,
        runId: currentRunId,
        lastRunId,
        outcome,
        model,
        pendingText,
        partialRunId: state.partialBeforeRunId,
        contentRevision,
        activeRecords: records.filter((record) => "runId" in record && record.runId === activeRun),
      };
    }
  }
  const fragment = document.createDocumentFragment();
  if (state.syncError !== null) {
    const error = node("div", "notice error", `同步失败：${state.syncError} `);
    error.setAttribute("role", "alert");
    error.append(
      action("重试同步", () => {
        void connection
          ?.resynchronize()
          .catch((error: unknown) => toast(error instanceof Error ? error.message : "同步失败"));
      }),
    );
    fragment.append(error);
  }
  if (state.lastRunError) fragment.append(node("div", "notice error", state.lastRunError));
  if (snapshot?.streamingTailOnly)
    fragment.append(node("div", "notice", "流式内容过长，当前显示末尾。完整结果提交后可从历史查看。"));
  for (const warning of [...new Set(state.warnings)].slice(-3))
    fragment.append(node("div", "notice", warning));
  if (
    renderedBlocks.childElementCount === 0 &&
    fragment.childElementCount === 0 &&
    !snapshot?.pendingApproval
  ) {
    const empty = node("div", "empty-state");
    const mark = node("div", "empty-mark");
    mark.append(icon("logo"));
    empty.append(
      mark,
      node("h2", "", "从一个问题开始"),
      node("p", "", "发送消息后，Shana 会在这里流式回复。输入 / 可查看命令。"),
    );
    fragment.append(empty);
  }
  patchChildren(conversationNotices, [...fragment.childNodes]);
  olderButton.hidden = state.beforeRecordSeq === null;
  olderButton.disabled = olderLoading || !state.synchronized;
  olderButton.textContent = olderLoading ? "正在加载…" : olderError ? "重试加载更早消息" : "加载更早消息";
  renderApproval(snapshot?.pendingApproval ?? null);
  if (pendingAnchor) {
    const anchor = renderedBlocks.querySelector(`[data-key="${CSS.escape(pendingAnchor.key)}"]`);
    if (anchor)
      ui.conversation.scrollTop +=
        anchor.getBoundingClientRect().top -
        ui.conversation.getBoundingClientRect().top -
        pendingAnchor.offset;
    pendingAnchor = undefined;
  } else if (ui.conversation.dataset.follow !== "false") {
    ui.conversation.scrollTop = ui.conversation.scrollHeight;
  }
}

function commandContext(): CommandContext {
  const snapshot = session.view.snapshot;
  return {
    connected: session.view.connected,
    synchronized: session.view.synchronized,
    running: snapshot?.status.kind === "running",
    compacting: snapshot?.status.kind === "compacting",
    operationPending: Boolean(pendingCommand || snapshot?.sessionOperation),
    approvalPending: Boolean(snapshot?.pendingApproval),
  };
}

function renderStatus(): void {
  const state = session.view;
  const snapshot = state.snapshot;
  let label = "正在连接";
  let className = "waiting";
  if (everConnected && !state.connected) label = "连接已断开";
  else if (state.connected && !state.synchronized) label = state.syncError === null ? "正在同步" : "同步失败";
  else if (state.synchronized) {
    label = "就绪";
    className = "";
    if (snapshot?.pendingApproval) {
      label = "等待审批";
      className = "waiting";
    } else if (snapshot?.status.kind === "running") {
      label = "运行中";
      className = "running";
    } else if (snapshot?.status.kind === "compacting") {
      label = "压缩中";
      className = "waiting";
    }
  }
  ui.status.textContent = label;
  ui.status.className = `status-pill ${className}`;
  const running = snapshot?.status.kind === "running";
  ui.cancel.hidden = !running || !state.synchronized;
  ui.send.disabled =
    !state.connected ||
    !state.synchronized ||
    running ||
    snapshot?.status.kind === "compacting" ||
    Boolean(pendingCommand || snapshot?.sessionOperation) ||
    pendingPrompt?.state === "submitting" ||
    !ui.input.value.trim();
  ui.connection.textContent = state.connected
    ? state.synchronized
      ? "已连接 · 已同步"
      : state.syncError === null
        ? "已连接 · 同步中"
        : "已连接 · 同步失败"
    : everConnected
      ? "连接已断开"
      : "正在连接";
  const dotState = state.synchronized
    ? "ready"
    : state.connected
      ? "syncing"
      : everConnected
        ? "offline"
        : "connecting";
  for (const dot of [ui.connectionDot, ui.footerDot]) {
    dot.dataset.state = dotState;
    dot.setAttribute("aria-label", ui.connection.textContent);
    dot.title = ui.connection.textContent;
  }
  ui.run.textContent = running ? "Running" : snapshot?.status.kind === "compacting" ? "Compacting" : "Idle";
  ui.newSession.disabled = !commandEnabled("/new", commandContext());
}

function renderSessions(): void {
  const ref = session.view.snapshot?.session.ref;
  const fragment = document.createDocumentFragment();
  const entries = sessions.filter(
    (entry) => !ref || entry.workspaceId !== ref.workspaceId || entry.sessionId !== ref.sessionId,
  );
  if (ref) {
    const current = sessions.find(
      (entry) => entry.workspaceId === ref.workspaceId && entry.sessionId === ref.sessionId,
    );
    const button = document.createElement("button");
    button.className = "session-item active";
    button.type = "button";
    button.setAttribute("aria-current", "page");
    button.append(
      node("span", "session-title-row", session.view.snapshot?.session.title ?? "未命名会话"),
      node("span", "session-preview", current?.preview ?? "当前会话"),
    );
    fragment.append(button);
  }
  for (const entry of entries) {
    const button = document.createElement("button");
    button.className = "session-item";
    button.type = "button";
    button.disabled = !commandEnabled("/resume", commandContext());
    button.append(
      node("span", "session-title-row", `${entry.title}${entry.occupied ? " · 占用" : ""}`),
      node("span", "session-preview", entry.preview),
    );
    button.addEventListener("click", () => void resumeSession(entry));
    fragment.append(button);
  }
  if (entries.length === 0 && !ref) fragment.append(node("div", "session-empty", "同步后显示历史会话"));
  ui.sessionList.replaceChildren(fragment);
}

function renderMenu(): void {
  ui.commandMenu.hidden = !menu;
  if (!menu) return;
  const fragment = document.createDocumentFragment();
  fragment.append(node("div", "command-menu-header", menu.title));
  menu.options.forEach((option, index) => {
    const button = document.createElement("button");
    button.className = `command-option ${index === menu?.selected ? "selected" : ""}`;
    button.type = "button";
    button.append(
      node("span", "command-option-name", option.label),
      node("span", "command-option-description", option.description),
    );
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => menu?.onSelect(option));
    fragment.append(button);
  });
  ui.commandMenu.replaceChildren(fragment);
}

function render(): void {
  const state = session.view;
  const snapshot = state.snapshot;
  ui.title.textContent = snapshot?.session.title ?? "未命名会话";
  ui.subtitle.textContent = state.workspacePath || "本机 WebSocket · 等待同步";
  ui.workspace.textContent = state.workspacePath || "等待连接";
  ui.workspace.title = state.workspacePath;
  ui.model.textContent = snapshot?.session.model?.modelName ?? "未选择模型";
  ui.mode.textContent = snapshot?.session.approvalMode ?? "—";
  ui.modeBadge.dataset.mode = snapshot?.session.approvalMode ?? "";
  ui.context.textContent =
    snapshot?.session.contextTokens == null
      ? "Context —"
      : `Context ${snapshot.session.contextEstimated ? "~" : ""}${snapshot.session.contextTokens.toLocaleString()} / ${snapshot.session.model?.contextWindow.toLocaleString() ?? "—"}`;
  renderConversation();
  renderSessions();
  renderStatus();
  const options = commandOptions(ui.input.value, commandContext());
  if (!menu && ui.input.value.startsWith("/") && !ui.input.value.includes(" ") && options.length > 0) {
    menu = {
      title: "命令",
      options: options.map((command) => ({
        id: command.name,
        label: command.usage,
        description: command.description,
      })),
      selected: 0,
      onSelect(option) {
        ui.input.value = option.id;
        closeMenu();
        void submit();
      },
    };
  }
  renderMenu();
}

function scheduleRender(): void {
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    render();
  });
}

function closeMenu(): void {
  menu = null;
  renderMenu();
}
function toast(message: string): void {
  ui.toast.textContent = message;
  ui.toast.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove("show"), 3500);
}
function nextRequestId(): string {
  if (!connection) throw new Error("服务尚未连接");
  return connection.allocateRequestId();
}
async function send(request: ClientCommand): Promise<unknown> {
  if (!connection) throw new Error("服务尚未连接");
  if (request.type === "service.exit" || request.type === "session.list" || request.type === "state.resync")
    return connection.send(request);
  return connection.send({ ...request, sessionGeneration: session.view.sessionGeneration });
}

function reconcilePendingPrompt(): void {
  if (!pendingPrompt) return;
  if (pendingPrompt.sessionGeneration !== session.view.sessionGeneration) {
    pendingPrompt = null;
    return;
  }
  const result = reconcilePrompt(
    pendingPrompt,
    session.view.records,
    ui.input.value,
    session.view.synchronized,
  );
  pendingPrompt = result.pending;
  if (result.clearDraft) ui.input.value = "";
  if (result.notifyUnknown) toast("发送结果未确认，消息已保留在输入框中；请检查历史后再决定是否重发。");
}

async function loadOlderHistory(): Promise<void> {
  const { beforeRecordSeq, synchronized } = session.view;
  if (!beforeRecordSeq || !synchronized || olderLoading) return;
  const epoch = connectionEpoch;
  const generation = session.view.sessionGeneration;
  olderLoading = true;
  olderError = false;
  scheduleRender();
  try {
    const result = (await send({
      v: 1,
      type: "history.load",
      requestId: nextRequestId(),
      payload: { beforeRecordSeq },
    })) as { current?: boolean };
    if (!result.current) return;
  } catch (error) {
    if (
      epoch === connectionEpoch &&
      generation === session.view.sessionGeneration &&
      session.view.synchronized
    ) {
      olderError = true;
      toast(error instanceof Error ? error.message : "读取较早历史失败");
    }
  } finally {
    if (epoch === connectionEpoch && generation === session.view.sessionGeneration) {
      olderLoading = false;
      scheduleRender();
    }
  }
}

function anchorOlderPage(): void {
  const { top, bottom } = ui.conversation.getBoundingClientRect();
  const first = [...renderedBlocks.children].find((child) => child.getBoundingClientRect().bottom > top);
  const visibleTurn = first?.classList.contains("shana-run")
    ? [...first.querySelectorAll(".shana-run-body > [data-key]")].find((child) => {
        const rect = child.getBoundingClientRect();
        return rect.bottom > top && rect.top < bottom;
      })
    : undefined;
  const anchor = visibleTurn ?? first;
  const key = anchor?.getAttribute("data-key");
  if (key && anchor) pendingAnchor = { key, offset: anchor.getBoundingClientRect().top - top };
}

function action(text: string, onClick: () => void, disabled = false): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "conversation-action";
  button.textContent = text;
  button.disabled = disabled;
  button.addEventListener("click", onClick);
  return button;
}

function recordContent(recordSeq: number, part: "record" | "priorContent" | "image"): Promise<Uint8Array> {
  const sessionGeneration = session.view.sessionGeneration;
  const epoch = connectionEpoch;
  return collectChunks((offset) => {
    if (epoch !== connectionEpoch || sessionGeneration !== session.view.sessionGeneration)
      throw new Error("会话已切换");
    return send({
      v: 1,
      type: "history.record",
      requestId: nextRequestId(),
      payload: { recordSeq, part, offset },
    });
  });
}

async function hydrateHistory(): Promise<void> {
  if (recordLoading || !session.view.synchronized) return;
  recordLoading = true;
  const epoch = connectionEpoch;
  const generation = session.view.sessionGeneration;
  try {
    while (
      epoch === connectionEpoch &&
      generation === session.view.sessionGeneration &&
      session.view.synchronized
    ) {
      const ref = session.view.records.find(
        (record) => record.type === "record_ref" && !recordErrors.has(record.recordSeq),
      );
      if (!ref) return;
      try {
        const bytes = await recordContent(ref.recordSeq, "record");
        if (epoch !== connectionEpoch || generation !== session.view.sessionGeneration) return;
        const record = JSON.parse(new TextDecoder().decode(bytes)) as SessionRecord;
        if (record.recordSeq !== ref.recordSeq || !session.hydrateRecord(record, generation))
          throw new Error("历史记录不一致");
        reconcilePendingPrompt();
      } catch {
        if (epoch !== connectionEpoch || generation !== session.view.sessionGeneration) return;
        recordErrors.add(ref.recordSeq);
        contentRevision++;
      }
      scheduleRender();
    }
  } finally {
    recordLoading = false;
    if (epoch !== connectionEpoch || generation !== session.view.sessionGeneration) void hydrateHistory();
  }
}

function diffView(rows: readonly DiffRow[]): HTMLElement {
  const output = node("pre", "conversation-diff");
  if (rows.length === 0) output.textContent = "没有内容变化";
  for (const row of rows) {
    const sign = row.kind === "add" ? "+" : "−";
    output.append(node("span", `diff-${row.kind}`, `${sign} ${row.text}\n`));
  }
  return output;
}

function historicalControl(tool: ConversationTool, part: "priorContent" | "image"): HTMLElement {
  const key = `${tool.recordSeq}:${part}`;
  const wrapper = keyed(node("div", "history-content"), key);
  const state = historicalDetails.get(key);
  if (state?.rows) wrapper.append(diffView(state.rows));
  else if (state?.url) {
    const image = document.createElement("img");
    image.src = state.url;
    image.alt = "工具结果图片";
    image.loading = "lazy";
    wrapper.append(image);
  } else {
    if (state?.error) wrapper.append(node("div", "notice error", state.error));
    const label = state?.error
      ? "重试"
      : state
        ? "正在加载…"
        : part === "image"
          ? "查看图片"
          : "查看历史 Diff";
    wrapper.append(
      action(label, () => void loadHistoricalContent(tool, part, key), Boolean(state && !state.error)),
    );
  }
  return wrapper;
}

async function loadHistoricalContent(
  tool: ConversationTool,
  part: "priorContent" | "image",
  key: string,
): Promise<void> {
  if (!session.view.synchronized || tool.recordSeq === undefined) return;
  const epoch = connectionEpoch;
  const generation = session.view.sessionGeneration;
  const loading = {};
  historicalDetails.set(key, loading);
  contentRevision++;
  scheduleRender();
  try {
    const bytes = await recordContent(tool.recordSeq, part);
    if (epoch !== connectionEpoch || generation !== session.view.sessionGeneration) return;
    if (part === "image") {
      const mime = tool.image?.mimeType;
      if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime)) throw new Error("图片格式无效");
      const blocks: string[] = [];
      for (let index = 0; index < bytes.length; index += 32768)
        blocks.push(String.fromCharCode(...bytes.subarray(index, index + 32768)));
      historicalDetails.set(key, { url: `data:${mime};base64,${btoa(blocks.join(""))}` });
    } else {
      const before = new TextDecoder().decode(bytes);
      const args = tool.call?.parse?.arguments;
      const after = tool.toolName === "edit" ? reconstructEdit(before, args ?? {}) : args?.content;
      if (typeof after !== "string") throw new Error("历史 Diff 缺少参数");
      historicalDetails.set(key, { rows: buildDiff(before, after) });
    }
  } catch (error) {
    if (epoch === connectionEpoch && generation === session.view.sessionGeneration)
      historicalDetails.set(key, { error: error instanceof Error ? error.message : "加载失败" });
  } finally {
    if (historicalDetails.get(key) === loading) historicalDetails.delete(key);
    contentRevision++;
    scheduleRender();
  }
}

function renderApproval(approval: ControllerSnapshot["pendingApproval"]): void {
  const ready = session.view.synchronized;
  const submitting = !ready || Boolean(approvalSubmitting);
  if (
    renderedApproval &&
    renderedApproval.approval?.id === approval?.id &&
    renderedApproval.preview === approvalPreview &&
    renderedApproval.submitting === submitting
  )
    return;
  renderedApproval = { approval, preview: approvalPreview, submitting };
  if (!approval) {
    approvalPane.replaceChildren();
    return;
  }
  const requiresDiff = ["write", "edit"].includes(approval.toolName);
  const preview =
    approvalPreview &&
    isCurrentApprovalToken(approvalPreview, connectionEpoch, session.view.sessionGeneration, approval.id)
      ? approvalPreview
      : undefined;
  const card = keyed(node("section", "notice web-approval"), approval.id);
  card.append(node("strong", "", `等待审批 · ${approval.toolName}`));
  if (approvalUnknownId === approval.id)
    card.append(node("p", "error", "上一次审批结果未确认；当前仍待审批，请确认后再操作。"));
  for (const path of approval.summary?.displayPaths ?? approval.summary?.paths ?? [])
    card.append(node("p", "", path));
  if (approval.summary?.command) card.append(node("pre", "", approval.summary.command));
  if (requiresDiff) {
    if (preview?.rows) card.append(diffView(preview.rows));
    else if (preview?.error) {
      card.append(
        node("p", "error", preview.error),
        action("重试预览", () => void loadApproval(approval.id), submitting),
      );
    } else card.append(node("p", "", ready ? "正在生成 Diff…" : "等待重新连接"));
  }
  const actions = node("div", "approval-actions");
  const blocked = submitting || (requiresDiff && !preview?.rows);
  actions.append(
    action("允许一次", () => void resolveApproval(approval.id, "once"), blocked),
    ...(approval.onceOnly
      ? []
      : [action("本会话允许", () => void resolveApproval(approval.id, "session"), blocked)]),
    action("拒绝", () => void resolveApproval(approval.id, "deny"), submitting),
    action("取消 Run", () => void cancel(), submitting),
  );
  card.append(actions);
  patchChildren(approvalPane, [card]);
}

async function loadApproval(id: string): Promise<void> {
  const token = approvalToken(connectionEpoch, session.view.sessionGeneration, id);
  const preview: NonNullable<typeof approvalPreview> = { ...token, id };
  approvalPreview = preview;
  scheduleRender();
  const current = () =>
    approvalPreview === preview &&
    isCurrentApprovalToken(token, connectionEpoch, session.view.sessionGeneration, id);
  try {
    const bytes = await collectChunks((offset) => {
      if (!current() || session.view.snapshot?.pendingApproval?.id !== id) throw new Error("审批已变更");
      return send({
        v: 1,
        type: "approval.preview",
        requestId: nextRequestId(),
        payload: { approvalId: id, offset },
      });
    });
    if (current())
      approvalPreview = { ...preview, rows: JSON.parse(new TextDecoder().decode(bytes)) as DiffRow[] };
  } catch (error) {
    if (current())
      approvalPreview = { ...preview, error: error instanceof Error ? error.message : "预览失败" };
  }
  scheduleRender();
}

async function resolveApproval(approvalId: string, decision: "once" | "session" | "deny"): Promise<void> {
  if (approvalSubmitting || !session.view.synchronized) return;
  const requestId = nextRequestId();
  const token = approvalToken(connectionEpoch, session.view.sessionGeneration, approvalId);
  approvalUnknownId = undefined;
  approvalSubmitting = { requestId, approvalId };
  scheduleRender();
  try {
    await send({
      v: 1,
      type: "approval.resolve",
      requestId,
      payload: { approvalId, decision },
    });
  } catch (error) {
    if (
      token.connectionEpoch !== connectionEpoch ||
      token.sessionGeneration !== session.view.sessionGeneration
    )
      return;
    if (!(error instanceof WebRequestUnknownError)) {
      toast(error instanceof Error ? error.message : "审批失败");
      return;
    }
    if (session.view.snapshot?.pendingApproval?.id !== approvalId) {
      toast("审批已处理或失效");
      return;
    }
    approvalUnknownId = approvalId;
    if (approvalPreview?.id === approvalId) approvalPreview = undefined;
    toast("审批结果未确认，请检查当前审批状态；不会自动重放本次操作。");
  } finally {
    if (approvalSubmitting?.requestId === requestId) approvalSubmitting = undefined;
    scheduleRender();
  }
}

function openMenu(title: string, options: MenuOption[], onSelect: (option: MenuOption) => void): void {
  if (options.length === 0) {
    toast("当前没有可用选项");
    return;
  }
  menu = {
    title,
    options,
    selected: 0,
    onSelect: (option) => {
      closeMenu();
      onSelect(option);
    },
  };
  renderMenu();
}

function modelOptions(snapshot: ControllerSnapshot): MenuOption[] {
  return snapshot.session.models.map((model) => ({
    id: `${model.providerId}\u0000${model.modelId}`,
    label: `${model.providerName} / ${model.modelName}`,
    description: model.reasoningEffort,
  }));
}

async function refreshSessions(): Promise<void> {
  if (sessionsLoading || !session.view.synchronized) return;
  sessionsLoading = true;
  const generation = session.view.sessionGeneration;
  try {
    const result = await send({ v: 1, type: "session.list", requestId: nextRequestId() });
    if (generation === session.view.sessionGeneration && Array.isArray(result))
      sessions = result as SessionListEntry[];
  } catch (error) {
    toast(error instanceof Error ? error.message : "读取会话列表失败");
  } finally {
    sessionsLoading = false;
    scheduleRender();
  }
}

async function newSession(): Promise<void> {
  try {
    await runCommand("/new", { v: 1, type: "session.new", requestId: nextRequestId() });
  } catch (error) {
    toast(error instanceof Error ? error.message : "新建会话失败");
  }
}

async function resumeSession(entry: SessionRef, onConfirmed?: () => void): Promise<void> {
  if (!commandEnabled("/resume", commandContext())) return;
  closeSidebar();
  try {
    await runCommand(
      "/resume",
      {
        v: 1,
        type: "session.resume",
        requestId: nextRequestId(),
        payload: { workspaceId: entry.workspaceId, sessionId: entry.sessionId },
      },
      onConfirmed,
    );
  } catch (error) {
    toast(error instanceof Error ? error.message : "恢复会话失败");
  }
}

async function runCommand(
  name: CommandName,
  request: ClientCommand,
  onConfirmed?: () => void,
): Promise<void> {
  if (pendingCommand || !commandEnabled(name, commandContext())) throw new Error("当前状态无法执行该命令");
  pendingCommand = request.requestId;
  scheduleRender();
  try {
    await send(request);
    onConfirmed?.();
  } finally {
    if (pendingCommand === request.requestId) pendingCommand = null;
    scheduleRender();
  }
}

async function executeCommand(
  command: Extract<ParsedCommand, { kind: "command" }>,
  onConfirmed: () => void,
): Promise<void> {
  const snapshot = session.view.snapshot;
  if (command.name === "/model" && !snapshot) return;
  if (command.name === "/model") {
    openMenu("选择模型", modelOptions(snapshot!), (option) => {
      const [providerId, modelId] = option.id.split("\u0000");
      void runCommand(
        "/model",
        {
          v: 1,
          type: "model.switch",
          requestId: nextRequestId(),
          payload: { providerId: providerId!, modelId: modelId! },
        },
        onConfirmed,
      ).catch((error: unknown) => toast(error instanceof Error ? error.message : "切换模型失败"));
    });
    return;
  }
  if (command.name === "/effort") {
    openMenu(
      "推理强度",
      REASONING_EFFORTS.map((effort) => ({ id: effort, label: effort, description: "" })),
      (option) => {
        void runCommand(
          "/effort",
          {
            v: 1,
            type: "effort.set",
            requestId: nextRequestId(),
            payload: { effort: option.id as (typeof REASONING_EFFORTS)[number] },
          },
          onConfirmed,
        ).catch((error: unknown) => toast(error instanceof Error ? error.message : "设置强度失败"));
      },
    );
    return;
  }
  if (command.name === "/mode" && !command.mode) {
    openMenu(
      "审批模式",
      APPROVAL_MODES.map((mode) => ({ id: mode, label: mode, description: "" })),
      (option) => {
        void runCommand(
          "/mode",
          {
            v: 1,
            type: "mode.set",
            requestId: nextRequestId(),
            payload: { mode: option.id as (typeof APPROVAL_MODES)[number] },
          },
          onConfirmed,
        ).catch((error: unknown) => toast(error instanceof Error ? error.message : "设置模式失败"));
      },
    );
    return;
  }
  if (command.name === "/resume") {
    openMenu(
      "恢复会话",
      sessions.map((entry) => ({
        id: `${entry.workspaceId}\u0000${entry.sessionId}`,
        label: entry.title,
        description: entry.preview,
      })),
      (option) => {
        const [workspaceId, sessionId] = option.id.split("\u0000");
        void resumeSession({ workspaceId: workspaceId!, sessionId: sessionId! }, onConfirmed);
      },
    );
    return;
  }
  if (command.name === "/exit" || command.name === "/quit") {
    if (!window.confirm("退出 ShanaAgent 本机服务？正在运行的请求会被取消。")) return;
    try {
      await runCommand(command.name, { v: 1, type: "service.exit", requestId: nextRequestId() }, onConfirmed);
      connection?.close();
    } catch (error) {
      toast(error instanceof Error ? error.message : "退出失败");
    }
    return;
  }
  if (command.name === "/cancel") {
    await runCommand(command.name, { v: 1, type: "run.cancel", requestId: nextRequestId() }, onConfirmed);
    return;
  }
  if (command.name === "/new") {
    await runCommand(command.name, { v: 1, type: "session.new", requestId: nextRequestId() }, onConfirmed);
    return;
  }
  if (command.name === "/mode" && command.mode) {
    await runCommand(
      command.name,
      {
        v: 1,
        type: "mode.set",
        requestId: nextRequestId(),
        payload: { mode: command.mode },
      },
      onConfirmed,
    );
    return;
  }
  if (command.name === "/compact") {
    await runCommand(
      command.name,
      {
        v: 1,
        type: "compact",
        requestId: nextRequestId(),
        ...(command.focus ? { payload: { focus: command.focus } } : {}),
      },
      onConfirmed,
    );
  }
}

async function submit(): Promise<void> {
  const text = ui.input.value;
  const parsed = parseCommandInput(text);
  if (parsed.kind === "prompt" && pendingPrompt?.state === "submitting") return;
  reconcilePendingPrompt();
  if (!text.trim() || !session.view.synchronized) return;
  if (parsed.kind === "invalid") {
    toast(parsed.message);
    return;
  }
  if (parsed.kind === "command") {
    if (!commandEnabled(parsed.name, commandContext())) {
      toast("当前状态无法执行该命令");
      return;
    }
    closeMenu();
    scheduleRender();
    const onConfirmed = () => {
      if (ui.input.value !== text) return;
      ui.input.value = "";
      scheduleRender();
    };
    try {
      await executeCommand(parsed, onConfirmed);
    } catch (error) {
      toast(error instanceof Error ? error.message : "命令失败");
    }
    return;
  }
  if (
    session.view.snapshot?.status.kind !== "idle" ||
    commandContext().operationPending ||
    pendingPrompt?.state === "submitting"
  )
    return;
  const requestId = nextRequestId();
  const submitted = createPendingPrompt({
    requestId,
    text,
    connectionEpoch,
    sessionGeneration: session.view.sessionGeneration,
    baseRecordSeq: session.view.lastRecordSeq,
  });
  pendingPrompt = submitted;
  scheduleRender();
  try {
    await send({ v: 1, type: "prompt.submit", requestId, payload: { text } });
    if (pendingPrompt === submitted) {
      pendingPrompt = { ...submitted, state: "confirmed" };
      if (ui.input.value === submitted.draftSnapshot) ui.input.value = "";
      reconcilePendingPrompt();
    }
  } catch (error) {
    if (pendingPrompt !== submitted) return;
    if (error instanceof WebRequestUnknownError) {
      pendingPrompt = { ...submitted, state: "unknown" };
      toast("发送结果未确认，消息已保留在输入框中；请检查历史后再决定是否重发。");
    } else {
      pendingPrompt = null;
      toast(error instanceof Error ? error.message : "提交失败");
    }
  }
  scheduleRender();
}

async function cancel(): Promise<void> {
  try {
    await send({ v: 1, type: "run.cancel", requestId: nextRequestId() });
    toast("已请求取消，等待运行收尾");
  } catch (error) {
    toast(error instanceof Error ? error.message : "取消失败");
  }
}

function closeSidebar(): void {
  ui.sidebar.classList.remove("open");
  ui.scrim.classList.remove("open");
}
function readToken(): string | null {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const fromFragment = fragment.get("token");
  if (fromFragment) {
    sessionStorage.setItem("shana.web.token", fromFragment);
    history.replaceState(null, "", location.pathname + location.search);
    return fromFragment;
  }
  return sessionStorage.getItem("shana.web.token");
}

const token = readToken();
if (!token) {
  ui.inner.replaceChildren(
    node("div", "notice error", "缺少本机访问令牌。请从启动 shana web 的终端重新打开链接。"),
  );
  ui.connection.textContent = "缺少访问令牌";
  ui.status.textContent = "缺少令牌";
  ui.status.className = "status-pill waiting";
  ui.connectionDot.dataset.state = "offline";
  ui.footerDot.dataset.state = "offline";
} else {
  ui.inner.append(olderButton, renderedBlocks, conversationNotices, approvalPane);
  const socketUrl = new URL("/ws", location.href);
  socketUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  connection = new BrowserConnection(socketUrl.toString(), token, {
    onConnected(connected) {
      historySync.reset();
      if (connected) everConnected = true;
      session.setConnected(connected);
      if (!connected) {
        connectionEpoch++;
        olderLoading = false;
        approvalPreview = undefined;
        if (approvalSubmitting) approvalUnknownId = approvalSubmitting.approvalId;
        approvalSubmitting = undefined;
        sessions = [];
        closeMenu();
      }
      scheduleRender();
    },
    onMessage(message: ServerMessage) {
      const previousEpoch = session.view.sessionEpoch;
      const result = session.receive(JSON.stringify(message));
      if (result === "resync") historySync.pause();
      if (session.view.sessionEpoch !== previousEpoch) {
        historySync.reset();
        if (pendingPrompt && pendingPrompt.sessionGeneration !== session.view.sessionGeneration)
          pendingPrompt = null;
        sessions = [];
        observedHistoryRevision = 0;
        olderLoading = false;
        olderError = false;
        pendingAnchor = undefined;
        approvalPreview = undefined;
        approvalSubmitting = undefined;
        for (const detail of historicalDetails.values()) {
          if (detail.url) URL.revokeObjectURL(detail.url);
        }
        historicalDetails.clear();
        recordErrors.clear();
        toolExpansion.clear();
        thinkingExpansion.clear();
        activeAttemptKeys.clear();
        persistedTurnKeys.clear();
        closeMenu();
        ui.conversation.dataset.follow = "true";
        renderedBlocks.replaceChildren();
        conversationCache = undefined;
      }
      if ("sessionGeneration" in message && message.sessionGeneration !== session.view.sessionGeneration)
        return result;
      if (message.type === "sync.status") historySync.reset();
      if (
        message.type === "history" &&
        session.view.synchronized &&
        (ui.conversation.dataset.follow === "false" ||
          (message.requestId !== "sync" && message.payload.hasOlder !== undefined))
      )
        anchorOlderPage();
      const pending = session.view.snapshot?.pendingApproval;
      if (!pending || (approvalUnknownId && approvalUnknownId !== pending.id)) approvalUnknownId = undefined;
      if (
        approvalPreview &&
        (approvalPreview.connectionEpoch !== connectionEpoch ||
          approvalPreview.sessionGeneration !== session.view.sessionGeneration ||
          approvalPreview.id !== pending?.id)
      )
        approvalPreview = undefined;
      if (
        session.view.synchronized &&
        pending &&
        ["write", "edit"].includes(pending.toolName) &&
        !approvalPreview
      )
        void loadApproval(pending.id);
      if (message.type === "history") {
        void hydrateHistory();
        reconcilePendingPrompt();
      }
      if (session.view.historyRevision !== observedHistoryRevision) {
        observedHistoryRevision = session.view.historyRevision;
        if (session.view.synchronized) historySync.markDirty();
      }
      if (message.type === "history" && message.requestId === "sync" && session.view.synchronized) {
        // Same-generation resync snapshots are not a barrier; only sync history resumes dirty reads.
        historySync.resume();
        reconcilePendingPrompt();
        void refreshSessions();
        historySync.markDirty();
      }
      if (message.type === "event" && message.payload.type === "run.started" && pendingPrompt) {
        const submitted = pendingPrompt;
        pendingPrompt = { ...submitted, state: "confirmed" };
        if (ui.input.value === submitted.draftSnapshot) ui.input.value = "";
        historySync.markDirty();
      }
      if (message.type === "event" && message.payload.type === "run.finished") void refreshSessions();
      scheduleRender();
      return result;
    },
    onError(message) {
      toast(message);
    },
  });
  connection.connect();
  render();
}

element<HTMLFormElement>("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void submit();
});
ui.input.addEventListener("input", () => {
  ui.input.style.height = "auto";
  ui.input.style.height = `${Math.min(ui.input.scrollHeight, 170)}px`;
  if (!ui.input.value.startsWith("/") || ui.input.value.includes(" ")) closeMenu();
  else menu = null;
  renderStatus();
  scheduleRender();
});
ui.input.addEventListener("keydown", (event) => {
  if (menu && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(event.key)) {
    event.preventDefault();
    if (event.key === "Escape") {
      closeMenu();
      return;
    }
    if (event.key === "ArrowDown") menu.selected = (menu.selected + 1) % menu.options.length;
    else if (event.key === "ArrowUp")
      menu.selected = (menu.selected - 1 + menu.options.length) % menu.options.length;
    else {
      const option = menu.options[menu.selected];
      if (option) menu.onSelect(option);
      return;
    }
    renderMenu();
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submit();
  }
});
ui.cancel.addEventListener("click", () => void cancel());
ui.newSession.addEventListener("click", () => void newSession());
ui.mobileMenu.addEventListener("click", () => {
  ui.sidebar.classList.add("open");
  ui.scrim.classList.add("open");
});
ui.scrim.addEventListener("click", closeSidebar);
ui.conversation.addEventListener("scroll", () => {
  const distance = ui.conversation.scrollHeight - ui.conversation.scrollTop - ui.conversation.clientHeight;
  ui.conversation.dataset.follow = distance < 100 ? "true" : "false";
  if (ui.conversation.scrollTop < 100 && distance > 0 && !olderError) void loadOlderHistory();
});
