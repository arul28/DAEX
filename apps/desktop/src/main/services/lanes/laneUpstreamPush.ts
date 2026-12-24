import fs from "node:fs";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { runGit } from "../git/git";
import { runGitWithGithubAuthFallback } from "../git/gitTransportAuth";
import type { Logger } from "../logging/logger";

/**
 * The best-effort `git push -u origin <branch>` a new or imported lane makes,
 * run after the lane is returned: it can take a minute on a slow network, and
 * nothing the lane does first needs the upstream. Kept per lane so the steps
 * it could race wait for it: a delete stops it (and then deletes the remote
 * branch it may have made, when asked to); a branch rename or a reclaim waits
 * for it to finish.
 */
export function createLaneUpstreamPushes(deps: {
  logger: Pick<Logger, "info">;
  /** The lane now tracks a remote branch. */
  onPushed: (laneId: string) => void;
}) {
  const pending = new Map<string, { controller: AbortController; done: Promise<void> }>();

  const start = (args: {
    laneId: string;
    worktreePath: string;
    branchRef: string;
    /** Push only when the branch tracks nothing yet (an imported branch may already). */
    onlyWithoutUpstream?: boolean;
  }): void => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const done = (async () => {
      try {
        if (args.onlyWithoutUpstream) {
          // The named branch's upstream, not HEAD's: a checkout in the lane
          // meanwhile must not make a tracking branch look untracked.
          const upstreamCheck = await runGit(
            ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${args.branchRef}@{upstream}`],
            { cwd: args.worktreePath, timeoutMs: 5_000, signal: controller.signal },
          );
          if (upstreamCheck.exitCode === 0 || controller.signal.aborted) return;
        }
        if (!fs.existsSync(args.worktreePath)) return;
        // A lane of a project with no commit yet: online, its empty branch would stand there without the project's own one.
        const tip = await runGit(["rev-parse", "--verify", "--quiet", args.branchRef], { cwd: args.worktreePath, timeoutMs: 5_000, signal: controller.signal });
        if (tip.stdout.trim() === FIRST_COMMIT.oid || controller.signal.aborted) return;
        const result = await runGitWithGithubAuthFallback(["push", "-u", "origin", args.branchRef], {
          cwd: args.worktreePath,
          timeoutMs: 60_000,
          signal: controller.signal,
        });
        if (result.exitCode === 0) {
          deps.logger.info("laneService.upstream_push_done", { laneId: args.laneId, durationMs: Date.now() - startedAt });
          deps.onPushed(args.laneId);
        } else if (!result.cancelled) {
          deps.logger.info("laneService.upstream_push_failed", {
            laneId: args.laneId,
            durationMs: Date.now() - startedAt,
            error: (result.stderr || result.stdout || "").trim().slice(0, 300) || `exit ${result.exitCode}`,
          });
        }
      } catch (error) {
        // Non-fatal: the lane works locally without remote tracking.
        deps.logger.info("laneService.upstream_push_failed", {
          laneId: args.laneId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    const entry = { controller, done };
    pending.set(args.laneId, entry);
    void done.finally(() => {
      if (pending.get(args.laneId) === entry) pending.delete(args.laneId);
    });
  };

  /** Waits for the lane's push, if one runs; `stop` cancels it first. Never throws. */
  const settle = async (laneId: string, options: { stop?: boolean } = {}): Promise<void> => {
    const entry = pending.get(laneId);
    if (!entry) return;
    if (options.stop) entry.controller.abort();
    await entry.done.catch(() => undefined);
  };

  /**
   * A runtime shutting down: lets running pushes finish for up to `waitMs`,
   * then stops the rest and waits for their git to exit, so nothing runs
   * after the runtime is gone. Never throws.
   */
  const settleAll = async (waitMs: number): Promise<void> => {
    const entries = [...pending.values()];
    if (!entries.length) return;
    const allDone = Promise.all(entries.map((entry) => entry.done.catch(() => undefined)));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = await Promise.race([
      allDone.then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), waitMs); }),
    ]);
    if (timer) clearTimeout(timer);
    if (!timedOut) return;
    for (const entry of entries) entry.controller.abort();
    await allDone;
  };

  return { start, settle, settleAll };
}
