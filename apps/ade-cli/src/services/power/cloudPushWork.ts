/**
 * "Push all work to GitHub" on a cloud computer (`ade cloud push-work`): commits
 * every project's lanes as they stand and pushes them. The primary lane is only
 * counted, since its branch is usually the default one, and so is a local
 * branch that no lane names (`unownedBranches.ts`) and a staged version that a
 * lane's files no longer hold. Before a push commits such a lane's files, that
 * version is put on a branch of its own, which is never pushed. Stashes are
 * only listed, since no push carries one: the caller saves or names them.
 */

import path from "node:path";
import type { AdeRuntime } from "../../bootstrap";
import { classifyGitPushFailure } from "../../../../desktop/src/main/services/git/gitPushFailure";
import { readUnownedBranches, stagedVersionId, unownedBranchId } from "../../../../desktop/src/main/services/git/unownedBranches";
import { runGitOrThrow } from "../../../../desktop/src/main/services/git/git";
import { hasLocalBranch } from "../../../../desktop/src/main/services/git/branchSafety";
import { readStagedVersionCommit, stagedBranchName } from "../../../../desktop/src/main/services/chat/handoffGitBundle";
import { localBranchNamesOfLaneRef } from "../../../../desktop/src/shared/laneBaseResolution";
import { BRAND } from "../../../../desktop/src/shared/brand";
import type { CloudWorkKind } from "../../../../desktop/src/shared/cloudLaneLife";
import type { CrossMachineComputerWorkRead } from "../../../../desktop/src/main/services/chat/crossMachineHandoffSource";
import { readStashes } from "../cloudChats/cloudLaneBackup";
import { SAVED_STASHES_LINE_ID } from "../../../../account-directory/src/cloud/contract";
import { freezeCloudComputerForMoveDelete } from "./cloudDeleteFreeze";
import { MOVE_DELETE_WAITS_FOR } from "./cloudKeepAwake";
import { checkPushForSecrets, type PushSecretCheck } from "./cloudPushSecretCheck";

const COMMIT_MESSAGE = `Work saved from ${BRAND.CLOUD_NAME}`;
/**
 * The whole fetch step per project, including the wait for the lane's queue
 * (git's own fetch budget is GIT_FETCH_TIMEOUT_MS): a computer GitHub can't
 * reach is kept quickly.
 */
const FETCH_STEP_TIMEOUT_MS = 60_000;

/**
 * One lane as push-work left it. `unpushed`: work only on the computer (a
 * check, a primary lane, which is never pushed, a branch no lane names, which
 * is never pushed either, or files Archive & Reclaim set aside, which no push
 * carries: `setAside`). `failed`: a push that
 * didn't go through, or a lane whose state couldn't be read. `pushed`: on
 * GitHub now. `clean`: read now, nothing GitHub doesn't have. `ahead` counts
 * commits no remote has (not commits past the lane's base). `reason` says why
 * GitHub stopped a `failed` lane's fetch or push, when it did: the free and the
 * delete name that cause instead of "open the lane". `secret_found`: ADE found
 * what looks like a key or a password in what the push would send
 * (`cloudPushSecretCheck.ts`), so it pushed nothing (and committed nothing,
 * unless a commit hook added it); `secretFiles` names where (at most 5, then
 * `+N more`).
 */
export type CloudPushWorkLane = {
  /** What this line is, so that a delete names it as that and not as "the lane". An older DAEX leaves it out. */
  kind?: CloudWorkKind;
  /** The project it is in, when the computer has more than one. */
  projectName?: string;
  /** How many files `dirty` means, when it is files. */
  files?: number;
  laneId: string;
  laneName: string;
  branchRef: string;
  primary: boolean;
  dirty: boolean;
  ahead: number;
  state: "clean" | "pushed" | "failed" | "unpushed";
  setAside?: true;
  reason?: CloudPushWorkFailReason;
  secretFiles?: string[];
};

/**
 * `github_refused`: the repository is gone, or the computer's GitHub access
 * can't see or write it, so trying again won't help. `github_unreachable`: no
 * answer from GitHub in time. `secret_found`: not GitHub's, see `CloudPushWorkLane`.
 */
export type CloudPushWorkFailReason = "github_refused" | "github_unreachable" | "secret_found";

