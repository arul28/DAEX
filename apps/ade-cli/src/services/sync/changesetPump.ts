import { randomBytes } from "node:crypto";
import type {
  CrsqlChangeRow,
  SyncChangesetBatchPayload,
} from "../../../../desktop/src/shared/types";

export const DEFAULT_MAX_CHANGESET_BATCH_BYTES = 256 * 1024;
export const DEFAULT_MAX_CHANGESET_BATCH_ROWS = 250;
/**
 * The largest sync step (all changes of one db_version) the host sends whole;
 * a larger one goes out in parts of this size. A receiver drops the connection
 * at an envelope over 25 MB, and one step can be far more: a rebuild of the
 * chat table puts every chat of the project in one step.
 */
export const MAX_CHANGESET_STEP_BYTES = 1024 * 1024;

export type SelectedChangesetBatchChunk = {
  changes: CrsqlChangeRow[];
  toDbVersion: number;
};

// Cache UTF-8 JSON byte size per immutable `CrsqlChangeRow` so multi-peer
// broadcasts sharing a deduplicated export do not re-stringify every row N times.
const changeRowByteLengthCache = new WeakMap<CrsqlChangeRow, number>();

function changeRowJsonByteLength(change: CrsqlChangeRow): number {
  const cached = changeRowByteLengthCache.get(change);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(change), "utf8");
  changeRowByteLengthCache.set(change, bytes);
  return bytes;
}

/** Whether the first step in `changes` is too large to send whole. */
export function startsWithLargeChangesetStep(changes: readonly CrsqlChangeRow[]): boolean {
  let bytes = 0;
  for (const change of changes) {
    if (change.db_version !== changes[0].db_version) return false;
    bytes += changeRowJsonByteLength(change);
    if (bytes > MAX_CHANGESET_STEP_BYTES) return true;
  }
  return false;
}

/**
 * How many of a large step's changes go in the next part, and their size. The
 * step is in row order and a part holds whole rows only: a phone deletes a row
 * whose delete marker comes without the cells after it. A row larger than
 * `maxBytes` is a part of its own.
 */
export function selectLargeStepPart(
  changes: readonly CrsqlChangeRow[],
  maxBytes: number,
): { rows: number; bytes: number } {
  let bytes = 0;
  let part = { rows: 0, bytes: 0 };
  for (let index = 0; index < changes.length && (bytes <= maxBytes || part.rows === 0); index += 1) {
    const change = changes[index];
    const next = changes[index + 1];
    bytes += changeRowJsonByteLength(change);
    if (next && next.table === change.table && isSamePk(next.pk, change.pk)) continue;
    if (part.rows === 0 || bytes <= maxBytes) part = { rows: index + 1, bytes };
  }
  return part;
}

function isSamePk(left: CrsqlChangeRow["pk"], right: CrsqlChangeRow["pk"]): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

export function selectChangesetBatchChunk(args: {
  changes: CrsqlChangeRow[];
  fromDbVersion: number;
  toDbVersion: number;
  maxRows: number;
  maxBytes: number;
  /** End the chunk before a step larger than this; empty when it is the first one. */
  maxStepBytes?: number;
}): SelectedChangesetBatchChunk | null {
  let chunk: CrsqlChangeRow[] = [];
  let chunkBytes = 0;
  let lastIncludedDbVersion: number | null = null;
  let stepStart = 0;
  let stepBytes = 0;

  for (const change of args.changes) {
    const changeDbVersion = Number(change.db_version ?? args.fromDbVersion);
    const changeBytes = changeRowJsonByteLength(change);
    // maxBytes is a split target, not a hard per-row cap; one CRR row cannot be split safely.
    // The watermark is db_version-only, so rows sharing a db_version must ack together.
    if (
      chunk.length > 0
      && changeDbVersion !== lastIncludedDbVersion
      && (chunk.length >= args.maxRows || chunkBytes + changeBytes > args.maxBytes)
    ) {
      break;
    }
    if (changeDbVersion !== lastIncludedDbVersion) {
      stepStart = chunk.length;
      stepBytes = 0;
    }
    stepBytes += changeBytes;
    if (args.maxStepBytes != null && stepBytes > args.maxStepBytes) {
      return {
        changes: chunk.slice(0, stepStart),
        toDbVersion: stepStart > 0 ? Number(chunk[stepStart - 1].db_version) : args.fromDbVersion,
      };
    }
    chunk.push(change);
    chunkBytes += changeBytes;
    lastIncludedDbVersion = changeDbVersion;
  }

  if (chunk.length === 0 && args.toDbVersion <= args.fromDbVersion) return null;

  const chunkToDbVersion = lastIncludedDbVersion ?? args.toDbVersion;
  return { changes: chunk, toDbVersion: chunkToDbVersion };
}

export function makeChangesetBatchId(args: {
  deviceId: string;
  fromDbVersion: number;
  toDbVersion: number;
  nowMs?: number;
  entropyHex?: string;
}): string {
  const nowMs = args.nowMs ?? Date.now();
  const entropyHex = args.entropyHex ?? randomBytes(4).toString("hex");
  return `changeset:${args.deviceId}:${args.fromDbVersion}:${args.toDbVersion}:${nowMs}:${entropyHex}`;
}

export function buildChangesetBatchPayload(args: {
  deviceId: string;
  reason: SyncChangesetBatchPayload["reason"];
  fromDbVersion: number;
  toDbVersion: number;
  changes: CrsqlChangeRow[];
  maxRows?: number;
  maxBytes?: number;
  maxStepBytes?: number;
  nowMs?: number;
  entropyHex?: string;
}): SyncChangesetBatchPayload | null {
  const selected = selectChangesetBatchChunk({
    changes: args.changes,
    fromDbVersion: args.fromDbVersion,
    toDbVersion: args.toDbVersion,
    maxRows: args.maxRows ?? DEFAULT_MAX_CHANGESET_BATCH_ROWS,
    maxBytes: args.maxBytes ?? DEFAULT_MAX_CHANGESET_BATCH_BYTES,
    maxStepBytes: args.maxStepBytes,
  });
  if (!selected || selected.changes.length === 0) return null;

  const batchId = makeChangesetBatchId({
    deviceId: args.deviceId,
    fromDbVersion: args.fromDbVersion,
    toDbVersion: selected.toDbVersion,
    nowMs: args.nowMs,
    entropyHex: args.entropyHex,
  });
  return {
    batchId,
    reason: args.reason,
    fromDbVersion: args.fromDbVersion,
    toDbVersion: selected.toDbVersion,
    changes: selected.changes,
  };
}
