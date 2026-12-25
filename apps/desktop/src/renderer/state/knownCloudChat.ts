import { cachedSessionsNow } from "../lib/sessionListCache";
import { adeCloudLaneComputersNow, isAdeCloudComputer } from "./adeCloudLaneIndex";
import { rootAppStoreApi } from "./appStore";
import { savedChatLocationForSession } from "./cloudSavedChats";

/**
 * Whether `chatId` is known in this window's in-memory state to live on a DAEX
 * Cloud computer (used by Settings › DAEX Cloud to word a borrowed runner's
 * full-price reason accurately).
 */
export function isKnownCloudChatId(chatId: string | null | undefined): boolean {
  const id = chatId?.trim();
  if (!id) return false;
  if (savedChatLocationForSession(id) != null) return true;
  const cloudLaneIds = new Set(adeCloudLaneComputersNow().map((computer) => computer.laneId));
  if (cachedSessionsNow().some((session) => session.id === id && session.laneId != null && cloudLaneIds.has(session.laneId))) return true;
  const cross = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  for (const entry of Object.values(cross)) {
    const entryIsCloud = isAdeCloudComputer({
      machineKey: entry.machineId,
      targetId: entry.binding?.kind === "remote" ? entry.binding.targetId : null,
      hostname: entry.binding?.kind === "remote" ? entry.binding.hostname : null,
    });
    for (const session of entry.sessions) {
      if (session.id !== id) continue;
      if (entryIsCloud || (session.laneId != null && cloudLaneIds.has(session.laneId))) return true;
    }
  }
  return false;
}
