/**
 * The last live state of the Chat Actions panel, kept on this device so a chat
 * still shows it while its computer sleeps.
 *
 * - One record per (account, chat, part). A write replaces a whole part, so
 *   nothing is merged and two windows cannot undo each other's parts. A null
 *   value deletes the part.
 * - Only a complete live read is saved (`useSaveChatPart`), and an older read
 *   never replaces a newer one, whichever window made it.
 * - Nothing is mirrored in memory. `useSavedChatPart` reads one part of one
 *   chat, only while the pane needs it.
 * - The size limit is enforced in the write transaction, over every record,
 *   oldest use first. `uses` holds the sizes, so no other part is read for it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentChatScheduledWorkItem, AgentChatSessionSummary, ComputerUseArtifactView } from "../../shared/types";
import { isStructurallyEqual } from "../lib/stableIdentity";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountScope, isAccountReadCurrent, onAccountScope, type AccountReadStamp } from "./accountScopedStorage";

const SUMMARY_KEYS = [
  "orchestrationParentSessionId", "orchestrationParentReachable", "spawnKind", "parentIdentityKey", "parentBotId",
  "fallbackChain", "fallbackChainState", "sideChatSessionId", "sideChatTurnsBehind", "instanceId", "credentialId",
  "codexGoal", "claudeGoal", "chatGoal", "scheduledWork", "scheduledWorkPaused",
] as const satisfies ReadonlyArray<keyof AgentChatSessionSummary>;

export type SavedChatSummary = {
  fields: Pick<Partial<AgentChatSessionSummary>, (typeof SUMMARY_KEYS)[number]>;
  /** The goal's text was too long to keep whole: it is shown, never edited. */
  goalCut?: boolean;
};
export type SavedChatAccount = { provider: string; primary: string; detail: string };
type SavedParts = { summary: SavedChatSummary; proof: ComputerUseArtifactView[]; account: SavedChatAccount };
type Part = keyof SavedParts;

const DB_NAME = "daex-chat-actions";
const MAX_TOTAL_BYTES = 512 * 1024;
const MAX_PART_BYTES = 32 * 1024;
const MAX_GOAL_CHARS = 8_000;
const MAX_TEXT_CHARS = 512;
const MAX_ADDRESS_CHARS = 2_048;
/** An unchanged part is written again after this long: another window or the size limit may have replaced it. */
const SAVE_AGAIN_MS = 10 * 60_000;

type Use = { key: string; bytes: number; usedAtMs: number; readAtMs: number };
const keyOf = (account: string, sessionId: string, part: Part) => `${account}\0${sessionId}\0${part}`;

/** A long text as it is saved. A second cut changes nothing, so a saved and a live text compare by it. */
export const cutSavedText = (text: string | null | undefined): string => (text ?? "").trim().slice(0, MAX_TEXT_CHARS);

/** The summary's part, or null when the chat has no action state. */
export function savedSummaryOf(summary: AgentChatSessionSummary): SavedChatSummary | null {
  const fields: Record<string, unknown> = {};
  let goalCut = false;
  for (const key of SUMMARY_KEYS) {
    const value = summary[key];
    if (value == null || (Array.isArray(value) && value.length === 0)) continue;
    fields[key] = value;
  }
  for (const [key, textKey] of [["chatGoal", "objective"], ["codexGoal", "objective"], ["claudeGoal", "condition"]] as const) {
    const goal = fields[key] as Record<string, unknown> | undefined;
    const text = goal?.[textKey];
    if (typeof text !== "string" || text.length <= MAX_GOAL_CHARS) continue;
    goalCut = true;
    fields[key] = { ...goal, [textKey]: text.slice(0, MAX_GOAL_CHARS) };
  }
  if (fields.scheduledWork) {
    fields.scheduledWork = (fields.scheduledWork as AgentChatScheduledWorkItem[]).map((item) => ({
      ...item, title: cutSavedText(item.title), prompt: cutSavedText(item.prompt),
      ...(item.reason ? { reason: cutSavedText(item.reason) } : {}),
      ...(item.outcomeSummary ? { outcomeSummary: cutSavedText(item.outcomeSummary) } : {}),
    }));
  }
  return Object.keys(fields).length > 0 ? { fields: fields as SavedChatSummary["fields"], ...(goalCut ? { goalCut } : {}) } : null;
}

