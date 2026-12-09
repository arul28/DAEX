import { navigateToAppTarget } from "../../lib/openExternal";
import { openStartChatDraft } from "../../lib/workDraft";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import { useProjectDashboardStore } from "./projectDashboardLayout";

/**
 * Opens the current project's new-chat page with edit mode on. The way in from
 * Settings › Appearance and the command palette. False with no project open.
 */
export function openNewChatPageEditor(): boolean {
  const state = useAppStore.getState();
  const projectKey = selectActiveProjectStateKey(state);
  if (!projectKey || !state.project) return false;
  if (state.isNewTabOpen) state.cancelNewTab();
  useProjectDashboardStore.getState().requestEdit();
  openStartChatDraft(state.setWorkViewState, projectKey, "", null);
  navigateToAppTarget({ kind: "work" });
  return true;
}
