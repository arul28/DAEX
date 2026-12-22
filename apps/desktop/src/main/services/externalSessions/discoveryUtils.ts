import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type {
  ExternalSessionMessage,
  ExternalSessionProvider,
  ExternalSessionRecovery,
  ExternalSessionSummary,
} from "../../../shared/types/externalSessions";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import { cursorProjectSlug } from "../../../shared/cursorProjectSlug";
import { isHelperPrompt } from "../shared/helperPrompts";
import { isHelperRunFolder } from "../shared/helperRunFolders";
import { isPathInside as sharedIsPathInside, stripExtendedLengthPrefix } from "../shared/pathCompare";
import {
  commandArrayToLine as sharedCommandArrayToLine,
  resolveCanonicalCommandLineLaunch,
} from "../../../shared/shell";
import { openReadOnlyDatabase } from "../projects/readOnlySqlite";
import { PRODUCT_NAME_PATTERN } from "../../../shared/brandNames";
import { WORK_TAB_GUIDANCE_AFTER_PROMPT } from "../../../shared/cliLaunch";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";

/**
 * The provider config home a transcript was found in, and the ADE launch
 * identity that writes there.
 *
 * ADE does not run its CLIs under the provider's default folder: an account
 * gets `CLAUDE_CONFIG_DIR=<adeHome>/provider-homes/claude/<id>`, a harness
 * preset or a stored API key gets its own home too. A session started in an
 * ADE terminal therefore lives in one of those homes, and an import has to
 * launch the resume against that same home or the CLI reports "no conversation
 * found" for an id that is plainly on disk.
 */
export type ExternalSessionConfigHome = {
  dir: string;
  /** The provider account ("instance") whose home this is, when ADE can name it. */
  instanceId?: string | null;
  /** The saved harness preset whose home this is, when ADE can name it. */
  presetId?: string | null;
  /** The stored API credential whose home this is, when ADE can name it. */
  credentialId?: string | null;
  /**
   * The ad-hoc route home (`provider-homes/route/<id>`) this is. Its folder is
   * named after a hash of the route, so only ADE's own launch records can name
   * the route again (see `externalSessionsService`).
   */
  routeHomeId?: string | null;
};

export type ExternalSessionDiscoveryRecord = Omit<
  ExternalSessionSummary,
  "alreadyImported" | "possiblyActive" | "cwdMatchesRequestedLane" | "capabilities"
> & {
  sourcePath?: string | null;
  sourceMtimeMs?: number | null;
  /**
   * True when this row came from ADE's own managed provider store rather than
   * the user's. Today only OpenCode has one. Optional: every other provider
   * has a single store and omits it.
   */
  adeOwned?: boolean;
  /** Where the transcript lives when discovery scanned beyond a provider's default home. */
  configHome?: ExternalSessionConfigHome | null;
  /**
   * Provider ids this row supersedes, because discovery collapsed them into it
   * (a Claude continuation chain, a Codex parent hidden behind its fork). A
   * session imported under one of those ids is this row, so imported-marking
   * matches them alongside `id`. Optional: providers without collapse omit it.
   */
  lineageIds?: string[];
  /** What the provider's record says about a session found by a `recovery` lookup. */
  recoveryOrigin?: { startedBy: ExternalSessionRecovery["startedBy"]; parentSessionId: string | null };
};

export type ExternalSessionDiscoveryStats = {
  filesRead: number;
  /** Sessions this scan left out because their file could not be read. They are not cached, so the next scan tries again. */
  unreadable: number;
  /** Session files whose content this scan knows, from this read or a cached one. */
  readable: number;
  longestBlockMs: number;
};

export type ExternalSessionDiscoveryArgs = {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string | null;
  projectRoot?: string | null;
  /** Exact provider session id to resolve without building a broad recent-session list. */
  sessionId?: string | null;
  /**
   * Keep sessions ADE itself ran, which import normally hides (they are ADE
   * chats already). The OpenCode import list passes it to read ADE's managed
   * store beside the user's own; Recently deleted uses it for an exact
   * session id.
   */
  includeAdeOwned?: boolean;
  /**
   * Find only sessions DAEX ran, archived ones included (Claude, Codex and
   * Antigravity). A null parent finds top-level sessions; a parent id finds
   * its direct children. With `sessionId`, either kind resolves.
   */
  recovery?: {
    parentSessionId: string | null;
    /**
     * Sessions the caller already knows a chat holds. Codex and Antigravity
     * leave them out before they read the log. Claude keeps them, because a
     * continuation is known by its older file, but does not count their messages.
     */
    isHeld?: (sessionId: string) => boolean;
  } | null;
  /**
   * Read only the provider's default home (the one `env` names), not the
   * preset, API-key and route homes ADE owns. For a caller that is looking for
   * the session of one launch whose environment it already knows.
   */
  defaultHomeOnly?: boolean;
  limit?: number | null;
  scopeRoots?: string[] | null;
  /**
   * A hint, not a filter: a discoverer that can tell a session's last activity
   * cheaply (a file time) may skip older ones without reading them. Callers
   * still filter on time themselves; discoverers that cannot tell ignore it.
   */
  updatedSinceMs?: number | null;
  logger?: {
    warn?: (message: string, fields?: Record<string, unknown>) => void;
    info?: (message: string, fields?: Record<string, unknown>) => void;
  } | null;
  /** Mutable counters populated during one scan for `external_sessions.scan` telemetry. */
  scanStats?: ExternalSessionDiscoveryStats | null;
};

export type ExternalSessionFileCandidate<T extends Record<string, unknown> = Record<string, unknown>> = T & {
  filePath: string;
  mtimeMs: number;
  size: number;
};

const DEFAULT_EXTERNAL_SESSION_LIMIT = 50;
export const MAX_EXTERNAL_SESSION_LIMIT = 5000;
export const JSONL_SCAN_BYTE_LIMIT = 512 * 1024;
export const EXTERNAL_SESSION_PREVIEW_MAX_LENGTH = 240;
export const EXTERNAL_SESSION_TITLE_MAX_LENGTH = 160;
export const EXTERNAL_SESSION_MESSAGES_MAX_COUNT = 8;
export const EXTERNAL_SESSION_MESSAGE_MAX_LENGTH = 320;
// Markup-dominant transport receipts are not useful session previews, while
// ordinary prose containing a short JSX/XML fragment remains recoverable.
const EXTERNAL_SESSION_MARKUP_TEXT_MIN_RATIO = 0.35;
/**
 * Reading a session means opening its file, and a file that turns out to be
 * out of project, or not a session at all, yields nothing — so providers open
 * more candidates than the caller asked for before the final sort trims back.
 */
export const EXTERNAL_SESSION_READ_BUDGET_MULTIPLIER = 2;
const EXTERNAL_SESSION_CLIP_BOUNDARY_WINDOW_RATIO = 0.25;

const PLACEHOLDER_SESSION_TITLES = new Set([
  "new session",
  "new agent",
  "untitled",
  "new chat",
]);

