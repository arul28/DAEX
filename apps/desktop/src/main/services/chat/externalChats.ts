/**
 * Chats that live OUTSIDE the chat service asking about them: in another
 * project or the personal scope on this machine, or on another machine
 * (`remote:<device>:<chat>`, see `foreignCallerSessionId`).
 *
 * A chat service only knows its own project's sessions. Two things need more:
 *
 * - **Permission ceilings.** A child never runs above the chat that spawned it.
 *   When that chat is elsewhere, its level is recorded here by the brain at the
 *   moment it asks for the child, so the child is clamped to the real level
 *   instead of the "unknown parent" floor (`ask`), which would stall every
 *   autonomous child on approvals.
 * - **Wakes.** When a child's parent is elsewhere, the chat service hands the
 *   completion to the brain's router instead of noting "parent gone". The
 *   router owns the durable outbox and delivery (`crossScopeChats` in the CLI
 *   brain).
 *
 * Both are process-wide: one brain, many project chat services. A host with no
 * router installed (a desktop-local runtime, tests) keeps the old behavior.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LeadChildReportMode, SessionLeadConfig } from "../../../shared/lead";
import { readPermissionLevel, type PermissionLevel } from "../../../shared/permissionLadder";
import type {
  RemoteTerminalWatchWakePayload,
  TerminalListWatchesArgs,
  TerminalUnwatchArgs,
  TerminalWatchSummary,
} from "../../../shared/terminalWatch";
import { parseForeignCallerSessionId } from "../../../shared/runtimeClientNames";
import type { AgentChatHostContinuationReason, AgentChatRespondToInputArgs, AgentChatSpawnCompletion, PendingInputKind, PendingInputRequest } from "../../../shared/types/chat";
import { setAsideCorruptFile, writeFileAtomic } from "../state/durableFile";
import { withSyncFileLock } from "../state/syncFileLock";
import { cutTextAtCodePoint } from "../../../shared/codePointText";

/**
 * Where a chat on THIS machine lives, so a wake can find it without a scan:
 * a project, the personal chats, or the DAEX Scouts scope (the scouts this
 * machine hosts outside any project, one chat each).
 */
export type ExternalChatScope = { kind: "project"; projectId: string } | { kind: "personal" } | { kind: "bots" };

export function sameExternalChatScope(
  left: ExternalChatScope | null | undefined,
  right: ExternalChatScope | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  if (left.kind !== "project" || right.kind !== "project") return left.kind === right.kind;
  return left.projectId === right.projectId;
}

export function readExternalChatScope(value: unknown): ExternalChatScope | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "personal") return { kind: "personal" };
  if (record.kind === "bots") return { kind: "bots" };
  if (record.kind === "project" && typeof record.projectId === "string" && record.projectId.trim()) {
    return { kind: "project", projectId: record.projectId.trim() };
  }
  return null;
}

export type ExternalChatContext = {
  inheritedUnattended?: true;
  /** Where it lives on this machine; null for a chat on another machine. */
  scope?: ExternalChatScope | null;
  /** The account machine the chat runs on; null for a chat on this machine. */
  machineKey: string | null;
  /** Display name of that machine, for the parent's completion row. */
  machineName: string | null;
  /** Its permission level when it asked for the child; null when unknown. */
  permissionLevel: PermissionLevel | null;
  /** How this chat, a DAEX Lead on another machine, wants its children's reports; unset when it said nothing. */
  childReportMode?: LeadChildReportMode;
  updatedAt: number;
};

export function readLeadChildReportMode(value: unknown): LeadChildReportMode | undefined {
  return value === "on_milestone" || value === "immediate" ? value : undefined;
}

/** What a chat asks of its children's reports: its own choice as a DAEX Lead, else each one as it comes. */
export function leadReportModeOf(row: { lead?: SessionLeadConfig | null } | null | undefined): LeadChildReportMode {
  return row?.lead?.childReportMode ?? "immediate";
}

/**
 * How many chats the registry remembers. Entries from other machines are
 * evicted first, so a busy peer can never push out the local parents this
 * machine's own children report to.
 */
const MAX_EXTERNAL_CHATS = 500;
const externalChats = new Map<string, ExternalChatContext>();
/**
 * A child started here for another machine's chat → the token its wakes carry,
 * and when it was last stored or read. A token is dropped only after a month
 * unused: every report the child makes reads it, and a queued report reads it
 * at least every few minutes until it gives up after a day, so a child that
 * may still report never loses it to a busy machine starting others.
 */
const CHILD_WAKE_TOKEN_UNUSED_MS = 30 * 24 * 60 * 60_000;
/** How stale a read's timestamp may get before the read is persisted. */
const CHILD_WAKE_TOKEN_TOUCH_MS = 60 * 60_000;
/**
 * A remembered token. `setAt` is when it was stored: two brains' copies of a
 * key merge by it, so a later read (which only refreshes `usedAt`) never
 * brings back a token another brain replaced since. Never changed by a read.
 */
type RememberedToken = { token: string; usedAt: number; setAt: number };
const childWakeTokens = new Map<string, RememberedToken>();
/**
 * Moved-parent wake tokens persisted on the SOURCE machine (`sourceParent:targetSession`
 * and `foreignTargetParentId` → token), so children finishing after their parent
 * moved can forward their completion to the parent's new machine/session.
 */
const movedParentWakeTokens = new Map<string, RememberedToken>();
/**
 * The old copy of a chat (or CLI) that moved to another machine, deleted here
 * after the move → where the chat continues, so its children and the reports
 * still on their way to it reach the moved chat (`rememberDeletedMovedCopy`).
 */
