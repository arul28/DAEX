import { useCallback, useEffect, useMemo, useState } from "react";
import type { AdeAccountMachine } from "../../../shared/types";
import { accountMachineDisplayName } from "../../../shared/accountDirectory";
import { useAccountMachines } from "../../lib/account";
import { isWebClientMode } from "../../lib/webClientMode";
import { useThisMachineKey } from "../../state/accountProjectListStore";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { accountMachineForTarget, unconnectedAwakeAccountMachines } from "../remoteTargets/remoteMachineModel";
import { useAccountMachineConnects } from "../remoteTargets/useAccountMachineConnects";
import { draftCloneRowTargetId } from "./useDraftMachineSetup";

/** A connected machine shows up among the picker's rows within a moment; past this it isn't coming. */
const SELECT_WAIT_MS = 20_000;

/** An account machine the directory sees awake that has no live connection here. */
export type ConnectableMachineRow = {
  machineKey: string;
  name: string;
  /** Connecting now, or connected and waiting for the caller to list it. */
  busy: boolean;
  /** Why the last connect failed, or null. */
  error: string | null;
};

/** The picker row (its id) that stands for the connection `targetId`: the machine itself, or its "Clone the project here" row. */
function rowIdForTarget(rows: readonly { id: string; unavailableReason?: string | null }[], targetId: string) {
  return rows.find((row) => row.id === targetId || draftCloneRowTargetId(row.id) === targetId) ?? null;
}

/**
 * The Run on menu's account machines that are not connected here: every
 * machine the account directory sees online with no live connection (not this
 * computer, not an ADE Cloud computer). Picking one connects it (the same
 * connect as Add project and the Connections panel), then selects the row the
 * caller lists for that connection, exactly as if the person had picked it.
 *
 * One path for the desktop app and ADE Web: both connect through
 * `window.ade.machines.connect`.
 */
export function useConnectableAccountMachines({
  enabled,
  rows,
  onSelect,
}: {
  enabled: boolean;
  /** The caller's rows: a connected machine is picked through its own row. */
  rows: readonly { id: string; unavailableReason?: string | null }[];
  onSelect: (rowId: string) => void;
}) {
  const webMode = isWebClientMode();
  const { machines: accountMachines, refresh } = useAccountMachines(enabled);
  const { snapshot } = useRemoteConnectionSnapshot(enabled);
  // The desktop lists its own account entry only once it knows its key, so
  // this computer never shows as another machine.
  const thisMachineKey = useThisMachineKey(enabled && !webMode);
  const cloudIndex = useAdeCloudLaneComputers();
  const { states, connect: connectKey, settle, clearPending } = useAccountMachineConnects();
  /** The connect the person picked last; only it selects its machine. Null after another pick. */
  const [pick, setPick] = useState<number | null>(null);

  const listed = useMemo<ConnectableMachineRow[]>(() => {
    if (!enabled || (!webMode && !thisMachineKey)) return [];
    const offered = new Set(unconnectedAwakeAccountMachines(accountMachines, snapshot, { thisMachineKey, cloudIndex }));
    // A machine with a connection that is up (or coming up), or that the
    // caller already lists, is the caller's row.
    const live = new Set<AdeAccountMachine>();
    const listedByCaller = new Set<AdeAccountMachine>();
    for (const connection of snapshot?.connections ?? []) {
      const machine = accountMachineForTarget(accountMachines, connection.target);
      if (!machine) continue;
      if (rowIdForTarget(rows, connection.target.id)) listedByCaller.add(machine);
      if (connection.state === "connected" || connection.state === "connecting") live.add(machine);
    }
    const out: ConnectableMachineRow[] = [];
    const seen = new Set<string>();
    for (const machine of accountMachines) {
      const key = machine.machineKey.trim();
      if (!key || seen.has(key)) continue;
      const state = states[key];
      // A connect this menu started keeps its row until it settles, and a
      // failed one keeps it (with why) until the caller lists the machine.
      const pending = state != null && state.status !== "failed";
      if (!pending) {
        if (listedByCaller.has(machine)) continue;
        // Connected by this menu but not listed by the caller in time: the row says so.
        if (!offered.has(machine) && !(state != null && live.has(machine))) continue;
      }
      seen.add(key);
      out.push({
        machineKey: key,
        name: accountMachineDisplayName(machine) ?? key,
        busy: pending,
        error: state?.status === "failed" ? state.reason : null,
      });
    }
    return out;
  }, [accountMachines, cloudIndex, enabled, rows, snapshot, states, thisMachineKey, webMode]);

  /** Another pick: a connect still running no longer selects its machine. */
  const abandon = useCallback(() => {
    setPick(null);
    clearPending();
  }, [clearPending]);

  const connect = useCallback((row: ConnectableMachineRow) => {
    if (row.busy) return;
    // A later pick replaces an earlier one: that machine stays connected, unpicked.
    setPick(connectKey(row.machineKey, row.name).attempt);
  }, [connectKey]);

  // The machine the person picked, while it connects: the trigger says so and
  // the caller holds Send until it settles.
  const connectingName = useMemo(() => {
    if (pick == null) return null;
    for (const [key, state] of Object.entries(states)) {
      if (state.attempt !== pick || state.status === "failed") continue;
      return listed.find((row) => row.machineKey === key)?.name ?? key;
    }
    return null;
  }, [listed, pick, states]);

  // A connected machine: selected through the caller's own row once it lists one.
  const selecting = useMemo(
    () => Object.entries(states).flatMap(([key, state]) => (state.status === "connected" ? [{ key, ...state }] : [])),
    [states],
  );
  useEffect(() => {
    if (selecting.length === 0) return undefined;
    // Settle every entry that is done in one pass; only the person's current
    // pick that is not listed yet keeps waiting.
    const waiting: typeof selecting = [];
    for (const entry of selecting) {
      const row = rowIdForTarget(rows, entry.targetId);
      if (!row && entry.attempt === pick) {
        waiting.push(entry);
        continue;
      }
      // Not the person's pick any more: nothing to select.
      settle(entry.key, entry.attempt, null);
      // A row the caller can't pick says why itself, so nothing is selected.
      if (row && entry.attempt === pick) {
        setPick(null);
        if (!row.unavailableReason?.trim()) onSelect(row.id);
      }
    }
    if (waiting.length === 0) return undefined;
    const nextDeadline = Math.min(...waiting.map((entry) => entry.at + SELECT_WAIT_MS));
    const timer = window.setTimeout(() => {
      for (const entry of waiting) {
        // Timers can fire a hair early: within a beat of the deadline counts as past it.
        if (entry.at + SELECT_WAIT_MS > Date.now() + 250) continue;
        settle(entry.key, entry.attempt, { status: "failed", attempt: entry.attempt, reason: "Connected, but it isn't ready here yet. Pick it again in a moment." });
      }
    }, Math.max(0, nextDeadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [onSelect, pick, rows, selecting, settle]);

  return { rows: listed, connect, abandon, refresh, connectingName };
}
