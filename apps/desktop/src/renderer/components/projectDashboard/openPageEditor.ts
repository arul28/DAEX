import { navigateToAppTarget } from "../../lib/openExternal";
import { noteNewDraftRequested } from "../../lib/draftLaunchJobs";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import { useProjectDashboardStore } from "./projectDashboardLayout";

/**
 * Opens the current project's new-chat page with edit mode on. The way in from
 * Settings › Appearance and the command palette. False with no project open.
 *
 * Only the open chat (and a leftover Tools pane) is set aside: the draft keeps its kind, lane and machine.
 */
export function openNewChatPageEditor(): boolean {
  const state = useAppStore.getState();
  const projectKey = selectActiveProjectStateKey(state);
  if (!projectKey || !state.project) return false;
  if (state.isNewTabOpen) state.cancelNewTab();
  useProjectDashboardStore.getState().requestEdit();
  // A send still on its way must not open its chat over the editor.
  noteNewDraftRequested(projectKey);
  state.setWorkViewState(projectKey, (prev) => ({ ...prev, activeItemId: null, selectedItemId: null, workSidebarOpen: false }));
  navigateToAppTarget({ kind: "work" });
  return true;
}
