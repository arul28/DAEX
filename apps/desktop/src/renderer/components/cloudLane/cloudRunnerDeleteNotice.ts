import { BRAND } from "../../../shared/brand";
import { CLOUD_MAC_NAME } from "../../../shared/cloudMac";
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

export type CloudRunnerDeleteSubject = "chat" | "chats" | "lane" | "lanes" | "scout" | "items";

const BORROWED_BY_PHRASE: Readonly<Record<CloudRunnerDeleteSubject, string>> = {
  chat: "this chat borrowed",
  chats: "these chats borrowed",
  lane: "this lane's chats borrowed",
  lanes: "these lanes' chats borrowed",
  scout: "this scout borrowed",
  items: "they borrowed",
};

/**
 * First-line warning for a delete confirm when deleting chats or lanes also
 * deletes borrowed DAEX Cloud computers. Null when none were borrowed.
 */
export function cloudRunnerDeleteSentence(
  runners: readonly Pick<AdeCloudRunnerComputer, "os">[],
  subject: CloudRunnerDeleteSubject,
): string | null {
  if (!runners.length) return null;
  const by = BORROWED_BY_PHRASE[subject];
  if (runners.length === 1) {
    const what = runners[0]!.os === "mac" ? `the ${CLOUD_MAC_NAME}` : `the ${BRAND.CLOUD_NAME} computer`;
    return `This also deletes ${what} ${by}. Anything saved only on it is gone.`;
  }
  const macCount = runners.filter((runner) => runner.os === "mac").length;
  const linuxCount = runners.length - macCount;
  const what = macCount === 1 && linuxCount === 1
    ? `the ${BRAND.CLOUD_NAME} computer and ${CLOUD_MAC_NAME}`
    : linuxCount === 0
      ? `the ${macCount} ${BRAND.CLOUD_NAME} Macs`
      : `the ${runners.length} ${BRAND.CLOUD_NAME} computers`;
  return `This also deletes ${what} ${by}. Anything saved only on them is gone.`;
}

/** Prefix a delete confirmation message with a borrowed-runner warning when present. */
export function withBorrowedLead(
  warning: string | null | undefined,
  message: string,
  separator = " ",
): string {
  return warning ? `${warning}${separator}${message}` : message;
}

type SessionLike = Pick<TerminalSessionSummary, "id" | "orchestrationParentSessionId" | "sideChatSessionId"> & {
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
): string | null {
  const runners = adeCloudRunnersNow();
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
