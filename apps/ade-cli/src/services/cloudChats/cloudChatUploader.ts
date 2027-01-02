/**
 * Saves this cloud computer's chats to the account server, so they stay
 * readable while it's asleep, stopped, out of hours, or deleted (spec, "Saved
 * chats"). Only on a cloud computer (`ADE_CLOUD_INSTANCE_ID`); the transcript
 * on this disk stays the source of truth and this is a copy of it.
 *
 * After each chat turn ends, the new bytes of that chat's transcript go up as
 * one part, redacted line by line. At most one upload per turn: anything left
 * over, and any failed upload, waits for the next turn or `uploadPending`. A
 * failure here never touches the chat. No chat text reaches the logs.
 */

import { reportBrainServiceProblem } from "../../sentry/brainServiceProblem";
import { isEnoentError } from "../../../../desktop/src/main/services/shared/utils";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { runWithConcurrency } from "../../../../desktop/src/shared/concurrency";

import {
  cloudSavedChatLaneUrl,
  cloudSavedChatPartUrl,
  cloudSavedChatUrl,
  cloudSavedChatsUrl,
  cloudSavedSessionEditsUrl,
  type CloudSavedChatList,
  type CloudSavedChatRowInput,
} from "../../../../desktop/src/shared/cloudSavedChats";
import { MAX_TRANSPARENT_HISTORY_BYTES } from "../../../../desktop/src/main/services/storage/historyCompression";
import { CLOUD_INSTANCE_HEADER, CLOUD_NATIVE_SUBAGENT_SPAWN_KIND, CLOUD_PENDING_EDITS_MAX, type CloudPendingSessionEdit, type CloudPendingSessionEdits, type CloudSessionEditsAppliedRequest } from "../../../../account-directory/src/cloud/contract";
import { PROOF_COMPARE_FENCE_LANGUAGE } from "../../../../desktop/src/shared/proofCitation";
import { redactedSessionLead, type SessionLeadConfig } from "../../../../desktop/src/shared/lead";
import type { TerminalSessionSummary } from "../../../../desktop/src/shared/types";
import { redactedWorkGroup, type SessionWorkGroup } from "../../../../desktop/src/shared/workGroups";

/** Under the server's 8 MiB limit, with room for redaction to grow a part. */
const PART_BUDGET_BYTES = 6 * 1024 * 1024;
const PART_HARD_LIMIT_BYTES = 7 * 1024 * 1024;
/** A single string past this is cut; a transcript's real lines stay far under it. */
const MAX_STRING_CHARS = 256 * 1024;
const MAX_LINE_DEPTH = 40;
const REQUEST_TIMEOUT_MS = 30_000;
/** The chats' timers and queued messages wait for these reads (`applySavedCloudChanges`): a slow account gives up sooner. */
const SAVED_CHANGES_READ_TIMEOUT_MS = 10_000;
/** A delete that failed here is tried again this soon, then half as often each time. */
const FAILED_DELETE_RETRY_MS = 30_000;
const FAILED_DELETE_RETRIES = 6;
/** How long the timers of a starting project wait for its first pass at most. */
const FIRST_PASS_WAIT_MS = 60_000;
const STATE_FILE = "saved-chats.json";
const REDACTED = "[REDACTED]";
/** Field names that hold a credential, the same list `redactSecrets` treats as a JSON key. */
const SENSITIVE_KEY = /^(?:api[_-]?key|secret|token|password|authorization)$/i;

/**
 * `rowStale`: the chat's title, status or lane name changed after its last part; the next upload sends the row even with no new text.
 * `settings`: the composer settings the saved row last carried (`settingsKey`), so a setting changed with no turn after it still reaches the copy before a rest.
 * `marks`: the pin and snooze the saved row last carried (`marksKey`), sent again before a rest when they changed.
 * `group`, `lead`: the Workstream Group and the Lead role the saved row last carried (`groupKey`, `leadKey`), sent again before a rest when they changed.
 * `shown`: the start, the status note and the takeover the saved row last carried (`shownKey`), sent again before a rest when they changed.
 * `laneColor`: the lane color the saved row last carried, so a lane recolored (or a copy saved before rows carried it) gets its row again before a rest.
 * `generation`: counts the server copies this chat started over (`deleteAndRestart`): what went with an earlier copy (its proof) went with its delete.
 */
type Entry = { offset: number; seq: number; dirty: boolean; laneId: string | null; rowStale?: boolean; settings?: string; marks?: string; group?: string; lead?: string; shown?: string; laneColor?: string | null; generation?: number; /** The transcript's history generation that `offset` is a place in; absent means 1. After a rewrite the copy starts over. */ history?: number; /** Where the transcript ended when the computer got a new machine key: the copy is still under the old key, and its next change makes one here. */ movedOffset?: number; /** The settle the copy last carried; undefined on a copy saved before it did. */ settledAt?: string | null };

/** The settings of a row as one comparable string; "" when it has none. */
function settingsKey(row: CloudSavedChatRowInput): string {
  return row.settings ? JSON.stringify(row.settings) : "";
}

/** The pin and snooze of a row as one comparable string; "" when it has neither. */
function marksKey(row: CloudSavedChatRowInput): string {
  return row.pinned || row.snoozedUntil ? JSON.stringify([row.pinned === true, row.snoozedUntil ?? null]) : "";
}

/** The Workstream Group of a row as one comparable string; "" when it is in none. */
function groupKey(row: Pick<CloudSavedChatRowInput, "workGroup">): string {
  return row.workGroup ? JSON.stringify(row.workGroup) : "";
}

/** The Lead role of a row as one comparable string; "" when it is no Lead. */
function leadKey(row: Pick<CloudSavedChatRowInput, "lead">): string {
  return row.lead ? JSON.stringify(row.lead) : "";
}

/** The start, the status note, a Lead's rest line and a peer's takeover in a row as one comparable string; "" when it has none. */
function shownKey(row: Pick<CloudSavedChatRowInput, "startedAt" | "statusNote" | "restLine" | "reportingTakenOver">): string {
  return row.startedAt || row.statusNote || row.restLine || row.reportingTakenOver !== undefined
    ? JSON.stringify([row.startedAt ?? null, row.statusNote ?? null, row.reportingTakenOver ?? null, ...(row.restLine ? [row.restLine] : [])])
    : "";
}

/** What the saved row has now, after an upload of `row` as part `seq`. */
function noteRowSent(entry: Entry, seq: number, row: CloudSavedChatRowInput): void {
  entry.seq = seq;
  delete entry.movedOffset;
  entry.laneId = row.laneId;
  entry.settings = settingsKey(row);
  entry.marks = marksKey(row);
  entry.group = groupKey(row);
  entry.lead = leadKey(row);
  entry.shown = shownKey(row);
  entry.laneColor = row.laneColor ?? null;
  entry.settledAt = row.settledAt ?? null;
}

/** The account has a copy of the chat, under this machine key or the one before it. */
const hasCopy = (entry: Entry): boolean => entry.seq >= 1 || entry.movedOffset !== undefined;

/**
 * A row whose lane color is unknown (`undefined`: the lane list could not be
 * read) carries the color its saved copy has, so a failed read never clears it.
 */
function withSavedLaneColor(row: CloudSavedChatRowInput, entry: Entry | undefined): CloudSavedChatRowInput {
  if (row.laneColor !== undefined || !entry || entry.laneId !== row.laneId) return row;
  return { ...row, laneColor: entry.laneColor ?? null };
}
type StateFile = {
  v: 1;
  machineKey: string | null;
  chats: Record<string, Entry>;
  /** Deletes the server hasn't confirmed; sent again before the next upload. */
  deletes: Array<{ chatId?: string; laneId?: string }>;
  /** Parent chat id → the saved copies of its native subagents (`uploadSubagentCopy`), so they go with it. */
  subagentCopies?: Record<string, string[]>;
  /** Edits done here that the server hasn't confirmed: answered again, never done again (a chat reopened since stays). */
  doneEdits?: CloudSessionEditsAppliedRequest["applied"];
  /** CLI or shell id → its newest edit done here (`savedSessionEditedAt`), the last `EDITED_SESSIONS_KEPT` of them. */
  editedSessions?: Record<string, number>;
};
/** Above the copies a computer keeps; one that falls out is only saved once more. */
const EDITED_SESSIONS_KEPT = 200;
const emptyState = (): StateFile => ({ v: 1, machineKey: null, chats: {}, deletes: [], subagentCopies: {} });

