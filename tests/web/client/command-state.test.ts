import { describe, expect, it } from "vitest";
import {
  approvalToken,
  createPendingPrompt,
  isCurrentApprovalToken,
  promptHasHistoryEvidence,
  reconcilePrompt,
} from "../../../src/web/client/command-state.js";
import type { SessionRecord } from "../../../src/web/client/protocol.js";

const prompt = () =>
  createPendingPrompt({
    requestId: "request-1",
    text: "hello",
    connectionEpoch: 1,
    sessionGeneration: 3,
    baseRecordSeq: 10,
  });
const user = (recordSeq: number, text: string): SessionRecord => ({
  recordSeq,
  ts: "",
  type: "user_prompt",
  text,
});

describe("Prompt reconciliation", () => {
  it("confirms only the oldest new persisted prompt with exact text", () => {
    const pending = prompt();
    expect(promptHasHistoryEvidence(pending, [user(9, "hello")])).toBe(false);
    expect(promptHasHistoryEvidence(pending, [user(12, "hello")])).toBe(true);
    expect(promptHasHistoryEvidence(pending, [user(11, "other"), user(12, "hello")])).toBe(false);
    expect(promptHasHistoryEvidence(pending, [user(12, "hello"), user(11, "other")])).toBe(false);
    expect(promptHasHistoryEvidence(pending, [user(11, "hello"), user(12, "other")])).toBe(true);
  });

  it("clears an unchanged draft after a lost receipt is recovered from History", () => {
    expect(reconcilePrompt(prompt(), [user(11, "hello")], "hello", true)).toEqual({
      pending: null,
      clearDraft: true,
      notifyUnknown: false,
    });
  });

  it("preserves a newer user draft when the submitted prompt is confirmed", () => {
    expect(reconcilePrompt(prompt(), [user(11, "hello")], "new draft", true)).toMatchObject({
      pending: null,
      clearDraft: false,
    });
  });

  it("keeps unresolved text and reports unknown once after synchronization", () => {
    const pending = { ...prompt(), state: "unknown" as const };
    const first = reconcilePrompt(pending, [], "hello", true);
    expect(first).toMatchObject({ clearDraft: false, notifyUnknown: true });
    expect(first.pending).toMatchObject({ state: "unknown", reconciled: true });
    expect(reconcilePrompt(first.pending!, [], "hello", true)).toMatchObject({
      pending: { state: "unknown" },
      notifyUnknown: false,
    });
  });

  it("keeps an accepted prompt visible until authoritative History catches up", () => {
    const pending = { ...prompt(), state: "confirmed" as const };
    expect(reconcilePrompt(pending, [], "hello", true)).toEqual({
      pending,
      clearDraft: false,
      notifyUnknown: false,
    });
    expect(reconcilePrompt(pending, [user(11, "hello")], "hello", true)).toEqual({
      pending: null,
      clearDraft: true,
      notifyUnknown: false,
    });
  });

  it("recovers an unknown prompt when delayed History later provides evidence", () => {
    const pending = { ...prompt(), state: "unknown" as const, reconciled: true };
    expect(reconcilePrompt(pending, [], "hello", true).pending).toMatchObject({ state: "unknown" });
    expect(reconcilePrompt(pending, [user(11, "hello")], "hello", true)).toEqual({
      pending: null,
      clearDraft: true,
      notifyUnknown: false,
    });
  });

  it("waits for the barrier before classifying a submitting prompt as unknown", () => {
    const pending = prompt();
    expect(reconcilePrompt(pending, [], "hello", false)).toEqual({
      pending,
      clearDraft: false,
      notifyUnknown: false,
    });
    expect(reconcilePrompt(pending, [], "hello", true)).toMatchObject({
      pending: { state: "unknown" },
      notifyUnknown: true,
    });
  });
});

describe("Approval tokens", () => {
  it("rejects stale connection, generation and approval identities", () => {
    const token = approvalToken(1, 3, "approval-1");
    expect(isCurrentApprovalToken(token, 1, 3, "approval-1")).toBe(true);
    expect(isCurrentApprovalToken(token, 2, 3, "approval-1")).toBe(false);
    expect(isCurrentApprovalToken(token, 1, 4, "approval-1")).toBe(false);
    expect(isCurrentApprovalToken(token, 1, 3, "approval-2")).toBe(false);
    expect(isCurrentApprovalToken(token, 1, 3, undefined)).toBe(false);
  });
});