/** The proof part, or null for none. An address too long to keep is left out, so nothing can open or act on a cut one. */
export function savedProofOf(artifacts: readonly ComputerUseArtifactView[]): ComputerUseArtifactView[] | null {
  if (artifacts.length === 0) return null;
  return artifacts.map((artifact) => {
    const metadata: Record<string, unknown> = {};
    for (const key of ["turnId", "kind", "provenance", "sourcePath", "sourceUri", "absolutePath"]) {
      const value = artifact.metadata?.[key];
      if (value != null && JSON.stringify(value).length <= MAX_ADDRESS_CHARS) metadata[key] = value;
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
}

/** Halves a part's list until the part fits; null when it cannot. */
function fitted<P extends Part>(part: P, value: SavedParts[P]): { value: SavedParts[P]; bytes: number } | null {
  let next: SavedParts[Part] = value;
  for (;;) {
    const bytes = new TextEncoder().encode(JSON.stringify(next)).byteLength;
    if (bytes <= MAX_PART_BYTES) return { value: next as SavedParts[P], bytes };
    if (part === "proof" && (next as ComputerUseArtifactView[]).length > 1) {
      const list = next as ComputerUseArtifactView[];
      next = list.slice(0, Math.floor(list.length / 2));
    } else if (part === "summary" && (next as SavedChatSummary).fields.scheduledWork?.length) {
      const summary = next as SavedChatSummary;
      const { scheduledWork = [], ...rest } = summary.fields;
      const kept = scheduledWork.slice(Math.ceil(scheduledWork.length / 2));
      next = { ...summary, fields: { ...rest, ...(kept.length ? { scheduledWork: kept } : {}) } };
    } else return null;
  }
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  dbPromise ??= new Promise((resolve) => {
    const fail = () => { dbPromise = null; resolve(null); };
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("parts");
        request.result.createObjectStore("uses", { keyPath: "key" });
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); dbPromise = null; };
        resolve(request.result);
      };
      request.onerror = request.onblocked = fail;
    } catch { fail(); }
  });
  return dbPromise;
}

/**
 * One transaction over both stores; `run` starts its requests at once.
 * IndexedDB runs such transactions one at a time, across windows too. The
 * cache is a convenience: a failure loses only the copy.
 */
async function transact(run: (parts: IDBObjectStore, uses: IDBObjectStore) => void, stillWanted: () => boolean = () => true): Promise<void> {
  const db = await openDb();
  if (!db || !stillWanted()) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(["parts", "uses"], "readwrite");
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      run(tx.objectStore("parts"), tx.objectStore("uses"));
    } catch { resolve(); }
  });
}

/** Replaces one part with what a live read that started at `readAtMs` answered; null deletes it. */
export async function writeSavedChatPart<P extends Part>(
  account: string, sessionId: string, part: P, value: SavedParts[P] | null, readAtMs: number,
): Promise<void> {
  const key = keyOf(account, sessionId, part);
  const next = value == null ? null : fitted(part, value);
  await transact((parts, uses) => {
    const all: IDBRequest<Use[]> = uses.getAll();
    all.onsuccess = () => {
      const others = all.result.filter((use) => use.key !== key);
      const mine = all.result.find((use) => use.key === key);
      if (mine && mine.readAtMs > readAtMs) return;
      // A delete leaves its time behind (no bytes), so an older read cannot bring the part back.
      uses.put({ key, bytes: next?.bytes ?? 0, usedAtMs: Date.now(), readAtMs } satisfies Use);
      if (next) parts.put(next.value, key);
      else parts.delete(key);
      let total = others.reduce((sum, use) => sum + use.bytes + use.key.length, next?.bytes ?? 0);
      for (const use of others.sort((a, b) => a.usedAtMs - b.usedAtMs)) {
        if (total <= MAX_TOTAL_BYTES) break;
        total -= use.bytes + use.key.length;
        parts.delete(use.key);
        uses.delete(use.key);
      }
    };
  }, () => accountScope() === account);
}

