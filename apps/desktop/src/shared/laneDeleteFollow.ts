/**
 * A lane delete on another machine, made safe for a slow or flaky link.
 *
 * The delete used to ride on one request that stayed open for the whole
 * delete (git status, chats and terminals stopped, the folder removed, maybe
 * a remote branch push). A link that dropped during it lost the answer, the UI
 * said "failed" while the machine went on, and the retry failed again as
 * "already running" or "Lane not found".
 *
 * Now the request asks the machine to answer once the delete's checks passed
 * (`background`), and the outcome comes from short progress reads, which ADE
 * may send again after a reconnect. A start whose answer was lost is sent
 * again: the machine answers a lane already gone or being deleted as success.
 */

import type { DeleteLaneArgs, DeleteLaneResult, LaneDeleteProgress } from "./types/lanes";
import { isRemoteCallNotSentError, isRemoteOutcomeUnknownError, errorMessage } from "./runtimeErrors";
import { BRAND } from "./brand";

export type DecodedDeleteLaneTarget = {
  laneId: string;
  expectedBranchRef?: string | null;
  expectedSessionIds?: string[];
};

/** Decode only at the owning host, before preparing any teardown. */
export function readDeleteLaneTarget(input: {
  laneId?: unknown;
  checkedLaneId?: unknown;
  checkedLeadLaneId?: unknown;
  expectedBranchRef?: unknown;
  expectedSessionIds?: unknown;
} | null | undefined): DecodedDeleteLaneTarget {
  const source = input && typeof input === "object" ? input : {};
  const { laneId, checkedLaneId, checkedLeadLaneId, expectedBranchRef, expectedSessionIds } = source;
  const hasRaw = laneId !== undefined;
  const hasChecked = checkedLaneId !== undefined;
  const hasCheckedLead = checkedLeadLaneId !== undefined;
  if (Number(hasRaw) + Number(hasChecked) + Number(hasCheckedLead) !== 1) {
    throw new Error("lanes.delete requires one laneId.");
  }
  const rawId = hasCheckedLead ? checkedLeadLaneId : hasChecked ? checkedLaneId : laneId;
  if (typeof rawId !== "string" || !rawId.trim()) {
    throw new Error("lanes.delete requires one laneId.");
  }
  const id = rawId.trim();
  if (!hasCheckedLead && expectedSessionIds !== undefined) {
    throw new Error("lanes.delete requires checkedLeadLaneId for confirmed sessions.");
  }
  if (hasCheckedLead) {
    if (expectedBranchRef !== null && typeof expectedBranchRef !== "string") {
      throw new Error("lanes.delete requires the confirmed branch.");
    }
    if (!Array.isArray(expectedSessionIds)) {
      throw new Error("lanes.delete requires the confirmed session list.");
    }
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const entry of expectedSessionIds) {
      if (typeof entry !== "string" || !entry.trim()) {
        throw new Error("lanes.delete requires valid session IDs.");
      }
      const trimmed = entry.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        normalized.push(trimmed);
      }
    }
    return { laneId: id, expectedBranchRef, expectedSessionIds: normalized };
  }
  if (expectedBranchRef === undefined && !hasChecked) return { laneId: id };
  if (expectedBranchRef !== null && typeof expectedBranchRef !== "string") {
    throw new Error("lanes.delete requires the confirmed branch.");
  }
  return { laneId: id, expectedBranchRef };
}

/** Decode a wire request into clean host args with wire-only checked target keys stripped. */
export function decodeDeleteLaneRequest<T extends Record<string, unknown>>(
  request: T | null | undefined,
): DeleteLaneArgs & Omit<T, "laneId" | "checkedLaneId" | "checkedLeadLaneId" | "expectedBranchRef" | "expectedSessionIds"> {
  const source = (request && typeof request === "object" ? request : {}) as T;
  const target = readDeleteLaneTarget(source);
  const {
    laneId: _laneId,
    checkedLaneId: _checkedLaneId,
    checkedLeadLaneId: _checkedLeadLaneId,
    expectedBranchRef: _expectedBranchRef,
    expectedSessionIds: _expectedSessionIds,
    ...rest
  } = source;
  return { ...rest, ...target };
}

/** How often the progress is read while the delete runs there. */
export const LANE_DELETE_FOLLOW_POLL_MS = 3_000;
/** How long the start keeps being sent while the machine cannot be reached. */
export const LANE_DELETE_START_RETRY_BUDGET_MS = 2 * 60_000;
/** How long progress reads may fail in a row before ADE stops waiting. */
export const LANE_DELETE_FOLLOW_UNREACHABLE_MS = 5 * 60_000;
/**
 * The longest ADE follows a delete the machine still reports as running. The
 * machine allows one lane git write 47 minutes, so a delete waiting behind
 * another write or removing a large folder can take that long before it ends.
 */
export const LANE_DELETE_FOLLOW_MAX_MS = 47 * 60_000;
/** Starts sent again because the machine lost the delete (restarted, say). */
const MAX_RESTARTS = 2;

const OUTCOME_UNKNOWN_MESSAGE =
  `The connection to that machine dropped before ${BRAND.NAME} could confirm the action result. The delete may still finish there.`;

export type LaneDeleteFollowDeps = {
  laneId: string;
  /** The renderer checked the first attempt. A resend needs a fresh check. */
  beforeRetry?: () => Promise<void>;
  /** Read the exact lane on the original host without reconciling worktrees. */
  isLaneGone?: () => Promise<boolean>;
  /** Sends `lane.delete` with `background: true` to the lane's machine. */
  start: () => Promise<DeleteLaneResult | null | undefined | void>;
  /** Reads `lane.listDeleteProgress` on the same machine. */
  readProgress: () => Promise<LaneDeleteProgress[]>;
  wait: (ms: number) => Promise<void>;
  now?: () => number;
};

