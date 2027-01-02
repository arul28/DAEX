import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ApiConnection, ApiConnectionOperation, ApiConnectionResult } from "../../shared/apiConnections";
import type { NativeKeySource } from "../../shared/nativeKeyLink";
import {
  emptyConnectionPreferences, parseConnectionPreferences, type ConnectionChange, type ConnectionPreferences,
} from "../../shared/connectionPreferences";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { accountReadStamp, accountScope, isAccountReadCurrent, useAccountScope } from "../state/accountScopedStorage";

type Snapshot = {
  preferences: ConnectionPreferences;
  connections: ApiConnection[];
  nativeKeys: NativeKeySource[];
  /** Last successful data can stay on screen while a new read is pending or failed. */
  hasData: boolean;
  /** Only a successful, current read can authorize a launch or change. */
  loaded: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
};

const initial = (): Snapshot => ({
  preferences: emptyConnectionPreferences(), connections: [], nativeKeys: [], hasData: false, loaded: false, loading: false, saving: false, error: null,
});
const listeners = new Set<() => void>();
let snapshot = initial();
let revision: string | undefined;
let fetchedAt = 0;
let generation = 0;
// Local edits can queue against one another, never against an unseen remote change.
let remoteEpoch = 0;
let writes = Promise.resolve();
let read = Promise.resolve();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function current() { return snapshot; }