export type DeletedMovedCopy = {
  /** The moved chat as this machine names it: `remote:<machine>:<chat>`. */
  movedChatId: string;
  machineKey: string;
  machineName: string | null;
  /** The move's forwarding token, which the moved chat's machine accepts reports with. */
  wakeToken: string;
  /** The deleted copy's project root, for a report whose child is not here. */
  projectRoot: string;
  usedAt: number;
  /** When it was stored (`RememberedToken.setAt`). */
  setAt: number;
};
const deletedMovedCopies = new Map<string, DeletedMovedCopy>();
let storePath: string | null = null;
let loaded = false;
/**
 * Brains that share one home share this file. A lookup that misses reads it
 * again, since another brain may have saved the entry since, but at most this
 * often, so a lookup that keeps missing (a chat that is simply not external)
 * never reads the disk in a loop. A deleted copy's lookup is the exception
 * (`movedChatOfDeletedCopy`): its miss drops a report as `parent_gone`.
 */
const MISS_REREAD_MS = 5_000;
let missRereadAt = 0;
/** The file as this process last read or wrote it, so a miss never parses an unchanged one again. */
let storeStamp = "";

/** Where a save that failed is said (the brain's log); nothing in tests or the desktop. */
type StoreLogger = { warn(event: string, meta?: Record<string, unknown>): void };
let storeLogger: StoreLogger | null = null;
/** One line an hour while the file stays unreadable: every save fails until it is readable again. */
const UNREADABLE_WARN_EVERY_MS = 60 * 60_000;
let unreadableWarnedAt = 0;

/** Persist the registry at `filePath` (the brain's machine state dir). */
export function configureExternalChatStore(filePath: string | null, options?: { logger?: StoreLogger | null }): void {
  storePath = filePath;
  storeLogger = options?.logger ?? null;
  unreadableWarnedAt = 0;
  loaded = false;
  missRereadAt = 0;
  storeStamp = "";
  externalChats.clear();
  childWakeTokens.clear();
  movedParentWakeTokens.clear();
  deletedMovedCopies.clear();
}

function readContext(value: unknown): ExternalChatContext | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const childReportMode = readLeadChildReportMode(record.childReportMode);
  return {
    scope: readExternalChatScope(record.scope),
    machineKey: typeof record.machineKey === "string" ? record.machineKey : null,
    machineName: typeof record.machineName === "string" ? record.machineName : null,
    permissionLevel: readPermissionLevel(record.permissionLevel),
    ...(record.inheritedUnattended === true ? { inheritedUnattended: true } : {}),
    ...(childReportMode ? { childReportMode } : {}),
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
  };
}


type StoredExternalChats = {
  chats: Map<string, ExternalChatContext>;
  childWakeTokens: Map<string, RememberedToken>;
  movedParentWakeTokens: Map<string, RememberedToken>;
  deletedMovedCopies: Map<string, DeletedMovedCopy>;
};

/** Changes with every write: the atomic rename gives the file a new identity each time. */
function stampOf(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "";
  }
}

/**
 * The file's entries; none when it does not exist. `unreadable` when it exists
 * but could not be read: a save then leaves it as it is rather than replace
 * another brain's entries with this one's alone. `corrupt` when it reads but
 * does not parse: damaged for good, so a save sets it aside and writes anew.
 */
function readStore(filePath: string): StoredExternalChats | "unreadable" | "corrupt" {
  const store: StoredExternalChats = {
    chats: new Map(),
    childWakeTokens: new Map(),
    movedParentWakeTokens: new Map(),
    deletedMovedCopies: new Map(),
  };
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? store : "unreadable";
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "corrupt";
    const stored = raw as { chats?: unknown; childWakeTokens?: unknown; movedParentWakeTokens?: unknown; deletedMovedCopies?: unknown };
    for (const [id, value] of Object.entries(stored.chats && typeof stored.chats === "object" ? stored.chats : {})) {
      const context = readContext(value);
      if (context) store.chats.set(id, context);
    }
    for (const [childId, token] of Object.entries(
      stored.childWakeTokens && typeof stored.childWakeTokens === "object" ? stored.childWakeTokens : {},
    )) {
      // Older stores kept the bare token: it counts as used now, and as stored
      // before any token with a time (`storedSetAt`).
      const record = typeof token === "string" ? { token, usedAt: Date.now(), setAt: 0 } : token as { token?: unknown; usedAt?: unknown; setAt?: unknown };
      if (typeof record?.token === "string" && record.token) {
        store.childWakeTokens.set(childId, readRememberedToken(record.token, record));
      }
    }
    for (const [key, token] of Object.entries(
      stored.movedParentWakeTokens && typeof stored.movedParentWakeTokens === "object" ? stored.movedParentWakeTokens : {},
    )) {
      const record = token as { token?: unknown; usedAt?: unknown; setAt?: unknown } | null;
      if (typeof record?.token === "string" && record.token) {
        store.movedParentWakeTokens.set(key, readRememberedToken(record.token, record));
      }
    }
    for (const [sessionId, value] of Object.entries(
      stored.deletedMovedCopies && typeof stored.deletedMovedCopies === "object" ? stored.deletedMovedCopies : {},
    )) {
      const record = value as Partial<DeletedMovedCopy> | null;
      if (
        typeof record?.movedChatId === "string" && parseForeignCallerSessionId(record.movedChatId)
        && typeof record.machineKey === "string" && record.machineKey
        && typeof record.wakeToken === "string" && record.wakeToken
      ) {
        store.deletedMovedCopies.set(sessionId, {
          movedChatId: record.movedChatId,
          machineKey: record.machineKey,
          machineName: typeof record.machineName === "string" ? record.machineName : null,
          wakeToken: record.wakeToken,
          projectRoot: typeof record.projectRoot === "string" ? record.projectRoot : "",
          usedAt: typeof record.usedAt === "number" ? record.usedAt : Date.now(),
          setAt: storedSetAt(record),
        });
      }
    }
  } catch {
    // Unparsable: nothing is taken from it. Going without it costs a ceiling
    // (the child falls back to `ask`) or a wake route, never a wrong grant.
    return "corrupt";
  }
  return store;
}

