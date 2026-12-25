import { useEffect, useSyncExternalStore } from "react";

import { cloudRunnerDeleteSentence, type CloudRunnerDeleteSubject } from "../../../shared/cloudRunnerDeleteWords";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { AgentChatSessionSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { sameMachineKey } from "../../../shared/machineAddress";
import {
  adeCloudCloudComputersNow,
  adeCloudInstanceIdForBinding,
  adeCloudInstanceIdForMachine,
  adeCloudLaneComputersNow,
  adeCloudRunnersNow,
  cloudRunnersForChats,
  useAdeCloudLaneComputers,
} from "../../state/adeCloudLaneIndex";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { rootAppStoreApi } from "../../state/appStore";
import { botsSnapshot } from "../../state/botsStore";
import { isSavedChatsPin, savedChatIdsForLanes, savedChatLocationForSession } from "../../state/cloudSavedChats";
import { subscribeCloudChatPlaces } from "../../state/knownCloudChat";
import { cachedSessionsNow } from "../../lib/sessionListCache";
import { personalCallResult } from "../personalChats/personalAgentChatApi";

type SessionLike = Pick<TerminalSessionSummary, "id" | "orchestrationParentSessionId" | "sideChatSessionId" | "sideChatParentSessionId" | "spawnKind"> & {
  laneId?: string | null;
};

/**
 * Chats that own a borrowed computer and are in no list, such as a finished subagent; `readBorrowers` reads them.
 * `instanceId`: the cloud computer that answered, when one did.
 */
const readRows = new Map<string, { row: SessionLike; instanceId: string | null }>();
const readListeners = new Set<() => void>();
const BORROWER_READ_MS = 2_000;
const MAX_PARENT_STEPS = 4;
registerAccountOwnedCache("cloud-borrowers", () => readRows.clear());

/** The rows the window's session lists hold, on any machine. */
function listedSessions(): SessionLike[] {
  return [...cachedSessionsNow(), ...otherMachines().flatMap((entry) => entry.sessions)];
}

const otherMachines = () => Object.values(rootAppStoreApi.getState().crossMachineLanesByMachineId);

/** The cloud computer another machine of the account is, when it is one. */
function cloudInstanceIdOf(machine: ReturnType<typeof otherMachines>[number]): string | null {
  const hostname = machine.binding?.kind === "remote" ? machine.binding.hostname : null;
  return adeCloudInstanceIdForMachine({ machineKey: machine.accountMachineKey ?? machine.machineId, targetId: machine.targetId, hostname });
}

/** Each chat once: a listed row first, then one read for a question, then what the caller knows. */
function allKnownSessions(extraSessions?: Iterable<SessionLike> | null): SessionLike[] {
  const byId = new Map<string, SessionLike>();
  for (const session of [...listedSessions(), ...[...readRows.values()].map((read) => read.row), ...(extraSessions ?? [])]) {
    if (session.id && !byId.has(session.id)) byId.set(session.id, session);
  }
  return [...byId.values()];
}

type Bindings = readonly (OpenProjectBinding | null | undefined)[];
/** The computers whose Chats page holds the chats; null is this window's own. */
type PersonalMachineIds = readonly (string | null)[];

type BorrowerReader = { instanceId: string | null; read: (chatId: string) => Promise<SessionLike | null> };

/** A project's chats, where this binding points. */
function projectReader(binding: OpenProjectBinding): BorrowerReader {
  return { instanceId: adeCloudInstanceIdForBinding(binding), read: (chatId) => window.ade.sessions.get(chatId, binding) };
}

/** The chats with no project of one computer. It asks for the row alone, so the chat stays as it is. */
function personalReader(machineId: string | null): BorrowerReader {
  return {
    instanceId: machineId ? adeCloudInstanceIdForMachine({ machineKey: machineId, targetId: machineId }) : null,
    read: async (chatId) => {
      try {
        const answer = await window.ade.personalChats.call({ action: "getSummary", args: { sessionId: chatId } }, machineId ? { machineId } : undefined);
        const chat = personalCallResult<AgentChatSessionSummary | null>(answer);
        return chat ? { ...chat, id: chat.sessionId } : null;
      } catch (error) {
        // A chat of another computer, or of a project.
        if (/was not found/i.test(error instanceof Error ? error.message : String(error))) return null;
        throw error;
      }
    },
  };
}

/**
 * Reads the chats that own a borrowed computer and that no list holds (the lists leave out finished subagents), with
 * their parents: on these computers, on the tab's own, and on every other connected one, since a delete takes a chat's
 * subagents wherever they ran. It reads nothing when every owner is listed, wakes no computer and gives up after
 * 2 seconds.
 */
export async function readBorrowers(bindings: Bindings = [], personalMachineIds: PersonalMachineIds = []): Promise<void> {
  const owners = new Set(adeCloudRunnersNow().map((runner) => runner.chatId));
  if (!owners.size) return;
  // A row read before may have changed since: only a listed one is known.
  const listed = new Set(listedSessions().map((session) => session.id));
  const missing = [...owners].filter((id) => !listed.has(id));
  if (!missing.length) return;
  const connected = otherMachines().flatMap((machine) => (machine.online ? [machine.binding] : []));
  const machines = new Map([...bindings, rootAppStoreApi.getState().projectBinding, ...connected]
    // A computer at rest answers nothing, and its saved chats are listed.
    .flatMap((binding) => (binding && !isSavedChatsPin(binding) ? [[binding.key, binding] as const] : [])));
  const readers = [...[...machines.values()].map(projectReader), ...[...new Set(personalMachineIds)].map(personalReader)];
  const failed = new Set<BorrowerReader>();
  const asked = new Set<string>();
  // Every computer is asked for a parent too: a subagent can run on another one than its parent.
  const ask = async (ids: readonly string[], step: number): Promise<void> => {
    for (const id of ids) asked.add(id);
    await Promise.all(readers.flatMap((reader) => ids.map(async (id) => {
      let row: SessionLike | null = null;
      try {
        row = await reader.read(id);
      } catch (error) {
        if (!failed.has(reader)) console.warn("[cloud] reading a chat that borrowed a computer failed", error instanceof Error ? error.message : String(error));
        failed.add(reader);
      }
      if (!row) return;
      readRows.set(row.id, { row, instanceId: reader.instanceId });
      for (const listener of readListeners) listener();
      const parents = [unwrapParentSessionId(row.orchestrationParentSessionId), row.sideChatParentSessionId]
        .flatMap((parent) => (parent && !listed.has(parent) && !asked.has(parent) ? [parent] : []));
      if (parents.length && step < MAX_PARENT_STEPS) await ask(parents, step + 1);
    })));
  };
  let timer: number | undefined;
  await Promise.race([
    ask(missing, 1),
    new Promise<void>((resolve) => { timer = window.setTimeout(resolve, BORROWER_READ_MS); }),
  ]);
  window.clearTimeout(timer);
}

/** `readBorrowers` before these cloud computers are deleted: no list holds the chats with no project that live there. */
export function readBorrowersOnComputers(instanceIds: readonly (string | null | undefined)[]): Promise<void> {
  return readBorrowers([], personalMachinesOf(instanceIds));
}

function personalMachinesOf(instanceIds: readonly (string | null | undefined)[]): string[] {
  return otherMachines().flatMap((machine) => {
    const instanceId = machine.online ? cloudInstanceIdOf(machine) : null;
    return machine.targetId && instanceId && instanceIds.includes(instanceId) ? [machine.targetId] : [];
  });
}

let reading = false;

async function readOnce(read: () => Promise<void>): Promise<boolean> {
  if (reading) return false;
  reading = true;
  try {
    await read();
    return true;
  } finally {
    reading = false;
  }
}

/**
 * Wait for this before a delete question, so it can name what a finished subagent borrowed.
 * False: another question is still waiting for its answer (a double click), so ask nothing.
 */
export function readBorrowersOnce(...bindings: Bindings): Promise<boolean> {
  return readOnce(() => readBorrowers(bindings));
}

/** `readBorrowersOnce` for chats with no project, on the computers that hold them. */
export function readPersonalBorrowersOnce(machineIds: PersonalMachineIds): Promise<boolean> {
  return readOnce(() => readBorrowers([], machineIds));
}

function subscribeBorrowers(listener: () => void): () => void {
  readListeners.add(listener);
  const stop = subscribeCloudChatPlaces(listener);
  return () => {
    readListeners.delete(listener);
    stop();
  };
}

/**
 * The sentence for a dialog that draws it itself. It does the same read, and follows what this window learns while the
 * dialog is open: a slow answer, a list that arrives, a computer borrowed meanwhile. `instanceIds`: the cloud
 * computers it deletes.
 */
export function useBorrowedWarning(bindings: Bindings, warning: () => string | null, instanceIds: readonly (string | null | undefined)[] = []): string | null {
  const { runners } = useAdeCloudLaneComputers();
  const key = [
    ...new Set(bindings.map((binding) => binding?.key ?? "")),
    ...instanceIds,
    ...new Set(runners.map((runner) => runner.chatId).sort()),
  ].join("|");
  useEffect(() => {
    void readBorrowers(bindings, personalMachinesOf(instanceIds));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return useSyncExternalStore(subscribeBorrowers, warning, warning);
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
      if (session.sideChatParentSessionId && ids.has(session.sideChatParentSessionId)) {
        ids.add(session.id);
        grew = true;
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
 * DAEX Cloud computers owned by chats in those lanes. `cloudLaneIds`: the lanes
 * that go with their own cloud computer, and so with every chat on it.
 */
export function borrowedRunnersWarningForLanes(
  laneIds: Iterable<string | null | undefined>,
  subject: "lane" | "lanes",
  extraSessions?: Iterable<SessionLike> | null,
  cloudLaneIds: readonly string[] = [],
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const cloudLanes = normalizedLaneIdSet(cloudLaneIds);
  const computers = new Set(adeCloudLaneComputersNow().filter((computer) => cloudLanes.has(computer.laneId)).map((computer) => computer.instanceId));
  const chats = chatIdsOfLanes(new Set([...normalizedLaneIdSet(laneIds), ...cloudLanes]), computers, allKnownSessions(extraSessions));
  return cloudRunnerDeleteSentence(cloudRunnersForChats(chats, runners), subject);
}

/** One warning for lanes and chats deleted together, so a computer both lead to is named once. */
export function borrowedRunnersWarningForLanesAndChats(
  laneIds: readonly string[],
  chatIds: readonly string[],
  extraSessions?: Iterable<SessionLike> | null,
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const sessions = allKnownSessions(extraSessions);
  const all = new Set([
    ...expandWithDescendants(chatIds, sessions),
    ...chatIdsOfLanes(normalizedLaneIdSet(laneIds), NO_COMPUTERS, sessions),
  ]);
  let subject: CloudRunnerDeleteSubject = "items";
  if (!laneIds.length) subject = chatIds.length === 1 ? "chat" : "chats";
  else if (!chatIds.length) subject = laneIds.length === 1 ? "lane" : "lanes";
  return cloudRunnerDeleteSentence(cloudRunnersForChats(all, runners), subject);
}

const NO_COMPUTERS: ReadonlySet<string> = new Set();

/** The chats that go with these lanes, and all those on these cloud computers. */
function chatIdsOfLanes(lanes: ReadonlySet<string>, instanceIds: ReadonlySet<string>, sessions: readonly SessionLike[]): Set<string> {
  const rootIds = [...savedChatIdsForLanes(lanes), ...chatIdsOnComputers(instanceIds)];
  for (const session of sessions) {
    if (session.laneId && lanes.has(session.laneId)) rootIds.push(session.id);
  }
  return expandWithDescendants(rootIds, sessions, lanes);
}

/** Every chat this window knows on these cloud computers: saved copies, listed and read chats, and the scouts that live there. */
function chatIdsOnComputers(instanceIds: ReadonlySet<string>): string[] {
  if (!instanceIds.size) return [];
  const machineKeys = [...adeCloudCloudComputersNow(), ...adeCloudLaneComputersNow()]
    .flatMap((computer) => (computer.machineKey && instanceIds.has(computer.instanceId) ? [computer.machineKey] : []));
  const goes = (instanceId: string | null | undefined) => instanceId != null && instanceIds.has(instanceId);
  const ids = savedChatIdsForLanes(new Set(), machineKeys);
  const { projectBinding } = rootAppStoreApi.getState();
  if (projectBinding && goes(adeCloudInstanceIdForBinding(projectBinding))) {
    for (const session of cachedSessionsNow(projectBinding.key)) ids.push(session.id);
  }
  for (const machine of otherMachines()) {
    if (goes(cloudInstanceIdOf(machine))) for (const session of machine.sessions) ids.push(session.id);
  }
  for (const { row, instanceId } of readRows.values()) if (goes(instanceId)) ids.push(row.id);
  for (const { home, status } of botsSnapshot().byId.values()) {
    if (home?.kind !== "cloud" || !status?.sessionId) continue;
    if (goes(home.instanceId) || machineKeys.some((key) => sameMachineKey(key, home.machineKey))) ids.push(status.sessionId);
  }
  return ids;
}

/**
 * First-line warning for deleting a Lead. What it borrowed itself goes; what
 * its threads borrowed goes only with the threads (`chatIds`), lanes and cloud
 * computers (`laneIds`, `instanceIds`) the person chose to delete.
 * `leadComputerGone`: its computer was deleted before, so the threads saved
 * from that computer go with the Lead; those elsewhere stay.
 */
export function borrowedRunnersWarningForLead(
  leadId: string,
  going: { chatIds: readonly string[]; laneIds: readonly string[]; instanceIds: readonly string[]; leadComputerGone: boolean },
  extraSessions?: Iterable<SessionLike> | null,
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const sessions = allKnownSessions(extraSessions);
  const leadPlace = savedChatLocationForSession(leadId);
  const goesWithLead = (sessionId: string) => {
    const place = going.leadComputerGone ? savedChatLocationForSession(sessionId) : null;
    return place?.computerGone === true && (!leadPlace || sameMachineKey(place.machineKey, leadPlace.machineKey));
  };
  const ofLead = expandWithDescendants(
    [leadId],
    sessions.filter((session) => unwrapParentSessionId(session.orchestrationParentSessionId) !== leadId || goesWithLead(session.id)),
  );
  const all = new Set([
    ...ofLead,
    ...expandWithDescendants(going.chatIds, sessions),
    ...chatIdsOfLanes(normalizedLaneIdSet(going.laneIds), new Set(going.instanceIds), sessions),
  ]);
  const borrowed = cloudRunnersForChats(all, runners);
  const own = [leadId, sessions.find((session) => session.id === leadId)?.sideChatSessionId];
  return cloudRunnerDeleteSentence(borrowed, borrowed.length === cloudRunnersForChats(own, runners).length ? "chat" : "chats");
}

/** First-line warning for deleting one or more cloud computers by instance id, with a lane on them or not. */
export function borrowedRunnersWarningForCloudInstances(instanceIds: Iterable<string | null | undefined>): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const ids = new Set([...instanceIds].flatMap((id) => id?.trim() || []));
  if (ids.size === 0) return null;
  const lanes = new Set(adeCloudLaneComputersNow().filter((computer) => ids.has(computer.instanceId)).map((computer) => computer.laneId));
  const chats = chatIdsOfLanes(lanes, ids, allKnownSessions());
  let subject: CloudRunnerDeleteSubject = ids.size === 1 ? "computer" : "computers";
  if (lanes.size >= ids.size) subject = ids.size === 1 ? "lane" : "lanes";
  return cloudRunnerDeleteSentence(cloudRunnersForChats(chats, runners), subject);
}