function publish(next: Snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

registerAccountOwnedCache("connection preferences", () => {
  generation++;
  remoteEpoch++;
  fetchedAt = 0;
  revision = undefined;
  writes = Promise.resolve();
  read = Promise.resolve();
  publish(initial());
  // The same account can come back (a session that refreshed): its owner did not change, so no effect reads it again.
  queueMicrotask(refreshIfStale);
});

async function request(operation: ApiConnectionOperation): Promise<ApiConnectionResult> {
  const call = window.ade?.adeCloud?.accountCall;
  const expectedUserId = accountScope();
  if (!call || !expectedUserId) throw new Error("Sign in to manage connections.");
  const response = await call({ call: "apiConnections", operation, expectedUserId });
  if (!response.ok) throw new Error(response.message);
  return response.result;
}

function readPreferences(result: ApiConnectionResult) {
  const preferences = parseConnectionPreferences(result.preferences);
  if (!preferences || !result.preferencesRevision) throw new Error("Refresh your connection settings and try again.");
  revision = result.preferencesRevision;
  return preferences;
}

// Only redacted catalog rows and references are retained. A newer request,
// completed write or account switch invalidates every older read.
export function refreshConnectionPreferences(): void {
  fetchedAt = 0;
  const stamp = accountReadStamp();
  if (!stamp.scope || !listeners.size) return;
  const ticket = ++generation;
  publish({ ...snapshot, loaded: false, loading: true, error: null });
  read = Promise.all([request({ action: "preferences" }), request({ action: "list" })])
    .then(([settings, list]) => {
      if (ticket !== generation || !isAccountReadCurrent(stamp)) return;
      const connections = list.connections;
      if (!Array.isArray(connections)) throw new Error("Couldn’t load API keys.");
      const previous = revision;
      const preferences = readPreferences(settings);
      // A linked source can lose access without the connection revision changing.
      const nativeKeys = list.nativeKeys ?? [];
      if (previous !== revision || JSON.stringify(nativeKeys) !== JSON.stringify(snapshot.nativeKeys)
        || connections.length !== snapshot.connections.length || connections.some((row, i) => {
        const prior = snapshot.connections[i];
        return !prior || row.id !== prior.id || row.revision !== prior.revision || JSON.stringify(row.where) !== JSON.stringify(prior.where);
      })) remoteEpoch++;
      fetchedAt = Date.now();
      publish({ ...snapshot, preferences, connections, nativeKeys, hasData: true, loaded: true, loading: false, error: null });
    }).catch(() => {
      if (ticket !== generation || !isAccountReadCurrent(stamp)) return;
      remoteEpoch++;
      publish({ ...snapshot, loaded: false, loading: false, error: "Couldn’t refresh connections." });
    });
}

function refreshIfStale() {
  if (!snapshot.loading && Date.now() - fetchedAt > 15_000) refreshConnectionPreferences();
}

/** Whether the account has an API key of the person's own, from the read every other surface here shares. */
export async function readHasAccountKey(): Promise<boolean> {
  // A read runs only while someone listens.
  const release = subscribe(() => undefined);
  try {
    refreshIfStale();
    let joined: Promise<void>;
    do {
      joined = read;
      await joined;
    } while (joined !== read);
    if (!snapshot.loaded) throw new Error("Couldn’t load API keys.");
    return snapshot.connections.length > 0 || snapshot.nativeKeys.length > 0;
  } finally {
    release();
  }
}

/** Show an acknowledged edit immediately. The next list supersedes it, even
 * when a different computer has since removed the key or narrowed its scope. */
export function showConnectionWrite(id: string, row: ApiConnection | null) {
  const connections = snapshot.connections.filter(entry => entry.id !== id);
  if (row) connections.unshift(row);
  remoteEpoch++;
  generation++;
  publish({ ...snapshot, connections, loaded: false, loading: false });
  refreshConnectionPreferences();
}

// Serialize local edits against the last acknowledged revision. Never retry a
// rejected edit automatically against another computer's newer preferences.
function save(change: ConnectionChange, epoch: number): Promise<void> {
  const stamp = accountReadStamp();
  const pending = writes.then(async () => {
    if (snapshot.loading) await read;
    if (!stamp.scope || !isAccountReadCurrent(stamp) || !revision || !snapshot.loaded || epoch !== remoteEpoch) {
      throw new Error("Connections changed. Check your choice and try again.");
    }
    const started = generation;
    try {
      const result = await request({ action: "changePreference", revision, change });
      if (!isAccountReadCurrent(stamp)) throw new Error("Your account changed. Reopen Settings.");
      const preferences = readPreferences(result);
      const refresh = started !== generation;
      generation++;
      publish({ ...snapshot, preferences, loaded: !refresh, loading: false, error: null });
      if (refresh) refreshConnectionPreferences();
    } catch (error) {
      if (isAccountReadCurrent(stamp)) {
        revision = undefined;
        remoteEpoch++;
        publish({ ...snapshot, loaded: false });
        refreshConnectionPreferences();
      }
      throw error;
    }
  });
  // A refresh may complete while a switch is being saved. Keep launches
  // waiting until the last queued edit settles, including after a read.
  const queued = pending.catch(() => {});
  writes = queued;
  publish({ ...snapshot, saving: true });
  return pending.finally(() => {
    if (writes === queued) publish({ ...snapshot, saving: false });
  });
}

export function useConnectionPreferences() {
  const owner = useAccountScope();
  const state = useSyncExternalStore(subscribe, current);
  const epoch = remoteEpoch;
  useEffect(() => {
    if (!owner) return;
    refreshIfStale();
    window.addEventListener("focus", refreshIfStale);
    return () => window.removeEventListener("focus", refreshIfStale);
  }, [owner]);
  const change = useCallback((edit: ConnectionChange) => {
    if (!owner || owner !== accountScope()) return Promise.reject(new Error("Sign in to manage connections."));
    return save(edit, epoch);
  }, [owner, epoch]);
  // Also guard the time between rendering a control and using it.
  const isCurrent = useCallback(() => Boolean(owner && owner === accountScope()
    && epoch === remoteEpoch && snapshot.loaded && !snapshot.saving && snapshot === state), [owner, epoch, state]);
  return {
    ...state, loaded: state.loaded && !state.saving, loading: state.loading || state.saving,
    refresh: refreshConnectionPreferences, change, isCurrent,
  };
}