/**
 * When a stored entry was set: its own `setAt`, else (an older store's) its
 * last use as written, fixed here so a later read refreshing `usedAt` never
 * makes it newer; else 0, stored before any entry with a time.
 */
function storedSetAt(record: { usedAt?: unknown; setAt?: unknown }): number {
  return typeof record.setAt === "number" ? record.setAt : typeof record.usedAt === "number" ? record.usedAt : 0;
}

/** Each key's newer entry of the two (this process's on a tie). */
function mergeNewer<T>(mine: Map<string, T>, theirs: Map<string, T>, timeOf: (entry: T) => number): boolean {
  let changed = false;
  for (const [key, entry] of theirs) {
    const kept = mine.get(key);
    if (!kept || timeOf(entry) > timeOf(kept)) {
      mine.set(key, entry);
      changed = true;
    }
  }
  return changed;
}

function readRememberedToken(token: string, record: { usedAt?: unknown; setAt?: unknown }): RememberedToken {
  const usedAt = typeof record.usedAt === "number" ? record.usedAt : Date.now();
  return { token, usedAt, setAt: storedSetAt(record) };
}

/**
 * Each key's entry from the two brains' copies: the same value keeps the later
 * use; different values go to the one stored last. This process's on a tie.
 */
function mergeRecorded<T extends { usedAt: number; setAt: number }>(
  mine: Map<string, T>,
  theirs: Map<string, T>,
  sameValue: (left: T, right: T) => boolean,
): void {
  for (const [key, entry] of theirs) {
    const kept = mine.get(key);
    if (!kept) {
      mine.set(key, entry);
    } else if (sameValue(kept, entry)) {
      if (entry.usedAt > kept.usedAt) kept.usedAt = entry.usedAt;
    } else if (entry.setAt > kept.setAt) {
      mine.set(key, entry);
    }
  }
}

/** Another brain's entries merged into this process's, newer entry per key. */
function mergeStore(stored: StoredExternalChats): void {
  if (mergeNewer(externalChats, stored.chats, (context) => context.updatedAt)) {
    // Oldest first again, as `evictOldest` reads it: a merged entry lands at
    // the end, or keeps an older one's place.
    const ordered = [...externalChats].sort((left, right) => left[1].updatedAt - right[1].updatedAt);
    externalChats.clear();
    for (const [id, context] of ordered) externalChats.set(id, context);
  }
  const sameToken = (left: RememberedToken, right: RememberedToken): boolean => left.token === right.token;
  mergeRecorded(childWakeTokens, stored.childWakeTokens, sameToken);
  mergeRecorded(movedParentWakeTokens, stored.movedParentWakeTokens, sameToken);
  mergeRecorded(deletedMovedCopies, stored.deletedMovedCopies, (left, right) =>
    left.wakeToken === right.wakeToken && left.movedChatId === right.movedChatId);
}

/** The count and age limits, applied again once another brain's entries are merged in. */
function evictAfterMerge(): void {
  evictOldest();
  const at = Date.now();
  for (const entries of [childWakeTokens, movedParentWakeTokens, deletedMovedCopies] as Array<Map<string, { usedAt: number }>>) {
    for (const [key, entry] of entries) {
      if (at - entry.usedAt > CHILD_WAKE_TOKEN_UNUSED_MS) entries.delete(key);
    }
  }
}

function load(): void {
  if (loaded) return;
  loaded = true;
  if (!storePath) return;
  const stamp = stampOf(storePath);
  const stored = readStore(storePath);
  // Unreadable or damaged: a later miss reads it again, and a save sets a damaged one aside.
  if (typeof stored === "string") return;
  storeStamp = stamp;
  mergeStore(stored);
}

/**
 * `map`'s entry for `key`. On a miss the file is read again, only when it
 * changed: another brain on this home may have saved the entry (a deleted
 * copy's route, a token) since this one read. At most every `MISS_REREAD_MS`,
 * unless `everyMiss` (a cheap stat tells whether it changed).
 */
function lookup<T>(map: Map<string, T>, key: string, options?: { everyMiss?: boolean }): T | undefined {
  load();
  const found = map.get(key);
  if (found !== undefined || !storePath) return found;
  if (!options?.everyMiss) {
    const at = Date.now();
    if (at - missRereadAt < MISS_REREAD_MS) return undefined;
    missRereadAt = at;
  }
  const stamp = stampOf(storePath);
  if (stamp === storeStamp) return undefined;
  const stored = readStore(storePath);
  // Unreadable or damaged: the stamp is kept, so a later miss reads it again.
  if (typeof stored === "string") return undefined;
  storeStamp = stamp;
  mergeStore(stored);
  evictAfterMerge();
  return map.get(key);
}

/**
 * False when the write failed. The in-memory copy still serves this process,
 * and every later save writes all of it again; until one lands, a restart
 * loses what changed.
 *
 * Brains that share one home share this file: under its lock, the file is
 * read again and merged in (newer entry per key) before the write, so one
 * brain's save never erases a route or token another saved since it read.
 * Not saved (false) when the lock could not be taken, or the file is there
 * but could not be read: either way, writing would replace another brain's
 * entries with this one's alone.
 */
