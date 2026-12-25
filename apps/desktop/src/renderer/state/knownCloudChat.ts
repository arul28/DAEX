import { useCallback, useMemo, useSyncExternalStore } from "react";
import { cachedSessionsNow } from "../lib/sessionListCache";
import { adeCloudLaneComputersNow, isAdeCloudComputer, subscribeAdeCloudLaneComputers } from "./adeCloudLaneIndex";
import { rootAppStoreApi } from "./appStore";
import { botsSnapshot, scoutOfChat, subscribeBots } from "./botsStore";
import { savedChatLocationForSession, subscribeSavedChatLocations } from "./cloudSavedChats";

/**
 * Whether `chatId` is known in this window's in-memory state to live on a DAEX
 * Cloud computer (used by Settings › DAEX Cloud to word a borrowed runner's
 * full-price reason accurately).
 */
function isKnownCloudChatId(chatId: string | null | undefined): boolean {
  const id = chatId?.trim();
  if (!id) return false;
  if (savedChatLocationForSession(id) != null) return true;
  const scout = scoutOfChat(id);
  if (scout) return botsSnapshot().byId.get(scout)?.home?.kind === "cloud";
  const cloudLaneIds = new Set(adeCloudLaneComputersNow().map((computer) => computer.laneId));
  if (cachedSessionsNow().some((session) => session.id === id && session.laneId != null && cloudLaneIds.has(session.laneId))) return true;
  const cross = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  for (const entry of Object.values(cross)) {
    const entryIsCloud = isAdeCloudComputer({
      machineKey: entry.accountMachineKey ?? entry.machineId,
      targetId: entry.targetId,
      hostname: entry.binding?.kind === "remote" ? entry.binding.hostname : null,
    });
    for (const session of entry.sessions) {
      if (session.id !== id) continue;
      if (entryIsCloud || (session.laneId != null && cloudLaneIds.has(session.laneId))) return true;
    }
  }
  return false;
}

/** Calls the listener when this window learns more about where its chats live. */
export function subscribeCloudChatPlaces(listener: () => void): () => void {
  const stops = [subscribeSavedChatLocations, rootAppStoreApi.subscribe, subscribeBots, subscribeAdeCloudLaneComputers].map((subscribe) => subscribe(listener));
  return () => { for (const stop of stops) stop(); };
}

/** Which of these chats are known to live on a DAEX Cloud computer, followed as the window's lists arrive. */
export function useKnownCloudChatIds(chatIds: readonly string[]): ReadonlySet<string> {
  const asked = chatIds.join("\n");
  const read = useCallback(() => asked.split("\n").filter(isKnownCloudChatId).join("\n"), [asked]);
  const known = useSyncExternalStore(subscribeCloudChatPlaces, read, read);
  return useMemo(() => new Set(known ? known.split("\n") : []), [known]);
}