export type CloudChatUploaderDeps = {
  env?: NodeJS.ProcessEnv;
  /** This project's `.ade` directory. */
  adeDir: string;
  /** Where this project's chat transcripts live (`<sessionId>.jsonl`, or `.jsonl.gz`). */
  chatTranscriptsDir: string;
  directoryBaseUrl: () => string | null;
  /** The account token; null when this computer isn't signed in. */
  getAccessToken: () => Promise<string | null>;
  getMachineKey: () => string | null;
  /** The chat's row in the list, or null when the chat is gone. */
  readChatRow: (sessionId: string) => Promise<CloudSavedChatRowInput | null>;
  /** The transcript's history generation, which each rewrite in place raises; null when not known. */
  historyGeneration?: (sessionId: string) => number | null;
  /**
   * Applies the account copy's settle to this computer's session at boot (ADE-325),
   * so a settle made while it rested is not lost on wake. True when it changed.
   */
  applySavedSettle?: (sessionId: string, settledAt: string | null) => Promise<boolean>;
  /**
   * Does to this project's own session what a client did to its saved copy
   * while the computer rested: a delete (into Recently deleted), a name, a
   * pin, a snooze, a Workstream Group, a CLI's settle. False when the session is not this
   * project's; a throw leaves the edit for the next try.
   */
  applySavedEdit?: (edit: CloudPendingSessionEdit) => Promise<boolean>;
  /** Waits until everything queued for this chat's transcript is on disk. */
  flushTranscript: (sessionId: string) => Promise<void>;
  redactSecrets: (text: string) => string;
  fetch?: typeof fetch;
  logger?: { info(event: string, data?: unknown): void; warn(event: string, data?: unknown): void };
};

/** The Workstream Group and the Lead role of a saved row; undefined: the row doesn't say. */
export type SavedFiling = { workGroup?: SessionWorkGroup | null; lead?: SessionLeadConfig | null };

export type CloudChatUploadPendingResult = { uploaded: number; remaining: number; timedOut: boolean };

export type CloudChatUploader = {
  /**
   * A chat turn started. A chat with no saved copy yet is marked, so the save
   * before a rest takes it even when its first turn never ended: the computer
   * also sleeps while that turn waits on the person. Uploads nothing itself.
   */
  noteTurnStarted(sessionId: string): void;
  /**
   * A chat turn ended. Marks the chat and uploads its new part in the
   * background. `turnStatus` is the end of the turn (`done.status`): an end
   * that is not `interrupted` removes the "stopped for rest" mark.
   */
  noteTurnEnded(sessionId: string, turnStatus?: string): void;
  /** The chat's name changed (a title set after its turn ended): its saved copy gets the new row. */
  noteRowChanged(sessionId: string): void;
  /** The chat's row was written while the computer is on: its saved copy gets the new row when its Workstream Group or its Lead role is another one than the copy has. */
  noteFiling(sessionId: string, session: Pick<TerminalSessionSummary, "workGroup" | "lead">): void;
  /** When a client made the newest edit done here to a CLI or shell; undefined when none was. */
  sessionEditedAt(sessionId: string): number | undefined;
  /** A chat was deleted: its copy goes too. */
  noteChatDeleted(sessionId: string): void;
  /** A lane was deleted: every copy of its chats goes too. */
  noteLaneDeleted(laneId: string): void;
  /**
   * At boot, at a wake, and when the server says so: does to this computer's
   * sessions what a client did to their account copies while it rested, the
   * settles (ADE-325) and the edits (delete, name, pin, snooze). Resolves with
   * how many it did.
   */
  applySavedChanges(): Promise<number>;
  /**
   * Set from the project's start until its first pass of them ends, and during
   * each later one: a chat's timer and a scheduled send wait for it, so a chat
   * deleted while the computer rested never runs again. For a chat whose
   * delete failed here (`sessionId`), set until a later pass has done it.
   */
  savedChangesHold(sessionId?: string | null): Promise<unknown> | null;
  /** Uploads everything pending now; resolves when done or after `timeoutMs`. */
  uploadPending(timeoutMs?: number): Promise<CloudChatUploadPendingResult>;
  /**
   * A chat restored here from its saved copy (fork-continue): the server
   * already holds its history up to `seq`, so the upload goes on from the
   * transcript's end as it is now. `copy` is the Workstream Group and the Lead
   * role that copy has. False when this project has no such chat.
   */
  adoptRestored(sessionId: string, seq: number, laneId: string | null, copy?: SavedFiling): Promise<boolean>;
  /**
   * One native subagent's saved copy, as a chat row of its own under its
   * parent (`parentChatId`, `spawnKind: "native_subagent"`). The copy is one
   * part, replaced each time (the server takes a newer newest part). Null
   * when this project has no such parent chat.
   */
  uploadSubagentCopy(parentSessionId: string, copy: { chatId: string; text: string; title: string | null; lastActivityAt: string | null }): Promise<boolean | null>;
  /** The chats of this project the server holds a saved copy of (at least one part sent), each with its copy's `generation`. */
  savedChats(): Array<{ id: string; generation: number }>;
  /** The chat was deleted here and the server hasn't confirmed it. */
  deletePending(sessionId: string): boolean;
  dispose(): void;
};

const uploaders = new Set<CloudChatUploader>();
/**
 * Chats a fork-continue restores now. Their copy already moved here
 * (`moveSavedChat`), so an upload before `adoptRestored` would start at seq 1
 * and conflict with the moved copy. No upload starts for them until then.
 */
const restoringChats = new Set<string>();

/**
 * Chats whose running turn ADE stopped because this computer goes to sleep,
 * stops or is deleted (`prepare-stop`). Their saved row reads
 * `SAVED_CHAT_STOPPED_STATUS`, so a client shows the turn as Stopped, not
 * Done, while the computer rests. The next turn end that is not an interrupt
 * removes the mark. Kept in memory: the prepare uploads the chat at once.
 */
const stoppedForRest = new Set<string>();

/**
 * Hears each chat whose newly saved part cites proof (`ade-proof://` or a
 * proof-compare block), or whose proof went into a pull request, so those
 * pictures go up soon after, not only at the next rest
 * (`CloudRestSave.saveProof`).
 */
const citedProofListeners = new Set<(sessionId: string) => void>();

export function onCloudChatCitedProof(listener: (sessionId: string) => void): () => void {
  citedProofListeners.add(listener);
  return () => citedProofListeners.delete(listener);
}

/** Whether a saved part's text may cite proof; the proof save reads the citations itself. */
function partCitesProof(text: string): boolean {
  return text.includes("ade-proof:") || text.includes(PROOF_COMPARE_FENCE_LANGUAGE);
}

/** Chats whose proof went into a pull request since their last saved part. */
const publishedProofChats = new Set<string>();

/**
 * This chat's proof was posted to a pull request: it goes up soon, like cited
 * proof. And again after the chat's next saved part, since a chat in its first
 * turn has no saved copy to keep proof with yet.
 */
export function noteCloudChatPublishedProof(sessionId: string): void {
  if (!sessionId) return;
  publishedProofChats.add(sessionId);
  noteCitedProof(sessionId);
}

function noteCitedProof(sessionId: string): void {
  for (const listener of citedProofListeners) {
    try {
      listener(sessionId);
    } catch {
      // A listener's failure never touches the upload.
    }
  }
}

