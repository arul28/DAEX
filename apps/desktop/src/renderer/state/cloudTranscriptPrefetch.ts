import type { OpenProjectBinding } from "../../shared/types/core";
import { THIS_MACHINE_ID } from "../../shared/machineIdentity";
import { isAccountReadCurrent, accountReadStamp } from "./accountScopedStorage";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { rootAppStoreApi } from "./appStore";
import {
  savedChatLocation,
  savedChatLocationForSession,
  savedChatSnapshot,
  savedChatSummary,
} from "./cloudSavedChats";
import {
  cachedModelFromSessionSummary,
  hydrateCloudTranscriptDiskCache,
  peekCloudTranscriptDiskCache,
  writeCloudTranscriptDiskCache,
} from "./cloudTranscriptDiskCache";

const inFlightPrefetches = new Map<string, Promise<void>>();

registerAccountOwnedCache("cloudTranscriptPrefetch", () => {
  inFlightPrefetches.clear();
});

const isMachineOnline = (machineId: string): boolean =>
  rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId]?.online === true;

/**
 * Whether `sessionId` belongs to a remote or DAEX Cloud machine (so it earns a
 * slot in the 60-session cloud transcript disk cache rather than letting local
 * SQLite chats evict cloud chats).
 */
export function isRemoteOrCloudChatSession(
  sessionId: string,
  pin?: OpenProjectBinding | null,
): boolean {
  if (!sessionId) return false;
  if (pin?.kind === "remote") return true;
  if (pin?.kind === "local") return false;
  if (savedChatLocationForSession(sessionId) != null) return true;
  const state = rootAppStoreApi.getState();
  const localEntry = state.crossMachineLanesByMachineId[THIS_MACHINE_ID];
  if (localEntry?.sessions.some((session) => session.id === sessionId)) return false;
  for (const [machineId, entry] of Object.entries(state.crossMachineLanesByMachineId)) {
    if (machineId === THIS_MACHINE_ID) continue;
    if (entry.sessions.some((session) => session.id === sessionId)) return true;
  }
  return state.projectBinding?.kind === "remote";
}

/**
 * Quietly warm the RAM hot mirror for a cloud chat on hover/focus (~150 ms
 * dwell) from IndexedDB or the account's saved cloud copy.
 *
 * INVARIANT: Never dials or wakes a sleeping DAEX Cloud computer.
 */
export function prefetchCloudChatTranscript(
  sessionId: string,
  pin?: OpenProjectBinding | null,
): Promise<void> {
  if (!sessionId) return Promise.resolve();
  if (peekCloudTranscriptDiskCache(sessionId)) return Promise.resolve();
  const existing = inFlightPrefetches.get(sessionId);
  if (existing) return existing;

  const task = (async () => {
    await hydrateCloudTranscriptDiskCache();
    if (peekCloudTranscriptDiskCache(sessionId)) return;

    const read = window.ade?.cloud?.savedChats?.read;
    if (typeof read !== "function") return;
    const location = savedChatLocation(pin, sessionId, isMachineOnline)
      ?? savedChatLocationForSession(sessionId);
    if (!location) return;

    const stamp = accountReadStamp();
    try {
      const page = await read({ machineKey: location.readMachineKey, chatId: location.chatId });
      if (!page || !isAccountReadCurrent(stamp)) return;
      // Do not overwrite a fresher live entry that landed while we fetched.
      if (peekCloudTranscriptDiskCache(sessionId)) return;
      const snapshot = savedChatSnapshot(page, sessionId);
      if (snapshot.events.length === 0) return;
      const resolvedLocation = page.chat ? { ...location, row: { ...location.row, ...page.chat } } : location;
      const summary = savedChatSummary(resolvedLocation);
      writeCloudTranscriptDiskCache(sessionId, {
        events: snapshot.events,
        turnActive: false,
        historyCursor: snapshot.hasOlderHistory ? (snapshot.tailStartOffset ?? null) : 0,
        headTrimmed: snapshot.hasOlderHistory === true,
        model: cachedModelFromSessionSummary(summary),
      });
    } catch {
      // Best-effort prefetch: failures stay silent.
    }
  })().finally(() => {
    if (inFlightPrefetches.get(sessionId) === task) inFlightPrefetches.delete(sessionId);
  });

  inFlightPrefetches.set(sessionId, task);
  return task;
}
