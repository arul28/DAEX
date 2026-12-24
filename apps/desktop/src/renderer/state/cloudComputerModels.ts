import { useCallback, useSyncExternalStore } from "react";
import { savedMentionModels } from "../../shared/cloudMentionSnapshot";
import {
  compactCloudSavedModels,
  expandCloudSavedModels,
  type CloudSavedModels,
  type CloudSavedModelsCompact,
} from "../../shared/cloudSavedModels";
import { normalizeGitRemoteIdentity } from "../../shared/crossMachineHandoff";
import type { CloudAccountSignIn } from "../../shared/accountCloudLaunches";
import type { AgentChatModelCatalog, OpenProjectBinding } from "../../shared/types";
import { runAccountCall } from "../lib/adeCloudAccountRead";
import { accountReadStamp, accountScope, accountScopedCopy, isAccountReadCurrent, onAccountScope } from "./accountScopedStorage";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { cloudConnectionMachineKey } from "./cloudSavedChats";

/**
 * The model list of each DAEX Cloud computer, as that computer itself last
 * gave it: its live catalog while it was awake, or the copy it saved before
 * its sleep (`GET /cloud/mentions/:machine?part=models`). A picker or an "@"
 * menu for a computer that can't be asked reads it here, and merges it with
 * DAEX Cloud's own list (`mergeCloudRestingModels`).
 *
 * - The desktop keeps the lists on disk for the signed-in account, so the
 *   first open after a restart needs no wait. DAEX Web keeps them in memory.
 * - Only what a computer said goes in here, never a merged list.
 * - Nothing reads the network until a person opens a picker or a menu, and
 *   then at most every `RECHECK_MS`. A list downloads once for each sleep
 *   (`since`). No read wakes a computer.
 */

/** One project on one computer: a computer saves a list for each of its projects. */
export type CloudComputerModelsAddress = { machineKey: string; projectKey: string };

export type CloudComputerModelsState = {
  /** The computer's own list. Null: none here. */
  saved: CloudSavedModels | null;
  /** Sign-ins the account holds: a key saved after the list adds that provider's models. */
  signIns: readonly CloudAccountSignIn[];
  /** The first read is on its way, and there is no list to show meanwhile. */
  waiting: boolean;
};

const STORAGE_KEY = "ade.cloudComputerModels.v1";
const MAX_COMPUTERS = 20;
const MAX_STORED_CHARS = 48 * 1024;
/** How long an open picker waits for the first list before it shows DAEX Cloud's own. */
const FIRST_READ_WAIT_MS = 800;
/**
 * An open asks again after this, as the "@" menu does (`cloudMentionSnapshotCache.ts`):
 * the computer may have woken and slept again where this window did not see it.
 */
const RECHECK_MS = 30_000;

type Entry = {
  compact: CloudSavedModelsCompact | null;
  /** `compact` as rows, made when it changes: a view compares the object. */
  saved: CloudSavedModels | null;
  /** The last read that got an answer. 0: none, or the computer was awake since. */
  checkedAt: number;
  inFlight: Promise<void> | null;
  waiting: boolean;
  /** What the views read (`stateOf`). */
  state: CloudComputerModelsState | null;
};

const NO_SIGN_INS: readonly CloudAccountSignIn[] = [];
const EMPTY: CloudComputerModelsState = { saved: null, signIns: NO_SIGN_INS, waiting: false };

/** By `keyOf`, the least recently filled first. */
const entries = new Map<string, Entry>();
let signIns: readonly CloudAccountSignIn[] = NO_SIGN_INS;
let signInsReadAt = 0;
let signInsRead: Promise<void> | null = null;
/** A list came before the account was known: written once it is. */
let saveWaitsForAccount = false;
const listeners = new Set<() => void>();

const keyOf = ({ machineKey, projectKey }: CloudComputerModelsAddress): string => `${machineKey.toLowerCase()}\n${projectKey}`;

function notify(): void {
  for (const listener of listeners) listener();
}

function entryOf(key: string): Entry {
  const entry = entries.get(key) ?? { compact: null, saved: null, checkedAt: 0, inFlight: null, waiting: false, state: null };
  entries.set(key, entry);
  return entry;
}

