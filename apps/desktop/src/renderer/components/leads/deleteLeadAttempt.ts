import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { isRemoteOutcomeUnknownError } from "../../../shared/runtimeErrors";
import { PartialSavedChatsSettleError } from "../../state/cloudSavedSessionEdits";
import { readLaneDeleteWork, type LaneDeletePick, type LaneDeleteWork } from "../lanes/laneDelete/laneDeletePlan";
import { comparePreflightWork } from "../lanes/laneDelete/laneDeleteRun";
import { deleteChatOrThrow, deleteManyAtRest, releaseChatFromParentOrThrow, type ChatDeleteRetryPreflight } from "../terminals/sessionLifecycleActions";
import {
  buildLeadLaneRows, parentOf, readConfirmedDeletedChatIds, readLeadSource, requireSource, withinCheck,
  type LeadLaneRow, type LeadRowChat, type LeadSource,
} from "./deleteLeadPlan";

export const chatKey = (row: LeadLaneRow, id: string) => JSON.stringify([row.key, id]);

export type LeadProgress = {
  lanes: Set<string>;
  chats: Set<string>;
  released: Set<string>;
  leadDeleted?: boolean;
};

export function leadProgress(): LeadProgress {
  return { lanes: new Set(), chats: new Set(), released: new Set(), leadDeleted: false };
}

class WorkCheckError extends Error {
  freshWork?: LaneDeleteWork;
  constructor(message: string, freshWork?: LaneDeleteWork) {
    super(message);
    this.freshWork = freshWork;
  }
}

/** Snapshot the actual losses, branch checkout match, and capabilities before destructive work. */
async function verifyWork(pick: LaneDeletePick): Promise<LaneDeleteWork> {
  const { target } = pick;
  const fresh = await withinCheck(readLaneDeleteWork(target, { throwOnReadError: target.place.kind === "local" }));
  const problem = comparePreflightWork(pick, fresh);
  if (problem) throw new WorkCheckError(problem, fresh);
  return fresh;
}

