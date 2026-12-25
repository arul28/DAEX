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

/** Sends one change to the machines that own its chats. */
export type WorkGroupSend = (write: {
  /** The group each chat's machine has by now: not always the one on screen when the person made this change. */
  confirmed: WorkGroupChanges;
  /** To fill with the new group of each chat as soon as its machine took it: another machine may never answer. */
  landed: Map<string, SessionWorkGroup | null>;
  /** Aborted when the change is over, also without an answer: a newer one can be on its way, so send nothing more. */
  signal: AbortSignal;
}) => Promise<void>;

type Write = { confirmed: { workGroup: SessionWorkGroup | null }; done: Promise<void> };

/** The newest unfinished write of each chat, over every Work page: two project tabs can list the same chat. */
const newestWrites = new Map<string, Write>();

/** One copy of a chat: a chat that moved to another computer has the same id on both. */
const chatCopyKey = (origin: WorkGroupWriteOrigin, { sessionId, binding }: WorkGroupWriteTarget): string =>
  `${(binding ?? origin.binding)?.key ?? ""}\0${sessionId}`;

/**
 * Sends group changes to the machines that own the chats. Changes to one chat
 * go out in the order they were made, and every change ends as landed or as
 * rolled back to the last group its machine confirmed, also after the tab lost
 * its machine or shows another project.
 */
export function createWorkGroupWriter(view: {
  /** What the tab shows now, which can be another project or another machine's copy of this one. */
  tab: () => WorkGroupWriteOrigin;
  /** Changes the lists kept for a tab on the machine that owns the chats, which can be off screen. */
  keepTabRows: (changes: WorkGroupChanges, owner: WorkGroupWriteOrigin) => void;
  showTabRows: (changes: WorkGroupChanges, state: WorkGroupHoldState) => void;
  showForeignRows: (binding: OpenProjectBinding, changes: WorkGroupChanges, state: WorkGroupHoldState) => void;
}) {
  type Row = { target: WorkGroupWriteTarget; workGroup: SessionWorkGroup | null; newest: boolean };
  /** The write that decides what this page shows for each chat: its own newest. */
  const shown = new Map<string, Write>();

  const show = (origin: WorkGroupWriteOrigin, rows: ReadonlyArray<Row>, state: WorkGroupHoldState): void => {
    const tab = view.tab();
    const kept = new Map<string, { owner: WorkGroupWriteOrigin; changes: Map<string, SessionWorkGroup | null> }>();
    const tabRows = new Map<string, SessionWorkGroup | null>();
    const foreign = new Map<string, { machine: OpenProjectBinding; changes: Map<string, SessionWorkGroup | null> }>();
    for (const { target: { sessionId, binding }, workGroup, newest } of rows) {
      const machine = binding ?? origin.binding;
      // Every tab shares the kept lists, so only the newest change to a chat
      // goes in. It goes to the list of the machine that owns the chat, which
      // can be another tab's: the overtaken change there no longer corrects it.
      if (newest) {
        const outside = machineOutsideTab(origin, binding);
        const owner = outside ? workGroupWriteOrigin({ project: null, projectBinding: outside }) : origin;
        const entry = kept.get(machine?.key ?? "") ?? { owner, changes: new Map() };
        entry.changes.set(sessionId, workGroup);
        kept.set(machine?.key ?? "", entry);
      }
      if (machine ? machine.key === tab.binding?.key : tab.projectStateKey === origin.projectStateKey) {
        tabRows.set(sessionId, workGroup);
      }
      // Also for the tab's own chats: the tab can move to another machine's copy
      // and back meanwhile, and no hold may stay behind there. Every page shares
      // that store, so only the newest change to a chat, from any page, shows in it.
      if (machine && newest) {
        const entry = foreign.get(machine.key) ?? { machine, changes: new Map() };
        entry.changes.set(sessionId, workGroup);
        foreign.set(machine.key, entry);
      }
    }
    for (const { owner, changes } of kept.values()) view.keepTabRows(changes, owner);
    if (tabRows.size > 0) view.showTabRows(tabRows, state);
    for (const { machine, changes } of foreign.values()) view.showForeignRows(machine, changes, state);
  };

  return {
    /** Shows `targets`, then calls `send` once every earlier change to the same chats has ended. */
    async write(
      origin: WorkGroupWriteOrigin,
      targets: ReadonlyArray<WorkGroupWriteTarget>,
      send: WorkGroupSend,
    ): Promise<void> {
      const keys = targets.map((target) => chatCopyKey(origin, target));
      const earlier = keys.map((key) => newestWrites.get(key));
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      // Overlapping writes share what is confirmed, so the last one to fail
      // rolls back to what an earlier one landed.
      const writes = targets.map(({ current }, index): Write => ({
        confirmed: earlier[index]?.confirmed ?? { workGroup: current },
        done,
      }));
      keys.forEach((key, index) => {
        newestWrites.set(key, writes[index]!);
        shown.set(key, writes[index]!);
      });
      const isNewest = (index: number) => newestWrites.get(keys[index]!) === writes[index];
      const showNext = () => show(
        origin,
        targets
          .map((target, index) => ({ target, workGroup: target.next, newest: isNewest(index) }))
          .filter((_row, index) => shown.get(keys[index]!) === writes[index]),
        "writing",
      );
      const landed = new Map<string, SessionWorkGroup | null>();
      const over = new AbortController();
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      try {
        showNext();
        if (earlier.some(Boolean)) {
          await Promise.all(earlier.map((write) => write?.done));
          // Several slow changes can take longer than a hold lasts.
          showNext();
        }
        await Promise.race([
          send({
            confirmed: new Map(targets.map(({ sessionId }, index) => [sessionId, writes[index]!.confirmed.workGroup])),
            landed,
            signal: over.signal,
          }),
          new Promise<void>((resolve) => { giveUp = setTimeout(resolve, WORK_GROUP_WRITE_MAX_MS); }),
        ]);
      } finally {
        clearTimeout(giveUp);
        over.abort();
        const settled: Row[] = [];
        const released: Row[] = [];
        targets.forEach((target, index) => {
          const { sessionId } = target;
          const key = keys[index]!;
          const write = writes[index]!;
          const took = landed.has(sessionId);
          if (took) write.confirmed.workGroup = landed.get(sessionId) ?? null;
          const newest = isNewest(index);
          if (newest) newestWrites.delete(key);
          if (shown.get(key) !== write) return;
          shown.delete(key);
          // A change that another page overtook holds nothing: the next read brings the newer one.
          (took && newest ? settled : released).push({ target, workGroup: write.confirmed.workGroup, newest });
        });
        finish();
        show(origin, settled, "landed");
        show(origin, released, "released");
      }
    },
  };
}