export function normalizeExternalSessionLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_EXTERNAL_SESSION_LIMIT;
  }
  return Math.max(1, Math.min(MAX_EXTERNAL_SESSION_LIMIT, Math.floor(limit)));
}

export function resolveHomeDir(args?: Pick<ExternalSessionDiscoveryArgs, "homeDir" | "env">): string {
  const explicit = typeof args?.homeDir === "string" ? args.homeDir.trim() : "";
  if (explicit) return explicit;
  const env = args?.env ?? process.env;
  const envHome = typeof env.HOME === "string" ? env.HOME.trim() : "";
  if (process.platform === "win32") {
    // `HOME` is not a Windows concept. When it is set at all it comes from a
    // POSIX emulation layer — Git Bash exports `HOME=/c/Users/<name>`, which no
    // `fs` call can resolve — so every session directory built from it silently
    // came back empty. `%USERPROFILE%` is the real home, and it is what the
    // provider CLIs themselves write under (`%USERPROFILE%\.claude`,
    // `%USERPROFILE%\.codex`). Matches getHomeDir() in cliExecutableResolver.
    const profile = typeof env.USERPROFILE === "string" ? env.USERPROFILE.trim() : "";
    if (profile) return profile;
    return path.win32.isAbsolute(envHome) ? envHome : os.homedir();
  }
  return envHome || os.homedir();
}

export function safeStat(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

export function safeReadDir(dirPath: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

export type BatchYielder = {
  /** Yields via `setImmediate` when the current sync slice exceeds the budget. */
  maybeYield: () => Promise<void> | undefined;
  /** Records the final slice duration into `scanStats.longestBlockMs`. */
  finish: () => void;
};

const SLICE_BUDGET_MS = 8;

/**
 * Time-sliced cooperative yielder so discovery loops never hold the event loop
 * past ~12 ms (well below the 30 ms budget) while avoiding per-item promises.
 */
export function createBatchYielder(scanStats?: ExternalSessionDiscoveryStats | null): BatchYielder {
  let sliceStart = performance.now();
  const recordSlice = (now: number): void => {
    if (!scanStats) return;
    const elapsed = now - sliceStart;
    if (elapsed > scanStats.longestBlockMs) scanStats.longestBlockMs = elapsed;
  };
  return {
    maybeYield: () => {
      const now = performance.now();
      if (now - sliceStart < SLICE_BUDGET_MS) return undefined;
      recordSlice(now);
      return new Promise<void>((resolve) => {
        setImmediate(() => {
          sliceStart = performance.now();
          resolve();
        });
      });
    },
    finish: () => {
      recordSlice(performance.now());
    },
  };
}

export type FileRecordCache<T> = {
  get: (key: string, size: number, mtimeMs: number) => T | undefined;
  set: (key: string, size: number, mtimeMs: number, value: T) => void;
};

/** Bounded in-memory cache keyed by file path + size + mtimeMs (FIFO/LRU eviction). */
export function createFileRecordCache<T>(maxEntries = 4_000): FileRecordCache<T> {
  const entries = new Map<string, { size: number; mtimeMs: number; value: T }>();
  return {
    get: (key, size, mtimeMs) => {
      const hit = entries.get(key);
      if (!hit || hit.size !== size || hit.mtimeMs !== mtimeMs) return undefined;
      return hit.value;
    },
    set: (key, size, mtimeMs, value) => {
      entries.delete(key);
      entries.set(key, { size, mtimeMs, value });
      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
    },
  };
}

/**
 * A handle on another tool's sqlite store — Codex's thread DB, a Cursor chat
 * store, Antigravity's summary/conversation DBs. Always read-only: the owning
 * process may be writing right now, and closing a read-write handle would
 * checkpoint and rewrite its WAL underneath it. Null, with a warning, when the
 * file does not open or this runtime has no `node:sqlite`.
 */
export function openExternalSessionDb(
  dbPath: string,
  logger?: ExternalSessionDiscoveryArgs["logger"],
): DatabaseSyncType | null {
  if (!safeStat(dbPath)?.isFile()) return null;
  try {
    return openReadOnlyDatabase(dbPath, { leaveNoFiles: true });
  } catch (error) {
    logger?.warn?.("external_sessions.sqlite_db_unavailable", {
      dbPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Size and time of a sqlite store together with its write-ahead log, where the
 * newest rows can be. An empty `-wal` counts for nothing: older read-only opens
 * left thousands of them, and their newer times made old sessions look fresh.
 */
export function sqliteFileStamp(dbPath: string): { size: number; mtimeMs: number } | null {
  const db = safeStat(dbPath);
  if (!db?.isFile()) return null;
  const wal = safeStat(`${dbPath}-wal`);
  const live = wal?.isFile() && wal.size > 0 ? wal : null;
  return {
    size: db.size + (live?.size ?? 0),
    mtimeMs: Math.floor(Math.max(db.mtimeMs, live?.mtimeMs ?? 0)),
  };
}

export function closeExternalSessionDb(db: DatabaseSyncType | null): void {
  try {
    db?.close();
  } catch {
    // best effort close
  }
}

export function sessionFileCandidate<T extends Record<string, unknown>>(
  filePath: string,
  extra: T,
): ExternalSessionFileCandidate<T> | null {
  const stat = safeStat(filePath);
  if (!stat?.isFile()) return null;
  return {
    ...extra,
    filePath,
    mtimeMs: Math.floor(stat.mtimeMs),
    size: stat.size,
  };
}

export function sortFileCandidatesByMtime<T extends ExternalSessionFileCandidate>(
  candidates: T[],
  limit: number,
): T[] {
  return candidates
    .slice()
    .sort((left, right) => {
      if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
      return left.filePath.localeCompare(right.filePath);
    })
    .slice(0, limit);
}

/**
 * Which of two artifacts for the same session holds more of it. Resuming from a
 * second cwd leaves a near-empty copy behind, and either copy can be the newer
 * one, so size decides before mtime.
 */
export function moreCompleteFileCandidate<T extends { size: number; mtimeMs: number }>(
  current: T,
  next: T,
): T {
  if (next.size !== current.size) return next.size > current.size ? next : current;
  return next.mtimeMs > current.mtimeMs ? next : current;
}

export function safeParseJson(line: string): unknown | null {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function readFileWindow(filePath: string, offset: number, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    if (maxBytes <= 0) return null;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, Math.max(0, offset));
    if (bytesRead <= 0) return null;
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort close
      }
    }
  }
}

export function readFilePrefix(filePath: string, maxBytes = JSONL_SCAN_BYTE_LIMIT): string | null {
  return readFileWindow(filePath, 0, maxBytes);
}

export function readFileSuffix(filePath: string, maxBytes = JSONL_SCAN_BYTE_LIMIT): string | null {
  const size = safeStat(filePath)?.size;
  if (typeof size !== "number") return null;
  const bytesToRead = Math.min(maxBytes, Math.max(0, size));
  if (bytesToRead <= 0) return null;
  return readFileWindow(filePath, size - bytesToRead, bytesToRead);
}

/** A small JSON document (`summary.json`, `state.json`), or null when it is missing or not an object. */
export function readSmallJson(filePath: string, maxBytes = 256 * 1024): Record<string, unknown> | null {
  const text = readFilePrefix(filePath, maxBytes);
  return text ? asRecord(safeParseJson(text)) : null;
}

/**
 * Records from the last `maxBytes` of a JSONL file. A suffix read almost always
 * begins part-way through a record, so the leading fragment is dropped unless
 * the window happened to land on a record boundary.
 */
export function readJsonlRecordsFromSuffix(
  filePath: string,
  maxBytes = JSONL_SCAN_BYTE_LIMIT,
): Record<string, unknown>[] {
  return parseJsonlTextRecords(readFileSuffix(filePath, maxBytes) ?? "", true);
}

/** The JSON objects in JSONL text. A line that is cut or not an object is left out. */
export function parseJsonlTextRecords(text: string, dropLeadingPartial = false): Record<string, unknown>[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/u);
  if (dropLeadingPartial && !text.startsWith("{")) lines.shift();
  const out: Record<string, unknown>[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const record = trimmed ? asRecord(safeParseJson(trimmed)) : null;
    if (record) out.push(record);
  }
  return out;
}

export type BoundedJsonlRead = {
  head: Record<string, unknown>[];
  tail: Record<string, unknown>[];
  /** Every record when head+tail covered the whole file, else null. */
  all: Record<string, unknown>[] | null;
};

const JSONL_WINDOW_BYTES = 64 * 1024;

/**
 * Larger head reads for a session whose first window ends before the person's
 * first prompt: project rules or a pasted image can come first.
 */
export const EXTERNAL_SESSION_HEAD_GROW_BYTES = [512 * 1024, 4 * 1024 * 1024] as const;

/**
 * Reads a JSONL file in one open handle: the whole file when it is small,
 * otherwise a head and a tail window. With `hasPrompt`, the head window grows
 * until it holds the first prompt. Null when the file cannot be read.
 */
export function readBoundedJsonlFile(
  filePath: string,
  size: number,
  hasPrompt?: (head: Record<string, unknown>[]) => boolean,
): BoundedJsonlRead | null {
  if (size <= 0) return { head: [], tail: [], all: [] };
  let fd: number | null = null;
  try {
    const file = fs.openSync(filePath, "r");
    fd = file;
    const readText = (offset: number, length: number): string => {
      const buf = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(file, buf, 0, length, offset);
      return bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8") : "";
    };
    let head: Record<string, unknown>[] = [];
    for (const headBytes of [JSONL_WINDOW_BYTES, ...EXTERNAL_SESSION_HEAD_GROW_BYTES]) {
      const whole = size <= headBytes + JSONL_WINDOW_BYTES;
      head = parseJsonlTextRecords(readText(0, whole ? size : headBytes));
      if (whole) return { head, tail: head, all: head };
      if (!hasPrompt || hasPrompt(head)) break;
    }
    return {
      head,
      tail: parseJsonlTextRecords(readText(size - JSONL_WINDOW_BYTES, JSONL_WINDOW_BYTES), true),
      all: null,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort close
      }
    }
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

export function cleanSessionTitle(raw: string | null | undefined): string | null {
  const title = stripTerminalControlSequences(raw ?? "").replace(/\s+/gu, " ").trim();
  if (!title) return null;
  const normalized = title.toLowerCase();
  if (PLACEHOLDER_SESSION_TITLES.has(normalized)) return null;
  if (/^new (?:session|chat)\s*[-:]\s*\d{4}-\d{2}-\d{2}/u.test(normalized)) return null;
  // Antigravity names a conversation after its first answer, which can be raw JSON.
  if (title.startsWith("{")) return null;
  return clipNormalizedExternalSessionText(title, EXTERNAL_SESSION_TITLE_MAX_LENGTH, "…");
}

export function asEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 10_000_000_000 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function extractText(value: unknown, depth = 0): string | null {
  if (depth > 5 || value == null) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => extractText(entry, depth + 1))
      .filter((entry): entry is string => Boolean(entry?.trim()));
    return parts.length ? parts.join("\n") : null;
  }
  const record = asRecord(value);
  if (!record) return null;
  for (const key of ["text", "content", "message", "body", "summary", "title", "sessionTitle"]) {
    const direct = extractText(record[key], depth + 1);
    if (direct?.trim()) return direct;
  }
  return null;
}

function stripTerminalControlSequences(raw: string): string {
  return raw
    // The OSC body stops at ESC, so it ends at the first ST: a greedy body ran
    // to the last one and ate the text between OSC 8 hyperlinks.
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|(?=\x1b))/gu, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\x1b[@-Z\\-_]/gu, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "");
}