/**
 * `readsRemotes: true` marks a tally from this read (`ade cloud push-work` and
 * `work-state` both): each lane's `ahead` counts commits no remote has, and a
 * lane it couldn't read is `failed`. An older ADE left it out; its `clean`
 * primary lane may still hold unpushed commits, so the server trusts only this.
 */
export type CloudPushWorkResult = { readsRemotes: true; pushed: number; failed: number; skipped: number; stashes: string[]; lanes: CloudPushWorkLane[] };

const GITHUB_REFUSED_KINDS: ReadonlySet<string> = new Set(["auth_failed", "permission_denied", "repository_not_found"]);
const GITHUB_UNREACHABLE = /could not resolve host|failed to connect|connection (timed out|refused|reset)|timed out|network is unreachable/i;
/**
 * A host git names in its error: a remote URL (`https://`, `ssh://`, `git@`,
 * past any user part), or ssh's and curl's own words for a host they couldn't find or reach.
 */
const REMOTE_HOST = /(?:https?:\/\/|ssh:\/\/|git@)(?:[^@\s/'"]+@)?([a-z0-9.-]+)|could not resolve host(?:name)?:?\s+([a-z0-9.-]+)|connect to host\s+([a-z0-9.-]+)/gi;
/** `git fetch --all` names each remote it reads, the ones that worked too: "Fetching origin", "From <url>", a ref line. */
const PROGRESS_LINE = /^(?:Fetching \S|From \S|To \S|\s)/;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Why GitHub stopped a fetch or a push, read from git's error; undefined when
 * it wasn't GitHub. `git fetch --all` also reads other remotes: an error that
 * names only other hosts (a GitLab remote's 403) is not GitHub's to fix.
 */
function githubFailReason(error: unknown): CloudPushWorkFailReason | undefined {
  const failure = errorText(error).split("\n").filter((line) => !PROGRESS_LINE.test(line)).join("\n");
  const hosts = Array.from(failure.matchAll(REMOTE_HOST), (match) => (match[1] ?? match[2] ?? match[3])!.toLowerCase());
  if (hosts.length > 0 && !hosts.some((host) => host === "github.com" || host.endsWith(".github.com"))) return undefined;
  const kind = classifyGitPushFailure(failure)?.kind;
  if (kind && GITHUB_REFUSED_KINDS.has(kind)) return "github_refused";
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError" || name === "GitTimeoutError") return "github_unreachable";
  return GITHUB_UNREACHABLE.test(failure) ? "github_unreachable" : undefined;
}

type Logger = { info(event: string, data?: unknown): void; warn(event: string, data?: unknown): void };

type PushRuntime = Pick<AdeRuntime, "gitService"> & Partial<Pick<AdeRuntime, "projectSecretService">>;

/**
 * Commits a dirty lane, then pushes it; null when both went through. Only the
 * push talks to GitHub, so only its failure carries GitHub's reason: a slow
 * commit hook is the lane's own. Nobody reads an unattended push, so what it
 * would send is read first, before anything in the lane changes, and the
 * commit again after its hooks ran: a secret in it, or a read that fails,
 * stops the lane before its push.
 */
async function pushLane(
  runtime: PushRuntime,
  lane: { id: string; worktreePath: string; branchRef: string },
  dirty: boolean,
  staged: string | null,
  message: string,
): Promise<{ error: unknown; reason?: CloudPushWorkFailReason; secretFiles?: string[] } | null> {
  const laneId = lane.id;
  const stopped = (check: Exclude<PushSecretCheck, { ok: true }>) => {
    if (!check.found) return { error: new Error(check.error) };
    const secretFiles = check.more > 0 ? [...check.files, `+${check.more} more`] : check.files;
    return { error: new Error(`${BRAND.NAME} found what looks like a secret in ${secretFiles.join(", ")}, so it didn't push this lane.`), reason: "secret_found" as const, secretFiles };
  };
  try {
    const secretValues = Object.values(runtime.projectSecretService?.valuesForProcess() ?? {});
    const before = await checkPushForSecrets(lane.worktreePath, secretValues, dirty ? "uncommitted" : "unpushed");
    if (!before.ok) return stopped(before);
    if (dirty) {
      // Staging the files replaces the staged version.
      if (staged) await keepStagedVersion(lane, staged);
      // `git add -A` honours .gitignore: files git ignores are never committed or pushed.
      await runtime.gitService.stageAll({ laneId, paths: [] });
      // A computer with no git identity commits with ADE's (the runtime's `commitIdentityFallback`).
      await runtime.gitService.commit({ laneId, message });
      // A commit hook may have changed what the commit holds.
      const after = await checkPushForSecrets(lane.worktreePath, secretValues, "lastCommit");
      if (!after.ok) return stopped(after);
    }
  } catch (error) {
    return { error };
  }
  try {
    await runtime.gitService.push({ laneId });
    return null;
  } catch (error) {
    return { error, reason: githubFailReason(error) };
  }
}

const stagedBranchOf = (lane: { branchRef: string }): string => stagedBranchName(localBranchNamesOfLaneRef(lane.branchRef)[0] ?? null);

/** Puts the staged version on its branch. A branch of that name with something else on it is not moved: the lane then stays as it is. */
async function keepStagedVersion(lane: { worktreePath: string; branchRef: string }, staged: string): Promise<void> {
  const opts = { cwd: lane.worktreePath, timeoutMs: 15_000 };
  const name = stagedBranchOf(lane);
  if (await hasLocalBranch(lane.worktreePath, name)) {
    if ((await runGitOrThrow(["rev-parse", `refs/heads/${name}`], opts)).trim() === staged) return;
    throw new Error(`The branch ${name} exists already, so ${BRAND.NAME} left this lane's staged version where it is.`);
  }
  await runGitOrThrow(["update-ref", `refs/heads/${name}`, staged, ""], opts);
}

export async function pushCloudComputerWork(args: {
  /** One loader per project, so a project that won't open doesn't stop the rest. */
  projects: ReadonlyArray<() => Promise<PushRuntime & Pick<AdeRuntime, "laneService" | "projectRoot">>>;
  /**
   * Only read which lanes have work that isn't on GitHub; change nothing.
   * Delete lane asks this first so it can warn. Archived lanes count either
   * way: deleting or freeing the computer takes their work too.
   */
  check?: boolean;
  /** The commit message for uncommitted work (the server's idle cleanup sends its own); ADE's default otherwise. */
  message?: string | null;
  /** Sets the computer's git identity when nobody did (`ensureCloudGitIdentity`), before any commit. */
  ensureIdentity?: () => Promise<unknown>;
  logger?: Logger;
}): Promise<CloudPushWorkResult> {
  const message = args.message?.trim() || COMMIT_MESSAGE;
  if (!args.check && args.ensureIdentity) {
    await args.ensureIdentity().catch((error: unknown) => {
      args.logger?.warn("cloud.push_work_identity_failed", { error: errorText(error) });
    });
  }
  const tally: CloudPushWorkResult = { readsRemotes: true, pushed: 0, failed: 0, skipped: 0, stashes: [], lanes: [] };
  for (const load of args.projects) {
    try {
      const runtime = await load();
      const inProject = args.projects.length > 1 ? { projectName: path.basename(runtime.projectRoot) } : {};
      runtime.laneService.invalidateListCache();
      // "Everything is on GitHub" has to be true now, so each lane is read
      // uncached, against the remotes (the list's `ahead` counts past the base,
      // which is 0 for the primary lane), and a read that fails is not "clean".
      const lanes = await runtime.laneService.list({ includeArchived: true, includeStatus: false });
      // One fetch of every remote per project before the read (every lane
      // shares its refs), in a push and in a check alike: a branch
      // force-pushed or deleted on GitHub must not leave a stale tracking ref
      // that makes unpushed commits read as saved. A branch merged and
      // deleted on GitHub reads as saved because its changes are in the base
      // (`readUnsavedWork`), so it is not pushed back. A fetch that fails
      // marks every lane of the project `failed`, so the computer is kept and
      // delete says ADE couldn't read the work, or what GitHub said.
      let fetchFailed: { reason?: CloudPushWorkFailReason } | null = null;
      const anchor = lanes.find((lane) => lane.laneType === "primary") ?? lanes[0];
      if (anchor) {
        const deadline = AbortSignal.timeout(FETCH_STEP_TIMEOUT_MS);
        try {
          await runtime.gitService.fetch({ laneId: anchor.id, allRemotes: true, signal: deadline });
        } catch (error) {
          // The step's own deadline stops git with a plain "Git was cancelled.":
          // nothing else runs at a free or a check, so that is a fetch with no answer.
          fetchFailed = { reason: deadline.aborted ? "github_unreachable" : githubFailReason(error) };
          args.logger?.warn("cloud.push_work_fetch_failed", { error: errorText(error) });
        }
      }
      for (const lane of lanes) {
        const primary = lane.laneType === "primary";
        const entry: CloudPushWorkLane = { kind: primary ? "main" : "lane", ...inProject, laneId: lane.id, laneName: lane.name, branchRef: lane.branchRef, primary, dirty: false, ahead: 0, state: "clean" };
        tally.lanes.push(entry);
        if (fetchFailed) {
          entry.state = "failed";
          if (fetchFailed.reason) entry.reason = fetchFailed.reason;
          tally.failed += 1;
          continue;
        }
        let unsaved: Awaited<ReturnType<typeof runtime.laneService.readUnsavedWork>>;
        try {
          unsaved = await runtime.laneService.readUnsavedWork(lane.id);
        } catch (error) {
          entry.state = "failed";
          tally.failed += 1;
          args.logger?.warn("cloud.push_work_lane_unreadable", { laneId: lane.id, error: errorText(error) });
          continue;
        }
        const { dirty, unpushedCommits: ahead, setAside } = unsaved;
        entry.dirty = dirty || setAside;
        entry.ahead = ahead;
        if (unsaved.changedFiles) entry.files = unsaved.changedFiles;
        if (setAside) entry.setAside = true;
        const pushable = dirty || ahead > 0;
        if (!pushable && !setAside) {
          // Nothing found to push, and GitHub didn't say that it has the lane's commits: not "clean".
          if (unsaved.unchecked) {
            entry.state = "failed";
            entry.reason = "github_unreachable";
            tally.failed += 1;
          }
          continue;
        }
        let staged: string | null = null;
        try {
          if (dirty) staged = await readStagedVersionCommit({ worktreePath: lane.worktreePath });
        } catch (error) {
          entry.state = "failed";
          tally.failed += 1;
          args.logger?.warn("cloud.push_work_lane_unreadable", { laneId: lane.id, error: errorText(error) });
          continue;
        }
        if (primary || args.check || !pushable) {
          entry.state = "unpushed";
          if (primary) tally.skipped += 1;
          // Its commits may be on GitHub, which didn't say: that is not "work GitHub doesn't have".
          if (unsaved.unchecked) {
            entry.state = "failed";
            entry.reason = "github_unreachable";
            tally.failed += 1;
          }
          if (staged) tally.lanes.push({ kind: "staged", ...inProject, laneId: stagedVersionId(lane.id), laneName: `${lane.name} (staged version)`, branchRef: stagedBranchOf(lane), primary: false, dirty: false, ahead: 1, state: "unpushed" });
          continue;
        }
        const failure = await pushLane(runtime, lane, dirty, staged, message);
        if (!failure) {
          entry.state = setAside ? "unpushed" : "pushed";
          tally.pushed += 1;
          continue;
        }
        entry.state = "failed";
        if (failure.reason) entry.reason = failure.reason;
        if (failure.secretFiles) entry.secretFiles = failure.secretFiles;
        tally.failed += 1;
        args.logger?.warn(failure.secretFiles ? "cloud.push_work_secret_found" : "cloud.push_work_lane_failed", { laneId: lane.id, error: errorText(failure.error) });
      }
      // After the pushes, so a branch one of them sent is not named. A read that fails counts as a project that couldn't be read.
      const branches = fetchFailed ? [] : await readUnownedBranches({ cwd: runtime.projectRoot, laneRefs: lanes.map((lane) => lane.branchRef) });
      for (const { name, tip, ahead, unchecked } of branches) {
        if (unchecked) tally.failed += 1;
        tally.lanes.push({
          kind: "branch", ...inProject, laneId: unownedBranchId(runtime.projectRoot, name, tip), laneName: name, branchRef: name, primary: false, dirty: false, ahead,
          ...(unchecked ? { state: "failed", reason: "github_unreachable" } : { state: "unpushed" }),
        });
      }
      tally.stashes.push(...(await readStashes(runtime.projectRoot)).map(({ tip }) => tip));
    } catch (error) {
      // A project that couldn't be read wasn't saved; the tally must not say it was.
      tally.failed += 1;
      args.logger?.warn("cloud.push_work_project_failed", { error: errorText(error) });
    }
  }
  tally.stashes.sort();
  args.logger?.info("cloud.push_work", { pushed: tally.pushed, failed: tally.failed, skipped: tally.skipped, check: args.check === true });
  return tally;
}

/** The stashes that the save at the end of the last push had. */
let savedStashes = "";

/**
 * The answer of `work-state`: the stashes as one more line, so that each app, an older one too, names them before a
 * delete. The server's free leaves the line out only by the id of saved ones (`frees.ts`): a stash made since stops it.
 */
export function withStashLine(tally: CloudPushWorkResult): CloudPushWorkResult {
  const count = tally.stashes.length;
  if (count === 0) return tally;
  const laneId = tally.stashes.join() === savedStashes ? SAVED_STASHES_LINE_ID : "stashes";
  return { ...tally, lanes: [...tally.lanes, { kind: "stash", laneId, laneName: `${count} ${count === 1 ? "stash" : "stashes"}, only on this computer`, branchRef: "", primary: false, dirty: true, ahead: 0, state: "unpushed" }] };
}

/** `ade cloud push-work` answers within 150 s in all (`buildCloudPushWorkPlan`). */
const PUSH_WITH_SAVE_MS = 130_000;

/**
 * The end of a push: a free deletes the computer after it, so its stashes are saved now, and the saved copy of one that
 * the person took out goes. One that can never be stored stops nothing (`cloudLaneBackup.ts`); with a stash here, a save
 * that didn't go through counts as failed, so the computer stays. The same goes for the files that git ignores: the push
 * carries none, and the saved copy has them only when that save says so (`ignoredFilesLeft`).
 */
export async function saveStashesAfterPush(
  tally: CloudPushWorkResult,
  startedAt: number,
  save: ((budgetMs: number, backupsOnly: boolean) => Promise<{ backups: { state: string; ignoredFilesLeft?: boolean } | null }>) | null,
  logger?: Logger,
): Promise<CloudPushWorkResult> {
  if (tally.failed > 0) return tally;
  const leftMs = Math.max(5_000, Math.min(60_000, startedAt + PUSH_WITH_SAVE_MS - Date.now()));
  let timer: NodeJS.Timeout | undefined;
  const saved = await Promise.race([
    save?.(leftMs, true).catch(() => null) ?? null,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), leftMs); }),
  ]).finally(() => clearTimeout(timer));
  if (saved?.backups?.state === "current") {
    savedStashes = tally.stashes.join();
    return tally;
  }
  // With no save, nothing says whether the ignored files are in a copy.
  const ignoredLeft = save != null && saved?.backups?.ignoredFilesLeft !== false;
  if (tally.stashes.length === 0 && !ignoredLeft) return tally;
  logger?.warn("cloud.push_work_copies_unsaved", { stashes: tally.stashes.length, ignoredLeft });
  if (!ignoredLeft) return { ...tally, failed: 1 };
  return { ...tally, failed: 1, lanes: [...tally.lanes, { kind: "lane", laneId: "ignored-files", laneName: "files that Git ignores", branchRef: "", primary: false, dirty: true, ahead: 0, state: "failed" }] };
}

/**
 * The read a move asks for before the person's app deletes this computer. The
 * delete follows the answer with no save in between, so new work is refused
 * from before the read (`cloudDeleteFreeze.ts`) until the delete, or until
 * `keepComputer`. An agent already at work may write after its lane was read,
 * so that is an answer of its own.
 */
export async function readComputerWorkForDelete(args: {
  readBusy: () => Promise<{ reasons: readonly string[] }>;
  readWork: () => Promise<CloudPushWorkResult>;
}): ReturnType<CrossMachineComputerWorkRead> {
  const keepComputer = freezeCloudComputerForMoveDelete();
  try {
    const { reasons } = await args.readBusy();
    if (reasons.some((reason) => (MOVE_DELETE_WAITS_FOR as Record<string, boolean>)[reason] !== false)) return { failed: 0, lanes: [], working: true, keepComputer };
    return { ...await args.readWork(), keepComputer };
  } catch (error) {
    keepComputer();
    throw error;
  }
}
