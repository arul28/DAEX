import fs from "node:fs";
import path from "node:path";
import type {
  AgentChatEvent,
  AgentChatEventEnvelope,
  ExternalSessionHistoryLoss,
  ExternalSessionProvider,
} from "../../../../shared/types";
import { BRAND } from "../../../../shared/brand";
import {
  externalImportEnvelope,
  finalizeExternalImportEvents,
  MAX_IMPORT_TRANSCRIPT_BYTES,
  type ExternalChatHistoryImportOptions,
} from "../../chat/externalChatHistoryImport";
import { claudeSessionTree } from "../../chat/claudeImportRecords";
import { dropLeftBranches, type SessionRecordTree } from "../../chat/sessionEntryChain";
import type { ExternalSessionDiscoveryRecord } from "../discoveryUtils";
import { loadAntigravityStorePage } from "./antigravity";
import { claudeRecordsToEvents } from "./claude";
import { codexRecordsToEvents } from "./codex";
import { EnvelopeSink, type JsonlConverter } from "./common";
import { copilotRecordsToEvents } from "./copilot";
import { cursorRecordsToEvents, loadCursorStorePage } from "./cursor";
import { grokRecordsToEvents } from "./grok";
import { kimiRecordsToEvents } from "./kimi";
import { museRecordsToEvents } from "./muse";
import { loadOpenCodeStoreEvents } from "./opencode";
import { cutPage, decodeEventsCursor, openByteSource, readJsonlWindow, type ByteSource, type EventsCursor } from "./paging";
import { piRecordsToEvents, piSessionTree } from "./pi";
import { qwenRecordsToEvents, qwenSessionTree } from "./qwen";
import { discoverExternalSessionRecord } from "./records";

export { discoverExternalSessionRecord } from "./records";
export { decodeEventsCursor, encodeEventsCursor } from "./paging";

/**
 * Why the events are loaded. A preview omits the "Imported from"
 * notice an import writes at the top of the chat.
 */
export type ExternalSessionEventsPurpose = "preview" | "import";

export type LoadExternalSessionEventsArgs = {
  provider: ExternalSessionProvider;
  sessionId: string;
  /** The discovery record for the session (source path, cwd, sampled messages). */
  record: ExternalSessionDiscoveryRecord | null;
  /** Written into every envelope's `sessionId`. */
  chatSessionId: string;
  laneId?: string | null;
  purpose: ExternalSessionEventsPurpose;
  /** Content events per page (notices excluded). */
  maxEvents?: number;
  /** Cursor from a previous page's `olderCursor`: load the page before it. */
  before?: string | null;
  importedAt?: number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Find the session even though ADE ran it (Recently deleted). */
  includeAdeOwned?: boolean;
};

export type ExternalSessionEventsPage = {
  /** Oldest to newest. */
  events: AgentChatEventEnvelope[];
  hasOlder: boolean;
  olderCursor: string | null;
  /** True when the source was cut (byte or event caps). */
  truncated: boolean;
  /** Set when the store could not be read, so a page without events does not mean the history ends here. */
  unreadable?: true;
  /** A record of this page was too long to read, so it is left out. */
  skippedRecord?: true;
  /** A message or tool result of this page shows only its start. */
  shortened?: true;
  /** Source session start timestamp (epoch ms) from discovery, when available. */
  sourceCreatedAt?: number | null;
  /** Source session last-activity timestamp (epoch ms) from discovery, when available. */
  sourceLastActivityAt?: number | null;
};

/** Content events per preview page. */
export const EXTERNAL_SESSION_PREVIEW_PAGE_EVENTS = 200;
/** Content events an import keeps, as `externalChatHistoryImport` does. */
export const EXTERNAL_SESSION_IMPORT_MAX_EVENTS = 2000;
/** First byte window a preview page reads from a JSONL store. */
export const EXTERNAL_SESSION_PREVIEW_WINDOW_BYTES = 2 * 1024 * 1024;
/**
 * A preview window grows (doubling) until it holds a full page or reaches
 * this size. Older bytes stay reachable through `olderCursor`.
 */