/** A failure that says nothing about the delete: the call never reached the machine, or its answer was lost. */
function isTransientStartError(error: unknown): boolean {
  if (isRemoteOutcomeUnknownError(error)) return true;
  return isRemoteCallNotSentError(error) || /Remote target is not connected/i.test(errorMessage(error));
}

function terminalError(progress: LaneDeleteProgress): Error {
  const failedStep = progress.steps.find((step) => step.status === "failed");
  const message = progress.errorMessage
    ?? failedStep?.errorMessage
    ?? (progress.overallStatus === "cancelled" ? "The delete was stopped." : "The delete failed on that machine.");
  return new Error(message);
}

/**
 * Deletes the lane on its machine and resolves once that machine reports it
 * deleted. Rejects with the machine's reason when the delete failed or was
 * stopped, or with an outcome-unknown error when the machine stayed out of
 * reach (`isRemoteOutcomeUnknownError` matches it).
 */
export async function deleteLaneAndFollow(deps: LaneDeleteFollowDeps): Promise<DeleteLaneResult> {
  const now = deps.now ?? Date.now;
  const done = (result?: Partial<Pick<DeleteLaneResult, "leftoverWorktree" | "savedWork" | "warnings" | "keptChats">> | null): DeleteLaneResult => ({
    leftoverWorktree: result?.leftoverWorktree ?? null,
    savedWork: result?.savedWork ?? null,
    ...(result?.warnings ? { warnings: result.warnings } : {}),
    ...(result?.keptChats ? { keptChats: result.keptChats } : {}),
  });

  let sent = false;
  let mayHaveStarted = false;
  /** "follow" when the delete runs there; a result when it is over. */
  const sendStart = async (): Promise<DeleteLaneResult | "follow"> => {
    const startedAt = now();
    for (;;) {
      let sending = false;
      try {
        if (sent && deps.beforeRetry) {
          // A lost start reply or lost progress can mean the original delete
          // finished. The old roster cannot be verified on a deleted lane.
          if (mayHaveStarted && await deps.isLaneGone?.()) {
            const progress = (await deps.readProgress()).find((entry) => entry.laneId === deps.laneId);
            if (progress?.overallStatus === "running") return "follow";
            if (progress && progress.overallStatus !== "completed" && progress.overallStatus !== "completed_with_warnings") {
              throw terminalError(progress);
            }
            return done(progress);
          }
          await deps.beforeRetry();
        }
        sent = true;
        sending = true;
        const answer = await deps.start();
        if (answer && typeof answer === "object" && answer.accepted === true) {
          mayHaveStarted = true;
          return "follow";
        }
        // Done already, gone already, or an older ADE that answers when done.
        return done(answer || null);
      } catch (error) {
        const message = errorMessage(error);
        // An older ADE answers a start the old way: a running delete is
        // followed, and a lane that is gone counts as deleted (a current ADE
        // answers `alreadyDeleted` instead).
        // A roster check saying "Lane not found" proves nothing about deletion.
        if (sending) {
          if (/Lane delete is already running/i.test(message)) {
            mayHaveStarted = true;
            return "follow";
          }
          if (/^Lane not found/i.test(message)) return done(null);
          if (isRemoteOutcomeUnknownError(error)) mayHaveStarted = true;
        }
        // A refusal (unsaved work, a lock) is the answer, and is not sent again.
        if (!isTransientStartError(error)) throw error;
        if (now() - startedAt >= LANE_DELETE_START_RETRY_BUDGET_MS) {
          // An earlier attempt may have reached the machine and started the
          // delete, so this is not a plain failure. Say the outcome is unknown,
          // which the UI already handles by re-reading the machine.
          throw new Error(`${OUTCOME_UNKNOWN_MESSAGE} (${message})`);
        }
        await deps.wait(LANE_DELETE_FOLLOW_POLL_MS);
      }
    }
  };

  let restarts = 0;
  let outcome = await sendStart();
  if (outcome !== "follow") return outcome;

  const followStartedAt = now();
  let lastReadAt = now();
  for (;;) {
    await deps.wait(LANE_DELETE_FOLLOW_POLL_MS);
    let progresses: LaneDeleteProgress[];
    try {
      progresses = await deps.readProgress();
    } catch (error) {
      if (now() - lastReadAt >= LANE_DELETE_FOLLOW_UNREACHABLE_MS) {
        throw new Error(`${OUTCOME_UNKNOWN_MESSAGE} (${errorMessage(error)})`);
      }
      continue;
    }
    lastReadAt = now();
    const progress = (Array.isArray(progresses) ? progresses : []).find((entry) => entry?.laneId === deps.laneId);
    if (progress?.overallStatus === "running") {
      if (now() - followStartedAt >= LANE_DELETE_FOLLOW_MAX_MS) throw new Error(OUTCOME_UNKNOWN_MESSAGE);
      continue;
    }
    if (progress?.overallStatus === "completed" || progress?.overallStatus === "completed_with_warnings") {
      return done(progress);
    }
    if (progress) throw terminalError(progress);
    // No record: the machine restarted and lost the delete, or dropped the
    // record of one that ended while ADE could not read. Asking again settles
    // it: a lane that is gone answers `alreadyDeleted`, one still there starts
    // over (a failed delete fails again with its reason).
    if (restarts >= MAX_RESTARTS) throw new Error(OUTCOME_UNKNOWN_MESSAGE);
    restarts += 1;
    outcome = await sendStart();
    if (outcome !== "follow") return outcome;
  }
}
