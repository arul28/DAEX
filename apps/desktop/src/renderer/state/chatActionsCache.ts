/**
 * The last live state of the Chat Actions panel, kept on this device so a chat
 * still shows it while its computer sleeps.
 *
 * - One record per (account, chat, part), kept as text. A write replaces a
 *   whole part, so nothing is merged and two windows cannot undo each other's
 *   parts. A null text deletes the part.
 * - Each complete live read runs one transaction (`saveChatPart`). It compares
 *   with the record that is there, so an older read never replaces a newer one,
 *   whichever window made it. The window itself remembers nothing.
 * - Nothing is mirrored in memory. `useSavedChatPart` reads one part of one
 *   chat, only while the pane needs it.
 * - The size limit, in characters, is enforced in the write transaction, over every record,
 *   oldest use first. `uses` holds the sizes, so no other part is read for it.
 */

import { useEffect, useState } from "react";
import { fnv1aHashHex } from "../../shared/workGroups";
import type { AgentChatScheduledWorkItem, AgentChatSessionSummary, ComputerUseArtifactView } from "../../shared/types";
import { accountScope, accountScopeGeneration, isAccountReadCurrent, onAccountScope, type AccountReadStamp } from "./accountScopedStorage";

const SUMMARY_KEYS = [
  "orchestrationParentSessionId", "orchestrationParentReachable", "spawnKind", "parentIdentityKey", "parentBotId",
  "fallbackChain", "fallbackChainState", "sideChatSessionId", "sideChatTurnsBehind", "instanceId", "credentialId",
  "codexGoal", "claudeGoal", "chatGoal", "scheduledWork", "scheduledWorkPaused", "scheduledWorkCoverage",
] as const satisfies ReadonlyArray<keyof AgentChatSessionSummary>;

export type SavedChatSummary = {
  /** Device time at the start of the live read, stored in the uses index. */
  readAtMs?: number;
  fields: Pick<Partial<AgentChatSessionSummary>, (typeof SUMMARY_KEYS)[number]>;
  /** The goal's text was too long to keep whole: it is shown, never edited. */
  goalCut?: boolean;
};
export type SavedChatAccount = { provider: string; primary: string; detail: string; starredKey?: string | null };
type SavedParts = { summary: SavedChatSummary; proof: ComputerUseArtifactView[]; account: SavedChatAccount };
type Part = keyof SavedParts;

const DB_NAME = "daex-chat-actions";
/** Sizes are in characters of the saved text. */
const MAX_TOTAL_CHARS = 512 * 1024;
const MAX_PART_CHARS = 32 * 1024;
const MAX_GOAL_CHARS = 8_000;
const MAX_TEXT_CHARS = 512;
const MAX_ADDRESS_CHARS = 2_048;

type Use = { key: string; chars: number; usedAtMs: number; readAtMs: number };
const keyOf = (account: string, sessionId: string, part: Part) => `${account}\0${sessionId}\0${part}`;

/** A long text as it is saved. A second cut changes nothing, so a saved and a live text compare by it. */
export const cutSavedText = (text: string | null | undefined): string => (text ?? "").trim().slice(0, MAX_TEXT_CHARS);

/** The items as texts, from the first one, until `room` characters are full. Each is turned into text once, and none after the limit. */
function textsWithin<T>(items: Iterable<T>, room: number, saved: (item: T) => unknown): string[] {
  const texts: string[] = [];
  let left = room;
  for (const item of items) {
    const text = JSON.stringify(saved(item));
    left -= text.length + 1;
    if (left < 0) break;
    texts.push(text);
  }
  return texts;
}

function* fromTheEnd<T>(items: readonly T[]): Generator<T> {
  for (let index = items.length - 1; index >= 0; index -= 1) yield items[index]!;
}