/** ADE stops the turn of this chat for a sleep, a stop or a delete (`prepare-stop`). */
export function noteCloudChatStoppedForRest(sessionId: string): void {
  if (sessionId) stoppedForRest.add(sessionId);
}

/** Whether ADE stopped the last turn of this chat for a sleep, a stop or a delete. */
export function cloudChatStoppedForRest(sessionId: string): boolean {
  return stoppedForRest.has(sessionId);
}

/** Holds back every upload of `sessionId` until `adoptRestoredCloudChat` or `releaseRestoringCloudChat`. */
export function holdRestoringCloudChat(sessionId: string): void {
  restoringChats.add(sessionId);
}

/** Ends the hold after a restore that failed: the chat uploads as usual again. */
export function releaseRestoringCloudChat(sessionId: string): void {
  restoringChats.delete(sessionId);
}

/** Uploads one native subagent's copy through the uploader of the project that holds its parent. */
export async function uploadSubagentCloudCopy(
  parentSessionId: string,
  copy: { chatId: string; text: string; title: string | null; lastActivityAt: string | null },
): Promise<boolean> {
  for (const uploader of uploaders) {
    const result = await uploader.uploadSubagentCopy(parentSessionId, copy);
    if (result !== null) return result;
  }
  return false;
}

/** Every chat on this computer with a saved copy on the account server, across its open projects, by its copy's generation. */
export function savedCloudChats(): Map<string, number> {
  const chats = new Map<string, number>();
  for (const uploader of uploaders) for (const { id, generation } of uploader.savedChats()) chats.set(id, generation);
  return chats;
}

/**
 * When a client made the newest edit this computer did to a CLI or shell. The
 * account changed the saved copy by itself, so what this computer last saved
 * of it (`cloudRestSave.ts`) says nothing about what the copy holds now.
 */
export function savedSessionEditedAt(sessionId: string): number | undefined {
  for (const uploader of uploaders) {
    const editedAt = uploader.sessionEditedAt(sessionId);
    if (editedAt !== undefined) return editedAt;
  }
  return undefined;
}

/** Whether the chat was deleted on this computer and the server doesn't know yet: its saved copy must not come back. */
export function cloudChatDeletePending(sessionId: string): boolean {
  return [...uploaders].some((uploader) => uploader.deletePending(sessionId));
}

/** The restored chat's upload goes on from `seq` in the project that holds it (`CloudChatUploader.adoptRestored`). */
export async function adoptRestoredCloudChat(sessionId: string, seq: number, laneId: string | null, copy?: SavedFiling): Promise<boolean> {
  try {
    for (const uploader of uploaders) {
      if (await uploader.adoptRestored(sessionId, seq, laneId, copy)) return true;
    }
    return false;
  } finally {
    restoringChats.delete(sessionId);
  }
}

/**
 * Every project's pending uploads on this computer, for the out-of-hours path:
 * resolves when done or after `timeoutMs`, whichever comes first.
 */
export async function uploadPendingCloudChats(timeoutMs = 45_000): Promise<CloudChatUploadPendingResult> {
  const results = await Promise.all([...uploaders].map((uploader) => uploader.uploadPending(timeoutMs)));
  return results.reduce(
    (total, result) => ({
      uploaded: total.uploaded + result.uploaded,
      remaining: total.remaining + result.remaining,
      timedOut: total.timedOut || result.timedOut,
    }),
    { uploaded: 0, remaining: 0, timedOut: false },
  );
}

/**
 * What people did to this computer's chats while it rested, done in every open
 * project: before its queued messages and timers go, so a deleted chat never
 * runs again. Resolves when done: an account that can't be read ends the pass
 * within its read timeout, and `timeoutMs` bounds the deletes themselves.
 */
export async function applySavedCloudChanges(timeoutMs = 60_000): Promise<number> {
  let applied = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    Promise.all([...uploaders].map(async (uploader) => {
      applied += await uploader.applySavedChanges();
    })),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return applied;
}

/**
 * A value a provider reads back byte for byte: a Claude thinking signature or
 * image `data`, a Codex `encrypted_content` or `image_url`, an OpenCode file
 * `url`. Kept only under these names and only when it has a blob's shape, so
 * a change can't break the resume and a key elsewhere still goes.
 */
const OPAQUE_KEYS: ReadonlySet<string> = new Set(["signature", "data", "encrypted_content", "image_url", "url"]);
const OPAQUE_BLOB = /^(?:[A-Za-z0-9+/_-]{256,}={0,2}|data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/]+={0,2})$/;

/** Node 22's lossless JSON numbers (`JSON.rawJSON`, the reviver's source text); absent on an older runtime. */
const jsonWithRaw = JSON as unknown as { rawJSON?: (text: string) => object; isRawJSON?: (value: unknown) => boolean };
const isRawJson = (value: unknown): boolean => jsonWithRaw.isRawJSON?.(value) === true;

/** `raw` parsed with each number kept as its own text (`9007199254740993`, `1.0`); null when the runtime can't, or it isn't JSON. */
function parseJsonExact(raw: string): unknown {
  const rawJSON = jsonWithRaw.rawJSON;
  if (!rawJSON) return null;
  try {
    return JSON.parse(raw, ((_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === "number" && context?.source !== undefined && context.source !== String(value) ? rawJSON(context.source) : value) as (key: string, value: unknown) => unknown);
  } catch {
    return null;
  }
}

type RedactShape = { maxStringChars: number | null; maxDepth: number; keepOpaque: boolean };
const TRANSCRIPT_SHAPE: RedactShape = { maxStringChars: MAX_STRING_CHARS, maxDepth: MAX_LINE_DEPTH, keepOpaque: false };
/** A provider's own history: nothing is cut, since its resume reads every string back. */
const HISTORY_SHAPE: RedactShape = { maxStringChars: null, maxDepth: 200, keepOpaque: true };

/** `value` redacted; `redact` sees every string, and `mark` hears each field replaced by its name alone. */
function redactValue(value: unknown, redact: (text: string) => string, depth: number, shape: RedactShape, mark?: () => void): unknown {
  if (typeof value === "string") {
    const cut = shape.maxStringChars !== null && value.length > shape.maxStringChars ? `${value.slice(0, shape.maxStringChars)}\n[truncated]` : value;
    return redact(cut);
  }
  if (!value || typeof value !== "object" || isRawJson(value)) return value;
  if (depth >= shape.maxDepth) {
    mark?.();
    return "[truncated]";
  }
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, redact, depth + 1, shape, mark));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string" && shape.keepOpaque && OPAQUE_KEYS.has(key) && OPAQUE_BLOB.test(entry)) {
      out[key] = entry;
    } else if (typeof entry === "string" && SENSITIVE_KEY.test(key) && entry.length >= 4) {
      // A JSON field that holds a credential: the value alone looks like nothing.
      mark?.();
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(entry, redact, depth + 1, shape, mark);
    }
  }
  return out;
}

/** One transcript line, redacted field by field so the JSON stays valid. Null for a line that isn't JSON. */
export function redactChatTranscriptLine(line: string, redact: (text: string) => string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return JSON.stringify(redactValue(parsed, redact, 0, TRANSCRIPT_SHAPE));
}

/** A long history's redaction lets other work run this often. */
const REDACT_SLICE_MS = 8;

/**
 * One file of a provider's own history (a Claude session or subagent file, a
 * tool result, a Codex rollout, an OpenCode export), redacted before it
 * leaves the computer in a fork capsule. JSON stays JSON field by field (one
 * document, or one line at a time), so the provider still resumes from it;
 * anything else is redacted as text. Other work runs between the lines: in one
 * go, a 16 MiB chat held the event loop for about 300 ms.
 */
