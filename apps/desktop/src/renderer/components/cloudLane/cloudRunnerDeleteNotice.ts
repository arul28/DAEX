import { cloudRunnerDeleteSentence, type CloudRunnerDeleteSubject } from "../../../shared/cloudRunnerDeleteWords";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { TerminalSessionSummary } from "../../../shared/types";
import {
  adeCloudLaneComputersNow,
  adeCloudRunnersNow,
  cloudRunnersForChats,
  type AdeCloudRunnerComputer,
} from "../../state/adeCloudLaneIndex";
import { rootAppStoreApi } from "../../state/appStore";
import { savedChatIdsForLanes } from "../../state/cloudSavedChats";
import { cachedSessionsNow } from "../../lib/sessionListCache";

type SessionLike = Pick<TerminalSessionSummary, "id" | "orchestrationParentSessionId" | "sideChatSessionId" | "spawnKind"> & {
  laneId?: string | null;
};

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

/**
 * These chats, their side chats and their subagents, as a delete takes them: not a thread released from its parent.
 * `inLanes`: the lanes that go; a subagent in another lane stays.
 */
function expandWithDescendants(
  rootIds: Iterable<string | null | undefined>,
  sessions: readonly SessionLike[],
  inLanes: ReadonlySet<string> | null = null,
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
      const parent = session.spawnKind === "subagent" ? unwrapParentSessionId(session.orchestrationParentSessionId) : null;
      const stays = inLanes != null && session.laneId != null && !inLanes.has(session.laneId);
      if (parent && ids.has(parent) && !stays) {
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
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const sessions = allKnownSessions(extraSessions);
  const expanded = expandWithDescendants(chatIds, sessions);
  if (expanded.size === 0) return null;
  return cloudRunnerDeleteSentence(cloudRunnersForChats(expanded, runners), subject);
}

/**
 * First-line warning for deleting one or more lanes, naming any live borrowed
 * DAEX Cloud computers owned by chats in those lanes. `machineKeys`: cloud
 * computers that go with everything they saved, in any lane.
 */
export function borrowedRunnersWarningForLanes(
  laneIds: Iterable<string | null | undefined>,
  subject: "lane" | "lanes",
  extraSessions?: Iterable<SessionLike> | null,
  runners: readonly AdeCloudRunnerComputer[] = adeCloudRunnersNow(),
  machineKeys: readonly string[] = [],
): string | null {
  if (!runners.length) return null;
  const lanes = normalizedLaneIdSet(laneIds);
  if (lanes.size === 0) return null;
  return cloudRunnerDeleteSentence(cloudRunnersForChats(chatIdsOfLanes(lanes, machineKeys, allKnownSessions(extraSessions)), runners), subject);
}

/** The chats that go with these lanes, and with all that these cloud computers saved. */
function chatIdsOfLanes(lanes: ReadonlySet<string>, machineKeys: readonly string[], sessions: readonly SessionLike[]): Set<string> {
  const rootIds: string[] = savedChatIdsForLanes(lanes, machineKeys);
  for (const session of sessions) {
    if (session.laneId && lanes.has(session.laneId)) rootIds.push(session.id);
  }
  return expandWithDescendants(rootIds, sessions, lanes);
}

/**
 * First-line warning for deleting a Lead. What it borrowed itself goes; what
 * its threads borrowed goes only with the threads (`chatIds`), lanes and cloud
 * computers (`laneIds`, `machineKeys`) the person chose to delete.
 */
export function borrowedRunnersWarningForLead(
  leadId: string,
  going: { chatIds: readonly string[]; laneIds: readonly string[]; machineKeys: readonly string[]; /** Its other threads stay. */ keepsThreads: boolean },
  extraSessions?: Iterable<SessionLike> | null,
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const sessions = allKnownSessions(extraSessions);
  const ofLead = expandWithDescendants(
    [leadId],
    going.keepsThreads ? sessions.filter((session) => unwrapParentSessionId(session.orchestrationParentSessionId) !== leadId) : sessions,
  );
  const all = new Set([
    ...ofLead,
    ...expandWithDescendants(going.chatIds, sessions),
    ...chatIdsOfLanes(normalizedLaneIdSet(going.laneIds), going.machineKeys, sessions),
  ]);
  const borrowed = cloudRunnersForChats(all, runners);
  return cloudRunnerDeleteSentence(borrowed, borrowed.length === cloudRunnersForChats([leadId], runners).length ? "chat" : "chats");
}

/**
 * First-line warning for deleting one or more cloud lane computers by instance id.
 */
export function borrowedRunnersWarningForCloudInstances(
  instanceIds: Iterable<string | null | undefined>,
  subject: "lane" | "lanes",
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const ids = new Set<string>();
  for (const raw of instanceIds) {
    const id = raw?.trim();
    if (id) ids.add(id);
  }
  if (ids.size === 0) return null;
  const computers = adeCloudLaneComputersNow().filter((computer) => ids.has(computer.instanceId));
  return borrowedRunnersWarningForLanes(
    computers.map((computer) => computer.laneId),
    subject,
    null,
    runners,
    computers.flatMap((computer) => computer.machineKey ?? []),
  );
}