/**
 * Transport wrappers stripped wholesale. Every name here must be distinctive
 * enough that it cannot plausibly occur in prose or pasted code — the unclosed
 * form below deletes everything after the tag, so a generic word like `status`
 * would truncate a real message. (`<status>` needs no entry of its own: it only
 * appears inside `<task-notification>`, which is stripped as a block.)
 */
const EXTERNAL_SESSION_NOISE_TAGS = [
  "system-reminder",
  "task-notification",
  "task-id",
  "tool-use-id",
  "output-file",
  "local-command-args",
  "local-command-caveat",
  "local-command-stdout",
  "command-name",
  "command-message",
  "command-args",
  "ide_opened_file",
  "ide_selection",
  // Cursor: slash-command bodies, attached-image notes, the environment block,
  // and the mode reminder ("Ask mode is active…") sent beside a query.
  "cursor_commands",
  "image_files",
  "user_info",
  "system_reminder",
] as const;

function stripKnownNoiseTags(raw: string): string {
  let text = raw;
  for (const tag of EXTERNAL_SESSION_NOISE_TAGS) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "giu"), " ");
    text = text.replace(new RegExp(`^(?:\\s*<\\/${tag}\\s*>)+`, "iu"), " ");
    // Suffix reads can begin or end inside a provider wrapper. Once a known
    // opening tag has no close, everything after it is untrusted transport.
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, "giu"), " ");
  }
  return text;
}