/** The summary's part as text, or null when the chat has no action state. */
export function savedSummaryOf(summary: AgentChatSessionSummary): string | null {
  const fields: Record<string, unknown> = {};
  let goalCut = false;
  for (const key of SUMMARY_KEYS) {
    const value = summary[key];
    if (key === "scheduledWork" || value == null) continue;
    fields[key] = value;
  }
  for (const [key, textKey] of [["chatGoal", "objective"], ["codexGoal", "objective"], ["claudeGoal", "condition"]] as const) {
    const goal = fields[key] as Record<string, unknown> | undefined;
    const text = goal?.[textKey];
    if (typeof text !== "string" || text.length <= MAX_GOAL_CHARS) continue;
    goalCut = true;
    fields[key] = { ...goal, [textKey]: text.slice(0, MAX_GOAL_CHARS) };
  }
  const work = summary.scheduledWork ?? [];
  if (work.length === 0 && Object.keys(fields).length === 0) return null;
  // Fit active rows first. Reserve space for the longer "false" flag so
  // even a cache with zero rows can distinguish clipping from an empty list.
  const coverage = summary.scheduledWorkCoverage;
  if (coverage) fields.scheduledWorkCoverage = { ...coverage, complete: false, endedAt: {} };
  const header = () => JSON.stringify({ fields, ...(goalCut ? { goalCut } : {}) } satisfies Omit<StoredSummary, "work">);
  let rest = header();
  if (rest.length + 10 > MAX_PART_CHARS) return null;
  const texts = textsWithin(fromTheEnd(work), MAX_PART_CHARS - rest.length - 10, (item) => ({
    ...item, title: cutSavedText(item.title), prompt: cutSavedText(item.prompt),
    ...(item.prompt.trim().length > MAX_TEXT_CHARS ? { savedPromptHash: fnv1aHashHex(item.prompt.trim()) } : {}),
    ...(item.reason ? { reason: cutSavedText(item.reason) } : {}),
    ...(item.outcomeSummary ? { outcomeSummary: cutSavedText(item.outcomeSummary) } : {}),
  })).reverse();
  if (coverage) {
    let room = MAX_PART_CHARS - rest.length - 10 - texts.reduce((sum, text) => sum + text.length + 1, 0);
    const endedAt: Record<string, number> = Object.create(null);
    for (const [id, end] of Object.entries(coverage.endedAt).sort((a, b) => b[1] - a[1])) {
      const size = JSON.stringify(id).length + 2 + String(end).length;
      if (size > room) continue;
      endedAt[id] = end;
      room -= size;
    }
    fields.scheduledWorkCoverage = { ...coverage, complete: coverage.complete && texts.length === work.length, endedAt };
    rest = header();
  } else if (texts.length < work.length) {
    // Legacy hosts use a non-empty list as a complete inventory.
    texts.length = 0;
  }
  return `{"work":[${texts.join(",")}],${rest.slice(1)}`;
}

/** The proof part as text, or null for none. An address too long to keep is left out, so nothing can open or act on a cut one. */
export function savedProofOf(artifacts: readonly ComputerUseArtifactView[]): string | null {
  if (artifacts.length === 0) return null;
  const texts = textsWithin(artifacts, MAX_PART_CHARS - 2, (artifact) => {
    const metadata: Record<string, unknown> = {};
    for (const key of ["turnId", "kind", "provenance", "sourcePath", "sourceUri", "absolutePath"]) {
      const value = artifact.metadata?.[key];
      if (typeof value === "string" && value.length <= MAX_ADDRESS_CHARS) metadata[key] = value;
    }
    const addressLeftOut = artifact.uri.length > MAX_ADDRESS_CHARS;
    if (addressLeftOut) metadata.addressLeftOut = true;
    return {
      ...artifact, metadata, uri: addressLeftOut ? "" : artifact.uri,
      title: cutSavedText(artifact.title),
      description: artifact.description ? cutSavedText(artifact.description) : null,
      reviewNote: artifact.reviewNote ? cutSavedText(artifact.reviewNote) : null,
      links: (artifact.links ?? []).slice(0, 4).map((link) => ({ ...link, metadata: null })),
    };
  });
  return texts.length > 0 ? `[${texts.join(",")}]` : null;
}

export const savedAccountOf = (account: SavedChatAccount): string => JSON.stringify(account);

type StoredSummary = { work: AgentChatScheduledWorkItem[]; fields: Record<string, unknown>; goalCut?: boolean };

