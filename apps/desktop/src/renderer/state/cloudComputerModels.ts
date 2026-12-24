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
import { accountReadStamp, accountScopedCopy, isAccountReadCurrent } from "./accountScopedStorage";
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
 *   then at most once for each sleep. No read wakes a computer.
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
/** A window that did not see the computer wake asks again after this. The server answers "unchanged" while it is. */
const RECHECK_MS = 30 * 60_000;

type Entry = {
  compact: CloudSavedModelsCompact | null;
  checkedAt: number;
  inFlight: Promise<void> | null;
  waiting: boolean;
  /** What the views read; null after a change, until a view reads it again. */
  state: CloudComputerModelsState | null;
};

const NO_SIGN_INS: readonly CloudAccountSignIn[] = [];
const EMPTY: CloudComputerModelsState = { saved: null, signIns: NO_SIGN_INS, waiting: false };

/** By `keyOf`, the least recently filled first. */
const entries = new Map<string, Entry>();
let signIns: readonly CloudAccountSignIn[] = NO_SIGN_INS;
const listeners = new Set<() => void>();

const keyOf = ({ machineKey, projectKey }: CloudComputerModelsAddress): string => `${machineKey.toLowerCase()}\n${projectKey}`;

function changed(entry: Entry): void {
  entry.state = null;
  for (const listener of listeners) listener();
}

function entryOf(key: string): Entry {
  const entry = entries.get(key) ?? { compact: null, checkedAt: 0, inFlight: null, waiting: false, state: null };
  entries.set(key, entry);
  return entry;
}

function stateOf(key: string | null): CloudComputerModelsState {
  const entry = key ? entries.get(key) : undefined;
  if (!entry) return EMPTY;
  entry.state ??= { saved: expandCloudSavedModels(entry.compact), signIns, waiting: entry.waiting };
  return entry.state;
}

function drop(): void {
  entries.clear();
  signIns = NO_SIGN_INS;
  for (const listener of listeners) listener();
}

registerAccountOwnedCache("cloud: computer models", drop);

const copy = accountScopedCopy({
  key: STORAGE_KEY,
  restore: (stored) => {
    if (!Array.isArray(stored)) return;
    for (const row of stored) {
      const [key, compact] = Array.isArray(row) ? row as unknown[] : [];
      // A list that this window already read is newer.
      if (typeof key !== "string" || entries.get(key)?.compact || !expandCloudSavedModels(compact)) continue;
      const entry = entryOf(key);
      entry.compact = compact as CloudSavedModelsCompact;
      entry.state = null;
    }
    for (const listener of listeners) listener();
  },
  forget: drop,
});

function persist(): void {
  copy.save([...entries].flatMap(([key, { compact }]) => (
    compact && JSON.stringify(compact).length <= MAX_STORED_CHARS ? [[key, compact]] : []
  )));
}

const sameModels = (a: CloudSavedModelsCompact, b: CloudSavedModelsCompact): boolean => JSON.stringify(a.p) === JSON.stringify(b.p);

/** Puts the computer's list in, or takes it out (null). */
function keep(key: string, compact: CloudSavedModelsCompact | null): void {
  const entry = entryOf(key);
  if (!compact && !entry.compact) return;
  entry.compact = compact;
  entries.delete(key);
  entries.set(key, entry);
  for (const [oldest, { inFlight }] of entries) {
    if (entries.size <= MAX_COMPUTERS) break;
    if (oldest !== key && !inFlight) entries.delete(oldest);
  }
  persist();
  changed(entry);
}

/**
 * Reads a resting computer's list, at most once for each sleep. `whole`: the
 * list has every model the computer runs, as far as it said.
 */
export async function loadCloudComputerModels(address: CloudComputerModelsAddress): Promise<{ whole: boolean }> {
  const key = keyOf(address);
  const entry = entryOf(key);
  if (!entry.inFlight && Date.now() - entry.checkedAt >= RECHECK_MS) {
    entry.inFlight = read(address, key, entry).finally(() => {
      entry.inFlight = null;
    });
    if (!entry.compact) {
      entry.waiting = true;
      changed(entry);
      const settle = () => {
        clearTimeout(timer);
        if (!entry.waiting) return;
        entry.waiting = false;
        changed(entry);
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
  void runAccountCall({ call: "signIns" }).then((answer) => {
    if (!answer?.ok || !isAccountReadCurrent(stamp)) return;
    signIns = answer.result.signIns;
    for (const held of entries.values()) held.state = null;
    for (const listener of listeners) listener();
  });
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
  // The computer's last save failed: the list it gave while awake is newer than the copy.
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

/** Keeps the list an awake computer just answered, for its next sleep. The write waits for an idle moment. */
export function noteLiveCloudComputerCatalog(pin: OpenProjectBinding | null | undefined, catalog: AgentChatModelCatalog): void {
  const address = cloudComputerModelsAddressOfPin(pin);
  if (!address || notedCatalogs.has(catalog)) return;
  notedCatalogs.add(catalog);
  noteCloudComputerAwake(address);
  const stamp = accountReadStamp();
  const note = () => {
    if (!isAccountReadCurrent(stamp)) return;
    // `asked` stays out: this window can't tell which providers the computer asked.
    const models = savedMentionModels({ groups: catalog.groups, mayLackSome: catalog.stale === true });
    const compact = models && compactCloudSavedModels({ savedAt: Date.parse(catalog.fetchedAt) || 0, models });
    const held = entries.get(keyOf(address))?.compact;
    // The same models: the list held may be the server's, which also says what the computer asked.
    if (!compact || (held && (held.savedAt > compact.savedAt || sameModels(held, compact)))) return;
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