function hasEnoughTextOutsideMarkup(text: string): boolean {
  const originalLength = text.replace(/\s+/gu, "").length;
  if (!originalLength) return false;
  const outsideMarkup = text
    .replace(/<[^>]*>/gu, " ")
    .replace(/<\/?[A-Za-z][A-Za-z0-9:_-]*\b[^<>\n]*$/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const outsideLength = outsideMarkup.replace(/\s+/gu, "").length;
  return outsideLength > 0
    && outsideLength / originalLength >= EXTERNAL_SESSION_MARKUP_TEXT_MIN_RATIO
    && /[\p{L}\p{N}_]{3}/u.test(outsideMarkup);
}

/**
 * Strip transport noise and return whatever real text is left.
 *
 * Deliberately does NOT apply the markup-density gate: this cleaner also feeds
 * `externalChatHistoryImport`, which builds the *imported chat transcript*.
 * Rejecting markup-heavy or very short turns there silently deletes real user
 * messages from someone's history — a pasted JSX snippet, or a reply as ordinary
 * as "ok". Preview selection wants that gate; history does not.
 */
function cleanExternalSessionText(raw: string): string | null {
  const cleaned = stripKnownNoiseTags(stripTerminalControlSequences(raw)).trim();
  return cleaned || null;
}

/**
 * Preview-only: text that is mostly markup makes a useless row heading, which is
 * how a raw `<task-notification>` blob once became a session's entire preview.
 * Import and message-count paths must not use this.
 */
function previewWorthyText(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim();
  if (!cleaned) return null;
  return hasEnoughTextOutsideMarkup(cleaned) ? cleaned : null;
}

function isProviderGeneratedNotice(text: string): boolean {
  return /^token limit reached\.\s+use \/limits\b/iu.test(text)
    || /^caveat:\s+the messages below were generated by the user while running local commands\b/iu.test(text);
}

/**
 * The one-line prompts ADE's provider probes send (`chat/acpHost/fixtures`,
 * runtime-title checks): "Reply with exactly the word ping and nothing else".
 * Only a session with at most one prompt can be a probe.
 */
const ADE_PROBE_PROMPT = /^"?(?:reply with (?:exactly |only )?(?:the )?(?:single )?word\b|runtime title audit\b|for a runtime-title probe\b|reply with only continued\b|reply with only the word continued\b)/iu;

/** A run DAEX made for itself: a provider probe, or a helper that names or summarizes a chat. */
export function isAdeProbeSession(session: { preview?: string | null; messageCount?: number | null }): boolean {
  if (session.messageCount != null && session.messageCount > 1) return false;
  const prompt = session.preview?.trim() ?? "";
  return ADE_PROBE_PROMPT.test(prompt) || isHelperPrompt(prompt);
}

const CONTINUITY_CONTEXT_PREAMBLE = new RegExp(String.raw`^\s*System context \((?:CTO reconstruction|${PRODUCT_NAME_PATTERN} continuity), do not echo verbatim\)`, "u");

/**
 * A prompt ADE itself wrote to restore context in a fresh provider session
 * (`agentChatService` prefixes it; older builds said "CTO reconstruction").
 * A session that starts this way is ADE's own work, not the user's.
 */
export function isAdeContinuityPrompt(text: string | null | undefined): boolean {
  return CONTINUITY_CONTEXT_PREAMBLE.test(text ?? "");
}

/**
 * DAEX's guidance opens a prompt, behind other text DAEX or the provider wrote
 * at most. The same heading further down is the person's own.
 */
const PRODUCT_GUIDANCE_OPENING = String.raw`^(\s*(?:(?:\[${PRODUCT_NAME_PATTERN} launch directive\]|${PRODUCT_NAME_PATTERN} session guidance|<system-reminder>|You are the user's assistant inside|System context \(|Full prior transcript \()[\s\S]*?\r?\n)?)## ${PRODUCT_NAME_PATTERN}\r?\n`;
const KNOWN_PRODUCT_PREAMBLE = new RegExp(String.raw`${PRODUCT_GUIDANCE_OPENING}|\[${PRODUCT_NAME_PATTERN} launch directive\]|## ${PRODUCT_NAME_PATTERN} CLI primer|## Project agent rules|${PRODUCT_NAME_PATTERN} session guidance|# AGENTS\.md instructions|## Computer Use\r?\n(?:You have computer-use capabilities available|Before screen, app)`, "iu");
const LAUNCH_DIRECTIVE_BLOCK = new RegExp(String.raw`\[${PRODUCT_NAME_PATTERN} launch directive\][\s\S]*?(?=\n\n|$)`, "giu");
const CLI_PRIMER_BLOCK = new RegExp(String.raw`## ${PRODUCT_NAME_PATTERN} CLI primer[\s\S]*?(?=User request:|User prompt:|<\/user_query>|$)`, "giu");
const PRODUCT_GUIDANCE_BLOCK = new RegExp(String.raw`${PRODUCT_GUIDANCE_OPENING}[\s\S]*?(?=User request:|User prompt:|<\/user_query>|$)`, "iu");
// Stops at the prompt label too: with the `## DAEX` block already removed, no blank line is left before it.
const SESSION_GUIDANCE_BLOCK = new RegExp(String.raw`${PRODUCT_NAME_PATTERN} session guidance[\s\S]*?(?=\n\n|User request:|User prompt:|$)`, "giu");

/**
 * Remove provider/ADE transport markup while preserving the user's actual
 * request. Known local-command wrappers are removed with their contents; a
 * generic tag strip alone would surface `/model` plumbing and caveat text.
 */
export function cleanExternalSessionUserText(raw: string): string | null {
  // Cursor puts the send time beside the query
  // (`<timestamp>…</timestamp> <user_query>…</user_query>`); left in place it
  // counts as text outside the query and the raw markup became the title.
  let text = stripKnownNoiseTags(stripTerminalControlSequences(raw))
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/giu, " ");
  // Cursor marks each attached image as `[Image]` before its `<image_files>` note.
  text = text.replace(/\[Image\]/gu, " ");
  const hasKnownAdePreamble = KNOWN_PRODUCT_PREAMBLE.test(text);

  const queryMatches = Array.from(text.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/giu));
  const lastQueryMatch = queryMatches.at(-1);
  if (lastQueryMatch) {
    const outsideQuery = text.replace(lastQueryMatch[0], "").trim();
    if (!outsideQuery || hasKnownAdePreamble) text = lastQueryMatch[1] ?? "";
  }

  text = text
    // A Work-tab launch puts the person's prompt first and DAEX's guidance after it.
    .replace(WORK_TAB_GUIDANCE_AFTER_PROMPT, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/giu, " ")
    .replace(LAUNCH_DIRECTIVE_BLOCK, " ")
    .replace(CLI_PRIMER_BLOCK, " ")
    .replace(PRODUCT_GUIDANCE_BLOCK, "$1 ")
    .replace(/## Project agent rules[\s\S]*?(?=User request:|User prompt:|<\/user_query>|$)/giu, " ")
    .replace(SESSION_GUIDANCE_BLOCK, " ")
    .replace(/# AGENTS\.md instructions[\s\S]*?(?=User request:|User prompt:|<\/user_query>|$)/giu, " ")
    // ADE's computer-use directive (`agentChatService` builds it) runs up to the request.
    .replace(/## Computer Use\r?\n(?:You have computer-use capabilities available|Before screen, app)[\s\S]*?(?=User request:|User prompt:|<\/user_query>|$)/giu, " ");

  if (hasKnownAdePreamble) {
    const markers = ["User request:", "User prompt:"];
    let markerIndex = -1;
    let markerLength = 0;
    for (const marker of markers) {
      const index = text.lastIndexOf(marker);
      if (index > markerIndex) {
        markerIndex = index;
        markerLength = marker.length;
      }
    }
    if (markerIndex >= 0) text = text.slice(markerIndex + markerLength);
  }

  const cleaned = cleanExternalSessionText(text);
  if (!cleaned) return null;
  const normalizedForNotice = cleaned.replace(/\s+/gu, " ");
  return !isProviderGeneratedNotice(normalizedForNotice) ? cleaned : null;
}

function stripAdeGuidance(raw: string): string {
  return cleanExternalSessionUserText(raw) ?? "";
}

export function clipExternalSessionText(
  raw: string | null | undefined,
  max = EXTERNAL_SESSION_PREVIEW_MAX_LENGTH,
): string | null {
  const stripped = stripAdeGuidance(raw ?? "");
  if (!stripped) return null;
  const normalized = stripped.replace(/\s+/gu, " ").trim();
  return clipNormalizedExternalSessionText(normalized, max, "...");
}

function clipNormalizedExternalSessionText(
  normalized: string,
  max: number,
  suffix: string,
): string | null {
  if (!normalized) return null;
  if (normalized.length <= max) return normalized;
  const contentBudget = Math.max(0, max - suffix.length);
  if (contentBudget <= 0) return suffix.slice(0, Math.max(0, max)) || null;
  let end = contentBudget;
  const lastWhitespace = normalized.lastIndexOf(" ", contentBudget);
  const boundaryFloor = Math.floor(contentBudget * (1 - EXTERNAL_SESSION_CLIP_BOUNDARY_WINDOW_RATIO));
  if (lastWhitespace >= boundaryFloor) end = lastWhitespace;
  let clipped = normalized.slice(0, end).trimEnd();
  const lastOpen = clipped.lastIndexOf("<");
  if (lastOpen > clipped.lastIndexOf(">")) clipped = clipped.slice(0, lastOpen).trimEnd();
  return clipped ? `${clipped}${suffix}` : null;
}

function extractUserFacingText(value: unknown, depth = 0): string | null {
  if (depth > 5 || value == null) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => extractUserFacingText(entry, depth + 1))
      .filter((entry): entry is string => Boolean(entry?.trim()));
    return parts.length ? parts.join("\n") : null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const type = asString(record.type)?.toLowerCase();
  if (type === "tool_result" || type === "tool_use" || type === "server_tool_use") return null;
  return extractText(record, depth);
}

/**
 * The shape both record readers need, parsed once.
 *
 * These two used to derive role, type, text, and timestamp with near-identical
 * inline chains — and they had already drifted: a record with `type: "message"`
 * and no explicit role counted toward `messageCount` and could become the
 * preview, but was dropped from `messages`. One classifier means they cannot
 * disagree about what a record is.
 */
type ExternalSessionRecordShape = {
  explicitRole: string | null;
  topType: string | null;
  payloadType: string | null;
  rawText: string | null;
  at: number | null;
  isMeta: boolean;
};

/**
 * Claude Code logs each API request it sends (`api-request`, and the request
 * body as `api-request-blob`, whose `message` is the user's turn again). Those
 * are a request log, not the conversation; read as turns, every prompt shows up
 * twice.
 */
export function isClaudeRequestLogRecord(record: unknown): boolean {
  const type = asRecord(record)?.type;
  return typeof type === "string" && type.startsWith("api-request");
}

function externalSessionRecordShape(record: unknown): ExternalSessionRecordShape | null {
  const obj = asRecord(record);
  if (!obj || isClaudeRequestLogRecord(obj)) return null;
  const payload = asRecord(obj.payload);
  const message = asRecord(obj.message);
  const payloadMessage = asRecord(payload?.message);
  return {
    explicitRole: (
      asString(message?.role)
      ?? asString(payloadMessage?.role)
      ?? asString(payload?.role)
      ?? asString(obj.role)
    )?.toLowerCase() ?? null,
    topType: asString(obj.type)?.toLowerCase() ?? null,
    payloadType: asString(payload?.type)?.toLowerCase() ?? null,
    rawText: extractUserFacingText(payloadMessage?.content)
      ?? extractUserFacingText(message?.content)
      ?? extractUserFacingText(payload?.message)
      ?? extractUserFacingText(payload?.content)
      ?? extractUserFacingText(payload?.text)
      ?? extractUserFacingText(obj.content)
      ?? extractUserFacingText(obj.text),
    at: asEpochMs(obj.timestamp)
      ?? asEpochMs(message?.timestamp)
      ?? asEpochMs(payload?.timestamp)
      ?? asEpochMs(payloadMessage?.timestamp),
    isMeta: obj.isMeta === true,
  };
}

/** Single definition of "this record is a user turn", shared by both readers. */
function isUserShape(shape: ExternalSessionRecordShape): boolean {
  const { explicitRole, topType, payloadType } = shape;
  // Any other role is not the person: Pi writes tool output as `toolResult`.
  if (explicitRole) return explicitRole === "user";
  return topType === "user"
    || topType === "user_message"
    || payloadType === "user"
    || payloadType === "user_message"
    || topType === "message"
    || payloadType === "message";
}

function isAssistantShape(shape: ExternalSessionRecordShape): boolean {
  const { explicitRole, topType, payloadType } = shape;
  if (explicitRole === "assistant") return true;
  if (explicitRole) return false;
  return topType === "assistant"
    || topType === "assistant_message"
    || payloadType === "assistant"
    || payloadType === "assistant_message"
    || payloadType === "agent_message";
}

function externalSessionUserTextFromRecord(record: unknown): string | null {
  const shape = externalSessionRecordShape(record);
  if (!shape || shape.isMeta || !isUserShape(shape)) return null;
  return shape.rawText ? cleanExternalSessionUserText(shape.rawText) : null;
}

function recoverExternalSessionCommandName(raw: string | null): string | null {
  if (!raw) return null;
  const matches = Array.from(raw.matchAll(/<command-name\b[^>]*>\s*([\s\S]*?)\s*<\/command-name>/giu));
  const command = matches.at(-1)?.[1]?.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim() ?? "";
  return command ? cleanExternalSessionText(command) : null;
}

export function externalSessionMessageFromRecord(record: unknown): ExternalSessionMessage | null {
  const shape = externalSessionRecordShape(record);
  if (!shape) return null;
  const role = isUserShape(shape) ? "user" : isAssistantShape(shape) ? "assistant" : null;
  if (!role) return null;
  // A meta row is plumbing, but a slash command inside one is a real thing the
  // user typed, so recover just that.
  if (shape.isMeta) {
    const command = recoverExternalSessionCommandName(shape.rawText);
    const text = clipExternalSessionText(command, EXTERNAL_SESSION_MESSAGE_MAX_LENGTH);
    return text ? { role: "user", text, at: shape.at } : null;
  }
  const cleaned = role === "user"
    ? shape.rawText
      ? cleanExternalSessionUserText(shape.rawText) ?? recoverExternalSessionCommandName(shape.rawText)
      : null
    : shape.rawText ? cleanExternalSessionText(shape.rawText) : null;
  const text = clipExternalSessionText(cleaned, EXTERNAL_SESSION_MESSAGE_MAX_LENGTH);
  return text ? { role, text, at: shape.at } : null;
}

export function firstUserTextFromRecords(
  records: unknown[],
  max = EXTERNAL_SESSION_PREVIEW_MAX_LENGTH,
): string | null {
  for (const record of records) {
    // The markup gate belongs here, not in the shared cleaner: a preview must be
    // readable, while imported history must stay verbatim.
    const worthy = previewWorthyText(externalSessionUserTextFromRecord(record));
    const clipped = clipExternalSessionText(worthy, max);
    if (clipped) return clipped;
  }
  return null;
}

export function recentExternalSessionMessagesFromRecords(
  records: unknown[],
  maxMessages = EXTERNAL_SESSION_MESSAGES_MAX_COUNT,
): ExternalSessionMessage[] {
  const limit = Math.max(0, Math.min(EXTERNAL_SESSION_MESSAGES_MAX_COUNT, Math.floor(maxMessages)));
  if (!limit) return [];
  return records
    .map((record) => externalSessionMessageFromRecord(record))
    .filter((message): message is ExternalSessionMessage => message != null)
    .filter((message) => previewWorthyText(message.text) != null)
    .slice(-limit);
}

/**
 * Codex persists a single conversational turn twice: a canonical `event_msg`
 * and a mirrored `response_item`. Sampling the raw rows would show every turn
 * twice and evict genuinely older exchanges from the capped window, so drop the
 * mirror whenever the canonical form is present in the same file.
 */
export function canonicalCodexRecords(records: unknown[]): unknown[] {
  const hasCanonical = records.some((record) => (
    asString(asRecord(record)?.type)?.toLowerCase() === "event_msg"
  ));
  if (!hasCanonical) return records;
  return records.filter((record) => (
    asString(asRecord(record)?.type)?.toLowerCase() !== "response_item"
  ));
}

/** A Codex turn the user typed, in the `event_msg` form Codex writes first. */
export function isCanonicalCodexUserRecord(record: unknown): boolean {
  const obj = asRecord(record);
  const payload = asRecord(obj?.payload);
  if (!obj || !payload || asString(obj.type)?.toLowerCase() !== "event_msg") return false;
  const payloadType = asString(payload.type)?.toLowerCase();
  const payloadRole = asString(payload.role)?.toLowerCase();
  return payloadType === "user_message" || (payloadType === "message" && payloadRole === "user");
}

/** `messageCount` is the number of meaningful user prompts, not JSONL rows. */
export function countExternalSessionUserMessages(
  records: unknown[],
  provider: ExternalSessionProvider,
): number {
  if (provider === "codex") {
    const canonical = records.filter(isCanonicalCodexUserRecord);
    if (canonical.length) {
      return canonical.reduce<number>((count, record) => count + (externalSessionUserTextFromRecord(record) ? 1 : 0), 0);
    }
  }
  return records.reduce<number>(
    (count, record) => count + (externalSessionUserTextFromRecord(record) ? 1 : 0),
    0,
  );
}

export function claudeProjectSlugForCwd(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/gu, "-");
}

