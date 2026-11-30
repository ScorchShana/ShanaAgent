import type { SessionHistory } from "../sessions/session-store.js";
import type { HistoryMessage } from "./protocol.js";

export const PAGE_BYTES = 512 * 1024;
const CHUNK_BYTES = 256 * 1024;
const RUNS_PER_PAGE = 5;
type StoredRecord = SessionHistory["records"][number];
type StoredToolResult = Extract<StoredRecord, { type: "tool_result" }>;

export type HistoryRecord =
  | Exclude<StoredRecord, StoredToolResult>
  | (Omit<StoredToolResult, "priorContent" | "images"> & {
      hasPriorContent?: boolean;
      image?: { mimeType: string; width: number; height: number };
    })
  | { type: "record_ref"; recordSeq: number; ts: string; runId?: string; recordType: StoredRecord["type"] };

function runId(record: HistoryRecord | undefined): string | undefined {
  return record && "runId" in record ? record.runId : undefined;
}

function pageRunId(records: readonly StoredRecord[], index: number): string | undefined {
  const record = records[index];
  if (record?.type !== "checkpoint") return runId(record);
  let before = index - 1;
  let after = index + 1;
  while (records[before]?.type === "checkpoint") before--;
  while (records[after]?.type === "checkpoint") after++;
  const id = runId(records[before]);
  return id === runId(records[after]) ? id : undefined;
}

function viewRecord(record: StoredRecord): HistoryRecord {
  if (record.type !== "tool_result") return record;
  const { priorContent, images, ...result } = record;
  const image = images?.[0];
  return {
    ...result,
    ...(priorContent !== undefined ? { hasPriorContent: true } : {}),
    ...(image ? { image: { mimeType: image.mimeType, width: image.width, height: image.height } } : {}),
  };
}

function lowerBound(records: readonly StoredRecord[], seq: number): number {
  let low = 0;
  let high = records.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (records[middle]!.recordSeq < seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function historyPage(
  history: SessionHistory | null,
  sessionGeneration: number,
  requestId: string,
  range: { beforeRecordSeq?: number; fromRecordSeq?: number; limit?: number; activeRunId?: string },
): HistoryMessage {
  const records = history?.records ?? [];
  const backwards = range.fromRecordSeq === undefined;
  const fromRecordSeq = range.fromRecordSeq ?? 1;
  const limit = Math.min(range.limit ?? 200, 200);
  const edge = backwards
    ? lowerBound(records, range.beforeRecordSeq ?? Infinity)
    : lowerBound(records, fromRecordSeq);
  const payload: HistoryMessage["payload"] = {
    meta: history?.meta ?? null,
    records: [],
    warnings: [],
    fromRecordSeq,
    hasMore: false,
  };
  const message: HistoryMessage = { v: 1, type: "history", requestId, sessionGeneration, payload };
  // Leave room for cursor fields added after the records are selected.
  let bytes = Buffer.byteLength(JSON.stringify(message)) + 512;
  for (const warning of history?.warnings ?? []) {
    const size = Buffer.byteLength(JSON.stringify(warning)) + 1;
    if (bytes + size > PAGE_BYTES / 4) break;
    payload.warnings.push(warning);
    bytes += size;
  }
  const recordBudget = PAGE_BYTES - bytes;
  const runs = new Set<string>();
  if (range.activeRunId) runs.add(range.activeRunId);
  let index = backwards ? edge - 1 : edge;
  while (index >= 0 && index < records.length && payload.records.length < limit) {
    const record = records[index]!;
    const id =
      pageRunId(records, index) ?? (record.type === "user_prompt" ? String(record.recordSeq) : undefined);
    if (backwards && id && !runs.has(id) && runs.size === RUNS_PER_PAGE) break;
    if (id) runs.add(id);
    let visible = viewRecord(record);
    let size = Buffer.byteLength(JSON.stringify(visible)) + 1;
    if (size > recordBudget) {
      visible = {
        type: "record_ref",
        recordSeq: record.recordSeq,
        ts: record.ts,
        runId: runId(record),
        recordType: record.type,
      };
      size = Buffer.byteLength(JSON.stringify(visible)) + 1;
    }
    if (bytes + size > PAGE_BYTES) break;
    payload.records.push(visible);
    bytes += size;
    index += backwards ? -1 : 1;
  }
  if (backwards) {
    // If the previous Run partly fit, keep the newer whole Runs on this page.
    const incomplete = pageRunId(records, index);
    if (incomplete && pageRunId(records, index + 1) === incomplete) {
      let latestIndex = edge - 1;
      while (latestIndex > index + 1 && pageRunId(records, latestIndex) === undefined) latestIndex--;
      const latest = pageRunId(records, latestIndex);
      while (
        payload.records.length &&
        pageRunId(records, index + 1) === incomplete &&
        latest !== incomplete
      ) {
        payload.records.pop();
        index++;
      }
      if (payload.records.length && pageRunId(records, index + 1) === incomplete) {
        payload.partialBeforeRunId = incomplete;
        let turnOffset = 0;
        for (let earlier = index; earlier >= 0 && pageRunId(records, earlier) === incomplete; earlier--) {
          if (records[earlier]?.type === "assistant_message") turnOffset++;
        }
        payload.partialBeforeTurnOffset = turnOffset;
      }
    }
    payload.records.reverse();
    payload.hasOlder = index >= 0;
    payload.nextBeforeRecordSeq = payload.records[0]?.recordSeq;
    payload.fromRecordSeq = payload.nextBeforeRecordSeq ?? 1;
  } else {
    payload.hasMore = index < records.length;
    payload.nextFromRecordSeq = (payload.records.at(-1)?.recordSeq ?? fromRecordSeq - 1) + 1;
  }
  return message;
}

export function encodeChunk(bytes: Buffer, offset: number) {
  if (offset > bytes.length) return null;
  const end = Math.min(offset + CHUNK_BYTES, bytes.length);
  return {
    data: bytes.subarray(offset, end).toString("base64"),
    offset,
    totalBytes: bytes.length,
    nextOffset: end < bytes.length ? end : null,
  };
}

export function historyRecord(
  history: SessionHistory | null,
  {
    recordSeq,
    part,
    offset,
  }: { recordSeq: number; part: "record" | "priorContent" | "image"; offset: number },
) {
  const records = history?.records ?? [];
  const record = records[lowerBound(records, recordSeq)];
  if (!record || record.recordSeq !== recordSeq) return null;
  if (part === "record") return encodeChunk(Buffer.from(JSON.stringify(viewRecord(record))), offset);
  if (record.type !== "tool_result") return null;
  if (part === "priorContent" && record.priorContent !== undefined)
    return encodeChunk(Buffer.from(record.priorContent), offset);
  const image = record.images?.[0];
  if (part === "image" && image) return encodeChunk(Buffer.from(image.data, "base64"), offset);
  return null;
}
