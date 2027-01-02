import { createHash } from "node:crypto";
import {
  adeReviewRemarkKey,
  buildPrWatchWakeCard,
  buildPrWatchWakeText,
  evaluatePrWatch,
  holdPrWatchChanges,
  isAgentReviewer,
  PR_SHIP_REVIEW_BOT_GRACE_MS,
  PR_WATCH_NO_CHECKS_GRACE_MS,
  summarizePrWatchChanges,
  type PrChatWatchSummary,
  type PrMergeQueueRemoval,
  type PrWatchRemark,
  type PrWatchState,
} from "../../../shared/prWatch";
import type { AgentChatMessageSessionArgs } from "../../../shared/types/chat";
import { isHeldForChatMove } from "../../../shared/crossMachineMoveLock";
import { parseSyntheticGithubPrId, type PrComment, type PrEventPayload, type PrHeadChecks, type PrReview, type PrReviewThreadState, type PrSummary } from "../../../shared/types/prs";
import { isChatToolType } from "../../../shared/sessionSpawnNesting";
import { githubAuthFailureKindOf } from "../github/githubRateLimit";
import type { Logger } from "../logging/logger";
import { getErrorMessage, nowIso } from "../shared/utils";
import { prChatWatchSummary, type PrChatWatchRecord, type PrChatWatchStore } from "./prChatWatchStore";

/** How often every live watch re-reads its PR. */
const PR_WATCH_TICK_MS = 60_000;
/**
 * A watch re-reads checks and comments when the PR row changed, and at least
 * this often otherwise — GitHub does not always bump a PR's `updated_at` for a
 * check run.
 */
const PR_WATCH_DETAIL_REFRESH_MS = 3 * 60_000;
/** Log a failing wake delivery on the first attempt and every this many after. */
const PR_WATCH_DELIVERY_FAILURE_LOG_EVERY = 5;
/**
 * A watch whose wake failed this many times in a row stops holding a resting
 * DAEX Cloud computer awake for its deadlines; it tries again at the next wake.
 */
const PR_WATCH_REST_DEADLINE_FAILURE_LIMIT = 10;
/**
 * How long an idle chat's watch waits for passes GitHub does not answer in full
 * (it is down, its limit is spent, or this sign-in may not read a part). After
 * that a resting computer stops staying awake for it, since a long outage must
 * not run up its hours, and Ship and inline comments go by what was read.
 */
const PR_WATCH_INCOMPLETE_LIMIT_MS = 10 * 60_000;

/** Maximum number of active watches evaluated concurrently per tick. */
const PR_WATCH_CONCURRENCY = 3;

type PrWatchChatState = {
  archived: boolean;
};

export type PrWatchServiceDeps = {
  onPresence?: (active: boolean) => void;
  logger: Logger;
  prService: {
    listAll: () => PrSummary[];
    refresh: (args: { prIds: string[]; background?: boolean; invalidateCache?: boolean }) => Promise<PrSummary[]>;
    getHeadChecks: (prId: string) => Promise<PrHeadChecks>;
    /** `complete` is false when GitHub gave only the inline comments, or only the rest. */
    readComments: (prId: string) => Promise<{ comments: PrComment[]; complete: boolean }>;
    getReviews: (prId: string) => Promise<PrReview[]>;
    getReviewThreadStates: (prId: string) => Promise<PrReviewThreadState[]>;
    /** Absent on an older PR service: the watch then never reports a merge-queue drop. */
    getMergeQueueRemoval?: (prId: string) => Promise<PrMergeQueueRemoval | null>;
    /**
     * A watched PR with no row on this machine (`gh:` id: its lane is on
     * another machine), read from GitHub. Absent on an older PR service: such
     * a watch then stops as if the PR were gone.
     */
    getUnmappedPrSummary?: (prId: string) => Promise<PrSummary | null>;
    chatWatchStore: PrChatWatchStore;
  };
  /** The chat's row; a missing or non-chat row ends its watch. */
  sessionService: {
    get: (sessionId: string) => { toolType?: string | null; archivedAt?: string | null } | null;
  };
  messageSession: (args: AgentChatMessageSessionArgs) => Promise<unknown>;
  /** Moved-away watches remain armed until the source chat is unlocked. */
  isChatMovedAway?: (sessionId: string) => boolean;
  /**
   * Whether the chat is in the middle of a turn. Built with `chatLivenessReader`
   * by both hosts, like the terminal watch's gate: a chat's persisted session
   * row is not usable for this.
   */
  getChatLiveness?: (sessionId: string) => Promise<{ status?: string | null } | null>;
  emitPrEvent: (event: PrEventPayload) => void;
  getGithubBackgroundPauseUntilMs?: () => number | null | Promise<number | null>;
  tickMs?: number;
  now?: () => number;
};

/**
 * One live PR watch as a resting DAEX Cloud computer hands it to the account
 * server, which watches the PR while the computer sleeps and wakes it on news.
 */
export type PrWatchRestSnapshot = {
  repoOwner: string;
  repoName: string;
  githubPrNumber: number;
  headSha: string | null;
  updatedAt: string | null;
  /** CI on the head still has news to give: running, or not yet reported and not yet told so. */
  checksPending: boolean;
};