function save(): boolean {
  // The count and age limits apply on every save, kept in memory or on disk.
  if (!storePath) {
    evictAfterMerge();
    return true;
  }
  const filePath = storePath;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    return withSyncFileLock(`${filePath}.lock`, () => {
      let stored = readStore(filePath);
      if (stored === "unreadable") {
        const at = Date.now();
        if (at - unreadableWarnedAt >= UNREADABLE_WARN_EVERY_MS) {
          unreadableWarnedAt = at;
          storeLogger?.warn("external_chats.store_unreadable", { file: path.basename(filePath) });
        }
        return false;
      }
      if (stored === "corrupt") {
        // Damaged for good: kept beside it, and this brain's entries written
        // fresh, or every brain's save would fail from now on.
        const aside = setAsideCorruptFile(filePath);
        storeLogger?.warn("external_chats.store_corrupt", { file: path.basename(filePath), setAside: aside !== null });
        if (!aside) return false;
        stored = readStore(filePath);
        if (typeof stored === "string") return false;
      }
      mergeStore(stored);
      evictAfterMerge();
      writeFileAtomic(filePath, JSON.stringify({
        chats: Object.fromEntries(externalChats),
        childWakeTokens: Object.fromEntries(childWakeTokens),
        ...(movedParentWakeTokens.size ? { movedParentWakeTokens: Object.fromEntries(movedParentWakeTokens) } : {}),
        ...(deletedMovedCopies.size ? { deletedMovedCopies: Object.fromEntries(deletedMovedCopies) } : {}),
      }), { mode: 0o600 });
      // Still under the lock: no other brain's version of the file gets this stamp.
      storeStamp = stampOf(filePath);
      return true;
    }, { strict: true });
  } catch {
    // Not written, or the lock not taken (`SyncFileLockError`).
    return false;
  }
}

function evictOldest(): void {
  while (externalChats.size > MAX_EXTERNAL_CHATS) {
    const foreign = [...externalChats.keys()].find((id) => parseForeignCallerSessionId(id) !== null);
    externalChats.delete(foreign ?? (externalChats.keys().next().value as string));
  }
}

export function rememberExternalChat(
  sessionId: string,
  context: Omit<ExternalChatContext, "updatedAt">,
): void {
  const id = sessionId.trim();
  if (!id) return;
  load();
  const previous = externalChats.get(id);
  // Most callers only know where the chat is: what it said about reports stays.
  const childReportMode = context.childReportMode ?? previous?.childReportMode;
  const inheritedUnattended = context.inheritedUnattended || previous?.inheritedUnattended;
  if (
    previous
    && previous.inheritedUnattended === inheritedUnattended
    && previous.childReportMode === childReportMode
    && sameExternalChatScope(previous.scope, context.scope)
    && previous.machineKey === context.machineKey
    && previous.machineName === context.machineName
    && previous.permissionLevel === context.permissionLevel
  ) {
    return;
  }
  externalChats.delete(id);
  externalChats.set(id, {
    ...context, ...(childReportMode ? { childReportMode } : {}),
    ...(inheritedUnattended ? { inheritedUnattended } : {}), updatedAt: Date.now(),
  });
  evictOldest();
  save();
}

export function externalChatContext(sessionId: string): ExternalChatContext | null {
  return lookup(externalChats, sessionId.trim()) ?? null;
}

/**
 * The latest turn each chat on another machine was in when it called here
 * (`RemoteCallerClaim.turnId`), so a late end-of-turn release from it can tell
 * that its next turn already started. In memory only: after a restart there
 * is nothing of that chat's here to release by mistake.
 */
const externalChatTurns = new Map<string, string>();

export function noteExternalChatTurn(sessionId: string, turnId: string | null | undefined): void {
  const id = sessionId.trim();
  const turn = turnId?.trim();
  if (!id || !turn) return;
  // A turn id is when the turn started: a late call from an earlier turn
  // keeps the newer turn it would overwrite (recency still refreshes).
  const previous = externalChatTurns.get(id);
  const turnMs = Date.parse(turn);
  const previousMs = previous ? Date.parse(previous) : Number.NaN;
  const keep = previous && Number.isFinite(turnMs) && Number.isFinite(previousMs) && turnMs < previousMs ? previous : turn;
  externalChatTurns.delete(id);
  externalChatTurns.set(id, keep);
  while (externalChatTurns.size > MAX_EXTERNAL_CHATS) {
    externalChatTurns.delete(externalChatTurns.keys().next().value as string);
  }
}

/** The turn this chat on another machine was in on its latest call here; null when it never said. */
export function externalChatLatestTurn(sessionId: string): string | null {
  return externalChatTurns.get(sessionId.trim()) ?? null;
}

/**
 * The token another machine handed over when it started this child here. The
 * child's wakes carry it back, so only the machine that started the child can
 * have its report accepted, whoever else learns the ids.
 */
export function rememberChildWakeToken(childSessionId: string, token: string): void {
  const id = childSessionId.trim();
  if (!id || !token) return;
  load();
  const at = Date.now();
  childWakeTokens.set(id, { token, usedAt: at, setAt: at });
  save();
}

export function childWakeToken(childSessionId: string): string | null {
  const entry = lookup(childWakeTokens, childSessionId.trim());
  if (!entry) return null;
  const at = Date.now();
  if (at - entry.usedAt > CHILD_WAKE_TOKEN_TOUCH_MS) {
    entry.usedAt = at;
    save();
  }
  return entry.token;
}

const movedParentTokenKey = (sourceParentSessionId: string, targetSessionId: string): string =>
  `move:${sourceParentSessionId.trim()}:${targetSessionId.trim()}`;

/**
 * Records the wake token the destination confirmed for a moved parent, keyed
 * by `(sourceParentSessionId, targetSessionId)`. Used when in-flight children
 * finish after the parent moved to forward their reports to the new session.
 * False when it was not stored or not saved: a restart before the next save
 * that lands would leave the old copy unable to pass reports on.
 */
export function rememberMovedParentWakeToken(
  sourceParentSessionId: string,
  targetSessionId: string,
  token: string,
): boolean {
  const source = sourceParentSessionId.trim();
  const target = targetSessionId.trim();
  if (!source || !target || !token) return false;
  load();
  const at = Date.now();
  movedParentWakeTokens.set(movedParentTokenKey(source, target), { token, usedAt: at, setAt: at });
  return save();
}

