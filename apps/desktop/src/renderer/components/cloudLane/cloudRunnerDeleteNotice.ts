import { useEffect, useReducer } from "react";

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
import { rootAppStoreApi } from "../../state/appStore";
import { botsSnapshot } from "../../state/botsStore";
import { savedChatIdsForLanes, savedChatLocationForSession } from "../../state/cloudSavedChats";
import { cachedSessionsNow } from "../../lib/sessionListCache";
import { personalCallResult } from "../personalChats/personalAgentChatApi";

type SessionLike = Pick<TerminalSessionSummary, "id" | "orchestrationParentSessionId" | "sideChatSessionId" | "spawnKind"> & {
  laneId?: string | null;
};

/**
 * Chats that own a borrowed computer and are in no list, such as a finished subagent; `readBorrowers` reads them.
 * `instanceId`: the cloud computer that answered, when one did.
 */
const readRows = new Map<string, { row: SessionLike; instanceId: string | null }>();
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
  const readOn = async ({ instanceId, read }: BorrowerReader) => {
    const asked = new Set<string>();
    let ids = missing;
    for (let step = 0; step < MAX_PARENT_STEPS && ids.length; step += 1) {
      for (const id of ids) asked.add(id);
      const rows = await Promise.all(ids.map(read));
      const parents = new Set<string>();
      for (const row of rows) {
        if (!row) continue;
        readRows.set(row.id, { row, instanceId });
        const parent = unwrapParentSessionId(row.orchestrationParentSessionId);
        if (parent && !listed.has(parent) && !asked.has(parent)) parents.add(parent);
      }
      ids = [...parents];
    }
  };
  const { crossMachineLanesByMachineId, projectBinding } = rootAppStoreApi.getState();
  const connected = Object.values(crossMachineLanesByMachineId).flatMap((slice) => (slice.online ? [slice.binding] : []));
  const machines = new Map([...bindings, projectBinding, ...connected].flatMap((binding) => (binding ? [[binding.key, binding] as const] : [])));
  const readers = [...[...machines.values()].map(projectReader), ...[...new Set(personalMachineIds)].map(personalReader)];
  const reads = readers.map((reader) => readOn(reader).catch((error: unknown) => {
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

/**
 * The sentence for a dialog that draws it itself. It does the same read, and says it again once the read is done or the
 * account's computers change.
 */
export function useBorrowedWarning(bindings: Bindings, warning: () => string | null): string | null {
  // `warning` reads the stores, which the compiler can't see: it would keep the first answer.
  "use no memo";

  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const { runners } = useAdeCloudLaneComputers();
  // The account's computers can be read after the dialog opened, and one can be borrowed meanwhile.
  const key = [
    ...new Set(bindings.map((binding) => binding?.key ?? "")),
    ...new Set(runners.map((runner) => runner.chatId).sort()),
  ].join("|");
  useEffect(() => {
    let open = true;
    void readBorrowers(bindings).then(() => { if (open) redraw(); });
    return () => { open = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return warning();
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
  for (const slice of Object.values(rootAppStoreApi.getState().crossMachineLanesByMachineId)) {
    const hostname = slice.binding?.kind === "remote" ? slice.binding.hostname : null;
    if (goes(adeCloudInstanceIdForMachine({ machineKey: slice.accountMachineKey ?? slice.machineId, targetId: slice.targetId, hostname }))) {
      for (const session of slice.sessions) ids.push(session.id);
    }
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
  const ofLead = expandWithDescendants(
    [leadId],
    sessions.filter((session) => unwrapParentSessionId(session.orchestrationParentSessionId) !== leadId
      || (going.leadComputerGone && savedChatLocationForSession(session.id)?.computerGone === true)),
  );
  const all = new Set([
    ...ofLead,
    ...expandWithDescendants(going.chatIds, sessions),
    ...chatIdsOfLanes(normalizedLaneIdSet(going.laneIds), new Set(going.instanceIds), sessions),
  ]);
  const borrowed = cloudRunnersForChats(all, runners);
  return cloudRunnerDeleteSentence(borrowed, borrowed.length === cloudRunnersForChats([leadId], runners).length ? "chat" : "chats");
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