/**
 * Whether the watch still waits on CI for the head: GitHub says checks are
 * running, or the watch has seen neither a pass nor a failure and has not yet
 * told the agent that no CI reported.
 */
function prWatchChecksPending(state: PrWatchState, pr: Pick<PrSummary, "checksStatus" | "headSha">): boolean {
  if (pr.checksStatus === "pending") return true;
  if ((state.pendingReviewBotChecks?.length ?? 0) > 0) return true;
  // A head the watch has not recorded yet: nothing about its CI has been told.
  if (pr.headSha && state.headSha && pr.headSha !== state.headSha) return true;
  return !state.passed && state.failedChecks.length === 0 && !state.noChecksTold;
}

const parsedMs = (iso: string | null | undefined): number | null => {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) ? at : null;
};

/**
 * When a pass next has news to give that no PR change brings, from the
 * watch's state alone: the no-CI warning (never after a pass, and only while
 * the rollup says neither, as `evaluatePrWatch` requires) and Ship's
 * review-bot grace while it holds news.
 */
function prWatchStateDeadlineAt(
  record: Pick<PrChatWatchRecord, "mode" | "state">,
  pr: Pick<PrSummary, "checksStatus">,
  nowMs: number,
  minAt?: number,
): number | null {
  const { state } = record;
  const deadlines: number[] = [];
  const noChecksSince = parsedMs(state.noChecksSince);
  if (
    noChecksSince !== null && !state.passed && !state.checksSeen && !state.noChecksTold
    && pr.checksStatus !== "passing" && pr.checksStatus !== "failing"
  ) {
    deadlines.push(noChecksSince + PR_WATCH_NO_CHECKS_GRACE_MS);
  }
  const headSeenAt = parsedMs(state.headSeenAt);
  // Past the grace, Ship waits only on CI, which the account server watches.
  if (
    record.mode === "ship" && headSeenAt !== null && headSeenAt + PR_SHIP_REVIEW_BOT_GRACE_MS > nowMs
    && state.held.some((change) => change.kind !== "no_checks")
  ) {
    deadlines.push(headSeenAt + PR_SHIP_REVIEW_BOT_GRACE_MS);
  }
  const live = minAt == null ? deadlines : deadlines.filter((at) => at >= minAt);
  return live.length ? Math.min(...live) : null;
}

type WatchMemory = {
  lastDetailAtMs: number;
  lastPrUpdatedAt: string | null;
  lastHeadSha: string | null;
  deliveryFailures: number;
  /** Since when GitHub left every pass with the chat idle incomplete; null after a full one. */
  incompleteSinceMs: number | null;
  /** Since when every read of the comment threads failed; null after one that worked, or with none to read. */
  threadsUnreadSinceMs: number | null;
};

const waitIsOver = (sinceMs: number | null | undefined, nowMs: number): boolean =>
  sinceMs != null && nowMs - sinceMs >= PR_WATCH_INCOMPLETE_LIMIT_MS;

const waitedOutAt = (mem: WatchMemory | undefined, nowMs: number): boolean => waitIsOver(mem?.incompleteSinceMs, nowMs);

/**
 * A chat is "mid-turn" while its live turn is running. Liveness that cannot be
 * read is not a reason to withhold news: the chat queues the wake itself.
 */
const chatIsMidTurn = async (deps: PrWatchServiceDeps, sessionId: string): Promise<boolean> => {
  try {
    return (await deps.getChatLiveness?.(sessionId))?.status === "active";
  } catch {
    return false;
  }
};

/**
 * GitHub answered and the answer will not change by waiting: the PR or repo is
 * gone, or the account lost access. Rate limits, 5xx, network errors and an
 * expired sign-in all clear up on their own or after a reconnect, so a watch
 * carries on through them.
 */
function isPermanentPrReadFailure(error: unknown): boolean {
  if (githubAuthFailureKindOf(error) === "permission_denied") return true;
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404 || status === 410;
}

function toRemarks(comments: PrComment[] | null, reviews: PrReview[] | null, ignored: Set<string>): {
  remarks: PrWatchRemark[] | null;
  ignored: Set<string>;
} {
  if (comments === null && reviews === null) return { remarks: null, ignored };
  const out: PrWatchRemark[] = [];
  const ignoredWithReviews = new Set(ignored);
  for (const comment of comments ?? []) {
    // ADE records a comment it posted by the id GitHub answered with; the
    // comment list keys the same comment as `issue:<node id>` /
    // `review:<node id>`. Any of the forms marks it as ADE's own.
    const keys = [
      comment.id,
      comment.id.replace(/^(?:issue|review):/, ""),
      comment.nodeId ?? "",
      comment.githubId != null ? String(comment.githubId) : "",
    ].filter(Boolean);
    if (keys.some((key) => ignored.has(key))) ignoredWithReviews.add(comment.id);
    out.push({
      id: comment.id,
      author: comment.author,
      authorIsBot: comment.authorIsBot,
      body: comment.body,
      path: comment.path,
      line: comment.line,
      url: comment.url,
      createdAt: comment.createdAt,
      editedAt: comment.updatedAt,
      kind: comment.source === "review" ? "review_comment" : "comment",
    });
  }
  for (const review of reviews ?? []) {
    if (!review.submittedAt || review.state === "pending") continue;
    // Empty-body `COMMENTED` reviews are GitHub wrappers around inline review
    // comments (which are already delivered via `comments`); emitting them
    // produces empty `<bot>: reviewed` wakes.
    if (review.state === "commented" && !review.body?.trim()) continue;
    const id = `review:${review.submittedAt}:${review.reviewer}`;
    if (ignored.has(adeReviewRemarkKey(review.submittedAt))) ignoredWithReviews.add(id);
    out.push({
      id,
      author: review.reviewer,
      authorIsBot: review.reviewerIsBot,
      body: review.body,
      createdAt: review.submittedAt,
      kind: "review",
      reviewState: review.state,
    });
  }
  return { remarks: out, ignored: ignoredWithReviews };
}

