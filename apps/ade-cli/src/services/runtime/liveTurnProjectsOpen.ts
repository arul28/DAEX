/**
 * The brain's start opens, one at a time, the scopes the brain before it had
 * a chat or CLI turn running in when it stopped
 * (`takeLiveTurnProjectsFromStoppedBrains`). Opening a scope runs its chat
 * service's restart continue, so those chats continue within seconds instead
 * of when a window or phone next opens it.
 *
 * A root is a registered project, or the bots scope's state folder: DAEX
 * Scouts hosted outside any project run there, and that folder is never in
 * the project registry (`botScope.ts`). Before 2026-12-12 the open skipped
 * every root the registry did not know, so a scout cut off mid-turn by an
 * update stayed idle while project chats continued.
 */
import {
  noteLiveTurnProjectOpening,
  settleLiveTurnProjectAfterCrash,
} from "../../../../desktop/src/main/services/runtime/liveTurnProjects";

type Logger = {
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

export type LiveTurnScopeOpeners = {
  /** The registered project at `root`, or null. */
  projectIdAt: (root: string) => string | null;
  /** Opens a registered project (its runtime, so its chat service starts). */
  openProject: (projectId: string) => Promise<unknown>;
  /** This machine's bots scope; null on a brain with no scouts. */
  botsScope: { isRoot: (root: string) => boolean; open: () => Promise<unknown> } | null;
  /** True once the brain is shutting down: nothing more opens. */
  stopping: () => boolean;
  logger: Logger;
};

/** Opens each root in turn; answers how many opened. A root no scope here owns is settled (nothing to open). */
export async function openLiveTurnScopesAfterStop(
  roots: readonly string[],
  openers: LiveTurnScopeOpeners,
): Promise<{ opened: number }> {
  let opened = 0;
  for (const root of roots) {
    if (openers.stopping()) break;
    const projectId = openers.projectIdAt(root);
    const isBots = projectId === null && openers.botsScope?.isRoot(root) === true;
    if (projectId === null && !isBots) {
      settleLiveTurnProjectAfterCrash(root);
      continue;
    }
    noteLiveTurnProjectOpening(root);
    try {
      if (projectId !== null) await openers.openProject(projectId);
      else await openers.botsScope!.open();
      opened += 1;
      settleLiveTurnProjectAfterCrash(root);
    } catch (error) {
      // Kept on disk: if this brain crashes too, the next one tries it again.
      noteLiveTurnProjectOpening(null);
      openers.logger.warn("brain.project_after_crash_open_failed", {
        ...(projectId !== null ? { projectId } : { scope: "bots" }),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { opened };
}