export function movedParentWakeToken(sourceParentSessionId: string, targetSessionId: string): string | null {
  const entry = lookup(movedParentWakeTokens, movedParentTokenKey(sourceParentSessionId, targetSessionId));
  if (!entry) return null;
  const at = Date.now();
  if (at - entry.usedAt > CHILD_WAKE_TOKEN_TOUCH_MS) {
    entry.usedAt = at;
    save();
  }
  return entry.token;
}

/**
 * Binds a forwarded remote target (`remote:<targetMachine>:<targetSession>`)
 * to the wake token that authorizes reports forwarded from this machine.
 */
/** False when it was not stored or not saved; a queued forward keeps its own copy of the token either way. */
export function rememberForwardedParentWakeToken(foreignTargetParentId: string, token: string): boolean {
  const id = foreignTargetParentId.trim();
  if (!id || !token) return false;
  load();
  const at = Date.now();
  movedParentWakeTokens.set(`target:${id}`, { token, usedAt: at, setAt: at });
  return save();
}

export function forwardedParentWakeToken(foreignTargetParentId: string): string | null {
  const entry = lookup(movedParentWakeTokens, `target:${foreignTargetParentId.trim()}`);
  if (!entry) return null;
  const at = Date.now();
  if (at - entry.usedAt > CHILD_WAKE_TOKEN_TOUCH_MS) {
    entry.usedAt = at;
    save();
  }
  return entry.token;
}

/**
 * The old copy of a moved chat is being deleted here: keep where the chat
 * continues, so its children here and reports still on their way to it go on
 * to the moved chat instead of finding it gone. Dropped after a month unused.
 * False when nothing was kept, or it is not on disk (this process still
 * forwards; a restart before the next save that lands forgets it).
 */
export function rememberDeletedMovedCopy(sessionId: string, copy: Omit<DeletedMovedCopy, "usedAt" | "setAt">): boolean {
  const id = sessionId.trim();
  if (!id || !parseForeignCallerSessionId(copy.movedChatId) || !copy.machineKey || !copy.wakeToken) return false;
  load();
  const at = Date.now();
  deletedMovedCopies.set(id, { ...copy, usedAt: at, setAt: at });
  return save();
}

/**
 * Where a report for a moved chat's deleted old copy goes now: the moved chat
 * (`remote:<machine>:<chat>`), made routable with the move's forwarding token.
 * Null when `sessionId` is no such copy.
 */
export function movedChatOfDeletedCopy(sessionId: string): { movedChatId: string; machineName: string | null; projectRoot: string } | null {
  // Every miss looks at the file: a null here drops the report as
  // `parent_gone`, while another brain may have just saved the route.
  const entry = lookup(deletedMovedCopies, sessionId.trim(), { everyMiss: true });
  if (!entry) return null;
  const at = Date.now();
  if (at - entry.usedAt > CHILD_WAKE_TOKEN_TOUCH_MS) {
    entry.usedAt = at;
    save();
  }
  rememberExternalChat(entry.movedChatId, {
    scope: null,
    machineKey: entry.machineKey,
    machineName: entry.machineName,
    permissionLevel: null,
  });
  if (forwardedParentWakeToken(entry.movedChatId) !== entry.wakeToken) {
    rememberForwardedParentWakeToken(entry.movedChatId, entry.wakeToken);
  }
  return { movedChatId: entry.movedChatId, machineName: entry.machineName, projectRoot: entry.projectRoot };
}

export type MovedParentGrant = {
  parentChatSessionId: string;
  parentProjectRoot: string;
  sourceMachineKey: string;
  sourceMachineName: string;
  wakeToken: string;
};

/** What delivering one child completion to its parent came to. */
export type ExternalWakeDeliveryResult =
  | "delivered"
  /** The parent chat no longer exists. */
  | "parent_gone"
  /** The parent's machine will never take it: it did not start this child. */
  | "refused"
  /**
   * Not yet: the child's start has not been recorded on both ends, the parent
   * is moving, or a DAEX Lead holds the report until its turn ends. Retry.
   */
  | "pending"
  /** Not now (offline, busy, transport); try again later. */
  | "failed";

/** Why a report never reached its parent: the parent is gone, its machine refused it, or it waited past its give-up time. */
export type ExternalWakeUndeliveredReason = "parent_gone" | "gave_up" | "refused";

/** One finished child turn whose parent lives outside the reporting service. */
export type ExternalParentWake = {
  parentSessionId: string;
  childSessionId: string;
  childTitle: string;
  childProvider: string;
  spawnKind: "subagent" | "peer";
  resultStatus: AgentChatSpawnCompletion["status"];
  summary: string;
  spawnCompletion: AgentChatSpawnCompletion;
  wakeText: string;
  /** The child's project root, so a failure notice can find it again. */
  childProjectRoot: string;
  /**
   * Set when this is not a finished turn but a notice: the child waits on a
   * card only the user can answer. The parent gets `wakeText` as a message and
   * no completion. A brain older than this field reads it as a finished turn,
   * which is why `summary` and `wakeText` say plainly that the child waits.
   */
  notice?: "awaiting_user";
  /**
   * With `notice`: not a child's at all, but a message DAEX wrote for a chat
   * that moved to another machine (a chat wait's wake, an automation step's
   * message), passed on by the copy it left (`hostForwardChildSessionId`).
   * Delivered with this reason's label. An older build ignores it and labels
   * the message as a subagent waiting on the person.
   */
  hostReason?: HostForwardReason;
  /**
   * When the sender gives this report up (ms): a delivery still waiting here
   * (a CLI's turn boundary) stops then instead of arriving after the sender
   * already noted it as never arrived. An older build ignores it.
   */
  giveUpAt?: number;
  /** Stopped as part of the parent's own Stop: close the card, do not wake it. */
  routeQuietly?: boolean;
  /**
   * A stop a restart caused, found at the child's startup. Only the parent's
   * own side knows if it is a DAEX Lead that takes it now: a live Lead is
   * woken, a stopped one later, any other parent only gets its card closed.
   * Sent with `routeQuietly`, so an older build closes the card and wakes nobody.
   */
  startupReport?: true;
  /** The PR the child's report names, for the CTO's one line. */
  ctoPrNumber?: number;
};