/** One part of one chat, and a note that it was used now. */
export async function readSavedChatPart<P extends Part>(account: string, sessionId: string, part: P): Promise<SavedParts[P] | null> {
  const key = keyOf(account, sessionId, part);
  const answer: { value: SavedParts[P] | null } = { value: null };
  await transact((parts, uses) => {
    const read: IDBRequest<SavedParts[P] | undefined> = parts.get(key);
    read.onsuccess = () => { answer.value = read.result ?? null; };
    const use: IDBRequest<Use | undefined> = uses.get(key);
    use.onsuccess = () => { if (use.result) uses.put({ ...use.result, usedAtMs: Date.now() }); };
  });
  return accountScope() === account ? answer.value : null;
}

/** Deletes every record that is not `account`'s; null deletes them all. */
function dropSavedChatParts(account: string | null): Promise<void> {
  return transact((parts, uses) => {
    if (account === null) { parts.clear(); uses.clear(); return; }
    const keys = uses.getAllKeys();
    keys.onsuccess = () => {
      for (const key of keys.result) if (!String(key).startsWith(`${account}\0`)) { parts.delete(key); uses.delete(key); }
    };
  });
}
registerAccountOwnedCache("chatActionsCache", () => void dropSavedChatParts(null));
// The first answer after a start: another account may have used this device since.
onAccountScope((next, previous) => { if (previous === undefined) void dropSavedChatParts(next ?? null); });

/** Saves what a pane's live reads answer. A read that says what this pane saved last writes nothing. */
export function useSaveChatPart() {
  const savedRef = useRef<{ [P in Part]?: { owner: string; value: SavedParts[P] | null; atMs: number } }>({});
  return useCallback(function save<P extends Part>(
    sessionId: string, part: P, value: SavedParts[P] | null, read: { atMs: number; account: AccountReadStamp },
  ): void {
    const account = accountScope();
    if (account === undefined) {
      // Read before the first account answer: saved once it is known.
      const stop = onAccountScope(() => { stop(); save(sessionId, part, value, read); });
      return;
    }
    if (account === null || !isAccountReadCurrent(read.account)) return;
    const owner = keyOf(account, sessionId, part);
    const last = savedRef.current[part];
    if (last?.owner === owner && read.atMs - last.atMs < SAVE_AGAIN_MS && isStructurallyEqual(last.value, value)) return;
    savedRef.current = { ...savedRef.current, [part]: { owner, value, atMs: read.atMs } };
    void writeSavedChatPart(account, sessionId, part, value, read.atMs);
  }, []);
}

/** One saved part of the open chat, read when `wanted` turns true. An awake chat passes false: no read, no subscription. */
export function useSavedChatPart<P extends Part>(sessionId: string | null, part: P, wanted: boolean): SavedParts[P] | null {
  const [loaded, setLoaded] = useState<{ sessionId: string; value: SavedParts[P] | null } | null>(null);
  useEffect(() => {
    if (!wanted || !sessionId) return;
    let latest = 0;
    const load = () => {
      const turn = ++latest;
      const account = accountScope();
      setLoaded(null);
      if (!account) return;
      void readSavedChatPart(account, sessionId, part).then((value) => {
        if (turn === latest) setLoaded({ sessionId, value });
      });
    };
    load();
    const stop = onAccountScope(load);
    return () => { latest = -1; stop(); };
  }, [part, sessionId, wanted]);
  return wanted && loaded?.sessionId === sessionId ? loaded.value : null;
}
