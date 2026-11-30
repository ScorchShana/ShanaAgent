import type { SessionRecord } from "./protocol.js";

export interface PendingPrompt {
  requestId: string;
  text: string;
  connectionEpoch: number;
  sessionGeneration: number;
  baseRecordSeq: number;
  draftSnapshot: string;
  state: "submitting" | "confirmed" | "unknown";
  reconciled: boolean;
}

export interface ApprovalToken {
  connectionEpoch: number;
  sessionGeneration: number;
  approvalId: string;
}

export function createPendingPrompt(input: {
  requestId: string;
  text: string;
  connectionEpoch: number;
  sessionGeneration: number;
  baseRecordSeq: number;
}): PendingPrompt {
  return {
    ...input,
    draftSnapshot: input.text,
    state: "submitting",
    reconciled: false,
  };
}

export function promptHasHistoryEvidence(prompt: PendingPrompt, records: readonly SessionRecord[]): boolean {
  const oldest = records.reduce<SessionRecord | undefined>((candidate, record) => {
    if (
      record.type !== "user_prompt" ||
      record.recordSeq <= prompt.baseRecordSeq ||
      (candidate && candidate.recordSeq <= record.recordSeq)
    )
      return candidate;
    return record;
  }, undefined);
  return oldest?.type === "user_prompt" && oldest.text === prompt.text;
}

export function reconcilePrompt(
  prompt: PendingPrompt,
  records: readonly SessionRecord[],
  draft: string,
  synchronized: boolean,
): { pending: PendingPrompt | null; clearDraft: boolean; notifyUnknown: boolean } {
  if (promptHasHistoryEvidence(prompt, records)) {
    return { pending: null, clearDraft: draft === prompt.draftSnapshot, notifyUnknown: false };
  }
  if (prompt.state === "confirmed") return { pending: prompt, clearDraft: false, notifyUnknown: false };
  if (!synchronized) return { pending: prompt, clearDraft: false, notifyUnknown: false };
  if (prompt.state === "submitting") prompt = { ...prompt, state: "unknown" };
  const notifyUnknown = !prompt.reconciled;
  return {
    pending: notifyUnknown ? { ...prompt, reconciled: true } : prompt,
    clearDraft: false,
    notifyUnknown,
  };
}

export function approvalToken(
  connectionEpoch: number,
  sessionGeneration: number,
  approvalId: string,
): ApprovalToken {
  return { connectionEpoch, sessionGeneration, approvalId };
}

export function isCurrentApprovalToken(
  token: ApprovalToken,
  connectionEpoch: number,
  sessionGeneration: number,
  pendingApprovalId: string | undefined,
): boolean {
  return (
    token.connectionEpoch === connectionEpoch &&
    token.sessionGeneration === sessionGeneration &&
    token.approvalId === pendingApprovalId
  );
}