export async function redactProviderHistoryFile(text: string, redact: (text: string) => string): Promise<string> {
  let changed = false;
  const mark = () => {
    changed = true;
  };
  const tracked = (entry: string) => {
    const next = redact(entry);
    if (next !== entry) changed = true;
    return next;
  };
  /** One JSON value redacted, or null when nothing in it changed (its text stays byte for byte). */
  const redactJson = (raw: string, value: object): string | null => {
    changed = false;
    const out = redactValue(value, tracked, 0, HISTORY_SHAPE, mark);
    if (!changed) return null;
    // Parsed again with each number's own text, so a large id or a `1.0` is written back as it was.
    const exact = parseJsonExact(raw);
    return JSON.stringify(exact && typeof exact === "object" ? redactValue(exact, redact, 0, HISTORY_SHAPE) : out);
  };
  const parseObject = (raw: string): object | null => {
    try {
      const value: unknown = JSON.parse(raw);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  };
  const whole = text.trim() ? parseObject(text) : null;
  if (whole) {
    const out = redactJson(text, whole);
    return out === null ? text : `${out}${text.endsWith("\n") ? "\n" : ""}`;
  }
  // One JSON record per line. The lines between records are text, redacted
  // together, so a key across lines (a private key) goes too; with no record
  // at all that is the whole file (a plain tool result).
  const out: string[] = [];
  let block: string[] = [];
  const endBlock = () => {
    if (block.length) out.push(redact(block.join("\n")));
    block = [];
  };
  let sliceStart = performance.now();
  for (const line of text.split("\n")) {
    if (performance.now() - sliceStart >= REDACT_SLICE_MS) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      sliceStart = performance.now();
    }
    const value = line.trim() ? parseObject(line) : null;
    if (!value) {
      block.push(line);
      continue;
    }
    endBlock();
    out.push(redactJson(line, value) ?? line);
  }
  endBlock();
  return out.join("\n");
}

type Reader = { size: number; read: (position: number, length: number) => Buffer };

