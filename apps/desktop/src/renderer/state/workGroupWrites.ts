import type { OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { BindingKeyMap, bindingComparisonKey, sameBindingKey } from "../lib/pathUtils";
import { patchSessionListCacheWorkGroups, sameSessionWorkGroupValue, withSessionWorkGroups } from "../lib/sessionListCache";
import { rootAppStoreApi, selectActiveProjectStateKey, surfaceStoresForProjectKey, type AppState, type AppStoreApi } from "./appStore";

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
  return binding && !sameBindingKey(binding.key, origin.binding?.key) ? binding : null;
}

/**
 * Puts changed groups in every list kept for `owner`'s tab: the cached reads,
 * the tab's live stores while it is open (another tab can make the change, and
 * an Upstream chat can be in front of it), and the root store, which keeps the
 * list of a tab that was dropped from memory.
 */
export function keepWorkGroups(
  tabStore: AppStoreApi,
  changes: WorkGroupChanges,
  { projectStateKey: key, binding }: WorkGroupWriteOrigin,
): void {
  patchSessionListCacheWorkGroups(binding, key, changes);
  if (!key) return;
  for (const store of new Set([tabStore, ...surfaceStoresForProjectKey(key), rootAppStoreApi])) {
    store.setState((prev) => {
      const rows = prev.sessionsCacheByProject[key];
      const next = rows && withSessionWorkGroups(rows, changes);
      return !next || next === rows ? prev : { sessionsCacheByProject: { ...prev.sessionsCacheByProject, [key]: next } };
    });
  }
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

type Write = {
  origin: WorkGroupWriteOrigin;
  target: WorkGroupWriteTarget;
  confirmed: { workGroup: SessionWorkGroup | null };
  done: Promise<void>;
};

/** The newest unfinished write of each chat, over every Work page: two project tabs can list the same chat. */
const newestWrites = new Map<string, Write>();

type WorkGroupPage = {
  /** What the tab shows now, which can be another project or another machine's copy of this one. */
  tab: () => WorkGroupWriteOrigin;
  showTabRows: (changes: WorkGroupChanges, state: WorkGroupHoldState) => void;
};

/** Every open Work page. A page keeps its own rows, so a change made in another tab has to reach it too. */
const openPages = new Set<WorkGroupPage>();

type Row = { target: WorkGroupWriteTarget; workGroup: SessionWorkGroup | null };

/** Shows the rows of `rows` that the page lists. */
function showOnPage(page: WorkGroupPage, origin: WorkGroupWriteOrigin, rows: ReadonlyArray<Row>, state: WorkGroupHoldState): void {
  const tab = page.tab();
  const tabRows = new Map(rows
    .filter(({ target }) => {
      const machine = target.binding ?? origin.binding;
      return machine ? sameBindingKey(machine.key, tab.binding?.key) : tab.projectStateKey === origin.projectStateKey;
    })
    .map(({ target, workGroup }) => [target.sessionId, workGroup]));
  if (tabRows.size > 0) page.showTabRows(tabRows, state);
}

/** One copy of a chat: a chat that moved to another computer has the same id on both. */
const chatCopyKey = (origin: WorkGroupWriteOrigin, { sessionId, binding }: WorkGroupWriteTarget): string =>
  `${bindingComparisonKey((binding ?? origin.binding)?.key ?? "")}\0${sessionId}`;

/**
 * Sends group changes to the machines that own the chats. Changes to one chat
 * go out in the order they were made, and every change ends as landed or as
 * rolled back to the last group its machine confirmed, also after the tab lost
 * its machine or shows another project.
 */
export function createWorkGroupWriter(view: WorkGroupPage & {
  /** Changes the lists kept for a tab on the machine that owns the chats, which can be off screen. */
  keepTabRows: (changes: WorkGroupChanges, owner: WorkGroupWriteOrigin) => void;
  showForeignRows: (binding: OpenProjectBinding, changes: WorkGroupChanges, state: WorkGroupHoldState) => void;
}) {
  /**
   * Shows `rows` in every page and list. Only a chat's newest change comes here,
   * from whichever page made it: an overtaken one shows and holds nothing more,
   * so it never puts its older group back, on screen or in a list kept for later.
   */
  const show = (origin: WorkGroupWriteOrigin, rows: ReadonlyArray<Row>, state: WorkGroupHoldState): void => {
    if (rows.length === 0) return;
    const kept = new BindingKeyMap<{ owner: WorkGroupWriteOrigin; changes: Map<string, SessionWorkGroup | null> }>();
    const foreign = new BindingKeyMap<{ machine: OpenProjectBinding; changes: Map<string, SessionWorkGroup | null> }>();
    for (const { target: { sessionId, binding }, workGroup } of rows) {
      const machine = binding ?? origin.binding;
      // The list of the machine that owns the chat, which can be another tab's.
      const outside = machineOutsideTab(origin, binding);
      const owner = outside ? workGroupWriteOrigin({ project: null, projectBinding: outside }) : origin;
      const list = kept.get(machine?.key ?? "") ?? { owner, changes: new Map() };
      list.changes.set(sessionId, workGroup);
      kept.set(machine?.key ?? "", list);
      // Also for the tab's own chats: the tab can move to another machine's copy
      // and back meanwhile, and no hold may stay behind there.
      if (!machine) continue;
      const entry = foreign.get(machine.key) ?? { machine, changes: new Map() };
      entry.changes.set(sessionId, workGroup);
      foreign.set(machine.key, entry);
    }
    for (const { owner, changes } of kept.values()) view.keepTabRows(changes, owner);
    for (const page of openPages) showOnPage(page, origin, rows, state);
    for (const { machine, changes } of foreign.values()) view.showForeignRows(machine, changes, state);
  };

  return {
    /**
     * The page opened, or shows another project: every change reaches it until
     * the returned call, also those already on their way, which its next read
     * would undo.
     */
    attach(): () => void {
      openPages.add(view);
      for (const { origin, target } of newestWrites.values()) showOnPage(view, origin, [{ target, workGroup: target.next }], "writing");
      return () => { openPages.delete(view); };
    },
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
      const writes = targets.map((target, index): Write => ({
        origin,
        target,
        confirmed: earlier[index]?.confirmed ?? { workGroup: target.current },
        done,
      }));
      keys.forEach((key, index) => newestWrites.set(key, writes[index]!));
      const isNewest = (index: number) => newestWrites.get(keys[index]!) === writes[index];
      const showNext = () => show(
        origin,
        targets
          .map((target) => ({ target, workGroup: target.next }))
          .filter((_row, index) => isNewest(index)),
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
          const { confirmed } = writes[index]!;
          const took = landed.has(sessionId);
          if (took) confirmed.workGroup = landed.get(sessionId) ?? null;
          // The newer change shows and holds its own group now, and ends for every page.
          if (!isNewest(index)) return;
          newestWrites.delete(keys[index]!);
          (took ? settled : released).push({ target, workGroup: confirmed.workGroup });
        });
        finish();
        show(origin, settled, "landed");
        show(origin, released, "released");
      }
    },
  };
}
