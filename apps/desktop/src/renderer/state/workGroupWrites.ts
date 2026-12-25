import type { OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { sameSessionWorkGroupValue } from "../lib/sessionListCache";

/**
 * Workstream Group changes shown before the machine that owns each chat has
 * confirmed them: the hold that keeps a change over older reads, and the
 * writer that sends changes in order and undoes the ones that failed.
 */

/** A read that began before a landed write can still answer for this long. */
const LANDED_HOLD_MS = 15_000;
/** Whatever became of a write, its change stops covering what the machine says after this. */
export const WORK_GROUP_WRITE_HOLD_MAX_MS = 2 * 60_000;

export type HeldWorkGroup = { workGroup: SessionWorkGroup | null; expiresAtMs: number; writing: boolean };

export function holdWorkGroup(workGroup: SessionWorkGroup | null, writing: boolean, nowMs: number): HeldWorkGroup {
  return { workGroup, writing, expiresAtMs: nowMs + (writing ? WORK_GROUP_WRITE_HOLD_MAX_MS : LANDED_HOLD_MS) };
}

/** A row just read, with the change held for it. Drops a hold that is over, or that the read confirms. */
export function applyHeldWorkGroup(
  held: Map<string, HeldWorkGroup>,
  row: TerminalSessionSummary,
  nowMs: number,
): TerminalSessionSummary {
  const hold = held.get(row.id);
  if (!hold) return row;
  if (hold.expiresAtMs <= nowMs) {
    held.delete(row.id);
    return row;
  }
  if (!sameSessionWorkGroupValue(row.workGroup, hold.workGroup)) return { ...row, workGroup: hold.workGroup };
  if (!hold.writing) held.delete(row.id);
  return row;
}

/**
 * The tab a change was made in, by its project and the machine it is bound to.
 * Not the tab's live address, which goes away while that machine is offline:
 * the rows are still that tab's.
 */
export type WorkGroupWriteOrigin = { projectStateKey: string | null; binding: OpenProjectBinding | null };

export type WorkGroupWriteTarget = {
  sessionId: string;
  /** The machine that owns the chat; null for the tab's own. */
  binding: OpenProjectBinding | null;
  current: SessionWorkGroup | null;
  next: SessionWorkGroup | null;
};

export type WorkGroupChanges = ReadonlyMap<string, SessionWorkGroup | null>;

/** `released`: no hold stays, the next read decides. */
export type WorkGroupHoldState = "writing" | "landed" | "released";

/** Whether a chat lives on another machine than its tab's: its row is in the cross-machine store. */
export function isForeignToTab(origin: WorkGroupWriteOrigin, binding: OpenProjectBinding | null): binding is OpenProjectBinding {
  return binding !== null && binding.key !== origin.binding?.key;
}

/**
 * Sends group changes to the machines that own the chats. Changes to one chat
 * go out in the order they were made, and every change ends as landed or as
 * rolled back to the last group its machine confirmed, also after the tab lost
 * its machine or shows another project.
 */
export function createWorkGroupWriter(view: {
  /** The project the tab shows now. */
  projectStateKey: () => string | null;
  showTabRows: (changes: WorkGroupChanges, state: WorkGroupHoldState, origin: WorkGroupWriteOrigin) => void;
  showForeignRows: (binding: OpenProjectBinding, changes: WorkGroupChanges, state: WorkGroupHoldState) => void;
}) {
  type Write = { confirmed: { workGroup: SessionWorkGroup | null }; done: Promise<void> };
  /** The newest unfinished write of each chat. */
  const latest = new Map<string, Write>();

  const show = (
    origin: WorkGroupWriteOrigin,
    rows: ReadonlyArray<{ target: WorkGroupWriteTarget; workGroup: SessionWorkGroup | null }>,
    state: WorkGroupHoldState,
  ): void => {
    const tabRows = new Map<string, SessionWorkGroup | null>();
    const foreign = new Map<string, { binding: OpenProjectBinding; changes: Map<string, SessionWorkGroup | null> }>();
    for (const { target: { sessionId, binding }, workGroup } of rows) {
      if (!isForeignToTab(origin, binding)) {
        tabRows.set(sessionId, workGroup);
        continue;
      }
      const machine = foreign.get(binding.key) ?? { binding, changes: new Map() };
      machine.changes.set(sessionId, workGroup);
      foreign.set(binding.key, machine);
    }
    // Another project's rows are on screen: this one's are read again when it returns.
    if (tabRows.size > 0 && view.projectStateKey() === origin.projectStateKey) view.showTabRows(tabRows, state, origin);
    for (const { binding, changes } of foreign.values()) view.showForeignRows(binding, changes, state);
  };

  return {
    /**
     * Shows `targets`, then calls `send` once every earlier change to the same
     * chats has finished, with the group each chat's machine has by then: not
     * always the one on screen when the person made this change. `send` answers
     * with the new group of each chat that took it. Resolves to the targets
     * that did and that no newer change has replaced.
     */
    async write(
      origin: WorkGroupWriteOrigin,
      targets: ReadonlyArray<WorkGroupWriteTarget>,
      send: (confirmed: WorkGroupChanges) => Promise<WorkGroupChanges>,
    ): Promise<WorkGroupWriteTarget[]> {
      const earlier = targets.map(({ sessionId }) => latest.get(sessionId));
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      // Overlapping writes share what is confirmed, so the last one to fail
      // rolls back to what an earlier one landed.
      const writes = targets.map(({ current }, index): Write => ({
        confirmed: earlier[index]?.confirmed ?? { workGroup: current },
        done,
      }));
      targets.forEach(({ sessionId }, index) => latest.set(sessionId, writes[index]!));
      let landed: WorkGroupChanges = new Map();
      const settled: WorkGroupWriteTarget[] = [];
      try {
        show(origin, targets.map((target) => ({ target, workGroup: target.next })), "writing");
        await Promise.all(earlier.map((write) => write?.done));
        landed = await send(new Map(targets.map(({ sessionId }, index) => [sessionId, writes[index]!.confirmed.workGroup])));
      } finally {
        finish();
        const failed: WorkGroupWriteTarget[] = [];
        targets.forEach((target, index) => {
          const { sessionId } = target;
          const write = writes[index]!;
          const took = landed.has(sessionId);
          if (took) write.confirmed.workGroup = landed.get(sessionId) ?? null;
          if (latest.get(sessionId) !== write) return;
          latest.delete(sessionId);
          (took ? settled : failed).push({ ...target, current: write.confirmed.workGroup });
        });
        const confirmed = (rows: WorkGroupWriteTarget[]) => rows.map((target) => ({ target, workGroup: target.current }));
        show(origin, confirmed(settled), "landed");
        show(origin, confirmed(failed), "released");
      }
      return settled;
    },
  };
}