/** A wake without its routing: what travels to the scope or machine that holds the parent. */
export type ExternalParentWakePayload = Omit<ExternalParentWake, "childProjectRoot" | "parentSessionId">;

/** The reasons a message passed on to a moved chat may carry (`ExternalParentWake.hostReason`). */
export type HostForwardReason = Extract<AgentChatHostContinuationReason, "chat_wait" | "automation_message">;

const HOST_FORWARD_REASONS: ReadonlySet<string> = new Set<string>(["chat_wait", "automation_message"] satisfies HostForwardReason[]);
const HOST_FORWARD_PREFIX = "host.";
const HOST_FORWARD_SEGMENT = /^[A-Za-z0-9._:-]{1,150}$/;

/**
 * The child id a message passed on to a moved chat travels under:
 * `host.<reason>.<id>`, stable for one message so a repeat is deduped where
 * it lands. Never a real chat: no `daex chat read` hint is added for it.
 */
export function hostForwardChildSessionId(reason: HostForwardReason, forwardId: string): string {
  const trimmed = forwardId.trim();
  const segment = HOST_FORWARD_SEGMENT.test(trimmed)
    ? trimmed
    : `h${createHash("sha256").update(trimmed).digest("hex").slice(0, 40)}`;
  return `${HOST_FORWARD_PREFIX}${reason}.${segment}`;
}

export function isHostForwardChildSessionId(childSessionId: string): boolean {
  return childSessionId.startsWith(HOST_FORWARD_PREFIX);
}

/** The most a wake's text keeps where it lands (`readExternalParentWake`); it also keeps a cloud queue's row in size. */
export const EXTERNAL_WAKE_TEXT_MAX = 6_000;

/**
 * The turn id that marks a host message queued in this machine's outbox alone
 * (a message longer than the wire keeps, held while its chat's move is sent):
 * never passed on, and read back from the outbox whole.
 */
export const LOCAL_HOST_MESSAGE_TURN_ID = "message.local";
/** The most a local-only host message keeps when read back from the outbox file. */
export const LOCAL_HOST_MESSAGE_TEXT_MAX = 200_000;

/**
 * A message DAEX wrote, passed on to a chat that moved to another machine, in
 * the shape the wire already carries: a child's notice (`notice:
 * "awaiting_user"`, "a message, not a completion") under a child id stable
 * for this message, so the machine there delivers a repeat once. `hostReason`
 * gives it its label there; `spawnKind: "subagent"` because a peer's notice is
 * dropped where it lands. Null when the text is longer than the wire keeps: a
 * cut message is never passed on as if whole.
 */
export function hostMessageWake(input: {
  reason: HostForwardReason;
  forwardId: string;
  text: string;
  title: string;
  projectRoot: string;
}): Omit<ExternalParentWake, "parentSessionId"> | null {
  if (input.text.length > EXTERNAL_WAKE_TEXT_MAX) return null;
  const childSessionId = hostForwardChildSessionId(input.reason, input.forwardId);
  const summary = cutTextAtCodePoint(input.text, 1_000);
  return {
    childSessionId,
    childTitle: input.title,
    childProvider: "host",
    spawnKind: "subagent",
    resultStatus: "completed",
    summary,
    spawnCompletion: { childSessionId, childTitle: input.title, spawnKind: "subagent", childTurnId: "message", status: "completed", summary },
    wakeText: input.text,
    childProjectRoot: input.projectRoot,
    notice: "awaiting_user",
    hostReason: input.reason,
  };
}

/** The key one child turn's delivery to one parent is deduped under. */
export function spawnDeliveryKey(parentSessionId: string, childSessionId: string, childTurnId: string | null | undefined): string {
  return `${parentSessionId}:${childSessionId}:${childTurnId ?? ""}`;
}

const SPAWN_COMPLETION_STATUSES = new Set(["completed", "failed", "stopped"]);

/**
 * A wake from untrusted JSON: another machine's request, or the outbox file.
 * Null unless every field the delivery reads is there and well-typed.
 */
