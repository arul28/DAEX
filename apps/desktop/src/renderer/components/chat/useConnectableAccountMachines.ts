import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AdeAccountMachine } from "../../../shared/types";
import { accountMachinePresence } from "../../../shared/machinePresence";
import { extractError } from "../../lib/format";
import { cachedAccountMachinesNow, fetchAccountMachines, onAccountMachinesRead } from "../../lib/account";
import { connectMachine } from "../../lib/machineConnect";
import { isWebClientMode } from "../../lib/webClientMode";
import { useThisMachineKey } from "../../state/accountProjectListStore";
import { isAdeCloudComputer, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { useOptionalWebWorkspace } from "../../webclient/workspace/WebWorkspaceContext";
import { accountMachineForTarget } from "../remoteTargets/remoteMachineModel";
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

type ConnectState =
  | { status: "connecting"; attempt: number }
  | { status: "selecting"; attempt: number; targetId: string; deadline: number }
  | { status: "failed"; reason: string };

/** The picker row (its id) that stands for the connection `targetId`: the machine itself, or its "Clone the project here" row. */
function rowIdForTarget(rows: readonly { id: string; unavailableReason?: string | null }[], targetId: string) {
  return rows.find((row) => row.id === targetId || draftCloneRowTargetId(row.id) === targetId) ?? null;
}

/**
 * The account's machines, from the same list the Connections panel reads
 * (`fetchAccountMachines`, shared and cached; ADE Web's account list until
 * that read answers).
 */
export function useAccountMachines(enabled: boolean): {
  machines: readonly AdeAccountMachine[];
  refresh: () => void;
} {
  const workspaceAccount = useOptionalWebWorkspace()?.account ?? null;
  const workspaceMachines = workspaceAccount?.state === "signed_in" ? workspaceAccount.machines : null;
  const [read, setRead] = useState<readonly AdeAccountMachine[] | null>(() => (enabled ? cachedAccountMachinesNow() : null));
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const refresh = useCallback(() => {
    void fetchAccountMachines().then((result) => {
      if (!mountedRef.current) return;
      if (result.state === "ok") setRead(result.machines);
      else if (result.state === "signed_out") setRead([]);
    });
  }, []);
  useEffect(() => {
    if (!enabled) return undefined;
    const unsubscribe = onAccountMachinesRead((machines) => {
      if (mountedRef.current) setRead(machines);
    });
    refresh();
    return unsubscribe;
  }, [enabled, refresh]);
  return { machines: enabled ? read ?? workspaceMachines ?? [] : [], refresh };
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
  const [states, setStates] = useState<Record<string, ConnectState>>({});
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const listed = useMemo<ConnectableMachineRow[]>(() => {
    if (!enabled || (!webMode && !thisMachineKey)) return [];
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
    const ownKey = thisMachineKey?.trim().toLowerCase() || null;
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
        if (ownKey && key.toLowerCase() === ownKey) continue;
        if (isAdeCloudComputer({ machineKey: key }, cloudIndex)) continue;
        // Connected by this menu but not listed by the caller in time: the row says so.
        const connectedUnlisted = state != null && live.has(machine);
        if (!connectedUnlisted && (live.has(machine) || accountMachinePresence(machine) !== "online")) continue;
      }
      seen.add(key);
      out.push({
        machineKey: key,
        name: machine.customName?.trim() || machine.name?.trim() || key,
        busy: pending,
        error: state?.status === "failed" ? state.reason : null,
      });
    }
    return out;
  }, [accountMachines, cloudIndex, enabled, rows, snapshot, states, thisMachineKey, webMode]);

  /** Another pick: a connect still running no longer selects its machine. */
  const abandon = useCallback(() => {
    attemptRef.current += 1;
    setStates((current) => {
      let changed = false;
      const next: Record<string, ConnectState> = {};
      for (const [key, state] of Object.entries(current)) {
        if (state.status === "failed") next[key] = state;
        else changed = true;
      }
      return changed ? next : current;
    });
  }, []);

  const connect = useCallback((row: ConnectableMachineRow) => {
    if (row.busy) return;
    const attempt = ++attemptRef.current;
    const key = row.machineKey;
    const settle = (state: ConnectState | null) => {
      if (!mountedRef.current) return;
      setStates((current) => {
        const { [key]: _previous, ...rest } = current;
        return state ? { ...rest, [key]: state } : rest;
      });
    };
    settle({ status: "connecting", attempt });
    void connectMachine(key).then(
      (address) => {
        // A later pick replaced this one: the machine stays connected, unpicked.
        if (attemptRef.current !== attempt) settle(null);
        else if (address.kind !== "remote") settle({ status: "failed", reason: `${row.name} is this computer.` });
        else settle({ status: "selecting", attempt, targetId: address.targetId, deadline: Date.now() + SELECT_WAIT_MS });
      },
      (error: unknown) => {
        // A later pick replaced this one: its failure says nothing about that pick.
        if (attemptRef.current !== attempt) settle(null);
        else settle({ status: "failed", reason: extractError(error) || `Couldn't connect to ${row.name}.` });
      },
    );
  }, []);

  // A connected machine: selected through the caller's own row once it lists one.
  const selecting = useMemo(
    () => Object.entries(states).flatMap(([key, state]) => (state.status === "selecting" ? [{ key, ...state }] : [])),
    [states],
  );
  useEffect(() => {
    if (selecting.length === 0) return undefined;
    for (const entry of selecting) {
      const row = rowIdForTarget(rows, entry.targetId);
      if (!row) continue;
      setStates((current) => {
        const { [entry.key]: _done, ...rest } = current;
        return rest;
      });
      // A row the caller can't pick says why itself, so nothing is selected.
      if (entry.attempt === attemptRef.current && !row.unavailableReason?.trim()) onSelect(row.id);
      return undefined;
    }
    const nextDeadline = Math.min(...selecting.map((entry) => entry.deadline));
    const timer = window.setTimeout(() => {
      setStates((current) => {
        let next: Record<string, ConnectState> | null = null;
        for (const entry of selecting) {
          // Timers can fire a hair early: within a beat of the deadline counts as past it.
          if (current[entry.key]?.status !== "selecting" || entry.deadline > Date.now() + 250) continue;
          next ??= { ...current };
          next[entry.key] = { status: "failed", reason: "Connected, but it isn't ready here yet. Pick it again in a moment." };
        }
        return next ?? current;
      });
    }, Math.max(0, nextDeadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [onSelect, rows, selecting]);

  return { rows: listed, connect, abandon, refresh };
}
