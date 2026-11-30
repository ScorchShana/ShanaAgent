import { describe, expect, it } from "vitest";
import {
  MAX_FRAME_BYTES,
  ProtocolError,
  decodeClientMessage,
  encodeServerMessage,
} from "../../src/web/protocol.js";

function decode(value: unknown): string {
  return JSON.stringify(value);
}

describe("Web protocol v1", () => {
  it("accepts only the whitelisted command shapes", () => {
    expect(
      decodeClientMessage(decode({ v: 1, type: "run.cancel", requestId: "r1", sessionGeneration: 0 })),
    ).toEqual({
      v: 1,
      type: "run.cancel",
      requestId: "r1",
      sessionGeneration: 0,
    });
    expect(
      decodeClientMessage(
        decode({
          v: 1,
          type: "prompt.submit",
          requestId: "r2",
          payload: { text: "  preserve whitespace\n" },
        }),
      ),
    ).toMatchObject({ type: "prompt.submit", payload: { text: "  preserve whitespace\n" } });
    expect(
      decodeClientMessage(
        decode({
          v: 1,
          type: "approval.resolve",
          requestId: "r3",
          payload: { approvalId: "approval-1", decision: "session" },
        }),
      ),
    ).toMatchObject({ type: "approval.resolve" });
  });

  it.each([
    null,
    [],
    { v: 2, type: "run.cancel", requestId: "r1" },
    { v: 1, type: "shell.exec", requestId: "r1", payload: {} },
    { v: 1, type: "run.cancel" },
    { v: 1, type: "run.cancel", requestId: "bad id" },
    { v: 1, type: "run.cancel", requestId: "r1", payload: {} },
    { v: 1, type: "run.cancel", requestId: "r1", sessionGeneration: -1 },
    { v: 1, type: "run.cancel", requestId: "r1", sessionGeneration: "0" },
    { v: 1, type: "prompt.submit", requestId: "r1", payload: { text: "" } },
    { v: 1, type: "prompt.submit", requestId: "r1", payload: { text: "x", extra: true } },
    { v: 1, type: "mode.set", requestId: "r1", payload: { mode: "readonly" } },
    { v: 1, type: "approval.resolve", requestId: "r1", payload: { approvalId: "a", decision: "yes" } },
    { v: 1, type: "session.resume", requestId: "r1", payload: { workspaceId: "w" } },
  ])("rejects malformed or forbidden message %#", (value) => {
    expect(() => decodeClientMessage(decode(value))).toThrow(ProtocolError);
  });

  it("distinguishes invalid JSON, version mismatch and payload limits", () => {
    expect(() => decodeClientMessage("{")).toThrowError(expect.objectContaining({ code: "INVALID_MESSAGE" }));
    expect(() => decodeClientMessage(decode({ v: 9, type: "run.cancel", requestId: "r" }))).toThrowError(
      expect.objectContaining({ code: "VERSION_MISMATCH" }),
    );
    expect(() => decodeClientMessage("x".repeat(MAX_FRAME_BYTES + 1))).toThrowError(
      expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
    );
    expect(() => decodeClientMessage(Buffer.alloc(MAX_FRAME_BYTES + 1))).toThrowError(
      expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
    );
  });

  it("caps History pages at the implemented 200-record limit", () => {
    const request = (limit: number) => ({
      v: 1,
      type: "history.load",
      requestId: "history",
      sessionGeneration: 0,
      payload: { fromRecordSeq: 1, limit },
    });
    expect(decodeClientMessage(decode(request(200)))).toMatchObject({ payload: { limit: 200 } });
    expect(() => decodeClientMessage(decode(request(201)))).toThrow(ProtocolError);
  });

  it("encodes server envelopes without changing audit payloads", () => {
    const payload = { type: "llm.text.delta", runId: "run-1", turn: 1, attempt: 1, delta: "<script>&秘密" };
    const raw = encodeServerMessage({
      v: 1,
      type: "event",
      seq: 1,
      revision: 2,
      sessionGeneration: 3,
      payload,
    });
    expect(JSON.parse(raw)).toEqual({
      v: 1,
      type: "event",
      seq: 1,
      revision: 2,
      sessionGeneration: 3,
      payload,
    });
    expect(raw).not.toContain("\\u003c");
  });
});