export function readExternalParentWake(
  value: unknown,
): Omit<ExternalParentWake, "parentSessionId" | "childProjectRoot"> | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const completion = record.spawnCompletion && typeof record.spawnCompletion === "object"
    ? record.spawnCompletion as Record<string, unknown>
    : null;
  const text = (key: string, max: number): string | null =>
    typeof record[key] === "string" ? cutTextAtCodePoint(record[key] as string, max) : null;
  const childSessionId = text("childSessionId", 200);
  const spawnKind = record.spawnKind === "subagent" || record.spawnKind === "peer" ? record.spawnKind : null;
  const status = typeof record.resultStatus === "string" && SPAWN_COMPLETION_STATUSES.has(record.resultStatus)
    ? record.resultStatus as AgentChatSpawnCompletion["status"]
    : null;
  if (!childSessionId || !spawnKind || !status || !completion) return null;
  if (completion.childSessionId !== childSessionId) return null;
  const childTitle = text("childTitle", 300) ?? "Subagent";
  const summary = text("summary", 4_000) ?? "";
  const failureKind = typeof completion.failureKind === "string" && completion.failureKind.trim()
    ? cutTextAtCodePoint(completion.failureKind.trim(), 64)
    : null;
  return {
    childSessionId,
    childTitle,
    childProvider: text("childProvider", 64) ?? "unknown",
    spawnKind,
    resultStatus: status,
    summary,
    wakeText: text("wakeText", EXTERNAL_WAKE_TEXT_MAX) ?? `Your subagent "${childTitle}" finished a turn — ${summary}`,
    spawnCompletion: {
      childSessionId,
      childTitle,
      spawnKind,
      status,
      ...(typeof completion.childTurnId === "string" ? { childTurnId: completion.childTurnId.slice(0, 200) } : {}),
      ...(typeof completion.summary === "string" ? { summary: cutTextAtCodePoint(completion.summary, 4_000) } : {}),
      ...(failureKind ? { failureKind } : {}),
      ...(typeof completion.humanMessageCount === "number" ? { humanMessageCount: completion.humanMessageCount } : {}),
      ...(status === "stopped" && completion.restartCut === true ? { restartCut: true as const } : {}),
      ...(record.routeQuietly === true && status === "completed" && spawnKind === "subagent"
        && completion.quietProgress === true ? {
          quietProgress: true as const,
          ...(completion.milestoneQuiet === true ? { milestoneQuiet: true as const } : {}),
        } : {}),
      ...(completion.alertParent === true ? { alertParent: true } : {}),
      ...(completion.ctoQuiet === "orphan" ? { ctoQuiet: "orphan" as const } : {}),
      // Where the child ran, when a forwarding machine names a third one.
      ...(typeof completion.childMachineName === "string" && completion.childMachineName.trim()
        ? { childMachineName: cutTextAtCodePoint(completion.childMachineName.trim(), 120) }
        : {}),
    },
    ...(record.notice === "awaiting_user" ? { notice: "awaiting_user" as const } : {}),
    // Only a reason this build knows for a passed-on message: another
    // machine's word never picks a reason a client hides or acts on.
    ...(record.notice === "awaiting_user" && typeof record.hostReason === "string" && HOST_FORWARD_REASONS.has(record.hostReason)
      ? { hostReason: record.hostReason as HostForwardReason }
      : {}),
    ...(record.routeQuietly === true ? { routeQuietly: true } : {}),
    ...(record.startupReport === true && record.routeQuietly === true && status === "stopped" && spawnKind === "subagent"
      ? { startupReport: true as const } : {}),
    ...(typeof record.giveUpAt === "number" && Number.isFinite(record.giveUpAt) ? { giveUpAt: record.giveUpAt } : {}),
    ...(typeof record.ctoPrNumber === "number" && Number.isSafeInteger(record.ctoPrNumber) && record.ctoPrNumber > 0
      ? { ctoPrNumber: record.ctoPrNumber }
      : {}),
  };
}

export type ExternalChildPendingInputEvent =
  | {
      kind: "open";
      parentSessionId: string;
      childSessionId: string;
      childProjectRoot: string;
      childItemId: string;
      /** The child's turn that asks. `request.turnId` is null: the parent's turns never end this card. */
      childTurnId?: string;
      /** The child reports to nobody: a Lead shows its card, a scout does not. */
      fromPeer?: true;
      eventKind: "command" | "tool_call" | "file_change";
      requestKind?: PendingInputKind;
      description: string;
      detail?: Record<string, unknown> | null;
      request: PendingInputRequest;
    }
  | {
      kind: "resolved";
      parentSessionId: string;
      childSessionId: string;
      childItemId: string;
      resolution: "accepted" | "declined" | "cancelled";
      answers?: Record<string, string | string[]>;
    };