function parsePart<P extends Part>(part: P, text: string, readAtMs?: number): SavedParts[P] {
  const value: unknown = JSON.parse(text);
  if (part !== "summary") return value as SavedParts[P];
  const { work, fields, goalCut } = value as StoredSummary;
  const hasInventory = work.length > 0 || fields.scheduledWorkCoverage != null;
  return {
    readAtMs,
    fields: { ...fields, ...(hasInventory ? { scheduledWork: work } : {}) },
    ...(goalCut ? { goalCut } : {}),
  } as SavedParts[P];
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  const opening = new Promise<IDBDatabase | null>((resolve) => {
    const request = indexedDB.open(DB_NAME, 1);
    let gaveUp = false;
    request.onupgradeneeded = () => {
      request.result.createObjectStore("parts");
      request.result.createObjectStore("uses", { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      if (gaveUp) { db.close(); return; }
      db.onclose = db.onversionchange = () => {
        db.close();
        if (dbPromise === opening) dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = request.onblocked = () => { gaveUp = true; resolve(null); };
  }).catch(() => null);
  dbPromise = opening;
  // It could not open: the next read tries again.
  void opening.then((db) => { if (!db && dbPromise === opening) dbPromise = null; });
  return opening;
}

/**
 * One transaction over both stores; `run` starts its requests at once.
 * IndexedDB runs such transactions one at a time, across windows too. The
 * cache is a convenience: a failure loses only the copy.
 */
async function transact(run: (parts: IDBObjectStore, uses: IDBObjectStore) => void, stillWanted: () => boolean = () => true): Promise<void> {
  const opening = openDb();
  const db = await opening;
  if (!db || !stillWanted()) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(["parts", "uses"], "readwrite");
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      run(tx.objectStore("parts"), tx.objectStore("uses"));
    } catch {
      // The connection is closed: the next read opens another.
      if (dbPromise === opening) dbPromise = null;
      resolve();
    }
  });
}

/** Makes one part say what a live read that started at `readAtMs` answered. */
function writePart(account: string, sessionId: string, part: Part, text: string | null, readAtMs: number): Promise<void> {
  const key = keyOf(account, sessionId, part);
  return transact((parts, uses) => {
    const mine: IDBRequest<Use | undefined> = uses.get(key);
    const held: IDBRequest<string | undefined> = parts.get(key);
    held.onsuccess = () => {
      const now = Date.now();
      // A stamp of the future is from a clock that was set back since.
      if (mine.result && mine.result.readAtMs > readAtMs && mine.result.readAtMs <= now) return;
      // A delete leaves its time behind (no text), so an older read cannot bring the part back.
      uses.put({ key, chars: text?.length ?? 0, usedAtMs: now, readAtMs } satisfies Use);
      const same = (held.result ?? null) === text;
      if (same && mine.result) return;
      if (!same && text == null) parts.delete(key);
      else if (!same) parts.put(text, key);
      // A record was added or changed; one that holds only a time counts by its key.
      const all: IDBRequest<Use[]> = uses.getAll();
      all.onsuccess = () => {
        let total = all.result.reduce((sum, use) => sum + use.chars + use.key.length, 0);
        for (const use of all.result.sort((a, b) => a.usedAtMs - b.usedAtMs)) {
          if (total <= MAX_TOTAL_CHARS) break;
          if (use.key === key) continue;
          total -= use.chars + use.key.length;
          parts.delete(use.key);
          uses.delete(use.key);
        }
      };
    };
  }, () => accountScope() === account);
}

/** One part of one chat, and a note that it was used now. */
export async function readSavedChatPart<P extends Part>(account: string, sessionId: string, part: P): Promise<SavedParts[P] | null> {
  const key = keyOf(account, sessionId, part);
  let text: string | null = null;
  let readAtMs: number | undefined;
  await transact((parts, uses) => {
    const read: IDBRequest<string | undefined> = parts.get(key);
    read.onsuccess = () => { text = read.result ?? null; };
    const use: IDBRequest<Use | undefined> = uses.get(key);
    use.onsuccess = () => {
      if (!use.result) return;
      readAtMs = use.result.readAtMs;
      uses.put({ ...use.result, usedAtMs: Date.now() });
    };
  });
  return text != null && accountScope() === account ? parsePart(part, text, readAtMs) : null;
}

function dropSavedChatParts(goes: (key: string) => boolean): Promise<void> {
  return transact((parts, uses) => {
    const keys = uses.getAllKeys();
    keys.onsuccess = () => {
      for (const key of keys.result) if (goes(String(key))) { parts.delete(key); uses.delete(key); }
    };
  });
}
// The records of the account that left go. The first answer after a start names
// no such account: another one may have used this device since, so all but this one's go.
onAccountScope((next, previous) => {
  if (previous) void dropSavedChatParts((key) => key.startsWith(`${previous}\0`));
  else if (previous === undefined) void dropSavedChatParts((key) => !next || !key.startsWith(`${next}\0`));
});

/** Saves what a live read of one part answered, as text (`savedSummaryOf`, `savedProofOf`, `savedAccountOf`); null means none. */
export async function saveChatPart(
  sessionId: string, part: Part, text: string | null, read: { atMs: number; account: AccountReadStamp },
): Promise<void> {
  const account = accountScope();
  if (account === undefined) {
    // Read before the first account answer: saved once it is known.
    const stop = onAccountScope(() => { stop(); void saveChatPart(sessionId, part, text, read); });
    return;
  }
  if (account === null || !isAccountReadCurrent(read.account)) return;
  await writePart(account, sessionId, part, text, read.atMs);
}

/** One saved part of the open chat, read when `wanted` turns true. An awake chat passes false: no read, no subscription. */
export function useSavedChatPart<P extends Part>(sessionId: string | null, part: P, wanted: boolean): SavedParts[P] | null {
  const [loaded, setLoaded] = useState<{ sessionId: string; accountGeneration: number; value: SavedParts[P] | null } | null>(null);
  useEffect(() => {
    if (!wanted || !sessionId) return;
    let latest = 0;
    const load = () => {
      const turn = ++latest;
      const account = accountScope();
      const accountGeneration = accountScopeGeneration();
      setLoaded(null);
      if (!account) return;
      void readSavedChatPart(account, sessionId, part).then((value) => {
        if (turn === latest) setLoaded({ sessionId, accountGeneration, value });
      });
    };
    load();
    const stop = onAccountScope(load);
    return () => { latest = -1; stop(); setLoaded(null); };
  }, [part, sessionId, wanted]);
  return wanted && loaded?.sessionId === sessionId && loaded.accountGeneration === accountScopeGeneration() ? loaded.value : null;
}
