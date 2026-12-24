import type { AppNavigationTarget, OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import { rootAppStoreApi, selectActiveProjectRoot } from "../state/appStore";
import { navigateToAppTarget } from "./openExternal";

/**
 * Requests one pane makes of the Work surface: focus a session, or open its
 * context menu at a point. The chat actions pane uses both for a shell row —
 * the same handlers a right-click in the Work list runs, without threading the
 * list's whole prop surface (and its dialogs) into the pane.
 *
 * Events, not props, on purpose: the listeners live in `TerminalsPage`, which
 * already owns `focusSession` and the one `SessionContextMenu` for the whole
 * Work tab. A pane-mounted menu would be a second host with its own handlers,
 * which is exactly how two right-click menus drift apart.
 */

export type WorkSessionSelection = {
  sessionId: string;
  laneId: string | null;
  binding?: OpenProjectBinding;
  /** Project surface scope (`projectBinding.key ?? projectRoot`) that originated this focus request. */
  projectScopeKey?: string | null;
};

/** How long a select request waits for the Work tab to mount, and for its chat to load there. */
export const PENDING_SELECTION_TTL_MS = 30_000;
const MAX_PENDING_SELECTIONS = 16;
let pendingSelections: Array<{ selection: WorkSessionSelection; at: number }> = [];

function activeRootProjectScopeKey(): string | null {
  try {
    const state = rootAppStoreApi.getState();
    return state.projectBinding?.key?.trim() || selectActiveProjectRoot(state)?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Focus a session in the Work tab. The same contract `navigateToSpawnedChat`
 * uses, so a shell and a spawned chat cannot land in different places.
 *
 * Work mounts on its first visit, so from a window that has not shown it yet
 * (on Settings since it opened) nobody hears the request. Its listener marks
 * the event handled; an unheard request is kept for Work's mount
 * (`takePendingWorkSessionSelection`), for a short while only.
 */
export function focusWorkSession(
  sessionId: string | null | undefined,
  laneId?: string | null,
  binding?: OpenProjectBinding | null,
  projectScopeKey?: string | null,
): void {
  if (!sessionId) return;
  const resolvedScopeKey = projectScopeKey !== undefined
    ? (projectScopeKey?.trim() || null)
    : activeRootProjectScopeKey();
  const selection: WorkSessionSelection = {
    sessionId,
    laneId: laneId ?? null,
    ...(binding ? { binding } : {}),
    ...(resolvedScopeKey ? { projectScopeKey: resolvedScopeKey } : {}),
  };
  let heard = false;
  try {
    heard = !window.dispatchEvent(new CustomEvent("ade:work:select-session", { detail: selection, cancelable: true }));
  } catch {
    /* no-op */
  }
  if (heard) {
    if (resolvedScopeKey) {
      pendingSelections = pendingSelections.filter((entry) => entry.selection.projectScopeKey !== resolvedScopeKey);
    } else {
      pendingSelections = [];
    }
    return;
  }
  const now = Date.now();
  pendingSelections = pendingSelections.filter((entry) => (
    now - entry.at <= PENDING_SELECTION_TTL_MS
    && (!resolvedScopeKey || entry.selection.projectScopeKey !== resolvedScopeKey)
  ));
  pendingSelections.push({ selection, at: now });
  if (pendingSelections.length > MAX_PENDING_SELECTIONS) {
    pendingSelections = pendingSelections.slice(-MAX_PENDING_SELECTIONS);
  }
}

/**
 * The select request no Work tab heard, for the Work tab mounting now; once.
 * When `matches` is provided, only drains a matching project's pending request.
 */
export function takePendingWorkSessionSelection(
  matches?: (selection: WorkSessionSelection) => boolean,
): WorkSessionSelection | null {
  const now = Date.now();
  pendingSelections = pendingSelections.filter((entry) => now - entry.at <= PENDING_SELECTION_TTL_MS);
  if (!matches) {
    const latest = pendingSelections.pop();
    pendingSelections = [];
    return latest?.selection ?? null;
  }
  for (let i = pendingSelections.length - 1; i >= 0; i -= 1) {
    const candidate = pendingSelections[i]!;
    if (matches(candidate.selection)) {
      pendingSelections.splice(i, 1);
      return candidate.selection;
    }
  }
  return null;
}

/**
 * Opens a chat in Work on the machine it lives on. The chat can be seconds
 * old, so Work's list may not hold it yet: the select request loads it first
 * (a `?sessionId=` link would be dropped as unknown), the route the command
 * palette takes. Sent before Work's first mount, it waits for that mount.
 */
export function openChatInWork(chat: { chatSessionId: string; laneId: string }, pin: OpenProjectBinding | null): void {
  focusWorkSession(chat.chatSessionId, chat.laneId, pin);
  navigateToAppTarget({ kind: "work" });
}

/**
 * Navigates to an in-app target, switching back to its owning project tab first
 * when another warm `<ProjectSurface>` is currently in front.
 */
export async function openTargetInProject(
  target: AppNavigationTarget,
  projectBinding?: OpenProjectBinding | null,
): Promise<void> {
  if (projectBinding) {
    const store = rootAppStoreApi.getState();
    const activeKey = store.projectBinding?.key ?? null;
    if (activeKey !== projectBinding.key) {
      try {
        if (projectBinding.kind === "remote") {
          await store.switchRemoteProject(projectBinding.targetId, projectBinding.projectId);
        } else if (projectBinding.rootPath) {
          await store.switchProjectToPath(projectBinding.rootPath, { skipWorktreeGate: true });
        }
      } catch (error) {
        console.warn("[work] failed to switch to owning project before opening target", error);
        return;
      }
      if ((rootAppStoreApi.getState().projectBinding?.key ?? null) !== projectBinding.key) return;
    } else if (store.isNewTabOpen) {
      store.cancelNewTab();
    } else if (store.showWelcome) {
      store.setShowWelcome(false);
    }
  }
  navigateToAppTarget(target);
}

/**
 * Open the Work list's context menu for a session, at a viewport point. The
 * row travels with the request because the pane may be showing a session this
 * machine's list does not hold (a chat on another machine), and the menu needs
 * that row — not a lookup that would find nothing.
 */
export function openWorkSessionMenu(
  session: TerminalSessionSummary,
  point: { x: number; y: number },
  binding?: OpenProjectBinding | null,
): void {
  try {
    window.dispatchEvent(
      new CustomEvent("ade:work:open-session-menu", {
        detail: { session, x: point.x, y: point.y, ...(binding ? { binding } : {}) },
      }),
    );
  } catch {
    /* no-op */
  }
}
