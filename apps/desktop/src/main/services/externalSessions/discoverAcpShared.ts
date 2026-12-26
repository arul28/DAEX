import path from "node:path";
import type { ExternalSessionProvider } from "../../../shared/types/externalSessions";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import {
  countExternalSessionUserMessages,
  createBatchYielder,
  createFileRecordCache,
  cwdIsInScope,
  firstUserTextFromRecords,
  isAdeProbeSession,
  normalizeProviderCwd,
  readBoundedJsonlFile,
  recentExternalSessionMessagesFromRecords,
  recordWithFile,
  safeStat,
  sortDiscoveryRecords,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionDiscoveryStats,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import { PRODUCT_NAME_PATTERN } from "../../../shared/brandNames";

/**
 * Shared plumbing for the discoverers of Qwen, Kimi, Grok, Copilot and Muse.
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

const PRODUCT_HEADING_PROMPT = new RegExp(String.raw`^\s*(?:<user_query>\s*)?## ${PRODUCT_NAME_PATTERN}\b`, "u");
const PRODUCT_HEADING_AFTER_PROMPT = new RegExp(String.raw`\n\n---\n\n## ${PRODUCT_NAME_PATTERN}\n`, "u");

/**
 * DAEX's guidance block at the start of a text, headed "## DAEX" (or "## ADE"
 * before the rename). Some providers wrap the prompt in `<user_query>` first,
 * so the check looks inside that wrapper too.
 */
export function startsWithAdeGuidance(text: string | null | undefined): boolean {
  if (!text) return false;
  return PRODUCT_HEADING_PROMPT.test(text);
}

/**
 * Whether a session's first prompt is one a DAEX ACP chat sent: the guidance
 * block after the person's text and a `---` rule, or first in older chats.
 * After the rule only the bare heading line counts, so a person's own
 * "## DAEX notes" does not. A DAEX terminal's block has another heading ("DAEX
 * session guidance"), so its session stays importable.
 */
export function isAdeChatOpeningPrompt(text: string | null | undefined): boolean {
  if (!text) return false;
  return startsWithAdeGuidance(text) || PRODUCT_HEADING_AFTER_PROMPT.test(text);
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
  /** Exact when the whole history was read, else null: a history too long to read whole is not empty. */
  messageCount: number | null;
};

/** Preview, sampled messages, and prompt count from neutral records. */
export function summarizeNeutralRecords(
  provider: ExternalSessionProvider,
  window: { head: NeutralSessionRecord[]; tail: NeutralSessionRecord[]; all: NeutralSessionRecord[] | null },
): AcpRecordSummary {
  return {
    preview: firstUserTextFromRecords(window.head),
    messages: recentExternalSessionMessagesFromRecords(window.tail),
    messageCount: window.all ? countExternalSessionUserMessages(window.all, provider) : null,
  };
}

/** One session's history file, as a provider's folder listing finds it. */
export type SessionHistoryFile = ExternalSessionFileCandidate<{
  id: string;
  /** Where the session ran, for a history that does not say. */
  fallbackCwd?: string | null;
  /** The DAEX home the session lives in, so an import resumes it there. */
  configHome?: ExternalSessionConfigHome | null;
}>;

export type SessionHistory = {
  head: Record<string, unknown>[];
  tail: Record<string, unknown>[];
  /** Head and tail, or every record once when the whole file was read. */
  records: Record<string, unknown>[];
  /** True when `records` is the whole file. */
  complete: boolean;
  /** The first prompt as the provider stored it. */
  openingPrompt: string | null;
};

export type SessionDetails = {
  id?: string | null;
  cwd: string | null;
  title: string | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  /** The provider's own prompt count, used when the history was too long to read whole. */
  messageCount?: number | null;
  launch?: TerminalResumeLaunchConfig | null;
  /** DAEX's own chat, which an import list leaves out. */
  ownChat: boolean;
};

type CachedSession = { record: ExternalSessionDiscoveryRecord; ownChat: boolean };

/**
 * Reads one session per history file and keeps the result until the file, or
 * one of the small files beside it that `describe` reads, changes. A history
 * without a prompt, and one `describe` returns null for, is no session. Throws
 * when the history cannot be read, so nothing keeps it as an empty session.
 */
export function createSessionReader<T extends SessionHistoryFile>(spec: {
  provider: ExternalSessionProvider;
  /** The records in a line, for a log that wraps several in one. */
  unwrap?: (rows: Record<string, unknown>[]) => Record<string, unknown>[];
  turns: (records: Record<string, unknown>[]) => NeutralSessionRecord[];
  sidecars?: (file: T) => string[];
  describe: (file: T, history: SessionHistory) => SessionDetails | null;
}): (file: T, args: ExternalSessionDiscoveryArgs) => ExternalSessionDiscoveryRecord | null {
  // `null` is a cached answer: this file holds no session to import.
  const cache = createFileRecordCache<CachedSession | null>();
  const unwrap = spec.unwrap ?? ((rows) => rows);

  const readSession = (file: T): CachedSession | null => {
    const window = readBoundedJsonlFile(file.filePath, file.size, (rows) => (
      firstUserTextFromRecords(spec.turns(unwrap(rows))) != null
    ));
    if (!window) throw new Error("The session history could not be read.");
    const complete = window.all != null;
    const head = unwrap(window.head);
    const tail = complete ? head : unwrap(window.tail);
    const headTurns = spec.turns(head);
    const summary = summarizeNeutralRecords(spec.provider, {
      head: headTurns,
      tail: complete ? headTurns : spec.turns(tail),
      all: complete ? headTurns : null,
    });
    if (summary.messageCount === 0) return null;
    const details = spec.describe(file, {
      head,
      tail,
      records: complete ? head : [...head, ...tail],
      complete,
      openingPrompt: headTurns.find((turn) => turn.type === "user")?.message.content ?? null,
    });
    if (!details) return null;
    return {
      ownChat: details.ownChat,
      record: recordWithFile({
        provider: spec.provider,
        id: details.id ?? file.id,
        cwd: normalizeProviderCwd(details.cwd),
        title: details.title,
        preview: summary.preview,
        messages: summary.messages,
        createdAt: details.createdAt,
        updatedAt: Math.max(details.updatedAt ?? 0, file.mtimeMs) || null,
        messageCount: summary.messageCount ?? details.messageCount,
        launch: details.launch,
        filePath: file.filePath,
        sourceMtimeMs: file.mtimeMs,
        sizeBytes: file.size,
      }),
    };
  };

  return (file, args) => {
    const beside = (spec.sidecars?.(file) ?? []).map(safeStat).filter((stat) => stat != null);
    const size = beside.reduce((total, stat) => total + stat.size, file.size);
    const mtimeMs = beside.reduce((latest, stat) => Math.max(latest, stat.mtimeMs), file.mtimeMs);
    let session = cache.get(file.filePath, size, mtimeMs);
    if (session === undefined) {
      if (args.scanStats) args.scanStats.filesRead += 1;
      session = readSession(file);
      cache.set(file.filePath, size, mtimeMs, session);
    }
    if (!session || (session.ownChat && args.includeAdeOwned !== true)) return null;
    const cwd = session.record.cwd ?? normalizeProviderCwd(file.fallbackCwd);
    if (!cwdIsInScope(cwd, args.scopeRoots)) return null;
    return { ...session.record, cwd, ...(file.configHome ? { configHome: file.configHome } : {}) };
  };
}

/**
 * Read candidates newest-first (or in `compare` order) until `limit` sessions survive.
 *
 * Filters run before capping: these stores can have hundreds of rejects
 * (ADE's own chats, subagents, headless/empty runs, out-of-scope folders)
 * ahead of real sessions, so cutting before filtering hides real work. A row
 * that can still prove empty (no prompt seen, not counted) is returned above
 * the limit for the same reason: the caller counts it, then cuts the list.
 * Yields cooperatively so large stores never block the event loop.
 */
export async function collectNewestSessions<T extends { mtimeMs: number }>(args: {
  candidates: T[];
  limit: number;
  lookupId: string | null;
  read: (candidate: T) => ExternalSessionDiscoveryRecord | null;
  compare?: (left: T, right: T) => number;
  scanStats?: ExternalSessionDiscoveryStats | null;
}): Promise<ExternalSessionDiscoveryRecord[]> {
  const ordered = args.candidates.slice().sort(args.compare ?? ((left, right) => right.mtimeMs - left.mtimeMs));
  const recordsById = new Map<string, ExternalSessionDiscoveryRecord>();
  let withPrompt = 0;
  const yielder = createBatchYielder(args.scanStats);
  try {
    for (const candidate of ordered) {
      const y = yielder.maybeYield();
      if (y) await y;
      let record: ExternalSessionDiscoveryRecord | null;
      try {
        record = args.read(candidate);
      } catch {
        if (args.scanStats) args.scanStats.unreadable += 1;
        continue;
      }
      if (!record || recordsById.has(record.id)) continue;
      if (args.lookupId ? record.id !== args.lookupId : isAdeProbeSession(record)) continue;
      recordsById.set(record.id, record);
      if (record.preview || record.messageCount != null) withPrompt += 1;
      if (args.lookupId || withPrompt >= args.limit) break;
    }
  } finally {
    yielder.finish();
  }
  return sortDiscoveryRecords(Array.from(recordsById.values()), recordsById.size);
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
