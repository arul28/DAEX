import { useEffect, useSyncExternalStore } from "react";

import { cloudRunnerDeleteSentence, runnersDeleteWarning, type CloudRunnerDeleteSubject } from "../../../shared/cloudRunnerDeleteWords";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { AgentChatSessionSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { sameMachineKey } from "../../../shared/machineAddress";
import {
  adeCloudInstanceIdForBinding,
  adeCloudInstanceIdForMachine,
  adeCloudLaneComputersNow,
  adeCloudLaneIndexRead,
  adeCloudRunnersNow,
  cloudRunnersForChats,
  cloudRunnersForLanes,
  subscribeAdeCloudLaneComputers,
  useAdeCloudLaneComputers,
} from "../../state/adeCloudLaneIndex";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { rootAppStoreApi } from "../../state/appStore";
import { isSavedChatsPin, savedChatIdsForLanes, savedChatLocationForSession, savedChatSession, subscribeSavedChatLocations } from "../../state/cloudSavedChats";
import { savedTerminalAddress, savedTerminalSession } from "../../state/cloudSavedTerminals";
import { cachedSessionsNow } from "../../lib/sessionListCache";
import { personalCallResult } from "../personalChats/personalAgentChatApi";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";

type SessionLike = Pick<TerminalSessionSummary, "id" | "orchestrationParentSessionId" | "sideChatSessionId" | "sideChatParentSessionId" | "spawnKind"> & {
  laneId?: string | null;
};

/** Chats that own a borrowed computer, or a parent of one, and are in no list, such as a finished subagent; `readBorrowers` reads them. */
const readRows = new Map<string, SessionLike>();
const readListeners = new Set<() => void>();
const BORROWER_READ_MS = 2_000;
const LANE_READ_MS = 5_000;
const MAX_PARENT_STEPS = 4;
/** Grows with each account change: a read that began before it keeps nothing. */
let accountReads = 0;
registerAccountOwnedCache("cloud-borrowers", () => {
  accountReads += 1;
  readRows.clear();
});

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

/** The id a computer is borrowed under: the row of a saved CLI session has an id of its own in the lists. */
const borrowerIdOf = (id: string): string => savedTerminalAddress(id)?.sessionId ?? id;

/** Each chat once, under the id it borrows with: a listed row first, then one read for a question, then what the caller knows. */
function allKnownSessions(extraSessions?: Iterable<SessionLike> | null): SessionLike[] {
  const byId = new Map<string, SessionLike>();
  for (const session of [...listedSessions(), ...readRows.values(), ...(extraSessions ?? [])]) {
    const id = borrowerIdOf(session.id);
    if (id && !byId.has(id)) byId.set(id, id === session.id ? session : { ...session, id });
  }
  return [...byId.values()];
}

type Bindings = readonly (OpenProjectBinding | null | undefined)[];
/** The computers whose Chats page holds the chats; null is this window's own. */
type PersonalMachineIds = readonly (string | null)[];

type BorrowerReader = (chatId: string) => Promise<SessionLike | null>;

/** A project's chats, where this binding points. */
function projectReader(binding: OpenProjectBinding): BorrowerReader {
  return (chatId) => window.ade.sessions.get(chatId, binding);
}

/** The chats with no project of one computer. It asks for the row alone, so the chat stays as it is. */
function personalReader(machineId: string | null): BorrowerReader {
  return async (chatId) => {
    try {
      const answer = await window.ade.personalChats.call({ action: "getSummary", args: { sessionId: chatId } }, machineId ? { machineId } : undefined);
      const chat = personalCallResult<AgentChatSessionSummary | null>(answer);
      return chat ? { ...chat, id: chat.sessionId } : null;
    } catch (error) {
      // A chat of another computer, or of a project.
      if (/was not found/i.test(error instanceof Error ? error.message : String(error))) return null;
      throw error;
    }
  };
}

/** The chats a row says are above it. */
const parentsOf = (row: SessionLike): string[] =>
  [unwrapParentSessionId(row.orchestrationParentSessionId), row.sideChatParentSessionId].flatMap((parent) => parent || []);

/** These chats, and the parents above them, down to the first ones that no list holds. */
function unlistedAbove(chatIds: Iterable<string>, listed: ReadonlyMap<string, SessionLike>): string[] {
  const unlisted: string[] = [];
  const queue = new Set(chatIds);
  // A set takes each chat once, and gives the ones added while it is read.
  for (const id of queue) {
    const row = listed.get(id);
    if (row) for (const parent of parentsOf(row)) queue.add(parent);
    else unlisted.push(id);
  }
  return unlisted;
}

/**
 * Reads the chats that own a borrowed computer, and the parents above them, that no list holds (the lists leave out
 * finished subagents): on these computers, on the tab's own, and on every other connected one, since a delete takes a
 * chat's subagents wherever they ran. It reads nothing when every one is listed, wakes no computer and gives up after
 * 2 seconds.
 */
export async function readBorrowers(bindings: Bindings = [], personalMachineIds: PersonalMachineIds = []): Promise<void> {
  const owners = new Set(adeCloudRunnersNow().flatMap((runner) => runner.chatId ? [runner.chatId] : []));
  if (!owners.size) return;
  // A row read before may have changed since: only a listed one is known, by the row `allKnownSessions` takes.
  const listed = new Map(listedSessions().reverse().map((session) => [borrowerIdOf(session.id), session]));
  const missing = unlistedAbove(owners, listed);
  if (!missing.length) return;
  const connected = otherMachines().flatMap((machine) => (machine.online ? [machine.binding] : []));
  const machines = new Map([...bindings, rootAppStoreApi.getState().projectBinding, ...connected]
    // A computer at rest answers nothing, and its saved chats are listed.
    .flatMap((binding) => (binding && !isSavedChatsPin(binding) ? [[binding.key, binding] as const] : [])));
  const readers = [...[...machines.values()].map(projectReader), ...[...new Set(personalMachineIds)].map(personalReader)];
  const failed = new Set<BorrowerReader>();
  const startedIn = accountReads;
  const asked = new Set<string>();
  // Every computer is asked for a parent too: a subagent can run on another one than its parent.
  const ask = async (ids: readonly string[], step: number): Promise<void> => {
    for (const id of ids) asked.add(id);
    await Promise.all(readers.flatMap((reader) => ids.map(async (id) => {
      let row: SessionLike | null = null;
      try {
        row = await reader(id);
      } catch (error) {
        if (!failed.has(reader)) console.warn("[cloud] reading a chat that borrowed a computer failed", error instanceof Error ? error.message : String(error));
        failed.add(reader);
      }
      if (!row || startedIn !== accountReads) return;
      readRows.set(row.id, row);
      for (const listener of readListeners) listener();
      const parents = unlistedAbove(parentsOf(row), listed).filter((parent) => !asked.has(parent));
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

/**
 * The first line of the question before the delete of a lane whose computer is gone; null when no borrowed computer
 * goes. It reads the lane's saved chats and CLI sessions from the account: this window's lists hold only the open
 * project's, and leave out the CLI sessions of a deleted computer. It reads nothing when no computer is borrowed, wakes
 * no computer and gives up after 5 seconds. `listed`: the lane's chats that the caller shows.
 */
export async function readWarningForLaneWithoutComputer(laneId: string, listed: Iterable<SessionLike> = []): Promise<string | null> {
  if (!adeCloudRunnersNow().length) return null;
  const sessions: SessionLike[] = [...listed];
  let complete = true;
  const failed = (error: unknown) => {
    complete = false;
    console.warn("[cloud] reading the saved chats of a lane failed", error instanceof Error ? error.message : String(error));
  };
  let inTime = true;
  const readPages = async (readPage: (cursor: string | null) => Promise<string | null>): Promise<void> => {
    try {
      for (let cursor = await readPage(null); cursor && inTime;) cursor = await readPage(cursor);
    } catch (error) {
      failed(error);
    }
  };
  let timer: number | undefined;
  await Promise.race([
    Promise.all([
      readPages(async (cursor) => {
        const list = await window.ade.cloud?.savedChats?.list({ laneId, limit: 500, cursor });
        // The app answers a read that failed with null.
        if (!list) throw new Error("no answer");
        for (const row of list.chats) if (row.laneId === laneId) sessions.push(savedChatSession(row));
        return list.nextCursor ?? null;
      }),
      readPages(async (cursor) => {
        const list = await window.ade.adeCloud?.savedSessions({ laneId, cursor });
        if (!list) throw new Error("no answer");
        for (const row of list.sessions) if (row.laneId === laneId) sessions.push(savedTerminalSession(row));
        return list.nextCursor ?? null;
      }),
    ]),
    new Promise<void>((resolve) => { timer = window.setTimeout(() => { failed("too slow"); resolve(); }, LANE_READ_MS); }),
  ]);
  inTime = false;
  window.clearTimeout(timer);
  return runnersDeleteWarning(borrowedRunnersWarningForLanes([], "lane", sessions, [laneId]), !complete, "lane");
}

/** After a delete that can take borrowed computers with it: the account's list of computers says so now. */
export function readBorrowedComputersAgain(): void {
  if (adeCloudRunnersNow().length) void refreshCloudMachines();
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
  const stops = [subscribeSavedChatLocations, rootAppStoreApi.subscribe, subscribeAdeCloudLaneComputers].map((subscribe) => subscribe(listener));
  return () => {
    readListeners.delete(listener);
    for (const stop of stops) stop();
  };
}

/**
 * The sentence for a dialog that draws it itself. It does the same read, and follows what this window learns while the
 * dialog is open: a slow answer, a list that arrives, a computer borrowed meanwhile.
 */
export function useBorrowedWarning(bindings: Bindings, warning: () => string | null): string | null {
  const { runners } = useAdeCloudLaneComputers();
  const key = [
    ...new Set(bindings.map((binding) => binding?.key ?? "")),
    ...new Set(runners.flatMap((runner) => runner.chatId ? [runner.chatId] : []).sort()),
  ].join("|");
  useEffect(() => {
    void readBorrowers(bindings);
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
    if (id) ids.add(borrowerIdOf(id));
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
 * that go with their own cloud computer, or lost it before: every chat on it goes.
 */
export function borrowedRunnersWarningForLanes(
  laneIds: Iterable<string | null | undefined>,
  subject: "lane" | "lanes",
  extraSessions?: Iterable<SessionLike> | null,
  cloudLaneIds: readonly string[] = [],
): string | null {
  const runners = adeCloudRunnersNow();
  if (!runners.length) return null;
  const sessions = allKnownSessions(extraSessions);
  const cloudLanes = normalizedLaneIdSet(cloudLaneIds);
  const computers = new Set(adeCloudLaneComputersNow().filter((computer) => cloudLanes.has(computer.laneId)).map((computer) => computer.instanceId));
  const lanes = [...normalizedLaneIdSet(laneIds)].filter((laneId) => !cloudLanes.has(laneId));
  const chats = [...chatIdsOfLanes(new Set(lanes), sessions), ...chatIdsOfComputers(computers, cloudLanes, sessions)];
  return cloudRunnerDeleteSentence([...cloudRunnersForLanes([...lanes, ...cloudLanes], runners), ...cloudRunnersForChats(chats, runners)], subject);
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
    ...chatIdsOfLanes(normalizedLaneIdSet(laneIds), sessions),
  ]);
  let subject: CloudRunnerDeleteSubject = "items";
  if (!laneIds.length) subject = chatIds.length === 1 ? "chat" : "chats";
  else if (!chatIds.length) subject = laneIds.length === 1 ? "lane" : "lanes";
  return cloudRunnerDeleteSentence([...cloudRunnersForLanes(normalizedLaneIdSet(laneIds), runners), ...cloudRunnersForChats(all, runners)], subject);
}

/** The chats that go with these lanes, `alsoGoing` among them. Their computer can stay: a lane can be one of several on it. */
function chatIdsOfLanes(lanes: ReadonlySet<string>, sessions: readonly SessionLike[], alsoGoing: readonly string[] = []): Set<string> {
  const rootIds = [...savedChatIdsForLanes(lanes), ...alsoGoing];
  for (const session of sessions) {
    if (session.laneId && lanes.has(session.laneId)) rootIds.push(session.id);
  }
  return expandWithDescendants(rootIds, sessions, lanes);
}

/**
 * The chats that go with these cloud computers and their lanes (`lanes`; one whose computer went before too). One that
 * lives on a cloud computer that stays keeps what it borrowed, so it is left out, whatever this window's lists say of
 * it or of its parent.
 */
function chatIdsOfComputers(instanceIds: ReadonlySet<string>, lanes: ReadonlySet<string>, sessions: readonly SessionLike[]): Set<string> {
  const chats = chatIdsOfLanes(lanes, sessions, chatIdsOnComputers(instanceIds));
  // The copy from before this window opened can name a home that is gone by now: then one name too many is better.
  if (!adeCloudLaneIndexRead()) return chats;
  for (const { chatId, chatInstanceIds } of adeCloudRunnersNow()) {
    if (chatId && chatInstanceIds?.some((id) => !instanceIds.has(id))) chats.delete(chatId);
  }
  return chats;
}

/**
 * The borrowing chats that live on these cloud computers and on no other, as the server said with the list of
 * computers, and the ones the window's lists hold there: the server knows a chat after its first turn.
 */
function chatIdsOnComputers(instanceIds: ReadonlySet<string>): string[] {
  if (!instanceIds.size) return [];
  const goes = (instanceId: string | null) => instanceId != null && instanceIds.has(instanceId);
  // As `chatIdsOfComputers`: the copy from before this window opened can name a home that is gone by now.
  const read = adeCloudLaneIndexRead();
  const ids = adeCloudRunnersNow().flatMap(({ chatId, chatInstanceIds: homes = [] }) => (chatId && homes.some(goes) && (!read || homes.every(goes)) ? [chatId] : []));
  const { projectBinding } = rootAppStoreApi.getState();
  if (projectBinding && goes(adeCloudInstanceIdForBinding(projectBinding))) {
    for (const session of cachedSessionsNow(projectBinding.key)) ids.push(session.id);
  }
  for (const machine of otherMachines()) {
    if (goes(cloudInstanceIdOf(machine))) for (const session of machine.sessions) ids.push(session.id);
  }
  return ids;
}

/** The lanes that these cloud computers were made for. */
function lanesOfComputers(instanceIds: ReadonlySet<string>): Set<string> {
  return new Set(adeCloudLaneComputersNow().filter((computer) => instanceIds.has(computer.instanceId)).map((computer) => computer.laneId));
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
  const instanceIds = new Set(going.instanceIds);
  const cloudLanes = lanesOfComputers(instanceIds);
  const lanes = [...normalizedLaneIdSet(going.laneIds)].filter((laneId) => !cloudLanes.has(laneId));
  const all = new Set([
    ...ofLead,
    ...expandWithDescendants(going.chatIds, sessions),
    ...chatIdsOfLanes(new Set(lanes), sessions),
    ...chatIdsOfComputers(instanceIds, cloudLanes, sessions),
  ]);
  const shared = cloudRunnersForLanes([...lanes, ...cloudLanes], runners);
  const borrowed = cloudRunnersForChats(all, runners);
  if (shared.length) return cloudRunnerDeleteSentence([...shared, ...borrowed], "items");
  const own = [leadId, sessions.find((session) => session.id === leadId)?.sideChatSessionId];
  return cloudRunnerDeleteSentence(borrowed, borrowed.length === cloudRunnersForChats(own, runners).length ? "chat" : "chats");
}

/** First-line warning for deleting one or more cloud computers by instance id, with a lane on them or not: the borrowed ones that go besides these. */
export function borrowedRunnersWarningForCloudInstances(instanceIds: Iterable<string | null | undefined>): string | null {
  const ids = new Set([...instanceIds].flatMap((id) => id?.trim() || []));
  const runners = adeCloudRunnersNow().filter((runner) => !ids.has(runner.instanceId));
  if (!runners.length || ids.size === 0) return null;
  const lanes = lanesOfComputers(ids);
  const chats = chatIdsOfComputers(ids, lanes, allKnownSessions());
  let subject: CloudRunnerDeleteSubject = ids.size === 1 ? "computer" : "computers";
  if (lanes.size >= ids.size) subject = ids.size === 1 ? "lane" : "lanes";
  return cloudRunnerDeleteSentence([...cloudRunnersForLanes(lanes, runners), ...cloudRunnersForChats(chats, runners)], subject);
}
