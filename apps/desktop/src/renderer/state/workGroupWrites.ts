import type { OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { sameSessionWorkGroupValue } from "../lib/sessionListCache";
import { selectActiveProjectStateKey, type AppState } from "./appStore";

/**
 * Workstream Group changes shown before the machine that owns each chat has
 * confirmed them: the hold that keeps a change over older reads, and the
 * writer that sends changes in order and undoes the ones that failed.
 */

/** A read that began before a landed write can still answer for this long. */
const LANDED_HOLD_MS = 15_000;
/**
 * How long a write may stay unanswered: its change then stops covering what
 * its machine says, and the next change to the chat goes out. A call to a
 * machine that hangs can stay open for half an hour.
 */
export const WORK_GROUP_WRITE_MAX_MS = 2 * 60_000;

export type HeldWorkGroup = { workGroup: SessionWorkGroup | null; expiresAtMs: number; writing: boolean };

/** `released`: no hold stays, the next read decides. */
export type WorkGroupHoldState = "writing" | "landed" | "released";

export type WorkGroupChanges = ReadonlyMap<string, SessionWorkGroup | null>;

/** Starts the hold over each changed chat, or ends it when `released`. */
export function holdWorkGroups(
  held: Map<string, HeldWorkGroup>,
  changes: WorkGroupChanges,
  state: WorkGroupHoldState,
  nowMs: number,
): void {
  const writing = state === "writing";
  for (const [sessionId, workGroup] of changes) {
    if (state === "released") held.delete(sessionId);
    else held.set(sessionId, { workGroup, writing, expiresAtMs: nowMs + (writing ? WORK_GROUP_WRITE_MAX_MS : LANDED_HOLD_MS) });
  }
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

export type WorkGroupWriteOrigin = { projectStateKey: string | null; binding: OpenProjectBinding | null };

/**
 * The tab a change is made in, by its project and the machine it is bound to.
 * Not the tab's live address (`useTabCopyPin`), which goes away while that
 * machine is offline: the rows are still that tab's.
 */
export function workGroupWriteOrigin(tab: Pick<AppState, "project" | "projectBinding">): WorkGroupWriteOrigin {
  return { projectStateKey: selectActiveProjectStateKey(tab), binding: tab.projectBinding };
}

/** A chat's machine when it is not its tab's own: its row is in the cross-machine store. */
export function machineOutsideTab(
  origin: WorkGroupWriteOrigin,
  binding: OpenProjectBinding | null,
): OpenProjectBinding | null {
  return binding && binding.key !== origin.binding?.key ? binding : null;
}

export type WorkGroupWriteTarget = {
  sessionId: string;
  /** The machine that owns the chat; null for the tab's own. */
  binding: OpenProjectBinding | null;
  current: SessionWorkGroup | null;
  next: SessionWorkGroup | null;
};

type Write = { confirmed: { workGroup: SessionWorkGroup | null }; done: Promise<void> };

/** The newest unfinished write of each chat, over every Work page: two project tabs can list the same chat. */
const newestWrites = new Map<string, Write>();

/**
 * Sends group changes to the machines that own the chats. Changes to one chat
 * go out in the order they were made, and every change ends as landed or as
 * rolled back to the last group its machine confirmed, also after the tab lost
 * its machine or shows another project.
 */
export function createWorkGroupWriter(view: {
  /** What the tab shows now, which can be another project or another machine's copy of this one. */
  tab: () => WorkGroupWriteOrigin;
  /** Changes the lists kept for the tab's project, which can be off screen. */
  keepTabRows: (changes: WorkGroupChanges, origin: WorkGroupWriteOrigin) => void;
  showTabRows: (changes: WorkGroupChanges, state: WorkGroupHoldState) => void;
  showForeignRows: (binding: OpenProjectBinding, changes: WorkGroupChanges, state: WorkGroupHoldState) => void;
}) {
  type Row = { target: WorkGroupWriteTarget; workGroup: SessionWorkGroup | null };
  /** The write that decides what this page shows for each chat: its own newest. */
  const shown = new Map<string, Write>();

  const show = (origin: WorkGroupWriteOrigin, rows: ReadonlyArray<Row>, state: WorkGroupHoldState): void => {
    const tab = view.tab();
    const kept = new Map<string, SessionWorkGroup | null>();
    const tabRows = new Map<string, SessionWorkGroup | null>();
    const foreign = new Map<string, { machine: OpenProjectBinding; changes: Map<string, SessionWorkGroup | null> }>();
    for (const { target: { sessionId, binding }, workGroup } of rows) {
      const machine = binding ?? origin.binding;
      const wasForeign = machineOutsideTab(origin, binding) !== null;
      if (!wasForeign) kept.set(sessionId, workGroup);
      const inTab = machine ? machine.key === tab.binding?.key : tab.projectStateKey === origin.projectStateKey;
      if (inTab) tabRows.set(sessionId, workGroup);
      // Also for a chat that was foreign when the change began: its hold is in that store.
      if (machine && (wasForeign || !inTab)) {
        const entry = foreign.get(machine.key) ?? { machine, changes: new Map() };
        entry.changes.set(sessionId, workGroup);
        foreign.set(machine.key, entry);
      }
    }
    if (kept.size > 0) view.keepTabRows(kept, origin);
    if (tabRows.size > 0) view.showTabRows(tabRows, state);
    for (const { machine, changes } of foreign.values()) view.showForeignRows(machine, changes, state);
  };

  return {
    /**
     * Shows `targets`, then calls `send` once every earlier change to the same
     * chats has ended, with the group each chat's machine has by then: not
     * always the one on screen when the person made this change. `send` answers
     * with the new group of each chat that took it.
     */
    async write(
      origin: WorkGroupWriteOrigin,
      targets: ReadonlyArray<WorkGroupWriteTarget>,
      send: (confirmed: WorkGroupChanges) => Promise<WorkGroupChanges>,
    ): Promise<void> {
      const earlier = targets.map(({ sessionId }) => newestWrites.get(sessionId));
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      // Overlapping writes share what is confirmed, so the last one to fail
      // rolls back to what an earlier one landed.
      const writes = targets.map(({ current }, index): Write => ({
        confirmed: earlier[index]?.confirmed ?? { workGroup: current },
        done,
      }));
      targets.forEach(({ sessionId }, index) => {
        newestWrites.set(sessionId, writes[index]!);
        shown.set(sessionId, writes[index]!);
      });
      const showNext = () => show(
        origin,
        targets
          .filter(({ sessionId }, index) => shown.get(sessionId) === writes[index])
          .map((target) => ({ target, workGroup: target.next })),
        "writing",
      );
      let landed: WorkGroupChanges = new Map();
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      try {
        showNext();
        if (earlier.some(Boolean)) {
          await Promise.all(earlier.map((write) => write?.done));
          // Several slow changes can take longer than a hold lasts.
          showNext();
        }
        landed = await Promise.race([
          send(new Map(targets.map(({ sessionId }, index) => [sessionId, writes[index]!.confirmed.workGroup]))),
          new Promise<WorkGroupChanges>((resolve) => {
            giveUp = setTimeout(() => resolve(new Map()), WORK_GROUP_WRITE_MAX_MS);
          }),
        ]);
      } finally {
        clearTimeout(giveUp);
        const settled: Row[] = [];
        const failed: Row[] = [];
        targets.forEach((target, index) => {
          const { sessionId } = target;
          const write = writes[index]!;
          const took = landed.has(sessionId);
          if (took) write.confirmed.workGroup = landed.get(sessionId) ?? null;
          if (newestWrites.get(sessionId) === write) newestWrites.delete(sessionId);
          if (shown.get(sessionId) !== write) return;
          shown.delete(sessionId);
          (took ? settled : failed).push({ target, workGroup: write.confirmed.workGroup });
        });
        finish();
        show(origin, settled, "landed");
        show(origin, failed, "released");
      }
    },
  };
}
