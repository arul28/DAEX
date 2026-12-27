import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { laneDeleteLoss, readLaneDeleteWork, type LaneDeletePick } from "../lanes/laneDelete/laneDeletePlan";
import { deleteAtRest, deleteChatOrThrow, releaseChatFromParentOrThrow } from "../terminals/sessionLifecycleActions";
import {
  buildLeadLaneRows, parentOf, readLeadSource, requireSource, withinCheck,
  type LeadLaneRow, type LeadRowChat, type LeadSource,
} from "./deleteLeadPlan";

export const chatKey = (row: LeadLaneRow, id: string) => JSON.stringify([row.key, id]);

export type LeadProgress = {
  lanes: Set<string>;
  chats: Set<string>;
  released: Set<string>;
};

export function leadProgress(): LeadProgress {
  return { lanes: new Set(), chats: new Set(), released: new Set() };
}

/** Snapshot the actual losses, including the folder-only case where the branch stays. */
async function verifyWork(pick: LaneDeletePick) {
  const { target, work, choices } = pick;
  const fresh = await withinCheck(readLaneDeleteWork(target));
  const losses = (answer: typeof work) => laneDeleteLoss(target, answer, choices)
    .map(({ kind, laneId, branchRef, dirty, files, ahead, reason }) =>
      JSON.stringify([kind, laneId, branchRef, dirty, files, ahead, reason])).sort();
  if ((fresh.unchecked && (!work.unchecked || !work.asleep || !fresh.asleep))
    || fresh.restedAt !== work.restedAt || fresh.asleep !== work.asleep
    || (work.copyKept && !fresh.copyKept) || fresh.running > work.running
    || (choices.keepChats && !fresh.canKeepChats)
    || (target.place.kind === "local" && (fresh.checkedBranchRef !== target.branchRef
      || (work.canBindBranch && !fresh.canBindBranch)))
    || JSON.stringify(losses(fresh)) !== JSON.stringify(losses(work))) {
    throw new Error(`The work or computer for ${target.laneName} changed or couldn't be checked. Review it before trying again.`);
  }
}

