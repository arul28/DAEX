import fs from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_LANE_BASE_REMOTE_FETCH_TIMEOUT_MS,
  STALE_LANE_BASE_FETCH_WAIT_MS,
  isLaneBaseStale,
} from "../../../shared/defaultRemoteLaneBase";
import { cleanGitBranchName } from "../../../shared/laneBranchName";
import { plainLaneStartBranch } from "../../../shared/laneStart";
import { resolveGitCommit, runGit } from "../git/git";
import { runGitWithGithubAuthFallback } from "../git/gitTransportAuth";
import type { createGitOperationsService } from "../git/gitOperationsService";
import type { createLaneService } from "../lanes/laneService";
import type { Logger } from "../logging/logger";
import { withTimeout } from "../shared/withTimeout";
import type { ChatLaunchBaseProgress, ChatLaunchBaseResolution } from "./chatLaunchService";

/**
 * The chat launch's "Fetch" stage: fetch the branch a new lane starts from
 * (`LaneStart.on === "remote"`), bounded so a slow remote does not hold
 * the launch, and report how old `origin/<branch>` is when the fetch did not
 * finish. The launch then creates the lane with `skipStartFetch`, so the
 * fetch runs once.
 */

/** How old a remote-tracking ref is, as far as the local clone can tell. */
export type LaneStartFreshness = {
  /** When this clone last fetched (FETCH_HEAD, or the ref's reflog), epoch ms; null = unknown/never. */
  lastFetchedAtMs: number | null;
  /** Committer time of the ref's tip, epoch ms; null when the ref does not resolve. */
  committedAtMs: number | null;
  /**
   * Commits on the local branch that the remote-tracking ref lacks — a lower
   * bound on how far behind it is. Null when unknown.
   */
  behindLocal: number | null;
};

export type LaneStartFetchDeps = ChatLaunchBaseProgress & {
  /** The branch the lane starts from, e.g. `main` (never `origin/main`). */
  branch: string;
  laneService: Pick<ReturnType<typeof createLaneService>, "list" | "getPrimaryLane">;
  gitService?: Pick<ReturnType<typeof createGitOperationsService>, "fetch"> | null;
  /** How long to wait for the fetch when the ref looks fresh. */
  fetchTimeoutMs?: number;
  /** How long to wait for the fetch when the ref looks stale (the fetch's own budget). */
  staleFetchTimeoutMs?: number;
  /** Reads how old `ref` is in `cwd`. Defaults to FETCH_HEAD/reflog/commit times from git. */
  readFreshness?: (args: { ref: string; cwd: string; localBranch: string | null }) => Promise<LaneStartFreshness>;
  /**
   * The remote's sha for `branch`, or null when it has none or could not be
   * asked. Defaults to `git ls-remote origin` (`readRemoteBranchTip`).
   */
  readRemoteTip?: (args: { branch: string; cwd: string; signal?: AbortSignal }) => Promise<string | null>;
  logger?: Pick<Logger, "info"> | null;
  now?: () => number;
};

/** How long the launch asks the remote for its tip before fetching without knowing it. */
const LS_REMOTE_TIMEOUT_MS = 4_000;

/**
 * When a launch last saw the remote's tip equal `origin/<branch>` here, by
 * `<folder>\0<branch>`. That check runs no fetch, so FETCH_HEAD and the reflog
 * stop ageing forward; without this a base confirmed minutes ago would read
 * as a day stale the first time the remote cannot be asked.
 */
const tipConfirmedAtMs = new Map<string, number>();

type FetchOutcome = "ok" | "timeout" | "failed";

/**
 * The main checkout's lane id and folder. Read from its row, not a lane
 * list: a list runs the whole worktree reconcile (the main checkout's own
 * repair, `git worktree list`, adoption) only to find one path. The list is
 * the fallback for a project whose main checkout has no row yet.
 */
async function findPrimaryLane(
  laneService: LaneStartFetchDeps["laneService"],
): Promise<{ id: string; worktreePath: string } | null> {
  const known = laneService.getPrimaryLane();
  if (known?.laneId && known.worktreePath) return { id: known.laneId, worktreePath: known.worktreePath };
  const lanes = await laneService.list({ includeStatus: false });
  const primary = lanes.find((lane) => lane.laneType === "primary");
  return primary?.worktreePath ? { id: primary.id, worktreePath: primary.worktreePath } : null;
}