export const EXTERNAL_SESSION_PREVIEW_MAX_WINDOW_BYTES = 16 * 1024 * 1024;
/** Decoded history (UTF-8 bytes of its events) a recovery keeps at most, newest first. One more page is read at most. */
const WHOLE_HISTORY_MAX_BYTES = 64 * 1024 * 1024;
/** Content events per page of a recovery: a page ends at its byte window, not here. */
const WHOLE_HISTORY_PAGE_EVENTS = 100_000;
/** Consecutive empty windows skipped before a page gives up. */
const MAX_EMPTY_WINDOWS = 4;

const JSONL_CONVERTERS: Partial<Record<ExternalSessionProvider, JsonlConverter>> = {
  claude: claudeRecordsToEvents,
  droid: claudeRecordsToEvents,
  codex: codexRecordsToEvents,
  pi: piRecordsToEvents,
  cursor: cursorRecordsToEvents,
  qwen: qwenRecordsToEvents,
  grok: grokRecordsToEvents,
  copilot: copilotRecordsToEvents,
  kimi: kimiRecordsToEvents,
  muse: museRecordsToEvents,
};

/** The providers that keep the turns of a rewind or a left branch in the file. */
const JSONL_TREES: Partial<Record<ExternalSessionProvider, SessionRecordTree>> = {
  claude: claudeSessionTree,
  pi: piSessionTree,
  qwen: qwenSessionTree,
};

/**
 * The JSONL file a provider's converter reads. Discovery may point at the
 * session folder or a sibling file for the ACP stores, so those resolve the
 * conversation file inside the session folder.
 */
export function jsonlSourceFor(provider: ExternalSessionProvider, record: ExternalSessionDiscoveryRecord | null): string | null {
  const sourcePath = record?.sourcePath?.trim();
  if (!sourcePath) return null;
  const inSessionFolder = (...segments: string[]): string | null => {
    if (path.basename(sourcePath) === segments[segments.length - 1]) return sourcePath;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(sourcePath);
    } catch {
      return null;
    }
    const folder = stat.isDirectory() ? sourcePath : path.dirname(sourcePath);
    const candidate = path.join(folder, ...segments);
    return fs.existsSync(candidate) ? candidate : null;
  };
  switch (provider) {
    case "grok": {
      const history = inSessionFolder("chat_history.jsonl");
      if (!history) return null;
      // Grok rewrites its history when it compacts; its update log keeps every turn.
      const updates = path.join(path.dirname(history), "updates.jsonl");
      const compacted = fs.existsSync(path.join(path.dirname(history), "compaction_checkpoints"));
      return compacted && fs.existsSync(updates) ? updates : history;
    }
    case "copilot":
      return inSessionFolder("events.jsonl");
    case "kimi":
      return sourcePath.toLowerCase().endsWith(".jsonl") ? sourcePath : inSessionFolder("agents", "main", "wire.jsonl");
    default:
      // Cursor sessions known only through `store.db` have no JSONL; see
      // `cursorStoreSourceFor`.
      return /\.jsonl(?:\.zst)?$/iu.test(sourcePath) ? sourcePath : null;
  }
}

/** A Cursor chat known only through its `store.db` (no agent transcript). */
function cursorStoreSourceFor(record: ExternalSessionDiscoveryRecord | null): string | null {
  const sourcePath = record?.sourcePath?.trim();
  return sourcePath && path.basename(sourcePath) === "store.db" ? sourcePath : null;
}

type RawPage = {
  page: AgentChatEventEnvelope[];
  earlier: AgentChatEventEnvelope[];
  olderCursor: string | null;
  bytesTruncated: boolean;
  skippedRecord?: true;
  shortened?: true;
};

type JsonlPageArgs = {
  filePath: string;
  convert: JsonlConverter;
  tree: SessionRecordTree | null;
  options: ExternalChatHistoryImportOptions;
  cursor: EventsCursor | null;
  maxEvents: number;
  initialBytes: number;
  maxBytes: number;
  /** Whole windows with no conversation to skip before giving up (0 for import). */
  maxEmptyWindows: number;
  fallbackBaseMs: number;
};

