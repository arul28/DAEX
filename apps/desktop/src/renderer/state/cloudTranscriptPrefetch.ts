import type { OpenProjectBinding } from "../../shared/types/core";
import { isAccountAnsweredPin } from "../../shared/adeCloud/binding";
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
const PEER_MAC_PREFETCH_MAX_EVENTS = 250;
const PEER_MAC_PREFETCH_MAX_BYTES = 256_000;
const PEER_MAC_PREFETCH_MIN_INTERVAL_MS = 400;
const PEER_MAC_PREFETCH_MAX_CONCURRENT = 2;
let lastPeerMacPrefetchAtMs = 0;
let activePeerMacPrefetches = 0;

registerAccountOwnedCache("cloudTranscriptPrefetch", () => {
  inFlightPrefetches.clear();
  lastPeerMacPrefetchAtMs = 0;
  activePeerMacPrefetches = 0;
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
    const location = savedChatLocation(pin, sessionId, isMachineOnline)
      ?? savedChatLocationForSession(sessionId);
    if (location && typeof read === "function") {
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
          source: "saved",
          model: cachedModelFromSessionSummary(summary),
        });
      } catch {
        // Best-effort prefetch: failures stay silent.
      }
      return;
    }

    // Online live peer-Mac / awake remote chat hover prefetch: fetch a small
    // tail (deduped & throttled) so clicking a hovered remote chat paints
    // instantly. Strictly requires `online === true` so sleeping DAEX Cloud
    // computers are NEVER dialed or woken.
    if (
      pin?.kind !== "remote"
      || isAccountAnsweredPin(pin)
      || !pin.targetId
      || !isMachineOnline(pin.targetId)
    ) {
      return;
    }
    const getEventHistory = window.ade?.agentChat?.getEventHistory;
    if (typeof getEventHistory !== "function") return;
    const now = Date.now();
    if (
      activePeerMacPrefetches >= PEER_MAC_PREFETCH_MAX_CONCURRENT
      || now - lastPeerMacPrefetchAtMs < PEER_MAC_PREFETCH_MIN_INTERVAL_MS
    ) {
      return;
    }
    lastPeerMacPrefetchAtMs = now;
    activePeerMacPrefetches += 1;
    const stamp = accountReadStamp();
    try {
      const snapshot = await getEventHistory({
        sessionId,
        maxEvents: PEER_MAC_PREFETCH_MAX_EVENTS,
        maxBytes: PEER_MAC_PREFETCH_MAX_BYTES,
        includeLeadingMessage: true,
      }, pin);
      if (
        !snapshot
        || snapshot.sessionId !== sessionId
        || snapshot.unavailable === true
        || snapshot.sessionFound === false
        || !isAccountReadCurrent(stamp)
      ) {
        return;
      }
      if (peekCloudTranscriptDiskCache(sessionId)) return;
      const events = Array.isArray(snapshot.events) ? snapshot.events : [];
      if (events.length === 0) return;
      writeCloudTranscriptDiskCache(sessionId, {
        events,
        turnActive: false,
        historyCursor: snapshot.hasOlderHistory ? (snapshot.tailStartOffset ?? null) : 0,
        headTrimmed: snapshot.hasOlderHistory === true,
        tailEndOffset: typeof snapshot.tailEndOffset === "number" ? snapshot.tailEndOffset : null,
        historyGeneration: typeof snapshot.historyGeneration === "number" ? snapshot.historyGeneration : null,
        routeKey: pin.key,
        source: "prefetch",
      });
    } catch {
      // Best-effort prefetch: failures stay silent.
    } finally {
      activePeerMacPrefetches = Math.max(0, activePeerMacPrefetches - 1);
    }
  })().finally(() => {
    if (inFlightPrefetches.get(sessionId) === task) inFlightPrefetches.delete(sessionId);
  });

  inFlightPrefetches.set(sessionId, task);
  return task;
}
