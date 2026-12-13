import { openStartChatDraft } from "../../lib/workDraft";
import { selectActiveProjectStateKey, useAppStore, workViewStoreForProject } from "../../state/appStore";

/**
 * Open a new Work chat draft in the active project, under the key and in the
 * store that Work reads (a local project's view is keyed by its folder, not by
 * its binding key). Without this, an open chat stays selected and the Home
 * prompt waits for a draft that never mounts.
 */
export function openHomeWorkDraft(
  laneId: string,
  machineId: string | null,
  /** A remote or DAEX Cloud binding's key, which is its view key; else the active project's. */
  remoteBindingKey?: string | null,
): boolean {
  const key = remoteBindingKey?.trim() || selectActiveProjectStateKey(useAppStore.getState());
  if (!key) return false;
  openStartChatDraft(workViewStoreForProject(key).getState().setWorkViewState, key, laneId, machineId);
  return true;
}
