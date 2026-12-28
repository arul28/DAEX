import type { CloudSessionRow } from "../../../../account-directory/src/cloud/contract";
import { sameMachineKey } from "../../shared/machineAddress";
import type { TerminalSessionSummary } from "../../shared/types";
import { isChatToolType } from "../../shared/types/sessions";
import { normalizeSessionWorkGroup } from "../../shared/workGroups";
import type { CrossMachineMachineLanes, WorkProjectViewState } from "./appStore";

/**
 * Saved CLI and shell copies of an ADE Cloud computer that is not on, as Work
 * rows (`cloudSavedCopy`, no PTY). Pure, so the saved chats sync can list
 * them without the viewer (`components/terminals/SavedTerminalCopy.tsx`).
 */

/** Session ids of saved copies: never the id of a live terminal. */
export const SAVED_TERMINAL_PREFIX = "cloud-saved-terminal:";

/** The Work row for a saved CLI or shell copy. */
export function savedTerminalSession(row: CloudSessionRow): TerminalSessionSummary {
  const activity = row.lastActivityAt ?? new Date(row.updatedAt).toISOString();
  return {
    id: `${SAVED_TERMINAL_PREFIX}${row.machineKey}:${row.sessionId}`,
    laneId: row.laneId ?? "unknown",
    laneName: row.laneName ?? "Saved terminals",
    ptyId: null,
    tracked: row.kind === "cli",
    pinned: row.pinned === true,
    goal: null,
    toolType: (row.kind === "shell" ? "shell" : row.toolType ?? "shell") as TerminalSessionSummary["toolType"],
    title: row.title ?? (row.kind === "shell" ? "Shell" : "CLI"),
    // A CLI or shell that was still running when its cloud computer slept did
    // not finish: mark it disposed so nesting and status pills read Stopped.
    status: row.status === "running" ? "disposed" : "completed",
    // Its own start, so it keeps its place in the list; an older computer didn't save it.
    startedAt: row.startedAt ?? activity,
    ...(row.statusNote ? { statusNote: row.statusNote } : {}),
    endedAt: activity,
    exitCode: null,
    transcriptPath: "",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    lastActivityAt: activity,
    summary: null,
    resumeCommand: null,
    runtimeState: "idle",
    cloudSavedCopy: true,
    ...(row.settledAt ? { settledAt: row.settledAt } : {}),
    ...(row.snoozedUntil ? { snoozedUntil: row.snoozedUntil } : {}),
    workGroup: normalizeSessionWorkGroup(row.workGroup),
    ...(row.parentChatId && row.parentChatId !== row.sessionId ? { orchestrationParentSessionId: row.parentChatId } : {}),
    ...(row.spawnKind === "subagent" || row.spawnKind === "peer" ? { spawnKind: row.spawnKind } : {}),
    // A CLI has no takeover: a peer was started as one.
    ...(row.spawnKind === "peer" ? { reportingTakenOver: false } : {}),
    ...(row.chatSessionId ? { chatSessionId: row.chatSessionId } : {}),
  };
}

/** The computer and session of a saved terminal row, or null for any other row. */
export function savedTerminalAddress(sessionId: string): { machineKey: string; sessionId: string } | null {
  if (!sessionId.startsWith(SAVED_TERMINAL_PREFIX)) return null;
  const rest = sessionId.slice(SAVED_TERMINAL_PREFIX.length);
  const split = rest.indexOf(":");
  if (split <= 0 || split + 1 >= rest.length) return null;
  return { machineKey: rest.slice(0, split), sessionId: rest.slice(split + 1) };
}

export function isSavedTerminalSession(session: Pick<TerminalSessionSummary, "id" | "cloudSavedCopy">): boolean {
  return session.cloudSavedCopy === true && savedTerminalAddress(session.id) != null;
}

export type TerminalRoster = {
  sessionsById: ReadonlyMap<string, TerminalSessionSummary>;
  slices: readonly Pick<CrossMachineMachineLanes, "machineId" | "accountMachineKey" | "online" | "sessions">[];
  boundRemoteTargetId: string | null;
};

/** Remember the computer that listed each missing open terminal. A bound
 * computer can lose its pin several refreshes before the saved rows arrive. */
export function terminalTabSwaps(
  candidates: ReadonlySet<string | null | undefined>,
  current: TerminalRoster,
  previous: TerminalRoster | null,
  keyForTarget: (target: string) => string | null,
  machineOnline: (target: string) => boolean,
  missingOwners: Map<string, string>,
): Map<string, string> {
  const owner = (roster: TerminalRoster, id: string, requireOnline: boolean) => {
    const row = roster.sessionsById.get(id);
    if (!row || row.archivedAt || row.cloudSavedCopy || isChatToolType(row.toolType)) return null;
    const source = roster.slices.find((slice) => slice.sessions.includes(row));
    const target = source?.machineId ?? roster.boundRemoteTargetId;
    if (!target || (requireOnline && !(source?.online ?? machineOnline(target)))) return null;
    return source?.accountMachineKey ?? keyForTarget(target);
  };
  const swaps = new Map<string, string>();
  for (const id of missingOwners.keys()) {
    if (!candidates.has(id) || current.sessionsById.has(id)) missingOwners.delete(id);
  }
  for (const id of candidates) {
    if (!id) continue;
    const saved = savedTerminalAddress(id);
    if (saved) {
      // The live row can arrive before the copy drops.
      if (sameMachineKey(owner(current, saved.sessionId, true), saved.machineKey)) swaps.set(id, saved.sessionId);
    } else if (previous && !current.sessionsById.has(id)) {
      const key = owner(previous, id, false);
      if (key) missingOwners.set(id, key);
    }
  }
  if (missingOwners.size) {
    for (const row of current.sessionsById.values()) {
      if (!row.cloudSavedCopy || row.archivedAt) continue;
      const saved = savedTerminalAddress(row.id);
      if (saved && sameMachineKey(missingOwners.get(saved.sessionId), saved.machineKey)) {
        swaps.set(saved.sessionId, row.id);
        missingOwners.delete(saved.sessionId);
      }
    }
  }
  return swaps;
}

type TerminalTabs = Pick<WorkProjectViewState, "openItemIds" | "activeItemId" | "selectedItemId" | "gridSets">;

export function remapTerminalTabs<T extends TerminalTabs>(view: T, swaps: ReadonlyMap<string, string>): T {
  if (!swaps.size) return view;
  const remap = (id: string) => swaps.get(id) ?? id;
  const remapIds = (ids: string[]) => ids.some((id) => swaps.has(id)) ? [...new Set(ids.map(remap))] : ids;
  const openItemIds = remapIds(view.openItemIds);
  const activeItemId = view.activeItemId && remap(view.activeItemId);
  const selectedItemId = view.selectedItemId && remap(view.selectedItemId);
  let gridSets = view.gridSets;
  view.gridSets?.forEach((grid, index) => {
    const sessionIds = remapIds(grid.sessionIds);
    if (sessionIds === grid.sessionIds) return;
    if (gridSets === view.gridSets) gridSets = [...gridSets];
    gridSets[index] = { ...grid, sessionIds };
  });
  if (openItemIds === view.openItemIds && activeItemId === view.activeItemId
    && selectedItemId === view.selectedItemId && gridSets === view.gridSets) return view;
  return { ...view, openItemIds, activeItemId, selectedItemId, gridSets };
}