function stateOf(key: string | null): CloudComputerModelsState {
  const entry = key ? entries.get(key) : undefined;
  if (!entry) return EMPTY;
  const { saved, waiting, state } = entry;
  if (!state || state.saved !== saved || state.waiting !== waiting || state.signIns !== signIns) {
    entry.state = { saved, signIns, waiting };
  }
  return entry.state!;
}

function drop(): void {
  entries.clear();
  signIns = NO_SIGN_INS;
  signInsReadAt = 0;
  signInsRead = null;
  saveWaitsForAccount = false;
  notify();
}

registerAccountOwnedCache("cloud: computer models", drop);

/** Past the limit the oldest go, but never one that is being read. */
function trim(keptKey?: string): void {
  for (const [key, { inFlight }] of entries) {
    if (entries.size <= MAX_COMPUTERS) return;
    if (key !== keptKey && !inFlight) entries.delete(key);
  }
}

const copy = accountScopedCopy({
  key: STORAGE_KEY,
  restore: (stored) => {
    if (!Array.isArray(stored)) return;
    // The lists on disk are older than what this window read before the account was known.
    const read = [...entries];
    entries.clear();
    for (const row of stored) {
      const [key, compact] = Array.isArray(row) ? row as unknown[] : [];
      const saved = expandCloudSavedModels(compact);
      if (typeof key === "string" && saved) Object.assign(entryOf(key), { compact, saved });
    }
    for (const [key, entry] of read) {
      const restored = entries.get(key);
      if (restored && !entry.compact && !entry.checkedAt) Object.assign(entry, { compact: restored.compact, saved: restored.saved });
      entries.delete(key);
      entries.set(key, entry);
    }
    trim();
    notify();
  },
  forget: drop,
});

function persist(): void {
  // Until the account is known, a save would take the place of the lists on disk, and they would never be read back.
  if (accountScope() === undefined) {
    saveWaitsForAccount = true;
    return;
  }
  saveWaitsForAccount = false;
  copy.save([...entries].flatMap(([key, { compact }]) => (
    compact && JSON.stringify(compact).length <= MAX_STORED_CHARS ? [[key, compact]] : []
  )));
}

// The lists on disk are back by now (`onAccountScope`), so this writes them too.
onAccountScope((_next, previous) => {
  if (previous === undefined && saveWaitsForAccount) persist();
});

const sameModels = (a: CloudSavedModelsCompact, b: CloudSavedModelsCompact): boolean => JSON.stringify(a.p) === JSON.stringify(b.p);

/** Puts the computer's list in, or takes it out (null). The same list again changes nothing. */
function keep(key: string, compact: CloudSavedModelsCompact | null): void {
  const entry = entryOf(key);
  if (JSON.stringify(entry.compact) === JSON.stringify(compact)) return;
  entry.compact = compact;
  entry.saved = expandCloudSavedModels(compact);
  entries.delete(key);
  entries.set(key, entry);
  trim(key);
  persist();
  notify();
}

/** The account's sign-ins. A failed read keeps the ones held, and the next open asks again. */
function refreshSignIns(): void {
  if (signInsRead || Date.now() - signInsReadAt < RECHECK_MS) return;
  const stamp = accountReadStamp();
  const read = runAccountCall({ call: "signIns" }).then((answer) => {
    if (!answer?.ok || !isAccountReadCurrent(stamp)) return;
    signInsReadAt = Date.now();
    if (JSON.stringify(answer.result.signIns) === JSON.stringify(signIns)) return;
    signIns = answer.result.signIns;
    notify();
  }).finally(() => {
    if (signInsRead === read) signInsRead = null;
  });
  signInsRead = read;
}

/**
 * Reads a resting computer's list and the account's sign-ins, each at most
 * every `RECHECK_MS`. `whole`: the list has every model the computer runs, as
 * far as it said.
 */
export async function loadCloudComputerModels(address: CloudComputerModelsAddress): Promise<{ whole: boolean }> {
  refreshSignIns();
  const key = keyOf(address);
  const entry = entryOf(key);
  if (!entry.inFlight && Date.now() - entry.checkedAt >= RECHECK_MS) {
    entry.inFlight = read(address, key, entry).finally(() => {
      entry.inFlight = null;
    });
    // Only the first read: a computer that saved no list shows DAEX Cloud's own at once after it.
    if (!entry.compact && !entry.checkedAt) {
      entry.waiting = true;
      notify();
      const settle = () => {
        clearTimeout(timer);
        if (!entry.waiting) return;
        entry.waiting = false;
        notify();
      };
      const timer = setTimeout(settle, FIRST_READ_WAIT_MS);
      void entry.inFlight.then(settle);
    }
  }
  await entry.inFlight;
  const { saved } = stateOf(key);
  return { whole: saved != null && !saved.truncated };
}