export type ExternalParentRouter = {
  /**
   * Take a completion whose parent is not in the reporting chat service.
   * True when the router owns it from here; false when it cannot (no such
   * chat anywhere it can reach), and the caller notes the parent as gone.
   * A queue that could not be saved still tries it from memory, unless
   * `durable` is set: then true means it is on disk, and false hands it back
   * so the caller keeps its own copy and tries again (a forward to a moved
   * chat, acknowledged only once a restart can't lose it). `forwardedFrom`
   * names that moved chat's old copy here, told if the report never arrives.
   */
  route(wake: ExternalParentWake, options?: { durable?: boolean; forwardedFrom?: string }): boolean;
  /**
   * Take a completion whose parent is a chat in the reporting service itself,
   * so it survives a restart: queued durably, tried at once, retried from
   * disk. False when the router cannot hold it; the caller then delivers it
   * directly, as it would with no router at all.
   */
  queueLocal?(wake: ExternalParentWake): boolean;
  /**
   * Destination side of a cross-machine move: authorizes forwarded child
   * completion wakes carrying `grant.wakeToken` for `grant.parentChatSessionId`.
   * False when the grant was not stored (a field was empty, or the write failed).
   */
  recordMovedParentGrant?(grant: MovedParentGrant): boolean;
  /**
   * Mirrors a child chat's blocking pending card (or its resolution) into a
   * parent scout chat living in another local scope (e.g. project lane ->
   * `bots` scope). Best-effort; never boots an idle scope.
   */
  mirrorChildPendingInput?(event: ExternalChildPendingInputEvent): void;
  /**
   * Routes a person's answer on a mirrored child card back to the child chat's
   * owning local scope.
   */
  respondToExternalChildPendingInput?(args: {
    childProjectRoot: string;
    childSessionId: string;
    childItemId: string;
    response: AgentChatRespondToInputArgs;
    unattributed?: boolean;
  }): Promise<{ implementationSessionId: string } | void>;
  /**
   * Returns live mirrored child cards currently open for `parentSessionId` from
   * other local scopes, so a restarted parent runtime rebuilds its queue and
   * "Needs you" badge immediately.
   */
  collectExternalChildPendingInputs?(parentSessionId: string): Array<{
    parentSessionId: string;
    childSessionId: string;
    childProjectRoot: string;
    childItemId: string;
    request: PendingInputRequest;
    fromPeer?: boolean;
  }>;
  /** The parents that have such cards open: a chat above one of them may be the Lead that shows them. */
  externalChildCardParentIds?(): string[];
  /**
   * Notifies a parent scout living in another local scope that a child subagent
   * was spawned for it, so any in-flight `askBot` holds until the child finishes.
   */
  noteExternalChildSpawned?(args: { parentSessionId: string; childSessionId: string }): void;
  /**
   * Notifies a parent scout living in another local scope that a child subagent
   * was deleted before finishing, so a held `askBot` does not stay wedged.
   */
  noteExternalChildSettled?(args: { parentSessionId: string; childSessionId: string }): void;
  /**
   * These chats were deleted here with their subagents: deletes the subagents
   * they have in other projects of this machine that are open and on other
   * machines that are awake. Best effort, never waited for.
   */
  deleteSubagentsElsewhere?(parentSessionIds: readonly string[]): void;
  /**
   * These coordinator/scout parent chats were permanently deleted without
   * cascading into project feature-lane chats: discards any uncommitted
   * preflight links, prunes active mirrored cards for those parents, and
   * cancels only still-provisioning DAEX Cloud launches (no `machineKey` yet).
   */
  cancelProvisioningForDeletedParents?(parentSessionIds: readonly string[]): void;
  /**
   * These parent chats were deleted with `keepSubagents: true` (non-cascade):
   * prunes only their host-level mirrored card state without touching remote
   * child records or cancelling Cloud provisioning.
   */
  pruneMirroredCardsForDeletedParents?(parentSessionIds: readonly string[]): void;
  /** Clears a persisted deleted-parent tombstone when a chat is reopened under its own id. */
  clearDeletedParent?(parentSessionId: string): void;
  /**
   * The chat on this machine that started `foreignSessionId`, a chat on
   * another machine as it is named here (`remote:<device>:<chat>`), and a
   * lookup of the chats above that one, whichever open scope holds each. Null
   * when no chat here started it.
   */
  localLineageOfRemoteChild?(
    foreignSessionId: string,
  ): Promise<{ startedBy: string; parentSessionIdFor: (sessionId: string) => string | null } | null>;
  /** How many subagents this chat started on other machines have not reported their end yet. */
  countActiveRemoteChildren?(parentSessionId: string, exceptChildSessionId?: string): number;
  /** Deliver a structured terminal watch wake to the caller machine. */
  deliverRemoteTerminalWatchWake?(target: {
    machineKey: string;
    wakeToken: string;
    payload: RemoteTerminalWatchWakePayload;
  }): Promise<ExternalWakeDeliveryResult>;
  /** Durably queue a final terminal watch wake when the caller is offline or this brain shuts down. */
  enqueueRemoteTerminalWatchFinalWake?(target: {
    machineKey: string;
    wakeToken: string;
    payload: RemoteTerminalWatchWakePayload;
  }): void;
  /** Active caller-side remote terminal watch grants for unified `listWatches` and capacity checks. */
  listRemoteTerminalWatches?(args: TerminalListWatchesArgs): TerminalWatchSummary[];
  /** Reservation-aware count of active remote watches (including in-flight provisional arms) for capacity enforcement. */
  countActiveRemoteTerminalWatches?(chatSessionId: string): number;
  /** Retire matching caller-side remote terminal watch grants and send best-effort remote `terminal.unwatch`. */
  unwatchRemoteTerminalWatches?(args: TerminalUnwatchArgs): TerminalWatchSummary[];
  /** Retire all caller-side remote terminal watches belonging to an archived or deleted chat. */
  retireRemoteTerminalWatchesForChat?(chatSessionId: string): void;
};

/** The code of an error that says a mirrored card's own chat no longer waits for the answer. */
const REMOTE_CARD_NOT_WAITING = "REMOTE_CARD_NOT_WAITING";

export class ChildCardNotWaitingError extends Error {
  readonly code = REMOTE_CARD_NOT_WAITING;

  constructor() {
    super("That child chat's request is no longer waiting.");
    this.name = "ChildCardNotWaitingError";
  }
}

/** Read by its code, or, from an older build or over a wire that keeps only the message, by its words. */
export function isChildCardNotWaitingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error as { code?: unknown }).code === REMOTE_CARD_NOT_WAITING || /no longer waiting/i.test(error.message);
}

/**
 * A report for the old copy of a chat that moved to another machine, deleted
 * here since (`rememberDeletedMovedCopy`): it goes on to the moved chat, as
 * the copy would have passed it on, queued durably. `delivered` once it is on
 * disk; `failed` when it is not, so it is tried again rather than acknowledged
 * and lost on a restart. Null when the parent is no such copy: the caller
 * calls it gone. `childProjectRoot` is the child's own root when the caller
 * knows it (a failure notice finds the child there); else the copy's. Queued
 * as passed on by the copy (`forwardedFrom`), so it carries the move's
 * forwarding token; the copy is gone, so no failure is noted on it.
 */
export function routePastDeletedCopy(
  outboxRouter: ExternalParentRouter,
  parentSessionId: string,
  wake: ExternalParentWakePayload,
  childProjectRoot: string | null | undefined,
): { movedChatId: string; result: "delivered" | "failed" } | null {
  const moved = movedChatOfDeletedCopy(parentSessionId);
  if (!moved || moved.movedChatId === parentSessionId) return null;
  const routed = outboxRouter.route(
    { ...wake, parentSessionId: moved.movedChatId, childProjectRoot: childProjectRoot?.trim() || moved.projectRoot },
    { durable: true, forwardedFrom: parentSessionId },
  );
  return { movedChatId: moved.movedChatId, result: routed ? "delivered" : "failed" };
}

let router: ExternalParentRouter | null = null;

export function setExternalParentRouter(next: ExternalParentRouter | null): () => void {
  const previous = router;
  router = next;
  return () => {
    if (router === next) router = previous;
  };
}

export function getExternalParentRouter(): ExternalParentRouter | null {
  return router;
}