async function loadJsonlPage(args: JsonlPageArgs): Promise<RawPage | null> {
  // One source for all the windows a page tries: a compressed log is inflated whole each time it is opened.
  const source = await openByteSource(args.filePath).catch(() => null);
  if (!source) return null;
  try {
    return await readJsonlPage(source, args);
  } finally {
    await source.close().catch(() => undefined);
  }
}

async function readJsonlPage(source: ByteSource, args: JsonlPageArgs): Promise<RawPage | null> {
  let end = args.cursor?.end ?? null;
  const index = args.cursor?.index ?? null;
  let bytes = Math.min(args.maxBytes, args.cursor?.bytes ?? args.initialBytes);
  let leaf = args.cursor?.leaf;
  let emptyWindows = 0;
  let skippedRecord = false;
  for (;;) {
    const window = await readJsonlWindow(source, { end, maxBytes: bytes });
    if (!window) return null;
    const { records, olderLeafId } = args.tree
      ? dropLeftBranches(window.records, args.tree, leaf, window.start > 0)
      : { records: window.records, olderLeafId: undefined };
    const events = args.convert(records, {
      options: args.options,
      lineKeys: window.offsets.map(String),
      // Offsets are absolute, so undated rows stay ordered across windows.
      fallbackMs: (i) => args.fallbackBaseMs + Math.floor((window.offsets[i] ?? 0) / 64),
    });
    if (index === null && window.start > 0) {
      // Too few events for a page: widen this window before cutting it.
      if (events.length < args.maxEvents && bytes < args.maxBytes) {
        bytes = Math.min(args.maxBytes, bytes * 2);
        continue;
      }
      skippedRecord ||= window.skippedLine === true;
      // Nothing conversational in a whole window: step back a window.
      if (events.length === 0 && emptyWindows < args.maxEmptyWindows) {
        emptyWindows += 1;
        end = window.start;
        leaf = olderLeafId;
        bytes = args.initialBytes;
        continue;
      }
    }
    const cut = cutPage(events, {
      maxEvents: args.maxEvents,
      index,
      windowStart: window.start,
      windowEnd: window.readEnd,
      windowBytes: bytes,
      leaf,
      olderLeaf: olderLeafId,
    });
    return { ...cut, bytesTruncated: window.start > 0, ...(skippedRecord ? { skippedRecord: true } : {}) };
  }
}