/** A click can shrink as parts finish, but no asynchronous read can add to its authority. */
export function leadAttempt(input: {
  lead: TerminalSessionSummary;
  pin: OpenProjectBinding;
  sources: readonly LeadSource[];
  rows: readonly LeadLaneRow[];
  current: () => readonly LeadSource[];
  picks: readonly LaneDeletePick[];
  selected: ReadonlySet<string>;
  locked: ReadonlyMap<string, string>;
  progress: LeadProgress;
  protectedComputers: ReadonlySet<LeadSource>;
  deleteLead: () => Promise<void>;
}) {
  const { lead, pin, rows, sources, current, selected, locked, progress } = input;
  const own = rows.find((row) => row.own)!;
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const seen = new Set(rows.flatMap((row) => row.chats.map(({ session }) => chatKey(row, session.id))));
  const added = new Map<string, Map<string, TerminalSessionSummary>>();
  const going = new Set([lead.id, ...rows.flatMap((row) => row.chats
    .filter(({ session }) => selected.has(chatKey(row, session.id)) || progress.chats.has(chatKey(row, session.id)))
    .map(({ session }) => session.id))]);
  const finished = (row: LeadLaneRow, chat: LeadRowChat) => progress.chats.has(chatKey(row, chat.session.id));

  // Always compare against the named lane, even if its original parent disappeared
  // during a partial delete. Retain the original ancestry to find new helpers too.
  async function verify(original: LeadSource, row?: LeadLaneRow, chat?: TerminalSessionSummary) {
    const { source, answer } = await readLeadSource(original, current);
    const merged = new Map(original.sessions.map((item) => [item.id, item]));
    for (const item of source.sessions) {
      // A release is an intended change. Retain its original edge for identifying
      // the lane and the subtree, even after the host has turned it into a peer.
      if (!row || !progress.released.has(chatKey(row, item.id))) merged.set(item.id, item);
    }
    const next = sources.map((entry) => entry === original ? { ...entry, sessions: [...merged.values()] } : entry);
    const discovered = buildLeadLaneRows(lead, pin, next);
    if (row && !discovered.some((entry) => entry.key === row.key && entry.kind === row.kind)) {
      throw new Error("The lane changed. Reopen Delete Lead.");
    }
    for (const entry of discovered) {
      if (entry.source.pin.key !== source.pin.key) continue;
      for (const { session } of entry.chats) {
        if (seen.has(chatKey(entry, session.id))) continue;
        if (original.sessions.some((item) => item.id === session.id)) {
          throw new Error("A chat moved or changed ownership. Reopen Delete Lead.");
        }
        const extras = added.get(source.pin.key) ?? new Map<string, TerminalSessionSummary>();
        extras.set(session.id, session);
        added.set(source.pin.key, extras);
      }
    }
    if (added.has(source.pin.key)) throw new Error("New chats arrived. Check them before trying again.");
    const fresh = new Map(answer.map((item) => [item.id, item]));
    const check = (expected: TerminalSessionSummary) => {
      const actual = fresh.get(expected.id);
      if (!actual || actual.laneId !== expected.laneId || (expected.id !== lead.id &&
        (actual.spawnKind !== "subagent" || parentOf(actual) !== parentOf(expected)))) {
        throw new Error("A chat moved or changed ownership. Reopen Delete Lead.");
      }
    };
    if (chat) check(chat);
    // A changed parent can bring a previously kept child into a saved cascade
    // even if every session ID is still present.
    for (const entry of rows) {
      if (entry.source !== original || (source.state === "live" && (entry !== row || chat))) continue;
      for (const { session, role } of entry.chats) {
        const key = chatKey(entry, session.id);
        if (role !== "crew" || progress.chats.has(key) || progress.released.has(key)) continue;
        if (source.state === "live" || fresh.has(session.id) || locked.has(key)) check(session);
      }
    }
    requireSource(original, current());
  }

  // A saved delete cascades across lanes. A deleted computer's copies can
  // include descendants on another deleted computer (sessionEdits.withSubagents).
  async function verifyChat(row: LeadLaneRow, session: TerminalSessionSummary) {
    const savedDelete = row.source.state === "gone" || (row.source.state === "asleep" && session.id !== lead.id);
    if (savedDelete) {
      if (!row.source.savedKey) throw new Error("The saved computer changed. Reopen Delete Lead.");
      await Promise.all(sources.filter((source) => source !== row.source && source.state === "gone")
        .map((source) => verify(source)));
    }
    await verify(row.source, row, session);
    if (savedDelete) {
      const now = current();
      for (const source of input.protectedComputers) requireSource(source, now);
      for (const source of sources) if (source.state === "gone") requireSource(source, now);
    }
  }

  async function removeChats(row: LeadLaneRow) {
    for (const chat of row.chats) {
      const { session } = chat;
      const key = chatKey(row, session.id);
      if (chat.role !== "crew" || finished(row, chat) || !selected.has(key) || locked.has(key)) continue;
      if (progress.released.has(key)) throw new Error("This chat has already been released.");
      await verifyChat(row, session);
      if (row.source.state === "live") {
        await deleteChatOrThrow(session.id, row.source.pin, { permanent: false, keepSubagents: true });
      } else {
        if (!await deleteAtRest(session.id, row.source.pin, row.source.state === "gone")) {
          throw new Error("The computer woke up. Reopen Delete Lead.");
        }
      }
      progress.chats.add(key);
      for (const [child, root] of locked) if (root === session.id) progress.chats.add(child);
    }
  }

  async function releaseKept(row: LeadLaneRow) {
    for (const { session, role } of row.chats) {
      const key = chatKey(row, session.id);
      if (role !== "crew" || !going.has(parentOf(session) ?? "") || progress.chats.has(key) || progress.released.has(key)) continue;
      await verify(row.source, row, session);
      await releaseChatFromParentOrThrow(session.id, row.source.pin);
      progress.released.add(key);
    }
  }

  const picks = input.picks.flatMap((pick): LaneDeletePick[] => {
    const row = byKey.get(pick.target.key)!;
    if (progress.lanes.has(row.key)) return [];
    if (pick.target.place.kind === "chats") {
      if (!row.chats.some((chat) => chat.role === "crew" && !locked.has(chatKey(row, chat.session.id)) && selected.has(chatKey(row, chat.session.id)))) return [];
      const place = { ...pick.target.place, remove: () => removeChats(row) };
      return [{ ...pick, target: { ...pick.target, place } }];
    }
    // The shared runner treats releases as best effort. Reuse the same result
    // at the final gate so a failed release can never become a successful Keep.
    let releasing: Promise<void> | undefined;
    const releaseChats = row.kind === "cloud" && row.source.state === "live" && pick.choices.keepChats
      ? () => releasing ??= releaseKept(row)
      : undefined;
    const beforeDelete = async () => {
      if (releaseChats) await releaseChats();
      if (!pick.choices.keepChats && row.chats.some(({ session }) => progress.released.has(chatKey(row, session.id)))) {
        throw new Error("A chat has already been released. Keep chats or untick this lane.");
      }
      requireSource(row.source, current());
      // Even a changed running count should reveal the new chats for review.
      try {
        await verifyWork(pick);
      } finally {
        await verify(row.source, row);
      }
    };
    const target = { ...pick.target, releaseChats, beforeDelete };
    return [{ ...pick, target }];
  });

  async function removeLead() {
    // Only release named helpers whose parent goes. Children of a kept chat
    // still belong to it. Never wake another computer to change a parent.
    for (const row of rows) {
      if (row.source.state !== "live" || progress.lanes.has(row.key)) continue;
      if (picks.some((pick) => pick.target.key === row.key && pick.target.place.kind !== "chats")) continue;
      await releaseKept(row);
    }
    await verifyChat(own, lead);
    await input.deleteLead();
  }
  return { picks, removeLead, added };
}
