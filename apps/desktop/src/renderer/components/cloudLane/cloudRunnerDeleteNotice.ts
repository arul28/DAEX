import type { TerminalSessionSummary } from "../../../shared/types";
import {
  adeCloudLaneComputersNow,
  adeCloudRunnersNow,
  cloudRunnerDeleteSentence,
  cloudRunnersForChats,
  isAdeCloudComputer,
  type AdeCloudRunnerComputer,
  type CloudRunnerDeleteSubject,
} from "../../state/adeCloudLaneIndex";
import { rootAppStoreApi } from "../../state/appStore";
import { savedChatIdsForLanes, savedChatLocationForSession } from "../../state/cloudSavedChats";
import { cachedSessionsNow } from "../../lib/sessionListCache";

type SessionLike = Pick<TerminalSessionSummary, "id" | "laneId" | "orchestrationParentSessionId" | "sideChatSessionId">;

function allKnownSessions(extraSessions?: Iterable<SessionLike> | null): SessionLike[] {
  const seen = new Set<string>();
  const out: SessionLike[] = [];
  const push = (session: SessionLike) => {
    if (!session.id || seen.has(session.id)) return;
    seen.add(session.id);
    out.push(session);
  };
  for (const session of cachedSessionsNow()) push(session);
  const cross = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  for (const entry of Object.values(cross)) {
    for (const session of entry.sessions) push(session);
  }
  if (extraSessions) {
    for (const session of extraSessions) push(session);
  }
  return out;
}

/** Expand a set of chat ids to include their side chats and descendant subagents. */
function expandWithDescendants(
  rootIds: Iterable<string | null | undefined>,
  sessions: readonly SessionLike[],
): Set<string> {
  const ids = new Set<string>();
  for (const raw of rootIds) {
    const id = raw?.trim();
    if (id) ids.add(id);
  }
  if (ids.size === 0) return ids;
  let grew = true;
  while (grew) {
    grew = false;
    for (const session of sessions) {
      if (ids.has(session.id)) {
        const side = session.sideChatSessionId?.trim();
        if (side && !ids.has(side)) {
          ids.add(side);
          grew = true;
        }
        continue;
      }
      const parent = session.orchestrationParentSessionId?.trim();
      if (parent && ids.has(parent)) {
        ids.add(session.id);
        grew = true;
      }
    }
  }
  return ids;
}

/** Normalize lane ids so foreign composite keys (`machineId:laneId`) match bare lane ids too. */
function normalizedLaneIdSet(laneIds: Iterable<string | null | undefined>): Set<string> {
  const out = new Set<string>();
  for (const raw of laneIds) {
    const id = raw?.trim();
    if (!id) continue;
    out.add(id);
    const sep = id.lastIndexOf(":");
    if (sep > 0 && sep < id.length - 1) out.add(id.slice(sep + 1));
  }
  return out;
}

/**
 * First-line warning for deleting one or more chats (or CLI sessions / scouts),
 * naming any live borrowed DAEX Cloud computers owned by them or their subagents.
 * Reads only the in-memory index; never blocks if the index hasn't loaded yet.
 */
export function borrowedRunnersWarningForChats(
  chatIds: Iterable<string | null | undefined>,
  subject: CloudRunnerDeleteSubject,
  extraSessions?: Iterable<SessionLike> | null,
  runners: readonly AdeCloudRunnerComputer[] = adeCloudRunnersNow(),
): string | null {
  if (!runners.length) return null;
  const sessions = allKnownSessions(extraSessions);
  const expanded = expandWithDescendants(chatIds, sessions);
  if (expanded.size === 0) return null;
  return cloudRunnerDeleteSentence(cloudRunnersForChats(expanded, runners), subject);
}

/**
 * First-line warning for deleting one or more lanes, naming any live borrowed
 * DAEX Cloud computers owned by chats in those lanes (or their subagents).
 */
export function borrowedRunnersWarningForLanes(
  laneIds: Iterable<string | null | undefined>,
  subject: "lane" | "lanes",
  extraSessions?: Iterable<SessionLike> | null,
  runners: readonly AdeCloudRunnerComputer[] = adeCloudRunnersNow(),
): string | null {
  if (!runners.length) return null;
  const lanes = normalizedLaneIdSet(laneIds);
  if (lanes.size === 0) return null;
  const sessions = allKnownSessions(extraSessions);
  const rootIds: string[] = [...savedChatIdsForLanes(lanes)];
  for (const session of sessions) {
    if (session.laneId && lanes.has(session.laneId)) rootIds.push(session.id);
  }
  if (rootIds.length === 0) return null;
  const expanded = expandWithDescendants(rootIds, sessions);
  return cloudRunnerDeleteSentence(cloudRunnersForChats(expanded, runners), subject);
}

/**
 * First-line warning for deleting one or more cloud lane computers by instance id.
 */
export function borrowedRunnersWarningForCloudInstances(
  instanceIds: Iterable<string | null | undefined>,
  subject: "lane" | "lanes",
  runners: readonly AdeCloudRunnerComputer[] = adeCloudRunnersNow(),
): string | null {
  if (!runners.length) return null;
  const ids = new Set<string>();
  for (const raw of instanceIds) {
    const id = raw?.trim();
    if (id) ids.add(id);
  }
  if (ids.size === 0) return null;
  const laneIds = adeCloudLaneComputersNow()
    .filter((computer) => ids.has(computer.instanceId))
    .map((computer) => computer.laneId);
  return borrowedRunnersWarningForLanes(laneIds, subject, null, runners);
}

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
