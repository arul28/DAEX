import { useEffect, useReducer } from "react";

import { cloudRunnerDeleteSentence, type CloudRunnerDeleteSubject } from "../../../shared/cloudRunnerDeleteWords";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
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

/** Chats that own a borrowed computer and are in no list, such as a finished subagent; `readBorrowers` reads them. */
const readRows = new Map<string, SessionLike>();
const BORROWER_READ_MS = 2_000;
const MAX_PARENT_STEPS = 4;

/** The rows the window's session lists hold, on any machine. */
function listedSessions(): SessionLike[] {
  const cross = Object.values(rootAppStoreApi.getState().crossMachineLanesByMachineId);
  return [...cachedSessionsNow(), ...cross.flatMap((entry) => entry.sessions)];
}

/** Each chat once: a listed row first, then one read for a question, then what the caller knows. */
function allKnownSessions(extraSessions?: Iterable<SessionLike> | null): SessionLike[] {
  const byId = new Map<string, SessionLike>();
  for (const session of [...listedSessions(), ...readRows.values(), ...(extraSessions ?? [])]) {
    if (session.id && !byId.has(session.id)) byId.set(session.id, session);
  }
  return [...byId.values()];
}

type Bindings = readonly (OpenProjectBinding | null | undefined)[];

/**
 * Reads, on these machines, the chats that own a borrowed computer and that no list holds (the lists leave out
 * finished subagents), with their parents. It reads nothing when every owner is listed, wakes no computer and
 * gives up after 2 seconds.
 */
export async function readBorrowers(bindings: Bindings): Promise<void> {
  const owners = new Set(adeCloudRunnersNow().map((runner) => runner.chatId));
  if (!owners.size) return;
  // A row read before may have changed since: only a listed one is known.
  const listed = new Set(listedSessions().map((session) => session.id));
  const missing = [...owners].filter((id) => !listed.has(id));
  if (!missing.length) return;
  const readOn = async (binding: OpenProjectBinding) => {
    const asked = new Set<string>();
    let ids = missing;
    for (let step = 0; step < MAX_PARENT_STEPS && ids.length; step += 1) {
      for (const id of ids) asked.add(id);
      const rows = await Promise.all(ids.map((id) => window.ade.sessions.get(id, binding)));
      const parents = new Set<string>();
      for (const row of rows) {
        if (!row) continue;
        readRows.set(row.id, row);
        const parent = unwrapParentSessionId(row.orchestrationParentSessionId);
        if (parent && !listed.has(parent) && !asked.has(parent)) parents.add(parent);
      }
      ids = [...parents];
    }
  };
  const machines = new Map(bindings.flatMap((binding) => (binding ? [[binding.key, binding] as const] : [])));
  const reads = [...machines.values()].map((binding) => readOn(binding).catch((error: unknown) => {
    console.warn("[cloud] reading the chats that borrowed a computer failed", error instanceof Error ? error.message : String(error));
  }));
  let timer: number | undefined;
  await Promise.race([
    Promise.all(reads),
    new Promise<void>((resolve) => { timer = window.setTimeout(resolve, BORROWER_READ_MS); }),
  ]);
  window.clearTimeout(timer);
}

let reading = false;

/**
 * Wait for this before a delete question, so it can name what a finished subagent on these machines borrowed.
 * False: another question is still waiting for its answer (a double click), so ask nothing.
 */
export async function readBorrowersOnce(...bindings: Bindings): Promise<boolean> {
  if (reading) return false;
  reading = true;
  try {
    await readBorrowers(bindings);
    return true;
  } finally {
    reading = false;
  }
}

/** The same read for a dialog that names the computers as it draws: draws again once they are read. */
export function useReadBorrowers(bindings: Bindings): void {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const key = [...new Set(bindings.map((binding) => binding?.key ?? ""))].join("|");
  useEffect(() => {
    let open = true;
    void readBorrowers(bindings).then(() => { if (open) redraw(); });
    return () => { open = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/** Where to read what the chats on these cloud computers borrowed: the computers themselves, and the tab's own. */
export function bindingsOfCloudInstances(instanceIds: Iterable<string | null | undefined>): Bindings {
  const ids = new Set(instanceIds);
  const laneIds = new Set(adeCloudLaneComputersNow().filter((computer) => ids.has(computer.instanceId)).map((computer) => computer.laneId));
  const { crossMachineLanesByMachineId, projectBinding } = rootAppStoreApi.getState();
  const slices = laneIds.size ? Object.values(crossMachineLanesByMachineId) : [];
  return [
    ...slices.filter((slice) => slice.lanes.some((lane) => laneIds.has(lane.id))).map((slice) => slice.binding),
    ...(laneIds.size ? [projectBinding] : []),
  ];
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
 * `scoutChatIds`: the chats of scouts that go; what they started in projects stays.
 */
export function borrowedRunnersWarningForChats(
  chatIds: Iterable<string | null | undefined>,
  subject: CloudRunnerDeleteSubject,
  extraSessions?: Iterable<SessionLike> | null,
  scoutChatIds: readonly (string | null | undefined)[] = [],
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const sessions = allKnownSessions(extraSessions);
  const expanded = expandWithDescendants(chatIds, sessions);
  for (const id of scoutChatIds) if (id) expanded.add(id);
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