export function isUuidLike(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
}

/**
 * POSIX single-quoting produces a command line cmd.exe and PowerShell both
 * misread, so defer to the shared platform-aware quoter rather than keeping a
 * second, Unix-only copy here.
 */
export function commandArrayToLine(parts: string[]): string {
  return sharedCommandArrayToLine(parts);
}

/**
 * Turn a canonical POSIX startup command into a direct launch.
 *
 * On macOS the line is handed to `/bin/bash -lc`, whose quoting rules it was
 * written in, so it survives verbatim. Windows has no such shell: the PTY lands
 * in powershell.exe, pwsh.exe or cmd.exe, whose rules are mutually incompatible
 * and none of which are POSIX. Returning nothing here used to leave the caller
 * with a bare `startupCommand`, which ptyService then *typed* at PowerShell —
 * turning `-c "model_reasoning_effort=\"high\""` into `model_reasoning_effort=\`
 * plus a stray positional. Recover the argv instead and spawn it directly, so
 * no shell gets a say in the quoting.
 */
export function directShellLaunchForCommandLine(
  commandLine: string,
): { command?: string; args?: string[]; env?: Record<string, string> } {
  const trimmed = commandLine.trim();
  if (!trimmed) return {};
  if (process.platform === "win32") {
    const launch = resolveCanonicalCommandLineLaunch(trimmed);
    if (!launch) return {};
    return {
      command: launch.command,
      args: launch.args,
      ...(launch.env ? { env: launch.env } : {}),
    };
  }
  return { command: "/bin/bash", args: ["--noprofile", "--norc", "-lc", trimmed] };
}

