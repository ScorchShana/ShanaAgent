import { afterEach, describe, expect, it, vi } from "vitest";
import { WebRequestUnknownError } from "../../../src/web/client/connection.js";
import {
  HistorySync,
  type HistoryPageResult,
  type HistorySyncContext,
} from "../../../src/web/client/history-sync.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness() {
  let context: HistorySyncContext | null = { connectionEpoch: 1, sessionGeneration: 1 };
  let lastRecordSeq = 0;
  const load = vi.fn<(fromRecordSeq: number, context: HistorySyncContext) => Promise<HistoryPageResult>>();
  const resync = vi.fn();
  const notify = vi.fn();
  const sync = new HistorySync({
    context: () => context,
    lastRecordSeq: () => lastRecordSeq,
    load,
    resync,
    notify,
  });
  return {
    sync,
    load,
    resync,
    notify,
    setContext(value: HistorySyncContext | null) {
      context = value;
    },
    setLastRecordSeq(value: number) {
      lastRecordSeq = value;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("HistorySync", () => {
  it("retries with backoff until a finite failure sequence converges", async () => {
    vi.useFakeTimers();
    const { sync, load, notify } = harness();
    load
      .mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second"))
      .mockResolvedValue({ current: true });
    sync.resume();
    await vi.advanceTimersByTimeAsync(500);
    expect(sync.state).toMatchObject({ dirty: true, loading: false, retrying: true, failures: 2 });
    expect(notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(3);
    expect(sync.state).toEqual({ dirty: false, loading: false, retrying: false, failures: 0 });
  });

  it("runs another pass when History becomes dirty during a read", async () => {
    const { sync, load } = harness();
    const first = deferred<HistoryPageResult>();
    load.mockReturnValueOnce(first.promise).mockResolvedValue({ current: true });
    sync.resume();
    sync.markDirty();
    first.resolve({ current: true });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(sync.state.dirty).toBe(false);
  });

  it("keeps following pages while each cursor advances", async () => {
    const { sync, load, setLastRecordSeq } = harness();
    load
      .mockImplementationOnce(async () => {
        setLastRecordSeq(200);
        return { current: true, hasMore: true, nextFromRecordSeq: 201 };
      })
      .mockImplementationOnce(async () => {
        setLastRecordSeq(400);
        return { current: true, hasMore: true, nextFromRecordSeq: 401 };
      })
      .mockResolvedValueOnce({ current: true });
    sync.resume();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    expect(load.mock.calls.map(([from]) => from)).toEqual([1, 201, 401]);
    expect(sync.state.dirty).toBe(false);
  });

  it("requests resync for a stale page and waits for the new barrier", async () => {
    const { sync, load, resync } = harness();
    load.mockResolvedValueOnce({ current: false }).mockResolvedValue({ current: true });
    sync.resume();
    await vi.waitFor(() => expect(resync).toHaveBeenCalledTimes(1));
    expect(sync.state).toMatchObject({ dirty: true, loading: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(load).toHaveBeenCalledTimes(1);
    sync.resume();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(sync.state.dirty).toBe(false);
  });

  it("invalidates an old response on disconnect and restarts for the new generation", async () => {
    const { sync, load, setContext } = harness();
    const old = deferred<HistoryPageResult>();
    load.mockReturnValueOnce(old.promise).mockResolvedValue({ current: true });
    sync.resume();
    setContext(null);
    sync.reset();
    old.resolve({ current: true, hasMore: true, nextFromRecordSeq: 10 });
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    expect(sync.state.dirty).toBe(true);
    setContext({ connectionEpoch: 2, sessionGeneration: 2 });
    sync.resume();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(load.mock.calls[1]?.[1]).toEqual({ connectionEpoch: 2, sessionGeneration: 2 });
  });

  it("waits for resynchronization instead of retrying an unknown History result", async () => {
    const { sync, load, resync } = harness();
    load.mockRejectedValueOnce(new WebRequestUnknownError()).mockResolvedValue({ current: true });
    sync.resume();
    await vi.waitFor(() => expect(resync).toHaveBeenCalledTimes(1));
    expect(sync.state).toMatchObject({ dirty: true, retrying: false, loading: false });
    sync.resume();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(sync.state.dirty).toBe(false);
  });

  it("offers a manual retry without waiting for the backoff timer", async () => {
    vi.useFakeTimers();
    const { sync, load } = harness();
    load.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ current: true });
    sync.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.state.retrying).toBe(true);
    sync.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    expect(sync.state.dirty).toBe(false);
  });
});