async function gitOutput(args: string[], cwd: string): Promise<string | null> {
  try {
    const result = await runGit(args, { cwd, timeoutMs: 5_000 });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  } catch {
    return null;
  }
}

function secondsToMs(value: string | null): number | null {
  const seconds = value ? Number.parseInt(value.split(/\s+/)[0] ?? "", 10) : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** `origin/main@{1727000000}` (from `--date=unix --format=%gd`) → epoch ms. */
function reflogSelectorToMs(value: string | null): number | null {
  const match = value?.trim().match(/@\{(\d+)\}\s*$/);
  return match ? secondsToMs(match[1] ?? null) : null;
}

/**
 * FETCH_HEAD's mtime when that fetch brought the ref (path from `git
 * rev-parse --git-path`, so worktrees and Windows resolve it), or the remote
 * ref's newest reflog entry — whichever is newer; plus the ref's commit time
 * and how many local-branch commits it lacks.
 */
export async function readGitLaneStartFreshness(args: {
  ref: string;
  cwd: string;
  localBranch: string | null;
}): Promise<LaneStartFreshness> {
  const { ref, cwd, localBranch } = args;
  // FETCH_HEAD lists the branches its fetch brought (a single-branch fetch
  // lists one), so its time counts for this ref only when the ref is in it.
  const remoteBranch = ref.replace(/^origin\//, "");
  const fetchHeadStat = async (): Promise<number | null> => {
    const rel = await gitOutput(["rev-parse", "--git-path", "FETCH_HEAD"], cwd);
    if (!rel) return null;
    try {
      const fetchHeadPath = path.resolve(cwd, rel);
      const [stat, text] = await Promise.all([fs.stat(fetchHeadPath), fs.readFile(fetchHeadPath, "utf8")]);
      return text.includes(`\tbranch '${remoteBranch}' of `) ? stat.mtimeMs : null;
    } catch {
      return null;
    }
  };
  const [fetchHeadAt, reflogAt, committedAt, behind] = await Promise.all([
    fetchHeadStat(),
    // `%gd` with `--date=unix` is the reflog entry's own time
    // (`origin/main@{1727000000}`); `%ct` would be the commit's committer date.
    gitOutput(["log", "-g", "-1", "--date=unix", "--format=%gd", `refs/remotes/${ref}`, "--"], cwd).then(reflogSelectorToMs),
    gitOutput(["log", "-1", "--format=%ct", `refs/remotes/${ref}^{commit}`, "--"], cwd).then(secondsToMs),
    localBranch
      ? gitOutput(["rev-list", "--count", `refs/remotes/${ref}..refs/heads/${localBranch}`, "--"], cwd)
      : Promise.resolve(null),
  ]);
  const fetchedCandidates = [fetchHeadAt, reflogAt].filter((value): value is number => value != null);
  const behindCount = behind != null ? Number.parseInt(behind, 10) : Number.NaN;
  return {
    lastFetchedAtMs: fetchedCandidates.length ? Math.max(...fetchedCandidates) : null,
    committedAtMs: committedAt,
    behindLocal: Number.isFinite(behindCount) ? behindCount : null,
  };
}

/**
 * `git ls-remote origin refs/heads/<branch>`: one round trip that takes no
 * repository lock and writes nothing (~0.3 s where a fetch of new commits can
 * take 5 s or more). Through the same GitHub sign-in fallback as the fetch.
 * Null when the remote has no such branch or could not be asked (offline,
 * sign-in, no `origin`, too slow).
 */
async function readRemoteBranchTip(args: { branch: string; cwd: string; signal?: AbortSignal }): Promise<string | null> {
  const branch = cleanGitBranchName(args.branch);
  if (!branch) return null;
  const ref = `refs/heads/${branch}`;
  // Stops the ask when the launch stops waiting, so it frees its git slot.
  const giveUp = new AbortController();
  const signal = args.signal ? AbortSignal.any([args.signal, giveUp.signal]) : giveUp.signal;
  // runGit waits up to 5 s more for a stopped git to close (a writer must
  // finish first); ls-remote writes nothing, so the launch does not wait.
  const result = await withTimeout(
    runGitWithGithubAuthFallback(["ls-remote", "origin", ref], { cwd: args.cwd, timeoutMs: LS_REMOTE_TIMEOUT_MS, signal }),
    LS_REMOTE_TIMEOUT_MS,
  );
  if (!result) giveUp.abort();
  if (!result || result.exitCode !== 0) return null;
  // A pattern matches any ref that ends with it; only the exact name counts.
  for (const line of result.stdout.split("\n")) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && sha && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  return null;
}

const UNKNOWN_FRESHNESS: LaneStartFreshness = { lastFetchedAtMs: null, committedAtMs: null, behindLocal: null };

/**
 * Fetch the remote and report `origin/<branch>`, verified to resolve to a
 * commit. `baseRef` is null when the remote has no such branch (the lane then
 * starts from the local branch, which the lane service notes).
 *
 * First it asks the remote for its tip (`readRemoteBranchTip`). The same sha
 * as the local `origin/<branch>`: nothing to fetch, so no fetch runs. A
 * different one: the base is known to be behind, so the launch waits for the
 * fetch's whole budget rather than starting a lane from the old tip.
 *
 * When the remote could not be asked, the age decides: a fresh ref (fetched
 * within a day, tip under three days old) waits only `fetchTimeoutMs` (4 s,
 * less what the ask took) for the fetch, then uses what it has. That choice is
 * resolved before the fetch starts, so a fetch that is still running cannot
 * hold the repo lock over the rest of lane setup. A stale ref waits for the
 * fetch's whole budget, because starting from a months-old `origin/main`
 * silently is far worse than a slow start.
 */
export async function fetchLaneStartBranch(deps: LaneStartFetchDeps): Promise<ChatLaunchBaseResolution> {
  const branch = plainLaneStartBranch(deps.branch);
  const none = (fetch: ChatLaunchBaseResolution["fetch"], fetchError: string | null = null): ChatLaunchBaseResolution => ({
    baseRef: null,
    baseSha: null,
    fetch,
    fetchError,
  });
  const gitService = deps.gitService;
  if (!gitService || !branch) return none("skipped");
  const remoteRef = `origin/${branch}`;
  const now = deps.now ?? Date.now;
  const readFreshness = deps.readFreshness ?? readGitLaneStartFreshness;
  try {
    const primary = await findPrimaryLane(deps.laneService);
    if (!primary) return none("skipped");
    const cwd = primary.worktreePath;

    // How old the ref was before this fetch — "last fetched" as the user knew
    // it. Started before the fetch: a fetch re-stamps FETCH_HEAD and the
    // ref's reflog, so reading afterwards would always look fresh. The catch
    // is attached now, so a fetch that fails first leaves no unhandled rejection.
    const confirmedKey = `${cwd}\0${branch}`;
    const freshnessBefore: Promise<LaneStartFreshness> = readFreshness({ ref: remoteRef, cwd, localBranch: branch })
      .catch(() => UNKNOWN_FRESHNESS)
      .then((freshness) => {
        const confirmedAt = tipConfirmedAtMs.get(confirmedKey);
        if (confirmedAt === undefined || (freshness.lastFetchedAtMs ?? 0) >= confirmedAt) return freshness;
        return { ...freshness, lastFetchedAtMs: confirmedAt };
      });
    // Resolve the ref we already have before `git fetch` takes the repo: a
    // fresh ref that gives up after a few seconds uses this answer, because
    // asking again while the fetch runs blocks on git's lock.
    // The full ref: a local branch someone named `origin/main` must not win.
    const trackingRef = `refs/remotes/${remoteRef}`;
    const resolvedBefore = await resolveGitCommit(trackingRef, cwd).catch(() => null);
    if (deps.signal?.aborted) return none("failed", "cancelled");

    const askedAt = Date.now();
    const remoteSha = await (deps.readRemoteTip ?? readRemoteBranchTip)({
      branch,
      cwd,
      ...(deps.signal ? { signal: deps.signal } : {}),
    }).catch(() => null);
    if (deps.signal?.aborted) return none("failed", "cancelled");
    if (remoteSha && remoteSha === resolvedBefore) {
      tipConfirmedAtMs.set(confirmedKey, now());
      return { baseRef: remoteRef, baseSha: resolvedBefore, fetch: "ok", fetchError: null, stale: false };
    }
    if (!remoteSha) deps.logger?.info("chat_launch.remote_tip_unknown", { branch, waitedMs: Date.now() - askedAt });
    // The remote has commits this clone lacks.
    const knownBehind = remoteSha !== null;
    const freshWaitMs = Math.max(0, (deps.fetchTimeoutMs ?? DEFAULT_LANE_BASE_REMOTE_FETCH_TIMEOUT_MS) - (Date.now() - askedAt));
    // The ask spent the whole fresh-base wait (an unreachable remote). A fresh
    // base starts now: a fetch nobody waits for would only hold the repo lock
    // through lane setup.
    if (!knownBehind && freshWaitMs === 0 && resolvedBefore) {
      const before = await freshnessBefore;
      if (!isLaneBaseStale({ ...before, nowMs: now() })) {
        return {
          baseRef: remoteRef,
          baseSha: resolvedBefore,
          fetch: "timeout",
          fetchError: null,
          lastFetchedAtMs: before.lastFetchedAtMs,
          baseCommittedAtMs: before.committedAtMs,
          behindLocal: before.behindLocal,
          stale: false,
        };
      }
    }

    const fetchResult: Promise<{ outcome: FetchOutcome; error: string | null }> = gitService
      // Only the branch the lane starts from (gitOperationsService.fetch).
      .fetch({ laneId: primary.id, branch, ...(deps.signal ? { signal: deps.signal } : {}) })
      .then(() => ({ outcome: "ok" as const, error: null }))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const cancelled = deps.signal?.aborted || /cancell?ed/i.test(message);
        const outcome: FetchOutcome = cancelled ? "failed" : (/timed out|timeout/i.test(message) ? "timeout" : "failed");
        return { outcome, error: cancelled ? "cancelled" : message };
      });
    const waitFor = async (ms: number) => {
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          fetchResult,
          new Promise<{ outcome: FetchOutcome; error: string | null }>((resolve) => {
            timeoutId = setTimeout(() => resolve({ outcome: "timeout", error: null }), ms);
          }),
        ]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    };

    let result = await waitFor(freshWaitMs);
    if (result.outcome === "timeout" && result.error == null) {
      // The fetch is still running. A fresh ref is good enough; a stale one,
      // or one the remote has moved past, waits for the rest of the budget.
      const before = await freshnessBefore;
      if (knownBehind || isLaneBaseStale({ ...before, nowMs: now() })) {
        deps.onWaitingForStaleFetch?.({ remoteRef, lastFetchedAtMs: before.lastFetchedAtMs });
        result = await waitFor(deps.staleFetchTimeoutMs ?? STALE_LANE_BASE_FETCH_WAIT_MS);
      } else {
        // It may have finished while we read the ref's age.
        result = await waitFor(0);
      }
    }
    if (deps.signal?.aborted) return none("failed", "cancelled");
    const fetch: ChatLaunchBaseResolution["fetch"] = result.outcome;
    const fetchError = result.error;

    // A timed-out fetch is still running and holds the repo; reuse the check
    // made before it started instead of waiting on its lock.
    const baseSha = result.outcome === "timeout"
      ? resolvedBefore
      : await resolveGitCommit(trackingRef, cwd).catch(() => null);
    if (!baseSha) return none(fetch, fetchError);

    if (result.outcome === "timeout") {
      // Age was read before the fetch. Reading it again now would wait on
      // the fetch that is still running.
      const before = await freshnessBefore;
      return {
        baseRef: remoteRef,
        baseSha,
        fetch,
        fetchError,
        lastFetchedAtMs: before.lastFetchedAtMs,
        baseCommittedAtMs: before.committedAtMs,
        behindLocal: before.behindLocal,
        stale: knownBehind || isLaneBaseStale({ ...before, nowMs: now() }),
      };
    }
    if (result.outcome === "ok") return { baseRef: remoteRef, baseSha, fetch, fetchError, stale: false };
    // Starting from whatever was fetched last: say how old it is.
    const before = await freshnessBefore;
    const after = await readFreshness({ ref: remoteRef, cwd, localBranch: branch }).catch(() => UNKNOWN_FRESHNESS);
    const freshness: LaneStartFreshness = {
      lastFetchedAtMs: before.lastFetchedAtMs ?? after.lastFetchedAtMs,
      committedAtMs: after.committedAtMs,
      behindLocal: after.behindLocal,
    };
    return {
      baseRef: remoteRef,
      baseSha,
      fetch,
      fetchError,
      lastFetchedAtMs: freshness.lastFetchedAtMs,
      baseCommittedAtMs: freshness.committedAtMs,
      behindLocal: freshness.behindLocal,
      stale: knownBehind || isLaneBaseStale({ ...freshness, nowMs: now() }),
    };
  } catch (error) {
    return none("failed", error instanceof Error ? error.message : String(error));
  }
}