export function sortDiscoveryRecords(records: ExternalSessionDiscoveryRecord[], limit: number): ExternalSessionDiscoveryRecord[] {
  return records
    .slice()
    .sort((left, right) => {
      const leftUpdated = left.updatedAt ?? left.createdAt ?? 0;
      const rightUpdated = right.updatedAt ?? right.createdAt ?? 0;
      if (rightUpdated !== leftUpdated) return rightUpdated - leftUpdated;
      return `${left.provider}:${left.id}`.localeCompare(`${right.provider}:${right.id}`);
    })
    .slice(0, limit);
}

export function recordWithFile(args: {
  provider: ExternalSessionProvider;
  id: string;
  cwd: string | null;
  title?: string | null;
  preview?: string | null;
  messages?: ExternalSessionMessage[] | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  messageCount?: number | null;
  launch?: TerminalResumeLaunchConfig | null;
  filePath?: string | null;
  sourceMtimeMs?: number | null;
  sizeBytes?: number | null;
  configHome?: ExternalSessionConfigHome | null;
}): ExternalSessionDiscoveryRecord {
  const sourceMtimeMs = typeof args.sourceMtimeMs === "number" && Number.isFinite(args.sourceMtimeMs)
    ? Math.floor(args.sourceMtimeMs)
    : null;
  return {
    provider: args.provider,
    id: args.id,
    cwd: args.cwd,
    title: args.title ?? null,
    preview: args.preview ?? null,
    ...(args.messages !== undefined ? { messages: args.messages } : {}),
    createdAt: args.createdAt ?? null,
    updatedAt: args.updatedAt ?? sourceMtimeMs,
    messageCount: args.messageCount ?? null,
    launch: args.launch ?? null,
    sourcePath: args.filePath ?? null,
    sourceMtimeMs,
    ...(args.sizeBytes != null ? { sizeBytes: args.sizeBytes } : {}),
    ...(args.configHome ? { configHome: args.configHome } : {}),
  };
}

export function resolveExistingPath(candidate: string): string | null {
  try {
    return fs.existsSync(candidate) ? fs.realpathSync(candidate) : null;
  } catch {
    return null;
  }
}