/**
 * The PR Watch / Ship reactor.
 *
 * Every minute, and right away when the PR poller reports a change, it
 * re-reads each live watch's PR, asks `evaluatePrWatch` what the agent has not
 * been told, wakes the chat through the ordinary message path (a wake starts a
 * turn on an idle chat and queues at the boundary of a running one), and only
 * after that delivery succeeds records what was told. A pass whose watch was
 * stopped or restarted meanwhile is discarded by `commitPass`.
 */
export function createPrWatchService(deps: PrWatchServiceDeps) {
  const { logger, prService } = deps;
  const store = prService.chatWatchStore;
  const now = deps.now ?? (() => Date.now());
  const memory = new Map<string, WatchMemory>();
  const inFlight = new Set<string>();
  /** Watches poked mid-pass (armed, switched): they run again right after. */
  const rerun = new Set<string>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let present = false;
  const publishPresence = (records?: PrChatWatchRecord[]) => {
    if (disposed || !deps.onPresence) return;
    const active = records ?? store.list({ activeOnly: true });
    if (store.lastReadFailed?.()) return;
    const local = active.some((record) => !deps.isChatMovedAway?.(record.sessionId));
    if (local === present) return;
    present = local;
    deps.onPresence(local);
  };
  /** The last read of each watched `gh:` PR, for the synchronous rest snapshot and deadline reads. */
  const unmappedPrs = new Map<string, PrSummary>();
  const isUnmappedPrId = (prId: string): boolean => prId.startsWith("gh:");

  /**
   * A watched `gh:` PR no read has answered for yet, from its id and what the
   * watch recorded: open, at the head the watch last saw, checks unknown.
   */
  const unmappedPrStub = (record: PrChatWatchRecord): PrSummary | null => {
    const coords = parseSyntheticGithubPrId(record.prId);
    if (!coords) return null;
    const { repoOwner, repoName, githubPrNumber } = coords;
    return {
      id: record.prId,
      unmapped: true,
      laneId: "",
      projectId: "",
      repoOwner,
      repoName,
      githubPrNumber,
      githubUrl: `https://github.com/${repoOwner}/${repoName}/pull/${githubPrNumber}`,
      githubNodeId: null,
      title: `PR #${githubPrNumber}`,
      state: "open",
      baseBranch: "",
      headBranch: "",
      checksStatus: "pending",
      checksReason: null,
      reviewStatus: "none",
      additions: 0,
      deletions: 0,
      mergeConflicts: null,
      headSha: record.state.headSha ?? null,
      lastSyncedAt: null,
      createdAt: record.startedAt,
      updatedAt: record.startedAt,
    };
  };

  /**
   * Every PR row here, plus each watched `gh:` PR: its last read, or a stub
   * when no read has answered yet, so a rest snapshot or deadline never
   * skips a live watch.
   */
  const knownPrs = (records: readonly PrChatWatchRecord[]): Map<string, PrSummary> => {
    const prs = new Map(prService.listAll().map((pr) => [pr.id, pr] as const));
    for (const record of records) {
      if (!isUnmappedPrId(record.prId) || prs.has(record.prId)) continue;
      const pr = unmappedPrs.get(record.prId) ?? unmappedPrStub(record);
      if (pr) prs.set(record.prId, pr);
    }
    return prs;
  };

  /**
   * Reads the watched `gh:` PRs into `prs`. One GitHub refuses for good (gone,
   * no access) keeps its last read or a stub, so the pass runs and the
   * unreadable-PR policy (a grace, then a last wake) decides. One GitHub could
   * not answer for now is returned, so this pass leaves its watch alone.
   */
  const readUnmappedPrs = async (records: readonly PrChatWatchRecord[], prs: Map<string, PrSummary>): Promise<Set<string>> => {
    const unreadable = new Set<string>();
    const byPrId = new Map<string, PrChatWatchRecord>();
    for (const record of records) {
      if (isUnmappedPrId(record.prId) && !prs.has(record.prId) && !byPrId.has(record.prId)) byPrId.set(record.prId, record);
    }
    await Promise.all([...byPrId].map(async ([prId, record]) => {
      if (!prService.getUnmappedPrSummary) return;
      try {
        const pr = await prService.getUnmappedPrSummary(prId);
        if (pr) {
          unmappedPrs.set(prId, pr);
          prs.set(prId, pr);
        } else {
          unmappedPrs.delete(prId);
        }
      } catch (error) {
        if (isPermanentPrReadFailure(error)) {
          const kept = unmappedPrs.get(prId) ?? unmappedPrStub(record);
          if (kept) prs.set(prId, { ...kept, mergeConflicts: null });
          return;
        }
        unreadable.add(prId);
        logger.debug("prs.watch_unmapped_read_failed", { prId, error: getErrorMessage(error) });
      }
    }));
    return unreadable;
  };

  const chatStateFor = (sessionId: string): PrWatchChatState | null => {
    const row = deps.sessionService.get(sessionId);
    if (!row || !isChatToolType(row.toolType)) return null;
    return { archived: Boolean(row.archivedAt) };
  };

  /** Clients get the live watch, or null once it has stopped. */
  const emitWatchChanged = (record: PrChatWatchRecord, current: PrChatWatchRecord | null, pr: PrSummary | null) =>
    deps.emitPrEvent({
      type: "pr-chat-watch-changed",
      sessionId: record.sessionId,
      prId: record.prId,
      watch: current && !current.stoppedAt ? prChatWatchSummary(current, { githubPrNumber: pr?.githubPrNumber ?? null }) : null,
    });

  const stopWatch = (record: PrChatWatchRecord, reason: Parameters<PrChatWatchStore["stop"]>[1], pr: PrSummary | null) => {
    const stopped = store.stop(record.id, reason);
    publishPresence();
    memory.delete(record.id);
    if (isUnmappedPrId(record.prId) && !store.list({ prId: record.prId, activeOnly: true }).length) {
      unmappedPrs.delete(record.prId);
    }
    emitWatchChanged(record, stopped, pr);
  };

  /**
   * Marks the inline comments this pass could tell with their thread's state.
   * GitHub's comment list does not carry it, so it is read only when such a
   * comment exists. After a failed read they wait, until `waitedOut` or until
   * these reads alone failed for that long: then they are told rather than
   * lost, in every pass until a read works again.
   */
  const readThreadStates = async (
    record: PrChatWatchRecord,
    prId: string,
    remarks: PrWatchRemark[] | null,
    ignored: ReadonlySet<string>,
    waitedOut: boolean,
    nowMs: number,
  ): Promise<void> => {
    const mem = memoryOf(record);
    const heldIds = new Set(record.state.held.flatMap((change) =>
      change.kind === "remarks" ? change.remarks.map((remark) => remark.id) : []));
    const tellable = (remarks ?? []).filter((remark) =>
      remark.kind === "review_comment" && (heldIds.has(remark.id) || !ignored.has(remark.id)));
    if (tellable.length === 0) {
      // A failed read of the comments says nothing about their threads.
      if (remarks !== null) mem.threadsUnreadSinceMs = null;
      return;
    }
    try {
      const byCommentId = new Map<string, PrReviewThreadState>((await prService.getReviewThreadStates(prId))
        .flatMap((thread) => thread.commentNodeIds.map((id) => [`review:${id}`, thread] as const)));
      mem.threadsUnreadSinceMs = null;
      for (const remark of tellable) {
        const thread = byCommentId.get(remark.id);
        if (!thread) continue;
        remark.isResolved = thread.isResolved;
        remark.isOutdated = thread.isOutdated;
      }
    } catch (error) {
      mem.threadsUnreadSinceMs ??= nowMs;
      const tell = waitedOut || waitIsOver(mem.threadsUnreadSinceMs, nowMs);
      for (const remark of tellable) remark.threadUnread = !tell;
      logger.debug("prs.watch_thread_state_read_failed", { prId, error: getErrorMessage(error) });
    }
  };

  const memoryOf = (record: PrChatWatchRecord): WatchMemory => {
    const mem = memory.get(record.id)
      ?? { lastDetailAtMs: 0, lastPrUpdatedAt: null, lastHeadSha: null, deliveryFailures: 0, incompleteSinceMs: null, threadsUnreadSinceMs: null };
    memory.set(record.id, mem);
    return mem;
  };

  /** A pass that could not even start counts as one GitHub did not answer. */
  const noteSkippedPass = async (record: PrChatWatchRecord): Promise<void> => {
    const busy = await chatIsMidTurn(deps, record.sessionId);
    const mem = memoryOf(record);
    mem.incompleteSinceMs = busy ? null : mem.incompleteSinceMs ?? now();
  };

  const runPass = async (
    record: PrChatWatchRecord,
    prs: Map<string, PrSummary>,
    force: boolean,
    prsAlreadyRefreshed = false,
  ): Promise<void> => {
    const chat = chatStateFor(record.sessionId);
    let pr = prs.get(record.prId) ?? null;
    if (!chat || chat.archived) {
      stopWatch(record, "chat_gone", pr);
      return;
    }
    if (deps.isChatMovedAway?.(record.sessionId)) return;
    if (!pr) {
      stopWatch(record, "closed", null);
      return;
    }
    // A settled chat's watch keeps running: settle stops nothing, and the
    // wake's turn takes the chat out of settled.

    const mem = memoryOf(record);
    const nowMs = now();

    // A `gh:` PR was read just before this pass. Any other row is old until its refresh answers.
    let rowRead = prsAlreadyRefreshed || pr.unmapped === true;
    if ((pr.state === "open" || pr.state === "draft") && !prsAlreadyRefreshed) {
      try {
        const refreshed = await prService.refresh({ prIds: [pr.id], invalidateCache: false });
        const row = refreshed.find((entry) => entry.id === pr!.id);
        if (row) {
          pr = row;
          rowRead = true;
        }
      } catch (error) {
        logger.debug("prs.watch_refresh_failed", { prId: pr.id, error: getErrorMessage(error) });
      }
    }

    const terminal = pr.state === "merged" || pr.state === "closed";
    const prChanged = pr.updatedAt !== mem.lastPrUpdatedAt || (pr.headSha ?? null) !== mem.lastHeadSha;
    const holding = record.state.held.length > 0;
    const detailDue = force || terminal || prChanged || holding || nowMs - mem.lastDetailAtMs >= PR_WATCH_DETAIL_REFRESH_MS;
    if (!detailDue) return;

    let headChecks: PrHeadChecks | null = null;
    let commentsRead: Awaited<ReturnType<typeof prService.readComments>> | null = null;
    let reviews: PrReview[] | null = null;
    // `undefined` = not read this pass. A draft cannot be queued, so it is not asked.
    let mergeQueueRemoval: PrMergeQueueRemoval | null | undefined;
    let permanentlyUnreadable = false;
    if (!terminal) {
      const refusals: unknown[] = [];
      const noteRefusal = (error: unknown): null => {
        refusals.push(error);
        return null;
      };
      [headChecks, commentsRead, reviews, mergeQueueRemoval] = await Promise.all([
        prService.getHeadChecks(pr.id).catch(noteRefusal),
        prService.readComments(pr.id).catch(() => null),
        prService.getReviews(pr.id).catch(noteRefusal),
        pr.state === "open" && prService.getMergeQueueRemoval
          ? prService.getMergeQueueRemoval(pr.id).catch((error: unknown) => {
            logger.debug("prs.watch_merge_queue_read_failed", { prId: pr!.id, error: getErrorMessage(error) });
            return undefined;
          })
          : Promise.resolve(undefined),
      ]);
      // The comment read swallows its own failures, so checks and reviews decide.
      permanentlyUnreadable = headChecks === null && reviews === null && refusals.every(isPermanentPrReadFailure);
    } else {
      // The last word before a merge or close still counts.
      [commentsRead, reviews] = await Promise.all([
        prService.readComments(pr.id).catch(() => null),
        prService.getReviews(pr.id).catch(() => null),
      ]);
    }
    const rowHeadSha = pr.headSha ?? null;
    mem.lastDetailAtMs = nowMs;
    mem.lastPrUpdatedAt = pr.updatedAt;
    mem.lastHeadSha = rowHeadSha;

    // The checks name the commit they ran on, and the PR row can lag it by a
    // push. With no checks read, a row known to lag is no reason to go back
    // from the commit the watch is on: its news would be told twice.
    const staleRowHeadSha = headChecks?.headSha
      ? (headChecks.headSha === rowHeadSha ? null : rowHeadSha)
      : record.state.staleRowHeadSha ?? null;
    const rowLags = !terminal && rowHeadSha !== null && rowHeadSha === staleRowHeadSha;
    const headSha = headChecks?.headSha ?? (rowLags ? record.state.headSha : null) ?? rowHeadSha;
    // What the row says counts only for the commit and the pass it was read in.
    const rowIsCurrent = rowRead && headSha === rowHeadSha;
    const rollupRead = rowIsCurrent && headChecks?.source === "rest" && headChecks.complete
      // "None" beside listed checks is a rollup that could not be read.
      && (pr.checksStatus !== "none" || headChecks.checks.length === 0);
    const current = {
      ...pr,
      headSha,
      checksStatus: rollupRead ? pr.checksStatus : null,
      mergeConflicts: rowIsCurrent ? pr.mergeConflicts : headChecks?.mergeConflicts ?? null,
    };
    const checks = headChecks?.checks ?? null;
    // Half a list would move the watch past the comments it lacks, so an open
    // PR waits for all of it. A merged or closed one has no later pass.
    const remarksComplete = commentsRead?.complete === true && reviews !== null;
    const comments = remarksComplete || terminal ? commentsRead?.comments ?? null : null;
    if (!remarksComplete && !terminal) reviews = null;

    const { remarks, ignored } = toRemarks(comments, reviews, store.adeCommentIds(pr.id));
    // Some review bots touch the same top-level summary repeatedly. A new
    // timestamp alone carries no news. Inline comments, unlike summaries,
    // also survive pushes and omissions from a partial GitHub response.
    const inlineDigests = { ...record.state.inlineDigests };
    for (const remark of remarks ?? []) {
      if (remark.kind !== "review_comment" || ignored.has(remark.id)) continue;
      const digest = createHash("sha256").update(remark.body ?? "").digest("hex");
      if (inlineDigests[remark.id] === digest) ignored.add(remark.id);
      inlineDigests[remark.id] = digest;
    }
    const waitedOut = waitedOutAt(mem, nowMs);
    await readThreadStates(record, pr.id, remarks, ignored, waitedOut, nowMs);
    const botSummaryDigests: Record<string, string> = {};
    const botSummaryUpdatedAt: Record<string, string> = {};
    let remarkIds = record.state.remarkIds;
    if (headSha && comments !== null) {
      for (const remark of remarks ?? []) {
        if (remark.kind !== "comment" || !remark.body || !isAgentReviewer(remark)) continue;
        const digest = createHash("sha256").update(remark.author).update("\0").update(remark.body).digest("hex");
        botSummaryDigests[remark.id] = digest;
        const updatedAt = remark.editedAt ?? remark.createdAt;
        if (updatedAt) botSummaryUpdatedAt[remark.id] = updatedAt;
        const prior = record.state.botSummaryDigests?.[remark.id];
        if (prior === digest) {
          // A timestamp-only edit we ignored before a push is still old.
          // A new edit first seen on a new head can be a new verdict.
          if (headSha === record.state.headSha || (updatedAt && record.state.botSummaryUpdatedAt?.[remark.id] === updatedAt)) {
            ignored.add(remark.id);
          }
        } else if (prior) {
          // GitHub rounds timestamps to seconds. The same summary can gain
          // a finding in the second we delivered its earlier version.
          remarkIds = remarkIds.filter(id => id !== remark.id);
        }
      }
    }
    const evaluated = evaluatePrWatch({
      mode: record.mode,
      state: remarkIds === record.state.remarkIds ? record.state : { ...record.state, remarkIds },
      pr: current,
      checks,
      checksComplete: headChecks?.complete,
      waitedOut,
      remarks,
      ignoredRemarkIds: ignored,
      remarksComplete,
      mergeQueueRemoval,
      watchStartedAt: record.startedAt,
      permanentlyUnreadable,
      nowMs,
    });

    evaluated.next.staleRowHeadSha = staleRowHeadSha;
    evaluated.next.inlineDigests = inlineDigests;
    evaluated.next.botSummaryDigests = comments !== null && headSha
      ? botSummaryDigests
      : evaluated.next.headSha === record.state.headSha ? record.state.botSummaryDigests : undefined;
    evaluated.next.botSummaryUpdatedAt = comments !== null && headSha
      ? botSummaryUpdatedAt
      : evaluated.next.headSha === record.state.headSha ? record.state.botSummaryUpdatedAt : undefined;

    // A chat in the middle of a turn cannot take this yet. Handed over anyway,
    // the wake waits in the queue beside every other update and each one runs
    // its own turn; held here, they arrive as one update when the turn ends.
    // The terminal watch gates on the same liveness.
    const busy = (evaluated.changes.length > 0 || evaluated.incomplete) && await chatIsMidTurn(deps, record.sessionId);
    const evaluation = busy ? holdPrWatchChanges(evaluated, record.state) : evaluated;
    // A busy chat keeps its computer awake by itself.
    mem.incompleteSinceMs = evaluated.incomplete && !busy ? mem.incompleteSinceMs ?? nowMs : null;

    let told: { summary: string; at: string } | null = null;
    if (evaluation.changes.length > 0) {
      // Do not deliver a pass invalidated during GitHub or liveness reads.
      const current = store.get(record.id);
      if (!current || current.stoppedAt || current.startedAt !== record.startedAt
        || current.state.passSeq !== record.state.passSeq) return;
      const deliveredAt = nowIso();
      const ctx = {
        mode: record.mode,
        pr: {
          githubPrNumber: pr.githubPrNumber,
          githubUrl: pr.githubUrl,
          baseBranch: pr.baseBranch,
          headSha,
        },
        changes: evaluation.changes,
        stop: evaluation.stop,
        checks,
      };
      const summary = summarizePrWatchChanges(evaluation.changes);
      const changeKinds = [...new Set(evaluation.changes.map((change) => change.kind))];
      const checksPassed = changeKinds.includes("checks_passed");
      try {
        await deps.messageSession({
          sessionId: record.sessionId,
          kind: "wake",
          text: buildPrWatchWakeText(ctx),
          metadata: {
            prWatchWake: {
              watchId: record.id,
              prId: pr.id,
              githubPrNumber: pr.githubPrNumber,
              ...(pr.repoOwner ? { repoOwner: pr.repoOwner } : {}),
              ...(pr.repoName ? { repoName: pr.repoName } : {}),
              mode: record.mode,
              ...(checksPassed ? { checksPassed: true as const } : {}),
              changeKinds,
              ...(evaluation.stop ? { stopReason: evaluation.stop } : {}),
              card: {
                ...buildPrWatchWakeCard({ ...ctx, watchId: record.id, deliveredAt }),
                navTarget: {
                  kind: "pr",
                  prId: pr.id,
                  prNumber: pr.githubPrNumber,
                  laneId: pr.laneId,
                  repoOwner: pr.repoOwner,
                  repoName: pr.repoName,
                  detailTab: evaluation.changes.some((change) => change.kind === "checks_failed") ? "checks" : "overview",
                },
                actions: [{ id: "open", label: "Open PR", kind: "primary" }],
              },
            },
          },
        });
        mem.deliveryFailures = 0;
        told = { summary, at: deliveredAt };
      } catch (error) {
        // Moved away, or moving right now: offered again next pass, not a failure.
        if (isHeldForChatMove(error)) return;
        mem.deliveryFailures += 1;
        if (mem.deliveryFailures === 1 || mem.deliveryFailures % PR_WATCH_DELIVERY_FAILURE_LOG_EVERY === 0) {
          logger.warn("prs.watch_wake_delivery_failed", {
            watchId: record.id,
            sessionId: record.sessionId,
            prId: pr.id,
            attempts: mem.deliveryFailures,
            error: getErrorMessage(error),
          });
        }
        // Nothing is recorded: the same news is offered again next pass.
        return;
      }
    }

    const heldBefore = record.state.held.length > 0;
    const committed = store.commitPass({
      watchId: record.id,
      expectedStartedAt: record.startedAt,
      expectedPassSeq: record.state.passSeq ?? 0,
      state: evaluation.next,
      told,
      stopReason: evaluation.stop,
    });
    if (!committed) return;
    if (evaluation.stop) {
      memory.delete(record.id);
      publishPresence();
    }
    if (told) {
      logger.info("prs.watch_woke_chat", {
        watchId: record.id,
        sessionId: record.sessionId,
        prId: pr.id,
        mode: record.mode,
        changes: evaluation.changes.map((change) => change.kind),
        stop: evaluation.stop,
      });
    }
    const heldAfter = evaluation.next.held.length > 0;
    if (told || evaluation.stop || heldBefore !== heldAfter) {
      emitWatchChanged(record, store.get(record.id), pr);
    }
  };

  let started = false;
  const ensureTimerRunning = (): void => {
    if (!started || timer || disposed) return;
    timer = setInterval(() => {
      evaluateInBackground();
    }, deps.tickMs ?? PR_WATCH_TICK_MS);
    timer.unref?.();
  };
  const pauseTimerWhenIdle = (): void => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  const evaluate = async (options: { prIds?: readonly string[]; force?: boolean } = {}): Promise<void> => {
    if (disposed) return;
    // Check active watches and arm/pause the timer BEFORE checking the GitHub
    // rate-limit pause, so a boot during a rate-limit window still keeps the
    // timer armed for pre-existing watches and an idle project skips the lookup.
    let allActive: PrChatWatchRecord[];
    try {
      allActive = store.list({ activeOnly: true });
      publishPresence(allActive);
    } catch (error) {
      // If the initial store read throws transiently, keep the timer armed so
      // pre-existing watches retry on the next tick instead of staying dormant.
      ensureTimerRunning();
      throw error;
    }
    if (allActive.length === 0) {
      // `prChatWatchStore.safeAll()` returns `[]` on transient DB errors; only
      // pause polling after a confirmed successful empty read.
      if (store.lastReadFailed?.() === true) ensureTimerRunning();
      else pauseTimerWhenIdle();
      return;
    }
    ensureTimerRunning();
    // GitHub rate-limited ADE's background reads: wait it out like the poller.
    const pauseUntil = (await deps.getGithubBackgroundPauseUntilMs?.()) ?? 0;
    // A dispose during that await closes the store this pass reads next.
    if (disposed) return;
    if (pauseUntil > now()) {
      // Only these wait for a pass; the account server watches the rest for a resting computer.
      await Promise.all(allActive
        .filter((record) => record.state.held.length > 0 || (isUnmappedPrId(record.prId) && !unmappedPrs.has(record.prId)))
        .map(noteSkippedPass));
      return;
    }
    const { prIds } = options;
    const records = prIds
      ? allActive.filter((record) => prIds.includes(record.prId))
      : allActive;
    if (records.length === 0) return;
    const prs = new Map(prService.listAll().map((pr) => [pr.id, pr] as const));
    const unreadable = await readUnmappedPrs(records, prs);
    // Batch-refresh open/draft watched PRs once with `invalidateCache: false` so
    // background watch ticks preserve the repo's GraphQL `quietReuse` cache.
    const openBatchPrIds = [...new Set(
      records
        .map((record) => prs.get(record.prId))
        .filter((pr): pr is PrSummary => Boolean(pr && !pr.unmapped && (pr.state === "open" || pr.state === "draft")))
        .map((pr) => pr.id),
    )];
    const refreshedPrIds = new Set<string>();
    if (openBatchPrIds.length > 0) {
      try {
        const refreshed = await prService.refresh({ prIds: openBatchPrIds, invalidateCache: false });
        for (const entry of refreshed) {
          prs.set(entry.id, entry);
          refreshedPrIds.add(entry.id);
        }
      } catch (error) {
        logger.debug("prs.watch_refresh_failed", { prIds: openBatchPrIds, error: getErrorMessage(error) });
      }
    }
    const queue = records.slice();
    const workerCount = Math.min(PR_WATCH_CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (queue.length > 0) {
        const record = queue.shift();
        if (!record) return;
        if (unreadable.has(record.prId)) {
          await noteSkippedPass(record);
          continue;
        }
        if (inFlight.has(record.id)) {
          if (options.force) rerun.add(record.id);
          continue;
        }
        inFlight.add(record.id);
        try {
          // The batch's PR snapshot and watch cursor belong together. If a
          // faster pass won, discard both and coalesce any forced refresh.
          const current = store.get(record.id);
          if (current && !current.stoppedAt && current.startedAt === record.startedAt) {
            if (current.state.passSeq === record.state.passSeq) {
              await runPass(current, prs, options.force === true, refreshedPrIds.has(current.prId));
            } else if (options.force) {
              rerun.add(current.id);
            }
          }
        } catch (error) {
          logger.warn("prs.watch_pass_failed", { watchId: record.id, error: getErrorMessage(error) });
        } finally {
          inFlight.delete(record.id);
        }
        if (rerun.delete(record.id)) evaluateInBackground({ prIds: [record.prId], force: true });
      }
    }));
  };

  /**
   * A pass nobody awaits (a tick or an event). Its own per-watch failures are
   * already logged; this catches the store reads around them, which throw once
   * a dispose has closed the database.
   */
  const evaluateInBackground = (options?: { prIds?: readonly string[]; force?: boolean }): void => {
    evaluate(options).catch((error: unknown) => {
      if (disposed) return;
      logger.warn("prs.watch_evaluate_failed", { error: getErrorMessage(error) });
    });
  };

  return {
    start(): void {
      if (started || disposed) return;
      started = true;
      // Evaluate once; the periodic timer arms only when an active watch exists.
      evaluateInBackground();
    },
    /** A watch just armed takes its first look now, not on the next tick. */
    onPrEvent(event: PrEventPayload): void {
      if (disposed || event.type !== "pr-chat-watch-changed") return;
      if (event.watch?.status !== "active") publishPresence();
      if (event.watch?.status === "active") {
        ensureTimerRunning();
        evaluateInBackground({ prIds: [event.prId], force: true });
      }
    },
    /** The PR poller saw these PRs change: re-read their watches now. */
    onPullRequestsChanged(prIds: readonly string[]): void {
      if (prIds.length === 0) return;
      evaluateInBackground({ prIds, force: true });
    },
    evaluate,
    /**
     * Every live watch this machine runs, for a DAEX Cloud computer to hand
     * over before it rests. Skips the watches a pass would stop or leave
     * alone (a gone or archived chat, a chat moved to another machine, a
     * missing PR) and PRs already merged or closed.
     */
    listActiveWatchSnapshots(): PrWatchRestSnapshot[] {
      if (disposed) return [];
      const records = store.list({ activeOnly: true });
      if (records.length === 0) return [];
      const prs = knownPrs(records);
      const snapshots: PrWatchRestSnapshot[] = [];
      for (const record of records) {
        const chat = chatStateFor(record.sessionId);
        if (!chat || chat.archived) continue;
        if (deps.isChatMovedAway?.(record.sessionId)) continue;
        const pr = prs.get(record.prId);
        if (!pr || pr.state === "merged" || pr.state === "closed") continue;
        snapshots.push({
          repoOwner: pr.repoOwner,
          repoName: pr.repoName,
          githubPrNumber: pr.githubPrNumber,
          // The head the watch last recorded, not the row's: a push the watch has not
          // evaluated yet then differs from GitHub's head, and the server wakes for it.
          headSha: record.state.headSha ?? pr.headSha ?? null,
          updatedAt: pr.updatedAt || null,
          checksPending: prWatchChecksPending(record.state, pr),
        });
      }
      return snapshots;
    },
    /**
     * The soonest moment a live watch on this machine has news no PR change
     * brings (epoch ms), or null: Ship's review-bot grace ending, the no-CI
     * warning, a merge or close whose wake still waits to be delivered, a
     * pushed head no pass has read yet, or a pass GitHub did not answer in
     * full. A DAEX Cloud computer stays awake for it, or wakes for it, since
     * the account server can't see it.
     */
    nextDeadlineAt(minAt?: number): number | null {
      if (disposed) return null;
      const records = store.list({ activeOnly: true });
      if (records.length === 0) return null;
      const prs = knownPrs(records);
      const nowMs = now();
      const retryAt = nowMs + (deps.tickMs ?? PR_WATCH_TICK_MS);
      let soonest: number | null = null;
      for (const record of records) {
        const chat = chatStateFor(record.sessionId);
        if (!chat || chat.archived) continue;
        if (deps.isChatMovedAway?.(record.sessionId)) continue;
        const pr = prs.get(record.prId);
        if (!pr) continue;
        const mem = memory.get(record.id);
        if ((mem?.deliveryFailures ?? 0) >= PR_WATCH_REST_DEADLINE_FAILURE_LIMIT) continue;
        const waitedOut = waitedOutAt(mem, nowMs);
        // A `gh:` PR no read has answered for yet: try again next tick.
        if (isUnmappedPrId(record.prId) && !unmappedPrs.has(record.prId)) {
          if (!waitedOut && (minAt == null || retryAt >= minAt)) soonest = soonest === null ? retryAt : Math.min(soonest, retryAt);
          continue;
        }
        let at: number | null;
        if (pr.state === "merged" || pr.state === "closed") {
          // Still live on a merged or closed PR: its last wake has not been delivered.
          at = retryAt;
        } else if (!waitedOut && pr.headSha && pr.headSha !== record.state.headSha && pr.headSha !== mem?.lastHeadSha) {
          at = retryAt;
        } else if (mem?.incompleteSinceMs != null && !waitedOut) {
          // The next pass may have news once GitHub answers. The account server doesn't know of it.
          at = retryAt;
        } else {
          // Past the wait, a deadline already missed gives no more time.
          at = prWatchStateDeadlineAt(record, pr, nowMs, waitedOut ? Math.max(minAt ?? nowMs, nowMs) : minAt);
        }
        if (at !== null && (minAt == null || at >= minAt) && (soonest === null || at < soonest)) soonest = at;
      }
      return soonest;
    },
    dispose(): void {
      disposed = true;
      if (present) deps.onPresence?.(false);
      pauseTimerWhenIdle();
    },
  };
}

export type PrWatchService = ReturnType<typeof createPrWatchService>;