export type LeadPreflightResult = {
  ok: boolean;
  /** Per-row failure messages for rows blocked before destructive work started. */
  issues: Record<string, string>;
  /** Fresh work readings for rows checked during preflight. */
  freshWork: Record<string, LaneDeleteWork>;
  /** Lead-level error when the Lead's own computer or source failed preflight. */
  leadError?: string;
};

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
  /** True when deleting the Lead itself can go through saved-chats at rest without waking a sleeping cloud computer. */
  leadDeletesAtRest?: boolean;
  deleteLead: (beforeRetry?: () => Promise<void | ChatDeleteRetryPreflight>) => Promise<void>;
  /** Runs post-delete UI cleanup when `removeLead` reconciles an outcome-unknown Lead delete as already completed. */
  onLeadReconciledDeleted?: () => Promise<void> | void;
  /** Deletes the Lead's own worktree lane as the final step when the user selected it. */
  deleteOwnLane?: (pick: LaneDeletePick) => Promise<void>;
  /** `progress` has more in it. */
  onProgress?: () => void;
}) {
  const { lead, pin, rows, sources, current, selected, locked, progress } = input;
  const own = rows.find((row) => row.own)!;
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const seen = new Set(rows.flatMap((row) => row.chats.map(({ session }) => chatKey(row, session.id))));
  const added = new Map<string, Map<string, TerminalSessionSummary>>();
  const confirmedDeleted = new Set<string>();
  const going = new Set([lead.id, ...rows.flatMap((row) => row.chats
    .filter(({ session }) => selected.has(chatKey(row, session.id)) || progress.chats.has(chatKey(row, session.id)))
    .map(({ session }) => session.id))]);
  const isGoing = (id: string) =>
    going.has(id) || rows.some((entry) => progress.chats.has(chatKey(entry, id)));
  const finished = (row: LeadLaneRow, chat: LeadRowChat) =>
    progress.chats.has(chatKey(row, chat.session.id)) || confirmedDeleted.has(chatKey(row, chat.session.id));
  const selectedPickKeys = new Set<string>();

  function markConfirmedDeleted(row: LeadLaneRow, sessionId: string) {
    const key = chatKey(row, sessionId);
    confirmedDeleted.add(key);
    progress.chats.add(key);
    going.add(sessionId);
    input.onProgress?.();
  }

  /**
   * Verifies one expected chat against the authoritative session roster (`fresh`).
   * Distinguishes three cases when not intact:
   * - Present in `fresh` with changed lane/spawnKind/parent -> moved or changed ownership.
   * - Absent from `fresh` and confirmed in Recently Deleted -> already deleted (reconciled for helpers; stops if Lead).
   * - Absent from `fresh` and NOT confirmed in Recently Deleted -> missing/unverified (never acted on).
   */
  async function verifyExpectedChat(
    original: LeadSource,
    expectedRow: LeadLaneRow,
    expected: TerminalSessionSummary,
    fresh: ReadonlyMap<string, TerminalSessionSummary>,
    getDeletedIds: () => Promise<ReadonlySet<string> | null>,
    options?: { reconcileOnly?: boolean; allowAlreadyDeletedLead?: boolean },
  ): Promise<"live" | "already_deleted"> {
    const actual = fresh.get(expected.id);
    if (actual) {
      if (
        actual.laneId !== expected.laneId
        || (expected.id !== lead.id && (actual.spawnKind !== "subagent" || parentOf(actual) !== parentOf(expected)))
      ) {
        if (options?.reconcileOnly) return "live";
        throw new Error("A chat moved or changed ownership. Reopen Delete Lead.");
      }
      return "live";
    }
    const deletedIds = await getDeletedIds();
    if (deletedIds?.has(expected.id)) {
      if (expected.id === lead.id) {
        if (options?.reconcileOnly || options?.allowAlreadyDeletedLead || progress.leadDeleted) {
          progress.leadDeleted = true;
          return "already_deleted";
        }
        throw new Error("This Lead was already deleted.");
      }
      markConfirmedDeleted(expectedRow, expected.id);
      return "already_deleted";
    }
    if (options?.reconcileOnly) return "live";
    if (expected.id === lead.id) {
      throw new Error(`Couldn't find this Lead on ${original.name} to verify it. Reopen Delete Lead.`);
    }
    throw new Error(`A chat is no longer listed on ${original.name} and couldn't be confirmed as deleted. Reopen Delete Lead.`);
  }

  // Always compare against the named lane, even if its original parent disappeared
  // during a partial delete. Retain the original ancestry to find new helpers too.
  async function verify(
    original: LeadSource,
    row?: LeadLaneRow,
    chat?: TerminalSessionSummary,
    chats?: readonly TerminalSessionSummary[],
    options?: { allowAlreadyDeletedLead?: boolean },
  ) {
    const { source, answer } = await readLeadSource(original, current);
    const merged = new Map(original.sessions.map((item) => [item.id, item]));
    for (const item of source.sessions) {
      // A release is an intended change. Retain its original edge for identifying
      // the lane and the subtree, even after the host has turned it into a peer.
      const released = rows.some((entry) => entry.source === original && progress.released.has(chatKey(entry, item.id)));
      if (!released) merged.set(item.id, item);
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
    let deletedIdsPromise: Promise<ReadonlySet<string> | null> | null = null;
    const getDeletedIds = () => {
      if (!deletedIdsPromise) deletedIdsPromise = readConfirmedDeletedChatIds(original);
      return deletedIdsPromise;
    };
    const explicitChats = chats ?? (chat ? [chat] : null);
    if (explicitChats) {
      for (const item of explicitChats) {
        await verifyExpectedChat(original, row ?? own, item, fresh, getDeletedIds, options);
      }
    }
    // Check all relevant chats on this source.
    // - When verifying a single row on a live source (no specific chat): check that row's active crew chats.
    // - When verifying a whole source (preflight, `row == null && chat == null`): check the Lead (if on this source)
    //   and every active crew chat that will be deleted, released, or cascaded, while also reconciling any
    //   confirmed-deleted crew chats so pending counts never retain them.
    // - On non-live (saved/asleep/gone) sources: check across all rows on `original` because saved deletes cascade.
    const wholeSource = !row && !explicitChats;
    if (wholeSource && original === own.source) {
      await verifyExpectedChat(original, own, lead, fresh, getDeletedIds);
    }
    for (const entry of rows) {
      if (entry.source !== original || progress.lanes.has(entry.key)) continue;
      if (source.state === "live" && !wholeSource && (entry !== row || explicitChats != null)) continue;
      const inPick = selectedPickKeys.has(entry.key);
      for (const { session, role } of entry.chats) {
        const key = chatKey(entry, session.id);
        if (role !== "crew" || progress.chats.has(key) || confirmedDeleted.has(key) || progress.released.has(key)) continue;
        if (source.state === "live") {
          const willActOnChat = inPick
            ? (entry.kind !== "chats" || selected.has(key))
            : isGoing(parentOf(session) ?? "");
          if (willActOnChat) {
            await verifyExpectedChat(original, entry, session, fresh, getDeletedIds);
          } else if (wholeSource && !fresh.has(session.id)) {
            await verifyExpectedChat(original, entry, session, fresh, getDeletedIds, { reconcileOnly: true });
          }
        } else if (fresh.has(session.id) || locked.has(key)) {
          await verifyExpectedChat(original, entry, session, fresh, getDeletedIds);
        }
      }
    }
    requireSource(original, current());
  }

  /** True when a `gone` source still has any un-deleted chat or lane in this Lead's inventory. */
  function goneSourceHasRemainingWork(source: LeadSource): boolean {
    if (source.state !== "gone") return false;
    return rows.some((entry) =>
      entry.source === source
      && !progress.lanes.has(entry.key)
      && entry.chats.some((chat) =>
        (chat.role === "lead" ? !progress.leadDeleted : !finished(entry, chat)),
      ),
    );
  }

  // A saved delete cascades across lanes. A deleted computer's copies can
  // include descendants on another deleted computer (sessionEdits.withSubagents).
  async function verifyChatsForDelete(
    row: LeadLaneRow,
    targetChats: readonly TerminalSessionSummary[],
    savedDelete: boolean,
    options?: { allowAlreadyDeletedLead?: boolean },
  ) {
    if (savedDelete) {
      if (!row.source.savedKey) throw new Error("The saved computer changed. Reopen Delete Lead.");
      // Only require other `gone` sources that still have remaining work; deleting
      // the last saved child on a gone computer legitimately drops its synthetic source.
      await Promise.all(
        sources
          .filter((source) => source !== row.source && source.state === "gone" && goneSourceHasRemainingWork(source))
          .map((source) => verify(source)),
      );
    }
    await verify(row.source, row, undefined, targetChats, options);
    if (savedDelete) {
      const now = current();
      for (const source of input.protectedComputers) requireSource(source, now);
      for (const source of sources) {
        if (source.state === "gone" && goneSourceHasRemainingWork(source)) requireSource(source, now);
      }
    }
  }

  async function verifyChat(
    row: LeadLaneRow,
    session: TerminalSessionSummary,
    options?: { allowAlreadyDeletedLead?: boolean },
  ) {
    const savedDelete = row.source.state === "gone"
      || (row.source.state === "asleep" && (session.id !== lead.id || input.leadDeletesAtRest === true));
    await verifyChatsForDelete(row, [session], savedDelete, options);
  }

  function markChatDeletedWithLocked(row: LeadLaneRow, sessionId: string) {
    progress.chats.add(chatKey(row, sessionId));
    for (const [child, root] of locked) if (root === sessionId) progress.chats.add(child);
    input.onProgress?.();
  }

  /** Matches `/cloud/chats/:m/edits` server batch cap so every chunk re-verifies before sending. */
  const AT_REST_DELETE_BATCH_SIZE = 200;

  async function removeChats(row: LeadLaneRow) {
    const candidates = row.chats.filter((chat) => {
      const key = chatKey(row, chat.session.id);
      return chat.role === "crew" && !finished(row, chat) && selected.has(key) && !locked.has(key);
    });
    if (!candidates.length) return;
    for (const chat of candidates) {
      if (progress.released.has(chatKey(row, chat.session.id))) {
        throw new Error("This chat has already been released.");
      }
    }
    const savedDelete = row.source.state !== "live";
    if (!savedDelete) {
      // On live hosts, verify immediately before each delete so a chat moved or
      // released while an earlier chat was deleting is caught before acting on it.
      for (const chat of candidates) {
        if (finished(row, chat)) continue;
        await verifyChat(row, chat.session);
        if (finished(row, chat)) continue;
        await deleteChatOrThrow(chat.session.id, row.source.pin, {
          permanent: false,
          keepSubagents: true,
          beforeRetry: async () => {
            await verifyChat(row, chat.session);
            return finished(row, chat) ? "already_deleted" : "proceed";
          },
        });
        markChatDeletedWithLocked(row, chat.session.id);
      }
      return;
    }

    // For sleeping/gone cloud boxes, re-verify before each bounded batch (<=200 ids)
    // so waking computers, dropped protected computers, or moved chats halt before the next chunk.
    for (let start = 0; start < candidates.length; start += AT_REST_DELETE_BATCH_SIZE) {
      const chunk = candidates.slice(start, start + AT_REST_DELETE_BATCH_SIZE).filter((chat) => !finished(row, chat));
      if (!chunk.length) continue;
      await verifyChatsForDelete(row, chunk.map((chat) => chat.session), true);
      const remaining = chunk.filter((chat) => !finished(row, chat));
      if (!remaining.length) continue;
      const ids = remaining.map((chat) => chat.session.id);
      try {
        if (!await deleteManyAtRest(ids, row.source.pin, row.source.state === "gone")) {
          throw new Error("The computer woke up. Reopen Delete Lead.");
        }
      } catch (error) {
        if (error instanceof PartialSavedChatsSettleError) {
          for (const changedId of error.changed) markChatDeletedWithLocked(row, changedId);
        }
        throw error;
      }
      for (const id of ids) markChatDeletedWithLocked(row, id);
    }
  }

  async function releaseKept(row: LeadLaneRow) {
    for (const { session, role } of row.chats) {
      const key = chatKey(row, session.id);
      if (role !== "crew" || selected.has(key) || !isGoing(parentOf(session) ?? "") || progress.chats.has(key) || confirmedDeleted.has(key) || progress.released.has(key)) continue;
      await verify(row.source, row, session);
      // Never try to release a chat that was already confirmed deleted.
      if (progress.chats.has(key) || confirmedDeleted.has(key)) continue;
      await releaseChatFromParentOrThrow(session.id, row.source.pin);
      progress.released.add(key);
    }
  }

  let ownLanePick: LaneDeletePick | null = null;
  const picks = input.picks.flatMap((pick): LaneDeletePick[] => {
    const row = byKey.get(pick.target.key)!;
    if (progress.lanes.has(row.key)) return [];
    if (pick.target.place.kind === "chats") {
      if (!row.chats.some((chat) => chat.role === "crew" && !finished(row, chat) && !locked.has(chatKey(row, chat.session.id)) && selected.has(chatKey(row, chat.session.id)))) return [];
      selectedPickKeys.add(row.key);
      const place = { ...pick.target.place, remove: () => removeChats(row) };
      return [{ ...pick, target: { ...pick.target, place } }];
    }
    selectedPickKeys.add(row.key);
    // The runner verifies before releasing and again before each Cloud delete.
    const releaseChats = row.kind === "cloud" && row.source.state === "live" && pick.choices.keepChats
      ? () => releaseKept(row)
      : undefined;
    const beforeDelete = async () => {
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
    const wrapped = { ...pick, target: { ...pick.target, releaseChats, beforeDelete } };
    // Hold the Lead's own worktree lane out of child picks so it deletes LAST
    // (only after every other selected child lane succeeds).
    if (row.own && input.deleteOwnLane) {
      ownLanePick = wrapped;
      return [];
    }
    return [wrapped];
  });

  /**
   * Preflights EVERY selected lane and affected source before any destructive
   * deletion starts. Catches branch mismatches, new uncommitted files, new
   * commits, new chats, moved/missing chats, or changed computers while every
   * lane is still intact, and reconciles any chats confirmed already deleted.
   * Execution-time `beforeDelete` checks still run afterward for races.
   */
  async function preflight(): Promise<LeadPreflightResult> {
    const issues: Record<string, string> = {};
    const freshWork: Record<string, LaneDeleteWork> = {};
    let leadError: string | undefined;

    // 1. Check the Lead's own source, every source holding a selected target, and
    //    every live source holding unchecked rows whose chats would be released.
    const checkedSources = new Set<LeadSource>([own.source]);
    for (const pick of picks) {
      const row = byKey.get(pick.target.key);
      if (row) checkedSources.add(row.source);
    }
    for (const row of rows) {
      if (row.source.state !== "live" || progress.lanes.has(row.key)) continue;
      if (row.chats.some(({ session, role }) =>
        role === "crew" && !progress.chats.has(chatKey(row, session.id)) && !progress.released.has(chatKey(row, session.id))
        && isGoing(parentOf(session) ?? ""),
      )) {
        checkedSources.add(row.source);
      }
    }
    await Promise.all([...checkedSources].map(async (source) => {
      try {
        requireSource(source, current());
        await verify(source);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const affected = picks.filter((pick) => byKey.get(pick.target.key)?.source === source);
        if (affected.length) {
          for (const pick of affected) issues[pick.target.key] = text;
        } else {
          const sourceRows = rows.filter((row) => row.source === source && !progress.lanes.has(row.key));
          for (const row of sourceRows) issues[row.key] = text;
        }
        if (source === own.source || !affected.length) leadError = leadError ?? text;
      }
    }));

    // 1b. Verify protected cloud computers before any destructive delete starts so
    //     a gone/unverified protected computer never surfaces only at the final Lead step.
    if (input.protectedComputers.size > 0) {
      const now = current();
      for (const source of input.protectedComputers) {
        try {
          requireSource(source, now);
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          leadError = leadError ?? text;
        }
      }
    }

    // 2. Check every selected lane's live git checkout, branch match, and work risk
    //    (including the Lead's own worktree lane if selected).
    const lanePicks = [...picks, ...(ownLanePick ? [ownLanePick] : [])].filter((pick) => pick.target.place.kind !== "chats");
    await Promise.all(lanePicks.map(async (pick) => {
      const row = byKey.get(pick.target.key);
      if (!row) return;
      if (!pick.choices.keepChats && row.chats.some(({ session }) => progress.released.has(chatKey(row, session.id)))) {
        issues[pick.target.key] = "A chat has already been released. Keep chats or untick this lane.";
        return;
      }
      try {
        freshWork[pick.target.key] = await verifyWork(pick);
      } catch (error) {
        if (error instanceof WorkCheckError && error.freshWork) {
          freshWork[pick.target.key] = error.freshWork;
        }
        issues[pick.target.key] = error instanceof Error ? error.message : String(error);
      }
    }));

    const ok = !leadError && Object.keys(issues).length === 0 && added.size === 0;
    return { ok, issues, freshWork, ...(leadError ? { leadError } : {}) };
  }

  /**
   * Reconciles chats on live sources that were already deleted on the owning
   * computer (for example after a partial delete or lost remote reply) by
   * cross-checking the authoritative session list with Recently Deleted.
   * Only marks exact IDs confirmed in Recently Deleted; never touches ambiguous,
   * live, moved, or newly added chats. Best-effort and never throws.
   */
  async function reconcileConfirmedDeleted(): Promise<number> {
    const beforeCount = confirmedDeleted.size + (progress.leadDeleted ? 1 : 0);
    const liveSources = new Set<LeadSource>();
    if (own.source.state === "live" && !progress.leadDeleted && !progress.lanes.has(own.key)) {
      liveSources.add(own.source);
    }
    for (const row of rows) {
      if (row.source.state !== "live" || progress.lanes.has(row.key)) continue;
      if (row.chats.some((chat) => chat.role === "crew" && !finished(row, chat))) {
        liveSources.add(row.source);
      }
    }
    await Promise.all([...liveSources].map(async (source) => {
      try {
        const { answer } = await readLeadSource(source, current);
        const liveIds = new Set(answer.map((item) => item.id));
        const missing: Array<{ row: LeadLaneRow; id: string; isLead?: boolean }> = [];
        if (source === own.source && !progress.leadDeleted && !progress.lanes.has(own.key) && !liveIds.has(lead.id)) {
          missing.push({ row: own, id: lead.id, isLead: true });
        }
        for (const row of rows) {
          if (row.source !== source || progress.lanes.has(row.key)) continue;
          for (const chat of row.chats) {
            if (chat.role !== "crew" || finished(row, chat)) continue;
            if (!liveIds.has(chat.session.id)) missing.push({ row, id: chat.session.id });
          }
        }
        if (!missing.length) return;
        const deletedIds = await readConfirmedDeletedChatIds(source);
        if (!deletedIds) return;
        for (const item of missing) {
          if (!deletedIds.has(item.id)) continue;
          if (item.isLead) progress.leadDeleted = true;
          else markConfirmedDeleted(item.row, item.id);
        }
      } catch (error) {
        // Best-effort reconciliation; next preflight/verify will still enforce strict checks.
        console.warn("[leads] reconciling confirmed-deleted chats after partial attempt failed", error);
      }
    }));
    return (confirmedDeleted.size + (progress.leadDeleted ? 1 : 0)) - beforeCount;
  }

  async function removeLead() {
    if (progress.leadDeleted) return;
    // If the Lead's own worktree lane stays, delete any individually ticked
    // helper chats inside it BEFORE releasing remaining unselected helpers.
    if (!ownLanePick && own.kind !== "chats" && !progress.lanes.has(own.key)) {
      await removeChats(own);
    }
    // Only release named helpers whose parent goes and that were NOT ticked
    // for deletion. Children of a kept chat still belong to it. Never wake
    // another computer to change a parent.
    for (const row of rows) {
      if (row.source.state !== "live" || progress.lanes.has(row.key)) continue;
      if (ownLanePick && row.key === ownLanePick.target.key) continue;
      if (picks.some((pick) => pick.target.key === row.key && pick.target.place.kind !== "chats")) continue;
      await releaseKept(row);
    }
    if (ownLanePick && input.deleteOwnLane) {
      // Deleting the Lead's own worktree lane deletes the Lead chat + worktree atomically.
      await verifyChat(own, lead);
      await input.deleteOwnLane(ownLanePick);
      progress.lanes.add(own.key);
      progress.leadDeleted = true;
      for (const chat of own.chats) progress.chats.add(chatKey(own, chat.session.id));
      return;
    }
    await verifyChat(own, lead);
    if (progress.leadDeleted) return;
    try {
      await input.deleteLead(async () => {
        await verifyChat(own, lead, { allowAlreadyDeletedLead: true });
        return progress.leadDeleted ? "already_deleted" : "proceed";
      });
      progress.leadDeleted = true;
    } catch (error) {
      // The reply was lost, not necessarily the delete: confirm whether the Lead
      // is already gone and in Recently Deleted before reporting a failure.
      if (own.source.state === "live" && isRemoteOutcomeUnknownError(error)) {
        await reconcileConfirmedDeleted();
        if (progress.leadDeleted) {
          await input.onLeadReconciledDeleted?.();
          return;
        }
      }
      throw error;
    }
  }
  return { picks, ownLanePick, preflight, reconcileConfirmedDeleted, removeLead, added, confirmedDeleted };
}
