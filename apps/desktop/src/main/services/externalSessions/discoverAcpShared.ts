import path from "node:path";
import type { ExternalSessionProvider } from "../../../shared/types/externalSessions";
import {
  asRecord,
  countExternalSessionUserMessages,
  createBatchYielder,
  firstUserTextFromRecords,
  readBoundedJsonlFile,
  readFilePrefix,
  recentExternalSessionMessagesFromRecords,
  recordWithFile,
  safeParseJson,
  sortDiscoveryRecords,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionDiscoveryStats,
} from "./discoveryUtils";
import { PRODUCT_NAME_PATTERN } from "../../../shared/brandNames";

/**
 * Shared plumbing for the ACP-provider discoverers (Qwen, Kimi, Grok, Copilot).
 *
 * Each of those CLIs writes its own record shape, so every discoverer first
 * maps its records to one neutral form — `{ type, timestamp, message: { role,
 * content } }` — and then hands that to the same shared helpers every other
 * provider uses for the preview, the sampled messages, and the prompt count.
 * The mapping is the only provider-specific part; what counts as a user turn,
 * how transport markup is stripped, and how text is clipped stay in one place.
 */

export type NeutralSessionRecord = {
  type: "user" | "assistant";
  timestamp: number | string | null;
  message: { role: "user" | "assistant"; content: string };
};

export function neutralRecord(
  role: "user" | "assistant",
  text: string | null | undefined,
  timestamp: number | string | null | undefined,
): NeutralSessionRecord | null {
  if (typeof text !== "string" || !text.trim()) return null;
  return { type: role, timestamp: timestamp ?? null, message: { role, content: text } };
}

const ACP_HEAD_BYTES = 64 * 1024;
const ACP_TAIL_BYTES = 64 * 1024;

export type JsonlWindow = {
  head: Record<string, unknown>[];
  tail: Record<string, unknown>[];
  /** Every record, when head+tail covered the whole file. */
  all: Record<string, unknown>[] | null;
};

/** A bounded read of a JSONL history: whole when head+tail cover it, else head + tail. */
export function readJsonlWindow(
  filePath: string,
  size: number,
  headBytes = ACP_HEAD_BYTES,
  tailBytes = ACP_TAIL_BYTES,
): JsonlWindow {
  const bounded = readBoundedJsonlFile(filePath, size, headBytes, tailBytes);
  if (!bounded) return { head: [], tail: [], all: null };
  const toRecords = (rows: unknown[]) => rows
    .map(asRecord)
    .filter((record): record is Record<string, unknown> => record != null);
  if (bounded.all) {
    const all = toRecords(bounded.all);
    return { head: all, tail: all, all };
  }
  return {
    head: toRecords(bounded.head),
    tail: toRecords(bounded.tail),
    all: null,
  };
}

/** Small JSON documents (summary.json, state.json, workspaces.json). */
export function readSmallJson(filePath: string, maxBytes = 256 * 1024): Record<string, unknown> | null {
  const text = readFilePrefix(filePath, maxBytes);
  return text ? asRecord(safeParseJson(text)) : null;
}

const PRODUCT_HEADING_PROMPT = new RegExp(String.raw`^\s*(?:<user_query>\s*)?## ${PRODUCT_NAME_PATTERN}\b`, "u");

/**
 * DAEX's own ACP chats open with the guidance block, headed "## DAEX" (or
 * "## ADE" before the rename). Some providers wrap the
 * prompt in `<user_query>` first, so the check looks inside that wrapper too.
 */
export function startsWithAdeGuidance(text: string | null | undefined): boolean {
  if (!text) return false;
  return PRODUCT_HEADING_PROMPT.test(text);
}

/** Expand a leading `~` the way the provider CLIs do for their own env overrides. */
export function expandHomePath(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(homeDir, value.slice(2));
  return path.resolve(value);
}

export type AcpRecordSummary = {
  preview: string | null;
  messages: ReturnType<typeof recentExternalSessionMessagesFromRecords>;
  /** Exact when the whole history was read, else null. */
  messageCount: number | null;
  /** True when at least one real prompt was seen in the records read. */
  hasPrompt: boolean;
};

/** Preview, sampled messages, and prompt count from neutral records. */
export function summarizeNeutralRecords(
  provider: ExternalSessionProvider,
  window: { head: NeutralSessionRecord[]; tail: NeutralSessionRecord[]; all: NeutralSessionRecord[] | null },
): AcpRecordSummary {
  const messageCount = window.all ? countExternalSessionUserMessages(window.all, provider) : null;
  const hasPrompt = messageCount != null
    ? messageCount > 0
    : countExternalSessionUserMessages(window.head, provider) > 0
      || countExternalSessionUserMessages(window.tail, provider) > 0;
  return {
    preview: firstUserTextFromRecords(window.head),
    messages: recentExternalSessionMessagesFromRecords(window.tail),
    messageCount,
    hasPrompt,
  };
}

/** `recordWithFile` plus the on-disk size of the history file. */
export function acpDiscoveryRecord(
  args: Parameters<typeof recordWithFile>[0] & { sizeBytes: number | null },
): ExternalSessionDiscoveryRecord {
  const { sizeBytes, ...rest } = args;
  return { ...recordWithFile(rest), sizeBytes };
}

/**
 * Read candidates newest-first until `limit` sessions survive.
 *
 * Filters run before capping: these stores can have hundreds of rejects
 * (ADE's own chats, subagents, headless/empty runs, out-of-scope folders)
 * ahead of real sessions, so cutting before filtering hides real work.
 * Yields cooperatively so large stores never block the event loop.
 */
export async function collectNewestSessions<T extends { mtimeMs: number }>(args: {
  candidates: T[];
  limit: number;
  lookupId: string | null;
  read: (candidate: T) => ExternalSessionDiscoveryRecord | null | Promise<ExternalSessionDiscoveryRecord | null>;
  scanStats?: ExternalSessionDiscoveryStats | null;
}): Promise<ExternalSessionDiscoveryRecord[]> {
  const ordered = args.candidates.slice().sort((left, right) => right.mtimeMs - left.mtimeMs);
  const recordsById = new Map<string, ExternalSessionDiscoveryRecord>();
  const yielder = createBatchYielder(args.scanStats);
  try {
    for (const candidate of ordered) {
      const y = yielder.maybeYield();
      if (y) await y;
      const record = await args.read(candidate);
      if (!record || recordsById.has(record.id)) continue;
      if (args.lookupId && record.id !== args.lookupId) continue;
      recordsById.set(record.id, record);
      if (!args.lookupId && recordsById.size >= args.limit) break;
    }
  } finally {
    yielder.finish();
  }
  return sortDiscoveryRecords(Array.from(recordsById.values()), args.limit);
}

/** Rejects ids that would escape the directory they are joined onto. */
export function safeLookupId(sessionId: string | null | undefined): string | null | false {
  const id = sessionId?.trim() || null;
  if (!id) return null;
  return id === path.basename(id) && id !== "." && id !== ".." ? id : false;
}

export function compact<T>(values: Array<T | null | undefined>): T[] {
  return values.filter((value): value is T => value != null);
}