function openTranscript(
  dir: string,
  sessionId: string,
  logger?: { warn(event: string, data?: unknown): void },
): Reader | null {
  const plain = path.join(dir, `${sessionId}.jsonl`);
  try {
    const stat = fs.statSync(plain);
    return {
      size: stat.size,
      read: (position, length) => {
        const fd = fs.openSync(plain, "r");
        try {
          const buffer = Buffer.alloc(length);
          const read = fs.readSync(fd, buffer, 0, length, position);
          return buffer.subarray(0, read);
        } finally {
          fs.closeSync(fd);
        }
      },
    };
  } catch {
    try {
      // Same decompressed cap as the desktop history reader: a compressed
      // transcript cannot expand past what a plain one may hold.
      const raw = gunzipSync(fs.readFileSync(`${plain}.gz`), { maxOutputLength: MAX_TRANSPARENT_HISTORY_BYTES });
      return { size: raw.length, read: (position, length) => raw.subarray(position, position + length) };
    } catch (error) {
      // Missing `.gz` is the ordinary no-transcript case; an expansion past
      // the cap (or a corrupt archive) is worth a warning, without any text.
      if (!isEnoentError(error)) {
        logger?.warn("cloud.chat_transcript_decompress_failed", {
          sessionId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      return null;
    }
  }
}

type DeltaResult =
  | { kind: "none" }
  | { kind: "rewritten" }
  | { kind: "part"; text: string; nextOffset: number; more: boolean };

/** The next complete lines of a transcript, redacted, up to one part. */
function readDelta(reader: Reader, offset: number, redact: (text: string) => string): DeltaResult {
  if (reader.size < offset) return { kind: "rewritten" };
  let position = offset;
  const lines: string[] = [];
  let total = 0;
  while (position < reader.size && total < PART_BUDGET_BYTES) {
    const window = reader.read(position, Math.min(PART_BUDGET_BYTES, reader.size - position));
    const newline = window.lastIndexOf(0x0a);
    if (newline < 0) {
      // No newline in a whole budget of bytes: an oversized line. Skip past it.
      const skip = findLineEnd(reader, position + window.length);
      if (skip == null) break;
      position = skip;
      continue;
    }
    let start = 0;
    const complete = window.subarray(0, newline + 1);
    for (let end = 0; end < complete.length; end += 1) {
      if (complete[end] !== 0x0a) continue;
      const raw = complete.subarray(start, end).toString("utf8");
      const lineLength = end - start + 1;
      start = end + 1;
      const safe = raw.trim() ? redactChatTranscriptLine(raw, redact) : null;
      position += lineLength;
      if (safe == null) continue;
      if (total + safe.length + 1 > PART_HARD_LIMIT_BYTES && lines.length > 0) {
        position -= lineLength;
        return { kind: "part", text: `${lines.join("\n")}\n`, nextOffset: position, more: true };
      }
      lines.push(safe);
      total += Buffer.byteLength(safe, "utf8") + 1;
    }
  }
  if (lines.length === 0) {
    // Only unparseable or skipped lines: nothing to send, but they're behind us.
    return position === offset ? { kind: "none" } : { kind: "part", text: "", nextOffset: position, more: position < reader.size };
  }
  return { kind: "part", text: `${lines.join("\n")}\n`, nextOffset: position, more: position < reader.size };
}

const rowIsStale = (entry: Entry): boolean => entry.rowStale === true;

/**
 * Clears the mark before the row is read for an upload, so a change that comes
 * while that upload is on its way marks it again and is sent next. The answer
 * puts the mark back, for an upload that failed.
 */
function takeRowStale(entry: Entry): () => void {
  const wasStale = rowIsStale(entry);
  entry.rowStale = false;
  return () => { if (wasStale) entry.rowStale = true; };
}

/** The offset just past the newline at or after `from`, or null when there is none yet. */
function findLineEnd(reader: Reader, from: number): number | null {
  let position = from;
  while (position < reader.size) {
    const chunk = reader.read(position, Math.min(1024 * 1024, reader.size - position));
    const newline = chunk.indexOf(0x0a);
    if (newline >= 0) return position + newline + 1;
    position += chunk.length;
  }
  return null;
}

export function createCloudChatUploader(deps: CloudChatUploaderDeps): CloudChatUploader {
  const env = deps.env ?? process.env;
  const instanceId = env.ADE_CLOUD_INSTANCE_ID?.trim() ?? "";
  const statePath = path.join(deps.adeDir, "cloud", STATE_FILE);
  const fetcher = deps.fetch ?? fetch;
  const log = deps.logger;
  let state = readState();
  const running = new Map<string, Promise<void>>();
  const rerun = new Set<string>();
  let disposed = false;
  let deletesRunning: Promise<void> | null = null;
  let changesRunning: Promise<number> | null = null;
  let changesAskedAgain = false;
  /** Until the first pass ends (`savedChangesHold`). */
  let firstPass: Promise<unknown> | null = null;
  let endFirstPass = (): void => {};
  if (deps.applySavedEdit) {
    firstPass = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FIRST_PASS_WAIT_MS);
      timer.unref?.();
      endFirstPass = () => {
        clearTimeout(timer);
        resolve();
      };
    }).then(() => { firstPass = null; });
  }
  /** Chats a client deleted whose delete failed here; tried again soon, and nothing timed runs in them meanwhile. */
  const failedDeletes = new Set<string>();
  let failedDeleteTries = 0;
  let failedDeleteTimer: ReturnType<typeof setTimeout> | null = null;
  const settlesDoneWithoutEntry = new Set<string>();

  function readState(): StateFile {
    try {
      const value = JSON.parse(fs.readFileSync(statePath, "utf8")) as StateFile;
      if (value?.v === 1 && value.chats && typeof value.chats === "object") {
        return { ...emptyState(), ...value, deletes: Array.isArray(value.deletes) ? value.deletes : [] };
      }
    } catch {
      // Missing or unreadable: start fresh. The server answers 409 and the chat restarts.
    }
    return emptyState();
  }

  function persist(): void {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, statePath);
    } catch (error) {
      log?.warn("cloud.chat_upload_state_write_failed", { error: error instanceof Error ? error.name : "unknown" });
    }
  }

  const authHeaders = async (): Promise<Record<string, string> | null> => {
    const token = await deps.getAccessToken().catch((error: unknown) => {
      log?.warn("cloud.chat_upload_token_failed", { error: error instanceof Error ? error.name : "unknown" });
      return null;
    });
    return token ? { authorization: `Bearer ${token}` } : null;
  };

  /**
   * This computer's machine key; a copy of the disk under a new key starts its
   * uploads over. A chat that doesn't change keeps the copy it has under the
   * old key; one that does is saved whole under the new one. The edits done
   * here stay done: a client's edit can come again under the new key.
   */
  function currentMachineKey(): string | null {
    const key = deps.getMachineKey();
    if (key && state.machineKey && state.machineKey !== key) {
      const moved = Object.entries(state.chats).map(([id, entry]): [string, Entry] => [id, {
        ...entry,
        offset: 0,
        seq: 0,
        ...(hasCopy(entry) ? { movedOffset: entry.movedOffset ?? entry.offset } : {}),
        generation: (entry.generation ?? 0) + 1,
      }]);
      const { doneEdits, editedSessions } = state;
      state = { ...emptyState(), machineKey: key, chats: Object.fromEntries(moved), doneEdits, editedSessions };
      persist();
    } else if (key && !state.machineKey) {
      state.machineKey = key;
      persist();
    }
    return key;
  }

  async function runDeletes(): Promise<void> {
    if (deletesRunning) return deletesRunning;
    if (!state.deletes.length) return;
    deletesRunning = (async () => {
      const base = deps.directoryBaseUrl();
      const machineKey = currentMachineKey();
      const headers = await authHeaders();
      if (!base || !machineKey || !headers) return;
      for (const item of [...state.deletes]) {
        const url = item.chatId ? cloudSavedChatUrl(base, machineKey, item.chatId) : cloudSavedChatLaneUrl(base, machineKey, item.laneId ?? "");
        try {
          const response = await fetcher(url, { method: "DELETE", headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
          if (!response.ok) throw new Error(`status_${response.status}`);
          state.deletes = state.deletes.filter((entry) => entry !== item);
          persist();
        } catch (error) {
          log?.warn("cloud.chat_delete_failed", { chatId: item.chatId ?? null, laneId: item.laneId ?? null, error: error instanceof Error ? error.message : "unknown" });
          return;
        }
      }
    })().finally(() => { deletesRunning = null; });
    return deletesRunning;
  }

  /** An upload already on the wire can land after the delete and bring the copy back, so delete once more when it's done. */
  function deleteAgainAfterUploads(item: { chatId?: string; laneId?: string }, uploads: Array<Promise<void>>): void {
    if (!uploads.length) return;
    void Promise.allSettled(uploads).then(async () => {
      state.deletes.push({ ...item });
      persist();
      // A delete pass in progress wouldn't see the new entry.
      await Promise.allSettled([deletesRunning]);
      await runDeletes();
    });
  }

  /** Sends what's new for one chat: one part on a turn, everything on a flush. True when anything was sent. */
  async function uploadChat(sessionId: string, mode: "turn" | "flush"): Promise<boolean> {
    const base = deps.directoryBaseUrl();
    const machineKey = currentMachineKey();
    const headers = await authHeaders();
    if (!base || !machineKey || !headers || !instanceId) {
      log?.warn("cloud.chat_upload_not_ready", { sessionId, base: Boolean(base), machineKey: Boolean(machineKey), signedIn: Boolean(headers) });
      return false;
    }
    await runDeletes();
    let sent = false;
    for (;;) {
      // A failed flush only means this part is shorter; the next turn sends the rest.
      await deps.flushTranscript(sessionId).catch((error: unknown) => {
        log?.warn("cloud.chat_upload_flush_failed", { sessionId, error: error instanceof Error ? error.name : "unknown" });
      });
      // Before the file: it is saved before the rewritten file takes the old one's place.
      const history = deps.historyGeneration?.(sessionId) ?? null;
      const reader = openTranscript(deps.chatTranscriptsDir, sessionId, log);
      if (!reader) return sent;
      const entry = state.chats[sessionId] ?? { offset: 0, seq: 0, dirty: true, laneId: null };
      state.chats[sessionId] = entry;
      const rewritten = entry.offset > 0 && history !== null && history !== (entry.history ?? 1);
      if (!rewritten && reader.size === entry.offset) return await sendStaleRow(sessionId, entry, base, machineKey, headers) || sent;
      const delta: DeltaResult = rewritten ? { kind: "rewritten" } : readDelta(reader, entry.offset, deps.redactSecrets);
      if (delta.kind === "none") return await sendStaleRow(sessionId, entry, base, machineKey, headers) || sent;
      if (delta.kind === "rewritten") {
        // The file got shorter than what was sent, or was rewritten: the copy starts over.
        await deleteAndRestart(sessionId, base, machineKey, headers, entry);
        if (entry.offset > 0) return sent;
        continue;
      }
      if (!delta.text) {
        entry.offset = delta.nextOffset;
        if (history !== null) entry.history = history;
        entry.dirty = delta.more;
        persist();
        if (delta.more) continue;
        return await sendStaleRow(sessionId, entry, base, machineKey, headers) || sent;
      }
      const stillStale = takeRowStale(entry);
      const read = await deps.readChatRow(sessionId).catch((error: unknown) => {
        log?.warn("cloud.chat_upload_row_failed", { sessionId, error: error instanceof Error ? error.name : "unknown" });
        return null;
      });
      if (!read) {
        stillStale();
        return sent;
      }
      const row = withSavedLaneColor(read, entry);
      const seq = entry.seq + 1;
      let response: Response;
      try {
        response = await fetcher(cloudSavedChatPartUrl(base, machineKey, sessionId, seq), {
          method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ instanceId, text: delta.text, row }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        log?.warn("cloud.chat_upload_failed", { sessionId, seq, error: error instanceof Error ? error.name : "unknown" });
        stillStale();
        entry.dirty = true;
        persist();
        return sent;
      }
      if (response.status === 409) {
        // The copy and this computer disagree on the sequence: start the copy over.
        log?.warn("cloud.chat_upload_conflict", { sessionId, seq });
        await deleteAndRestart(sessionId, base, machineKey, headers, entry);
        return sent;
      }
      if (!response.ok) {
        const code = await response.json().then((body: { error?: { code?: string } }) => body?.error?.code ?? null).catch(() => null);
        // Only malformed parts fail deterministically. Quota, conflict and network failures can clear.
        if ((response.status === 400 && code === "bad_request") || (response.status === 413 && code === "part_too_large")) {
          reportBrainServiceProblem("cloud_save", response.status === 400 ? "chat_bad_request" : "chat_part_too_large");
        }
        // The account cap gets its own line so it's easy to spot. Either way the next turn tries again.
        log?.warn(code === "account_full" ? "cloud.chat_upload_account_full" : "cloud.chat_upload_failed", { sessionId, seq, status: response.status, code });
        stillStale();
        entry.dirty = true;
        persist();
        return sent;
      }
      noteRowSent(entry, seq, row);
      entry.offset = delta.nextOffset;
      if (history !== null) entry.history = history;
      entry.dirty = delta.more || rowIsStale(entry);
      persist();
      sent = true;
      const published = publishedProofChats.delete(sessionId);
      if (published || partCitesProof(delta.text)) noteCitedProof(sessionId);
      if (mode === "turn" || !delta.more) return sent;
    }
  }

  /**
   * No new text, but the row changed (a title set after the turn ended): an
   * empty part carries the row, so the saved copy shows the chat's name while
   * its computer sleeps. Only for a chat with a copy (`hasCopy`); a first part
   * carries its row anyway. True when it was sent.
   */
  async function sendStaleRow(sessionId: string, entry: Entry, base: string, machineKey: string, headers: Record<string, string>): Promise<boolean> {
    if (!entry.rowStale || !hasCopy(entry)) {
      entry.dirty = false;
      persist();
      return false;
    }
    const stillStale = takeRowStale(entry);
    const read = await deps.readChatRow(sessionId).catch(() => null);
    if (!read) {
      stillStale();
      entry.dirty = false;
      persist();
      return false;
    }
    const row = withSavedLaneColor(read, entry);
    const seq = entry.seq + 1;
    try {
      const response = await fetcher(cloudSavedChatPartUrl(base, machineKey, sessionId, seq), {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ instanceId, text: "", row }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`status_${response.status}`);
    } catch (error) {
      // Stays stale and dirty: the next turn or the flush before a sleep tries again.
      log?.warn("cloud.chat_row_upload_failed", { sessionId, seq, error: error instanceof Error ? error.message : "unknown" });
      stillStale();
      entry.dirty = true;
      persist();
      return false;
    }
    noteRowSent(entry, seq, row);
    entry.dirty = rowIsStale(entry);
    persist();
    return true;
  }

  /**
   * At boot: the account's saved rows are what a client saw while this
   * computer rested. A settle or unsettle made there is applied to this
   * computer's sessions, so the live chat agrees instead of the next upload
   * wiping the account's choice (ADE-325).
   */
  async function applySavedSettles(): Promise<number> {
    const apply = deps.applySavedSettle;
    const base = deps.directoryBaseUrl();
    const machineKey = currentMachineKey();
    if (!apply || !base || !machineKey) return 0;
    const token = (await deps.getAccessToken())?.trim() || "";
    if (!token) return 0;
    const headers = { authorization: `Bearer ${token}` };
    let cursor: string | null = null;
    let applied = 0;
    let recordedSettle = false;
    // A read keeps up to 5,000 rows; 20 pages of 200 is past that bound.
    for (let page = 0; page < 20; page += 1) {
      const url = new URL(cloudSavedChatsUrl(base));
      url.searchParams.set("machine", machineKey);
      url.searchParams.set("limit", "200");
      if (cursor) url.searchParams.set("cursor", cursor);
      let body: CloudSavedChatList;
      try {
        const response = await fetcher(url, { headers, signal: AbortSignal.timeout(SAVED_CHANGES_READ_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`status_${response.status}`);
        body = await response.json() as CloudSavedChatList;
      } catch (error) {
        // A computer that can't read the account still runs; the next boot tries again.
        log?.warn("cloud.chat_settles_read_failed", { page, error: error instanceof Error ? error.name : "unknown" });
        break;
      }
      for (const row of body.chats ?? []) {
        if (typeof row.chatId !== "string") continue;
        const accountSettledAt = row.settledAt ?? null;
        const entry = state.chats[row.chatId];
        // A copy saved before rows carried a settle has no last uploaded value,
        // so the account's null can be an untouched row rather than a client's
        // unsettle (migration 0104 leaves them null). Never clear a local
        // settle for such a copy; record that it carries none, so the next
        // rest uploads the local choice and later changes compare correctly.
        if ((!entry || entry.settledAt === undefined) && accountSettledAt === null) {
          if (entry) {
            entry.settledAt = null;
            recordedSettle = true;
          }
          continue;
        }
        // The account still carries what this computer last uploaded: no
        // client changed it while the computer rested.
        if (entry?.settledAt === accountSettledAt) continue;
        // A copy this computer has no record of: once per start, so its own later settle or unsettle stands.
        if (!entry && settlesDoneWithoutEntry.has(row.chatId)) continue;
        try {
          if (await apply(row.chatId, accountSettledAt)) applied += 1;
        } catch (error) {
          log?.warn("cloud.chat_settle_apply_failed", { sessionId: row.chatId, error: error instanceof Error ? error.name : "unknown" });
          continue;
        }
        // What the copy carries now: this pass runs again while the computer is on, and must not undo a later local change.
        if (entry) {
          entry.settledAt = accountSettledAt;
          recordedSettle = true;
        } else {
          settlesDoneWithoutEntry.add(row.chatId);
        }
      }
      cursor = typeof body.nextCursor === "string" && body.nextCursor ? body.nextCursor : null;
      if (!cursor) break;
    }
    if (recordedSettle) persist();
    return applied;
  }

  function retryFailedDeletes(): void {
    if (failedDeletes.size === 0) failedDeleteTries = 0;
    if (failedDeletes.size === 0 || disposed || failedDeleteTimer || failedDeleteTries >= FAILED_DELETE_RETRIES) return;
    failedDeleteTimer = setTimeout(() => {
      failedDeleteTimer = null;
      void uploader.applySavedChanges();
    }, FAILED_DELETE_RETRY_MS * 2 ** failedDeleteTries);
    failedDeleteTimer.unref?.();
    failedDeleteTries += 1;
  }

  /** Every edit the account keeps for this computer; not `whole` when a read failed part way. */
  async function readSavedEdits(url: string, headers: Record<string, string>): Promise<{ edits: CloudPendingSessionEdit[]; whole: boolean }> {
    const edits: CloudPendingSessionEdit[] = [];
    try {
      let after: string | null = null;
      while (!disposed) {
        const response = await fetcher(after ? `${url}?after=${encodeURIComponent(after)}` : url, { headers, signal: AbortSignal.timeout(SAVED_CHANGES_READ_TIMEOUT_MS) });
        // A server from before edits has none.
        if (response.status === 404) return { edits, whole: true };
        if (!response.ok) throw new Error(`status_${response.status}`);
        const page = await response.json() as CloudPendingSessionEdits;
        edits.push(...page.edits ?? []);
        const next = page.nextCursor || null;
        if (!next) return { edits, whole: true };
        // Each page starts past the last one, so every read ends; a server that breaks that never holds a pass open.
        if (after !== null && next <= after) break;
        after = next;
      }
    } catch (error) {
      log?.warn("cloud.session_edits_read_failed", { error: error instanceof Error ? error.message : "unknown" });
    }
    return { edits, whole: false };
  }

  /** The edits a client made to this computer's sessions while it rested, done here and then answered for. */
  async function applySavedEdits(): Promise<number> {
    const apply = deps.applySavedEdit;
    const base = deps.directoryBaseUrl();
    const machineKey = currentMachineKey();
    const auth = await authHeaders();
    if (!apply || !base || !machineKey || !auth || !instanceId) return 0;
    // The server hands a computer's edits to that computer only.
    const headers = { ...auth, [CLOUD_INSTANCE_HEADER]: instanceId };
    const { edits, whole } = await readSavedEdits(cloudSavedSessionEditsUrl(base, machineKey), headers);
    const keyOf = (edit: { sessionId: string; updatedAt: number }) => `${edit.sessionId} ${edit.updatedAt}`;
    let applied = state.doneEdits ?? [];
    if (whole) {
      // What the account no longer asks for is over, done or not.
      const asked = new Set(edits.map(keyOf));
      applied = applied.filter((done) => asked.has(keyOf(done)));
      const deletes = new Set(edits.filter((edit) => edit.deleted).map((edit) => edit.sessionId));
      for (const id of failedDeletes) if (!deletes.has(id)) failedDeletes.delete(id);
    }
    // Done before this computer updated, by a version that knows no groups: the group is still to do.
    const groupEdits = new Set(edits.filter((edit) => edit.workGroup !== undefined).map(keyOf));
    applied = applied.filter((done) => done.workGroup === true || !groupEdits.has(keyOf(done)));
    const doneBefore = new Set(applied.map(keyOf));
    let doneNow = 0;
    for (const edit of edits) {
      if (disposed) break;
      if (doneBefore.has(keyOf(edit))) continue;
      try {
        // Another project's session, or one that is gone: not this project's to answer for.
        const mine = await apply(edit);
        failedDeletes.delete(edit.sessionId);
        if (!mine) continue;
        applied = [...applied, { sessionId: edit.sessionId, updatedAt: edit.updatedAt, ...(edit.workGroup !== undefined ? { workGroup: true as const } : {}) }];
        doneNow += 1;
        state.doneEdits = applied;
        if (!edit.deleted && !state.chats[edit.sessionId]) {
          const { [edit.sessionId]: _older, ...others } = state.editedSessions ?? {};
          state.editedSessions = Object.fromEntries([...Object.entries(others), [edit.sessionId, edit.updatedAt]].slice(-EDITED_SESSIONS_KEPT));
        }
        persist();
        if (!edit.deleted) uploader.noteRowChanged(edit.sessionId);
      } catch (error) {
        if (edit.deleted) failedDeletes.add(edit.sessionId);
        log?.warn("cloud.session_edit_apply_failed", { sessionId: edit.sessionId, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    if (!applied.length) return 0;
    try {
      for (let start = 0; start < applied.length; start += CLOUD_PENDING_EDITS_MAX) {
        const response = await fetcher(cloudSavedSessionEditsUrl(base, machineKey, "applied"), {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ applied: applied.slice(start, start + CLOUD_PENDING_EDITS_MAX) } satisfies CloudSessionEditsAppliedRequest),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`status_${response.status}`);
      }
      state.doneEdits = [];
      persist();
    } catch (error) {
      // Done here but not told: the next pass answers for them again.
      log?.warn("cloud.session_edits_answer_failed", { error: error instanceof Error ? error.message : "unknown" });
    }
    return doneNow;
  }

  /**
   * Before a rest: a saved copy whose chat's settings changed with no turn
   * after the change (a thinking level picked, nothing sent) gets its row
   * again, so a client shows the chat's own settings while this computer
   * rests. A copy saved before rows carried settings gets them once here.
   */
  async function markChangedSettings(): Promise<string[]> {
    const candidates = Object.entries(state.chats).filter(
      ([sessionId, entry]) => !entry.dirty && hasCopy(entry) && !running.has(sessionId) && !restoringChats.has(sessionId),
    );
    if (!candidates.length) return [];
    const marked: string[] = [];
    await runWithConcurrency(candidates, 8, async ([sessionId, entry]) => {
      if (entry.dirty || !hasCopy(entry) || running.has(sessionId) || restoringChats.has(sessionId)) return;
      const row = await deps.readChatRow(sessionId).catch((error: unknown) => {
        log?.warn("cloud.chat_settings_row_read_failed", { sessionId, error: error instanceof Error ? error.name : "unknown" });
        return null;
      });
      if (!row) return;
      const key = settingsKey(row);
      // A lane color the copy doesn't have yet (recolored, or saved before rows carried it).
      // A color that went away is a lane list that could not be read, not a change.
      const colorChanged = Boolean(row.laneColor) && row.laneColor !== entry.laneColor;
      // A settle or unsettle the last uploaded row did not carry. Undefined on
      // a copy saved before rows carried it: sent once with the next row.
      const settleChanged = entry.settledAt !== undefined && (row.settledAt ?? null) !== entry.settledAt;
      // No key recorded yet (a copy older than settings): sent once. Settings
      // that went away are a summary that could not be read, not a change:
      // sending that row would clear the saved model too.
      if (!key && entry.settings) return;
      // A pin or snooze the copy doesn't show yet, and a chat of the main checkout filed under the computer's lane.
      const marksChanged = marksKey(row) !== (entry.marks ?? "");
      const laneChanged = Boolean(row.laneId) && row.laneId !== entry.laneId;
      const filingChanged = groupKey(row) !== (entry.group ?? "") || leadKey(row) !== (entry.lead ?? "") || shownKey(row) !== (entry.shown ?? "");
      if (!colorChanged && !settleChanged && !marksChanged && !filingChanged && !laneChanged && entry.settings !== undefined && key === entry.settings) return;
      entry.rowStale = true;
      entry.dirty = true;
      marked.push(sessionId);
    }, () => disposed);
    if (marked.length) persist();
    return marked;
  }

  /**
   * Before a rest: a chat whose transcript grew after its last part gets
   * marked. Only `done` marks a chat during work, and some lines come after
   * it: the turn's diff summary (it waits on git), a notice or card written
   * while the chat is idle. One stat per saved chat, once per rest save, so
   * a streaming turn still uploads once.
   */
  async function markGrownTranscripts(): Promise<string[]> {
    const sessionIds = Object.keys(state.chats);
    if (!sessionIds.length) return [];
    const marked: string[] = [];
    await runWithConcurrency(sessionIds, 8, async (sessionId) => {
      if (restoringChats.has(sessionId)) return;
      // An upload still running sets `dirty` from the text it read, not from the file now.
      await running.get(sessionId)?.catch(() => {});
      const entry = state.chats[sessionId];
      if (!entry || entry.dirty) return;
      // A line still queued in memory counts too.
      await deps.flushTranscript(sessionId).catch((error: unknown) => {
        log?.warn("cloud.chat_upload_flush_failed", { sessionId, error: error instanceof Error ? error.name : "unknown" });
      });
      let size: number;
      try {
        // Only the live file: a `.jsonl.gz` is not written to.
        size = fs.statSync(path.join(deps.chatTranscriptsDir, `${sessionId}.jsonl`)).size;
      } catch {
        return;
      }
      if (size === (entry.movedOffset ?? entry.offset)) return;
      entry.dirty = true;
      marked.push(sessionId);
    }, () => disposed);
    if (marked.length) persist();
    return marked;
  }

  async function deleteAndRestart(sessionId: string, base: string, machineKey: string, headers: Record<string, string>, entry: Entry): Promise<void> {
    try {
      const response = await fetcher(cloudSavedChatUrl(base, machineKey, sessionId), { method: "DELETE", headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (response.ok) {
        entry.offset = 0;
        entry.seq = 0;
        // The new copy has none of the old one's proof.
        entry.generation = (entry.generation ?? 0) + 1;
      }
    } catch (error) {
      log?.warn("cloud.chat_upload_restart_failed", { sessionId, error: error instanceof Error ? error.name : "unknown" });
    }
    entry.dirty = true;
    persist();
  }

  function schedule(sessionId: string, mode: "turn" | "flush" = "turn"): Promise<void> {
    // A chat being restored waits for `adoptRestored`; its dirty mark stays.
    if (restoringChats.has(sessionId)) return Promise.resolve();
    const existing = running.get(sessionId);
    if (existing) {
      rerun.add(sessionId);
      return existing;
    }
    const run = (async () => {
      try {
        await uploadChat(sessionId, mode);
      } catch (error) {
        log?.warn("cloud.chat_upload_error", { sessionId, error: error instanceof Error ? error.name : "unknown" });
      } finally {
        running.delete(sessionId);
        if (rerun.delete(sessionId) && !disposed) void schedule(sessionId, mode);
      }
    })();
    running.set(sessionId, run);
    return run;
  }

  /** A session's group and Lead role, as `noteRowSent` records them. */
  const filingKeys = ({ workGroup, lead }: SavedFiling): { group: string; lead: string } => ({
    group: groupKey({ workGroup: redactedWorkGroup(workGroup, deps.redactSecrets) }),
    lead: leadKey({ lead: redactedSessionLead(lead, deps.redactSecrets) }),
  });

  const uploader: CloudChatUploader = {
    noteTurnStarted(sessionId) {
      if (disposed || !sessionId) return;
      currentMachineKey();
      const known = state.chats[sessionId];
      if (known && known.movedOffset === undefined) return;
      state.chats[sessionId] = known ? { ...known, dirty: true } : { offset: 0, seq: 0, dirty: true, laneId: null };
      persist();
    },
    noteTurnEnded(sessionId, turnStatus) {
      if (turnStatus !== undefined && turnStatus !== "interrupted") stoppedForRest.delete(sessionId);
      if (disposed || !sessionId) return;
      const entry = state.chats[sessionId] ?? { offset: 0, seq: 0, dirty: true, laneId: null };
      entry.dirty = true;
      state.chats[sessionId] = entry;
      persist();
      void schedule(sessionId);
    },
    noteRowChanged(sessionId) {
      // Only a chat with a saved copy: a first upload carries its row anyway.
      const entry = state.chats[sessionId];
      if (disposed || !sessionId || !entry || !hasCopy(entry)) return;
      entry.rowStale = true;
      entry.dirty = true;
      persist();
      void schedule(sessionId);
    },
    noteFiling(sessionId, session) {
      const entry = state.chats[sessionId];
      if (disposed || !entry || !hasCopy(entry)) return;
      const filing = filingKeys(session);
      const sameFiling = () => filing.group === (entry.group ?? "") && filing.lead === (entry.lead ?? "");
      // While an upload runs, `entry` is not what the copy gets: the row goes again.
      if (!running.has(sessionId) && sameFiling()) return;
      uploader.noteRowChanged(sessionId);
    },
    sessionEditedAt: (sessionId) => (disposed ? undefined : state.editedSessions?.[sessionId]),
    noteChatDeleted(sessionId) {
      if (!sessionId) return;
      delete state.chats[sessionId];
      rerun.delete(sessionId);
      state.deletes.push({ chatId: sessionId });
      // Its subagents' saved copies go with it.
      for (const subId of state.subagentCopies?.[sessionId] ?? []) state.deletes.push({ chatId: subId });
      if (state.subagentCopies) delete state.subagentCopies[sessionId];
      persist();
      void runDeletes();
      const upload = running.get(sessionId);
      deleteAgainAfterUploads({ chatId: sessionId }, upload ? [upload] : []);
    },
    noteLaneDeleted(laneId) {
      if (!laneId) return;
      for (const [id, entry] of Object.entries(state.chats)) {
        if (entry.laneId !== laneId) continue;
        delete state.chats[id];
        rerun.delete(id);
      }
      state.deletes.push({ laneId });
      persist();
      void runDeletes();
      // Every upload: a chat's first one doesn't know its lane yet.
      deleteAgainAfterUploads({ laneId }, [...running.values()]);
    },
    applySavedChanges() {
      if (disposed) return Promise.resolve(0);
      // Word of a change while a pass runs: that pass may have read the list before it, so it reads again.
      if (changesRunning) changesAskedAgain = true;
      changesRunning ??= (async () => {
        let done = 0;
        do {
          changesAskedAgain = false;
          // One after the other: the settles come from the saved rows, and a read of those from before an unsettle must not land after it.
          done += await applySavedSettles().catch((error: unknown) => {
            log?.warn("cloud.chat_settles_apply_failed", { error: error instanceof Error ? error.name : "unknown" });
            return 0;
          });
          done += await applySavedEdits();
        } while (changesAskedAgain && !disposed);
        return done;
      })().finally(() => {
        changesRunning = null;
        endFirstPass();
        retryFailedDeletes();
      });
      return changesRunning;
    },
    savedChangesHold: (sessionId) => changesRunning ?? firstPass ?? (sessionId && failedDeletes.has(sessionId) ? Promise.resolve() : null),
    async uploadPending(timeoutMs = 45_000) {
      const started = Date.now();
      const deadline = started + timeoutMs;
      let pending: string[] = [];
      let uploaded = 0;
      const flush = async (ids: string[]) => {
        await runWithConcurrency(ids, 4, async (sessionId) => {
          await schedule(sessionId, "flush");
          await (running.get(sessionId) ?? Promise.resolve());
          if (!state.chats[sessionId]?.dirty) uploaded += 1;
        });
      };
      const drain = (async () => {
        await runDeletes().catch(() => {});
        // Dirty chats plus any upload already running, so a turn that just ended is waited for.
        pending = [...new Set([...Object.entries(state.chats).filter(([, entry]) => entry.dirty).map(([id]) => id), ...running.keys()])];
        await flush(pending);
        // Then lines written after a turn's end, and rows whose settings changed with no new text.
        const [grown, settingsMarked] = await Promise.all([
          markGrownTranscripts(),
          markChangedSettings().catch((error: unknown) => {
            log?.warn("cloud.chat_settings_check_failed", { error: error instanceof Error ? error.name : "unknown" });
            return [] as string[];
          }),
        ]);
        const changed = [...new Set([...grown, ...settingsMarked])];
        pending = [...new Set([...pending, ...changed])];
        await flush(changed);
      })();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timedOut = await Promise.race([
        drain.then(() => false, () => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), Math.max(0, deadline - Date.now()));
        }),
      ]);
      if (timer) clearTimeout(timer);
      // A time-out before the list was made still counts what waits.
      const remaining = (pending.length ? pending : Object.keys(state.chats)).filter((id) => state.chats[id]?.dirty).length;
      return { uploaded, remaining, timedOut };
    },
    async adoptRestored(sessionId, seq, laneId, copy) {
      if (disposed || !sessionId || !Number.isSafeInteger(seq) || seq < 0) return false;
      await deps.flushTranscript(sessionId).catch(() => {});
      const reader = openTranscript(deps.chatTranscriptsDir, sessionId, log);
      if (!reader) return false;
      currentMachineKey();
      // A copy it did not save here: proof marks of an earlier copy don't hold for it.
      const history = deps.historyGeneration?.(sessionId) ?? null;
      state.chats[sessionId] = { offset: reader.size, ...(history !== null ? { history } : {}), seq, dirty: false, laneId, ...filingKeys(copy ?? {}), generation: (state.chats[sessionId]?.generation ?? 0) + 1 };
      persist();
      // What a client did to it while it moved here came with it.
      void uploader.applySavedChanges();
      return true;
    },
    async uploadSubagentCopy(parentSessionId, copy) {
      if (disposed || !parentSessionId) return null;
      if (!openTranscript(deps.chatTranscriptsDir, parentSessionId, log)) return null;
      const base = deps.directoryBaseUrl();
      const machineKey = currentMachineKey();
      const headers = await authHeaders();
      if (!base || !machineKey || !headers || !instanceId) return false;
      const parentRow = await deps.readChatRow(parentSessionId).catch(() => null);
      if (!parentRow) return false;
      const row: CloudSavedChatRowInput = {
        ...withSavedLaneColor(parentRow, state.chats[parentSessionId]),
        title: copy.title ?? parentRow.title,
        status: "idle",
        lastActivityAt: copy.lastActivityAt ?? parentRow.lastActivityAt,
        parentChatId: parentSessionId,
        spawnKind: CLOUD_NATIVE_SUBAGENT_SPAWN_KIND,
        // The parent's role and note, not the subagent's.
        lead: null,
        statusNote: null,
        restLine: null,
      };
      try {
        const response = await fetcher(cloudSavedChatPartUrl(base, machineKey, copy.chatId, 1), {
          method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ instanceId, text: deps.redactSecrets(copy.text), row }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
          log?.warn("cloud.subagent_copy_failed", { status: response.status });
          return false;
        }
      } catch (error) {
        log?.warn("cloud.subagent_copy_failed", { error: error instanceof Error ? error.name : "unknown" });
        return false;
      }
      const known = new Set(state.subagentCopies?.[parentSessionId] ?? []);
      if (!known.has(copy.chatId)) {
        state.subagentCopies = { ...(state.subagentCopies ?? {}), [parentSessionId]: [...known, copy.chatId] };
        persist();
      }
      return true;
    },
    savedChats() {
      if (disposed) return [];
      currentMachineKey();
      return Object.entries(state.chats).filter(([, entry]) => entry.seq > 0).map(([id, entry]) => ({ id, generation: entry.generation ?? 0 }));
    },
    deletePending(sessionId) {
      return !disposed && state.deletes.some((item) => item.chatId === sessionId);
    },
    dispose() {
      disposed = true;
      if (failedDeleteTimer) clearTimeout(failedDeleteTimer);
      uploaders.delete(uploader);
    },
  };
  uploaders.add(uploader);
  return uploader;
}