async function read(address: CloudComputerModelsAddress, key: string, entry: Entry): Promise<void> {
  const stamp = accountReadStamp();
  const answer = await runAccountCall({
    call: "mentionSnapshot",
    machineKey: address.machineKey,
    projectKey: address.projectKey,
    since: entry.compact?.savedAt ?? null,
    part: "models",
  });
  // A failed read keeps the list, and the next open asks again. After a change
  // of account the entry is gone, and the answer is the last account's.
  if (!answer?.ok || !isAccountReadCurrent(stamp) || entries.get(key) !== entry) return;
  entry.checkedAt = Date.now();
  const { result } = answer;
  // Null: the computer was deleted, or it never saved a copy.
  if (!result) keep(key, null);
  if (!result || result.unchanged) return;
  // A server from before `part` answers the whole copy. A copy with no models is from an older DAEX.
  const compact = "snapshot" in result ? compactCloudSavedModels(result.snapshot) : result.models;
  if (!compact) return;
  // The computer's last save failed: the whole list it gave while awake is newer than the copy.
  const held = entry.compact;
  if (held && !held.truncated && held.savedAt > compact.savedAt && !sameModels(held, compact)) return;
  keep(key, compact);
}

/** The computer is awake again: its next sleep saves a new list, so the next open reads it. */
export function noteCloudComputerAwake(address: CloudComputerModelsAddress): void {
  const entry = entries.get(keyOf(address));
  if (entry) entry.checkedAt = 0;
}

/** The DAEX Cloud computer and project behind a live connection, or null for any other machine. */
export function cloudComputerModelsAddressOfPin(pin: OpenProjectBinding | null | undefined): CloudComputerModelsAddress | null {
  const machineKey = pin?.kind === "remote" ? cloudConnectionMachineKey(pin.targetId) : null;
  const projectKey = machineKey ? normalizeGitRemoteIdentity(pin?.gitOriginUrl ?? null) : null;
  return machineKey && projectKey ? { machineKey, projectKey } : null;
}

const notedCatalogs = new WeakSet<AgentChatModelCatalog>();

/**
 * Keeps the list an awake computer just answered, for its next sleep. The
 * write waits for an idle moment. `askedAll`: the computer asked every agent
 * for this answer. Any other list may lack some models (one from right after
 * its start has only the built-in and saved ones): it counts as cut, and it
 * never takes the place of a list that the computer saved, or a whole one.
 */
export function noteLiveCloudComputerCatalog(
  pin: OpenProjectBinding | null | undefined,
  catalog: AgentChatModelCatalog,
  { askedAll }: { askedAll: boolean },
): void {
  const address = cloudComputerModelsAddressOfPin(pin);
  if (!address || notedCatalogs.has(catalog)) return;
  notedCatalogs.add(catalog);
  noteCloudComputerAwake(address);
  const stamp = accountReadStamp();
  const note = () => {
    if (!isAccountReadCurrent(stamp)) return;
    // `asked` stays out: this window can't tell which providers the computer asked.
    const models = savedMentionModels({ groups: catalog.groups, mayLackSome: !askedAll || catalog.stale === true });
    const compact = models && compactCloudSavedModels({ savedAt: Date.parse(catalog.fetchedAt) || 0, models });
    if (!compact) return;
    const held = entries.get(keyOf(address))?.compact;
    if (held && held.savedAt > compact.savedAt) return;
    if (held && compact.truncated && (held.asked || !held.truncated)) return;
    // The same models: the list held may be the server's, which also says what the computer asked.
    if (held && !held.truncated && sameModels(held, compact)) return;
    keep(keyOf(address), compact);
  };
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(note, { timeout: 5_000 });
  else setTimeout(note, 0);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** What this window holds for a computer that can't be asked. Reads nothing (`loadCloudComputerModels` does). */
export function useCloudComputerModels(address: CloudComputerModelsAddress | null): CloudComputerModelsState {
  const key = address ? keyOf(address) : null;
  const snapshot = useCallback(() => stateOf(key), [key]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