/**
 * Windows drive roots that exist right now (`C:\`, `D:\`, …).
 *
 * A Cursor slug is anchored at a drive letter, and the process's own drive is
 * not necessarily that drive, so the inversion cannot assume `path.resolve("/")`.
 */
function windowsDriveRoots(): string[] {
  const roots: string[] = [];
  for (let code = "A".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
    const root = `${String.fromCharCode(code)}:${path.win32.sep}`;
    if (safeStat(root)?.isDirectory()) roots.push(root);
  }
  return roots;
}

/**
 * Roots to start walking from, paired with the slug parts still to consume.
 *
 * On Windows the first part is the drive letter itself — Cursor's rule turns
 * `C:\Users\me\repo` into `C-Users-me-repo`, so the leading `C` is a segment,
 * not a directory named `C`. Anchoring at the process's current drive root and
 * then looking for a child literally named `C` is why this never resolved.
 */
function cursorSlugAnchors(parts: string[]): Array<{ root: string; index: number }> {
  if (!parts.length) return [];
  if (process.platform !== "win32") {
    return [{ root: path.parse(path.resolve("/")).root, index: 0 }];
  }
  const anchors: Array<{ root: string; index: number }> = [];
  const first = parts[0] ?? "";
  if (/^[A-Za-z]$/u.test(first)) {
    const driveRoot = `${first.toUpperCase()}:${path.win32.sep}`;
    if (safeStat(driveRoot)?.isDirectory()) anchors.push({ root: driveRoot, index: 1 });
  }
  // A slug produced on another OS (an imported transcript, a synced profile)
  // has no drive segment, so fall back to trying every drive that exists.
  for (const root of windowsDriveRoots()) {
    anchors.push({ root, index: 0 });
  }
  return anchors;
}

/**
 * Subdirectory listings indexed by Cursor slug, scoped to one discovery call.
 *
 * Indexing each real subdirectory once by `cursorProjectSlug(name)` turns
 * segment matching into O(1) map lookups instead of enumerating exponential
 * separator permutations (`-`, `.`, `_`, ` `) per deleted lane folder.
 */
export type SlugDirCache = Map<string, Map<string, string[]> | null>;

export function createSlugDirCache(): SlugDirCache {
  return new Map();
}

const foldsCase = process.platform === "darwin" || process.platform === "win32";

/** The folders in `dir` that this slug can name: Cursor writes `a+b` and `a_b` alike. One that has the slug as its name comes first. */
function subdirectoriesMatchingSlug(cache: SlugDirCache, dir: string, joinedSlug: string): string[] {
  let bySlug = cache.get(dir);
  if (bySlug === undefined) {
    try {
      bySlug = new Map();
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        // A symlink may point at a directory; `stat` followed it, so check it.
        const isDir = dirent.isDirectory()
          || (dirent.isSymbolicLink() && safeStat(path.join(dir, dirent.name))?.isDirectory() === true);
        if (!isDir) continue;
        const slug = cursorProjectSlug(dirent.name);
        if (!slug) continue;
        const key = foldsCase ? slug.toLowerCase() : slug;
        const existing = bySlug.get(key);
        if (existing) existing.push(dirent.name);
        else bySlug.set(key, [dirent.name]);
      }
    } catch {
      bySlug = null;
    }
    cache.set(dir, bySlug);
  }
  const key = foldsCase ? joinedSlug.toLowerCase() : joinedSlug;
  const matches = bySlug?.get(key) ?? [];
  const isExact = (name: string) => (foldsCase ? name.toLowerCase() : name) === key;
  return [...matches.filter(isExact), ...matches.filter((name) => !isExact(name))].map((name) => path.join(dir, name));
}

/**
 * Longest names first. A folder that leads nowhere gives way to the next one.
 * Each step reads a real folder whose path matches the slug so far, so the
 * search stays as small as the tree under it.
 */
function cwdFromSlugParts(parts: string[], dir: string, index: number, cache: SlugDirCache): string | null {
  if (index >= parts.length) return dir;
  for (let nextIndex = parts.length; nextIndex > index; nextIndex -= 1) {
    for (const child of subdirectoriesMatchingSlug(cache, dir, parts.slice(index, nextIndex).join("-"))) {
      const found = cwdFromSlugParts(parts, child, nextIndex, cache);
      if (found) return found;
    }
  }
  return null;
}

function greedyCursorSlugCwdCandidate(slug: string, cache: SlugDirCache): string | null {
  const parts = slug.split("-").filter((part) => part.length > 0);
  if (!parts.length) return null;
  for (const anchor of cursorSlugAnchors(parts)) {
    const resolved = cwdFromSlugParts(parts, anchor.root, anchor.index, cache);
    if (resolved) return resolved;
  }
  return null;
}

export function cursorSlugCwdCandidates(slug: string, cache: SlugDirCache = createSlugDirCache()): string[] {
  const candidates: string[] = [];
  const add = (candidate: string) => {
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };

  const greedy = greedyCursorSlugCwdCandidate(slug, cache);
  if (greedy) add(greedy);

  // Home-relative guess. On macOS a home-anchored slug starts `Users-<name>-`;
  // on Windows the same path starts `C-Users-<name>-`, because the drive letter
  // survives as its own segment and Cursor's rule has no platform branch. Slug
  // the real home directory and strip that prefix instead of hardcoding
  // `/Users`, so `C:\Users\me`, `/home/me` and a relocated profile all work.
  const homeSlug = cursorProjectSlug(resolveHomeDir());
  if (homeSlug && (slug === homeSlug || slug.startsWith(`${homeSlug}-`))) {
    const rest = slug.slice(homeSlug.length).replace(/^-+/u, "");
    if (rest) {
      // Either data folder name (`.daex/worktrees`, or `.ade/worktrees` until it moves).
      for (const dataFolder of ADE_DIR_NAMES) {
        const worktreeMarker = `-${dataFolder.slice(1)}-worktrees-`;
        const markerIdx = rest.indexOf(worktreeMarker);
        if (markerIdx < 0) continue;
        const projectPart = rest.slice(0, markerIdx);
        const lanePart = rest.slice(markerIdx + worktreeMarker.length);
        add(path.join(resolveHomeDir(), ...projectPart.split("-"), dataFolder, "worktrees", lanePart));
      }
      add(path.join(resolveHomeDir(), ...rest.split("-")));
    }
  }

  // Last resort: treat every `-` as a path separator. On Windows the leading
  // segment is a drive letter, so this has to become `C:\a\b` — never `\C\a\b`.
  const slugParts = slug.split("-").filter((part) => part.length > 0);
  if (slugParts.length) {
    if (process.platform === "win32") {
      if (/^[A-Za-z]$/u.test(slugParts[0] ?? "")) {
        add(path.join(`${(slugParts[0] ?? "").toUpperCase()}:${path.win32.sep}`, ...slugParts.slice(1)));
      }
    } else {
      add(`/${slugParts.join("/")}`);
    }
  }
  return candidates;
}

