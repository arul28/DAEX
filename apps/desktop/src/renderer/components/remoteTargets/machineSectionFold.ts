import type { AdeAccountMachine, RemoteRuntimeTarget } from "../../../shared/types";
import {
  accountMachinePresence,
  isMachineConnected,
  type ConnectedMachineIds,
} from "../../../shared/machinePresence";
import type { MachineRow, MachineSection } from "./remoteMachineModel";
import { accountRowKey, type RowAction } from "./useRowActions";

/** The sections of computers that are not connected, which fold to one line. */
export const FOLDABLE_SECTIONS: ReadonlySet<MachineSection> = new Set(["available", "unavailable"]);
/** One quiet row is already one line; a fold starts at two. */
export const FOLD_MIN_ROWS = 2;

/** What the list knows about its rows that decides whether a section folds. */
export type MachineFoldContext = {
  busyById: Readonly<Record<string, RowAction>>;
  accountRowErrors: Readonly<Record<string, string>>;
  accountRowStages: Readonly<Record<string, string>>;
  connectedIds: ConnectedMachineIds;
  checkingIds: ReadonlySet<string>;
  updatingIds: ReadonlySet<string>;
  testingId: string | null;
  formTargetId: string | null;
  hostKeyTargetId: string | null;
  /** Account rows with a rename form open: folding would discard the name being typed. */
  renamingMachineKeys: ReadonlySet<string>;
  /** A machine a caller asked to show: an account machine key or a saved target id. */
  focusMachineKey: string | null;
  accountMachineForTarget: (target: RemoteRuntimeTarget) => AdeAccountMachine | null;
  /**
   * The person pressed Connect, Retry or Reconnect on this saved machine (or
   * paired it from its account row and that failed), and the answer is still
   * on screen.
   */
  savedRowUserAttempted: (target: RemoteRuntimeTarget) => boolean;
};

/**
 * True when a not-connected row has something to say beyond one quiet line:
 * it is online or updating, an attempt the person started is running or
 * failed, or they opened one of its panels. Its section stays open.
 *
 * ADE's own background reconnects do not count: a folded section would
 * otherwise open and close on every automatic attempt.
 */
export function machineRowNeedsAttention(row: MachineRow, ctx: MachineFoldContext): boolean {
  if (row.kind === "saved") {
    const id = row.target.id;
    const machineKey = row.target.pairedMachine?.machineKey ?? null;
    const accountMachine = ctx.accountMachineForTarget(row.target);
    return row.connected
      || ctx.busyById[id] != null
      || (machineKey != null && ctx.busyById[accountRowKey(machineKey)] != null)
      || (accountMachine != null && accountMachinePresence(accountMachine) === "online")
      || ctx.checkingIds.has(id)
      || ctx.updatingIds.has(id)
      || ctx.savedRowUserAttempted(row.target)
      || ctx.testingId === id
      || ctx.formTargetId === id
      || ctx.hostKeyTargetId === id
      || row.status?.hostStorageWait != null
      || row.status?.hostStall != null
      || (ctx.focusMachineKey != null && (
        machineKey === ctx.focusMachineKey
        || id === ctx.focusMachineKey
        // A saved row with no paired key can stand for an account machine
        // (shared route, host identity) whose own row is then left out.
        || accountMachine?.machineKey === ctx.focusMachineKey
      ));
  }
  if (row.kind === "account") {
    const machineKey = row.machine.machineKey;
    return ctx.busyById[accountRowKey(machineKey)] != null
      || isMachineConnected(row.machine, ctx.connectedIds)
      || accountMachinePresence(row.machine) === "online"
      || ctx.accountRowErrors[machineKey] != null
      || ctx.accountRowStages[machineKey] != null
      || ctx.testingId === row.id
      || ctx.renamingMachineKeys.has(machineKey)
      || machineKey === ctx.focusMachineKey;
  }
  return true;
}

/**
 * Whether a section folds, and whether it is open. Computers that are off fold
 * to one line, "Not connected · 5", until one of them has something to say or
 * the person opens the section; their open or close wins while the list is open.
 */
export function machineSectionFold(
  section: MachineSection,
  rows: readonly MachineRow[],
  openOverride: boolean | undefined,
  ctx: MachineFoldContext,
): { foldable: boolean; open: boolean } {
  const foldable = FOLDABLE_SECTIONS.has(section) && rows.length >= FOLD_MIN_ROWS;
  if (!foldable) return { foldable, open: true };
  return { foldable, open: openOverride ?? rows.some((row) => machineRowNeedsAttention(row, ctx)) };
}

/** A not-connected computer not seen for longer than this lists under "Older". */
export const OLDER_MACHINE_AFTER_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether the account sees a row's computer awake, and when it was last seen:
 * the account directory's time when it lists the computer, else the end of
 * this app's last connection to it, else the start of that connection (the
 * same time the row's "Last seen" line says). A computer found nearby
 * answered just now.
 */
function rowPresence(row: MachineRow, ctx: MachineFoldContext): { online: boolean; lastSeenAt: number | null } {
  if (row.kind === "account") {
    return { online: accountMachinePresence(row.machine) === "online", lastSeenAt: row.machine.lastSeenAt };
  }
  if (row.kind === "saved") {
    const accountMachine = ctx.accountMachineForTarget(row.target);
    return {
      online: accountMachine != null && accountMachinePresence(accountMachine) === "online",
      lastSeenAt: accountMachine?.lastSeenAt ?? row.status?.disconnectedAt ?? row.target.lastConnectedAt ?? null,
    };
  }
  return { online: true, lastSeenAt: null };
}

/**
 * The not-connected list in the order a person looks for a computer: the ones
 * the account sees awake first, then by when each was last seen (never seen
 * last). A computer not seen for `OLDER_MACHINE_AFTER_MS` goes to `older`,
 * which the list folds under one "Older" line, unless it has something to say
 * (`machineRowNeedsAttention`).
 */
export function orderNotConnectedRows(
  rows: readonly MachineRow[],
  ctx: MachineFoldContext,
  now: number = Date.now(),
): { recent: MachineRow[]; older: MachineRow[] } {
  const ranked = rows.map((row, index) => ({ row, index, ...rowPresence(row, ctx) }));
  ranked.sort((left, right) => {
    if (left.online !== right.online) return left.online ? -1 : 1;
    const leftSeen = left.lastSeenAt ?? Number.NEGATIVE_INFINITY;
    const rightSeen = right.lastSeenAt ?? Number.NEGATIVE_INFINITY;
    if (leftSeen !== rightSeen) return rightSeen - leftSeen;
    return left.index - right.index;
  });
  const recent: MachineRow[] = [];
  const older: MachineRow[] = [];
  for (const entry of ranked) {
    const stale = !entry.online
      && entry.lastSeenAt != null
      && now - entry.lastSeenAt > OLDER_MACHINE_AFTER_MS
      && !machineRowNeedsAttention(entry.row, ctx);
    (stale ? older : recent).push(entry.row);
  }
  return { recent, older };
}