async function loadOpenCodePage(args: {
  sessionId: string;
  record: ExternalSessionDiscoveryRecord | null;
  options: ExternalChatHistoryImportOptions;
  cursor: EventsCursor | null;
  maxEvents: number;
  fallbackBaseMs: number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<RawPage | null> {
  const loaded = loadOpenCodeStoreEvents({
    sessionId: args.sessionId,
    options: args.options,
    fallbackBaseMs: args.fallbackBaseMs,
    ...(args.record?.adeOwned ? { adeOwned: true } : {}),
    ...(args.homeDir ? { homeDir: args.homeDir } : {}),
    ...(args.env ? { env: args.env } : {}),
  });
  if (!loaded) return null;
  const cut = cutPage(loaded.events, {
    maxEvents: args.maxEvents,
    index: args.cursor?.index ?? null,
    windowStart: null,
    windowEnd: null,
    windowBytes: null,
  });
  return { ...cut, bytesTruncated: loaded.truncated };
}

function sampledContentEvents(
  record: ExternalSessionDiscoveryRecord | null,
  options: ExternalChatHistoryImportOptions,
): AgentChatEventEnvelope[] {
  const sink = new EnvelopeSink(options);
  (record?.messages ?? []).forEach((message, index) => {
    const timestamp = new Date((message.at ?? record?.createdAt ?? 0) + index).toISOString();
    const id = `sampled:${index}`;
    if (message.role === "user") {
      sink.push({ type: "user_message", text: message.text, messageId: id }, timestamp, id);
    } else {
      sink.text(message.text, timestamp, id);
    }
  });
  return sink.out;
}

/** The conversation of one external session as ADE chat events. */
export async function loadExternalSessionEvents(
  args: LoadExternalSessionEventsArgs,
): Promise<ExternalSessionEventsPage> {
  const record = args.record
    ?? await discoverExternalSessionRecord(args.provider, args.sessionId, {
      ...(args.homeDir ? { homeDir: args.homeDir } : {}),
      ...(args.env ? { env: args.env } : {}),
      ...(args.includeAdeOwned ? { includeAdeOwned: true } : {}),
    }).catch(() => null);
  const isImport = args.purpose === "import";
  const maxEvents = Math.max(1, Math.floor(
    args.maxEvents ?? (isImport ? EXTERNAL_SESSION_IMPORT_MAX_EVENTS : EXTERNAL_SESSION_PREVIEW_PAGE_EVENTS),
  ));
  const importedAt = args.importedAt ?? Date.now();
  const options: ExternalChatHistoryImportOptions = {
    sessionId: args.chatSessionId,
    provider: args.provider,
    externalSessionId: args.sessionId,
    importedAt,
    laneId: args.laneId ?? null,
    maxEvents,
  };
  const cursor = decodeEventsCursor(args.before);
  const fallbackBaseMs = record?.createdAt ?? record?.updatedAt ?? importedAt;
  const byteLimit = isImport ? MAX_IMPORT_TRANSCRIPT_BYTES : EXTERNAL_SESSION_PREVIEW_MAX_WINDOW_BYTES;

  const cursorStorePath = args.provider === "cursor" ? cursorStoreSourceFor(record) : null;
  const antigravityStorePath = args.provider === "antigravity" ? record?.sourcePath?.trim() || null : null;
  let raw: RawPage | null = null;
  try {
    if (args.provider === "opencode") {
      raw = await loadOpenCodePage({
        sessionId: args.sessionId,
        record,
        options,
        cursor,
        maxEvents,
        fallbackBaseMs,
        ...(args.homeDir ? { homeDir: args.homeDir } : {}),
        ...(args.env ? { env: args.env } : {}),
      });
    } else if (antigravityStorePath) {
      raw = loadAntigravityStorePage({
        file: antigravityStorePath,
        options,
        cursor,
        maxEvents,
        maxBytes: byteLimit,
        fallbackBaseMs,
      });
    } else if (cursorStorePath) {
      raw = loadCursorStorePage({
        storePath: cursorStorePath,
        options,
        cursor,
        maxEvents,
        maxBytes: byteLimit,
        fallbackBaseMs,
      });
    } else {
      const convert = JSONL_CONVERTERS[args.provider];
      const filePath = convert ? jsonlSourceFor(args.provider, record) : null;
      if (convert && filePath) {
        raw = await loadJsonlPage({
          filePath,
          convert,
          tree: JSONL_TREES[args.provider] ?? null,
          options,
          cursor,
          maxEvents,
          // An import reads its whole byte budget at once, as before.
          initialBytes: isImport ? MAX_IMPORT_TRANSCRIPT_BYTES : EXTERNAL_SESSION_PREVIEW_WINDOW_BYTES,
          maxBytes: byteLimit,
          // An import stays inside its byte budget, as before.
          maxEmptyWindows: isImport ? 0 : MAX_EMPTY_WINDOWS,
          fallbackBaseMs,
        });
      }
    }
  } catch {
    raw = null;
  }

  const losses = {
    ...(raw?.skippedRecord ? { skippedRecord: true as const } : {}),
    ...(raw?.shortened ? { shortened: true as const } : {}),
  };
  const sourceMetadata = {
    ...(record?.createdAt != null ? { sourceCreatedAt: record.createdAt } : {}),
    ...((record?.updatedAt ?? record?.sourceMtimeMs) != null
      ? { sourceLastActivityAt: record?.updatedAt ?? record?.sourceMtimeMs ?? null }
      : {}),
  };

  // Nothing convertible: the sampled messages, on the first page only.
  // A preview whose first page found only bookkeeping keeps its older cursor,
  // so the person can still page back to the conversation.
  const emptyFirstPage = Boolean(raw) && !cursor && raw!.page.length === 0 && raw!.earlier.length === 0
    && (isImport || raw!.olderCursor === null);
  if (!raw || emptyFirstPage) {
    if (cursor) return { events: [], hasOlder: false, olderCursor: null, truncated: false, ...losses, ...sourceMetadata, ...(raw ? {} : { unreadable: true }) };
    const sampled = sampledContentEvents(record, options);
    // A source read that left history unread says so here too.
    const sourceTruncated = raw?.bytesTruncated === true;
    return {
      events: isImport
        ? finalizeExternalImportEvents(sampled, { ...options, transcriptBytesTruncated: sourceTruncated, transcriptByteLimit: byteLimit })
        : sampled.slice(-maxEvents),
      hasOlder: false,
      olderCursor: null,
      truncated: sampled.length > maxEvents || sourceTruncated,
      ...losses,
      ...(raw ? {} : { unreadable: true }),
      ...sourceMetadata,
    };
  }

  const hasOlder = raw.olderCursor !== null;
  // Import notices sit on top of the newest page only.
  const events = isImport && !cursor
    ? finalizeExternalImportEvents([...raw.earlier, ...raw.page], {
      ...options,
      transcriptBytesTruncated: raw.bytesTruncated,
      transcriptByteLimit: byteLimit,
    })
    : raw.page;
  return {
    events,
    hasOlder,
    olderCursor: raw.olderCursor,
    truncated: hasOlder,
    ...losses,
    ...sourceMetadata,
  };
}

/**
 * A session's whole history for a recovery, read page by page as the preview
 * reads it, so a large store is never in memory at once. `partial` comes from
 * what was decoded, never from the size of the store. A page that cannot be
 * read throws, so the caller creates nothing and can try again.
 */
export async function loadWholeExternalSessionHistory(
  args: Pick<LoadExternalSessionEventsArgs, "provider" | "sessionId" | "chatSessionId" | "laneId"> & {
    record: ExternalSessionDiscoveryRecord;
  },
): Promise<{ events: AgentChatEventEnvelope[]; partial: ExternalSessionHistoryLoss | null }> {
  const notices: ExternalChatHistoryImportOptions = {
    sessionId: args.chatSessionId,
    provider: args.provider,
    externalSessionId: args.sessionId,
    laneId: args.laneId ?? null,
  };
  const pages: AgentChatEventEnvelope[][] = [];
  let decodedBytes = 0;
  let capped = false;
  let skipped = false;
  let shortened = false;
  let before: string | null = null;
  do {
    const page: ExternalSessionEventsPage = await loadExternalSessionEvents({
      ...args,
      // A sample of the messages must not pass for the history.
      record: { ...args.record, messages: null },
      purpose: "preview",
      maxEvents: WHOLE_HISTORY_PAGE_EVENTS,
      before,
    });
    if (page.unreadable || (page.olderCursor !== null && page.olderCursor === before)) {
      throw new Error(`The ${args.provider} log of session '${args.sessionId}' could not be read to its start. Nothing was created. Try again.`);
    }
    // Newest first, so the page that reaches the cap keeps its newest part only.
    let from = page.events.length;
    while (from > 0) {
      const envelope = page.events[from - 1]!;
      const size = Buffer.byteLength(JSON.stringify(envelope), "utf8");
      if (decodedBytes + size > WHOLE_HISTORY_MAX_BYTES) {
        capped = true;
        break;
      }
      decodedBytes += size;
      from -= 1;
    }
    const kept = page.events.slice(from);
    shortened ||= page.shortened === true;
    if (page.skippedRecord) {
      skipped = true;
      // The skipped record came after everything on its page.
      kept.push(externalImportEnvelope({
        type: "system_notice",
        noticeKind: "info",
        severity: "info",
        message: `A record here was longer than ${BRAND.NAME} reads from this log, so the copy leaves it out.`,
      }, notices, kept.at(-1)?.timestamp ?? new Date(args.record.createdAt ?? Date.now()).toISOString(), `skipped:${pages.length}`));
    }
    pages.push(kept);
    before = page.olderCursor;
    await new Promise<void>((resolve) => setImmediate(resolve));
  } while (before !== null && !capped);
  return {
    events: finalizeExternalImportEvents(pages.reverse().flat(), {
      ...notices,
      maxEvents: Number.MAX_SAFE_INTEGER,
      transcriptBytesTruncated: capped,
      transcriptByteLimit: WHOLE_HISTORY_MAX_BYTES,
    }),
    partial: capped || skipped ? "missing" : shortened ? "shortened" : null,
  };
}