export function resolveCursorCwdFromSlug(slug: string, cache: SlugDirCache = createSlugDirCache()): string | null {
  for (const candidate of cursorSlugCwdCandidates(slug, cache)) {
    const resolved = resolveExistingPath(candidate);
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Normalize a working directory as a provider recorded it, at the point it
 * first enters ADE.
 *
 * Today this only strips Windows' `\\?\` extended-length prefix — a CLI that
 * opens the workspace through a long-path-safe handle stores the prefixed
 * spelling, which Node's path parser reads as a UNC root. Null-preserving,
 * because "no cwd recorded" is meaningfully different from "cwd is empty":
 * an unscoped listing still shows a session with no cwd.
 */
export function normalizeProviderCwd(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const clean = stripExtendedLengthPrefix(cwd);
  return clean || null;
}

/**
 * Containment test, `parent` first — the reverse of `pathCompare`'s
 * `isPathInside(candidate, parent)`, which is why the name says `contains`
 * rather than repeating the shared helper's name with the arguments swapped.
 * Two same-named exports with opposite orders compile cleanly when confused and
 * silently invert every containment test that hits the wrong one.
 *
 * Delegates so the platform's case rules apply: `path.relative` compares
 * case-sensitively on every platform, but Windows and macOS resolve paths
 * case-insensitively, and CLIs record whatever casing the user typed after `cd`
 * — PowerShell preserves it verbatim. A lane at `...\ADE` and a recorded cwd of
 * `...\ade` are the same folder and must test as contained.
 */
export function pathContains(parent: string, candidate: string): boolean {
  return sharedIsPathInside(candidate, parent);
}

/**
 * Best-effort realpath, used to compare a provider-recorded path against one of
 * ADE's own.
 *
 * The `\\?\` strip runs on both branches and before the realpath: Windows
 * returns the extended-length prefix back verbatim from `realpathSync`, so the
 * only place it can come off is here, at the boundary where a provider's
 * recorded string first enters ADE. See `stripExtendedLengthPrefix`.
 */
export function realishPath(filePath: string): string {
  const plain = stripExtendedLengthPrefix(filePath);
  try {
    return stripExtendedLengthPrefix(fs.realpathSync(plain));
  } catch {
    // The folder of a removed lane is gone, but its project is not: resolve the
    // nearest parent that exists, so both compare in the same spelling.
    const resolved = path.resolve(plain);
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realishPath(parent), path.basename(resolved));
  }
}

function normalizeScopeRoots(scopeRoots: readonly string[] | null | undefined): string[] {
  const roots = new Set<string>();
  for (const root of scopeRoots ?? []) {
    const clean = root.trim();
    if (clean) roots.add(realishPath(clean));
  }
  return Array.from(roots);
}

/**
 * Called once per provider project folder, and a project's scope holds every
 * lane's worktree, so the realpaths are memoised against the caller's array
 * the same way `scopeIndexFor` is.
 */
const scopeRootVariantsByRootsArray = new WeakMap<readonly string[], string[]>();

function scopeRootPathVariants(scopeRoots: readonly string[] | null | undefined): string[] {
  if (!scopeRoots) return [];
  const cached = scopeRootVariantsByRootsArray.get(scopeRoots);
  if (cached) return cached;
  const roots = new Set<string>();
  for (const root of scopeRoots) {
    const clean = root.trim();
    if (!clean) continue;
    roots.add(path.resolve(clean));
    roots.add(realishPath(clean));
  }
  const variants = Array.from(roots);
  scopeRootVariantsByRootsArray.set(scopeRoots, variants);
  return variants;
}

/**
 * `cwdIsInScope` runs once per discovered row — tens of thousands of rows for a
 * large Codex history — and each call otherwise realpaths every scope root plus
 * the row's own cwd. Both sides are memoised against the caller's `scopeRoots`
 * array, which discovery builds once per listing, so the memo (and every
 * resolved path in it) becomes collectable the moment that listing is done and
 * never outlives the filesystem snapshot it was taken from.
 */
type ScopeIndex = { roots: string[]; resolvedCwds: Map<string, string> };

/** Guards against a pathological listing whose rows are all distinct cwds. */
const SCOPE_CWD_MEMO_LIMIT = 10_000;

const scopeIndexByRootsArray = new WeakMap<readonly string[], ScopeIndex>();

function scopeIndexFor(scopeRoots: readonly string[] | null | undefined): ScopeIndex {
  if (!scopeRoots) return { roots: [], resolvedCwds: new Map() };
  const cached = scopeIndexByRootsArray.get(scopeRoots);
  if (cached) return cached;
  const index: ScopeIndex = { roots: normalizeScopeRoots(scopeRoots), resolvedCwds: new Map() };
  scopeIndexByRootsArray.set(scopeRoots, index);
  return index;
}

/** DAEX's own helper folders are in no scope, so their runs never use up a listing's limit. */
export function cwdIsInScope(cwd: string | null | undefined, scopeRoots: readonly string[] | null | undefined): boolean {
  if (cwd && isHelperRunFolder(cwd)) return false;
  // An unscoped listing calls this once per discovered row, and there is nothing
  // to memoise against without a roots array — answer before building an index.
  if (!scopeRoots) return true;
  const index = scopeIndexFor(scopeRoots);
  if (!index.roots.length) return true;
  const clean = cwd?.trim();
  if (!clean) return false;
  let resolved = index.resolvedCwds.get(clean);
  if (resolved === undefined) {
    resolved = realishPath(clean);
    if (index.resolvedCwds.size >= SCOPE_CWD_MEMO_LIMIT) index.resolvedCwds.clear();
    index.resolvedCwds.set(clean, resolved);
  }
  return index.roots.some((root) => pathContains(root, resolved));
}

export function cwdCandidatesIncludeScope(
  candidates: string[],
  scopeRoots: readonly string[] | null | undefined,
): boolean {
  // Passing `scopeRoots` straight through rather than its normalised copy keeps
  // every candidate on the same memo entry.
  if (!scopeIndexFor(scopeRoots).roots.length) return true;
  return candidates.some((candidate) => cwdIsInScope(candidate, scopeRoots));
}

export function slugMatchesScopeRoots(
  slug: string,
  scopeRoots: readonly string[] | null | undefined,
  slugForCwd: (cwd: string) => string,
): boolean {
  const roots = scopeRootPathVariants(scopeRoots);
  if (!roots.length) return true;
  // Windows paths are case-insensitive, so a workspace the provider recorded as
  // `c:\users\me\repo` slugs differently from ADE's `C:\Users\me\repo` scope
  // root and an exact compare silently drops the session. The fold has to
  // happen here: `slugForCwd` only ever sees one of the two sides.
  const fold = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
  const foldedSlug = fold(slug);
  return roots.some((root) => {
    const rootSlug = fold(slugForCwd(root));
    return foldedSlug === rootSlug || foldedSlug.startsWith(`${rootSlug}-`);
  });
}
