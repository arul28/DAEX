/**
 * Tells a live Lead which of its children a restart cut off and nothing
 * continues: continuing is off or paused, the cut-off is old, or the startup
 * sweep's bounds left the child out. It reports and never continues a child.
 *
 * Selection is by saved state, not by age: only a turn that this version saw
 * start and never saw end is owed (`openTurn`), or a stop saved for a continue
 * that did not run. Chats cut off before that mark existed are left alone.
 *
 * One Lead's children go together, so their reports join one wake
 * (`parentWakeBatcher`'s gather time).
 */

/** Children reported before the pass rests; a Lead's group is never split. */
export const RESTART_REPORT_PASS_LIMIT = 100;
export const RESTART_REPORT_PASS_REST_MS = 60_000;

export type RestartReportLeadState =
  /** Idle or at work: takes a report now. */
  | "live"
  /** Stopped, cut off itself, or waiting on the person: told after its next finished turn. */
  | "stopped"
  /** In another project or on another computer: its own side decides (`ExternalParentWake.startupReport`). */
  | "elsewhere"
  /** Not a Lead here, or put away: nobody waits. */
  | "gone";

export function createRestartStoppedReportPass(deps: {
  /** Children that report to a parent, by saved rows; the parent can be elsewhere. */
  listChildren: () => Array<{ childId: string; parentId: string }>;
  leadState: (parentId: string) => RestartReportLeadState;
  /** Reads the child's saved state; true if a restart left it owing a report and reporting starts no work. */
  owesReport: (childId: string) => boolean;
  /** Closes the cut-off turn and queues its "stopped". Must not continue the child. */
  report: (childId: string) => void;
  onError: (error: unknown, childId: string | null) => void;
}) {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Leads to look at again once a turn of theirs finishes. */
  const waiting = new Set<string>();
  let running: Promise<void> = Promise.resolve();

  // Each child reads a file, and a report a transcript: let the event loop breathe.
  const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

  const pass = async (onlyParentId?: string): Promise<void> => {
    if (disposed) return;
    const groups = new Map<string, string[]>();
    for (const { childId, parentId } of deps.listChildren()) {
      if (onlyParentId && parentId !== onlyParentId) continue;
      const group = groups.get(parentId);
      if (group) group.push(childId);
      else groups.set(parentId, [childId]);
    }
    let reported = 0;
    for (const [parentId, children] of groups) {
      if (deps.leadState(parentId) === "gone") continue;
      if (reported >= RESTART_REPORT_PASS_LIMIT) {
        timer ??= setTimeout(() => {
          timer = null;
          run();
        }, RESTART_REPORT_PASS_REST_MS);
        timer.unref?.();
        return;
      }
      for (const childId of children) {
        await breathe();
        if (disposed) return;
        try {
          if (!deps.owesReport(childId)) continue;
          // Read again for each child: the person can stop the Lead meanwhile.
          const state = deps.leadState(parentId);
          if (state === "stopped") waiting.add(parentId);
          if (state !== "live" && state !== "elsewhere") break;
          deps.report(childId);
          reported += 1;
        } catch (error) {
          deps.onError(error, childId);
        }
      }
    }
  };

  /** One pass at a time, so two never report the same child. */
  const run = (onlyParentId?: string): Promise<void> => {
    running = running.then(() => pass(onlyParentId)).catch((error) => deps.onError(error, null));
    return running;
  };

  return {
    run: () => run(),
    /** True if this Lead takes no report now; its children are looked at after its next finished turn. */
    waitsForLead(parentId: string): boolean {
      if (deps.leadState(parentId) !== "stopped") return false;
      waiting.add(parentId);
      return true;
    },
    leadTurnCompleted(parentId: string): void {
      if (waiting.delete(parentId)) void run(parentId);
    },
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      waiting.clear();
    },
  };
}
