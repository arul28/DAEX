import { useCallback, useEffect, useRef, useState } from "react";
import { extractError } from "../../lib/format";
import { connectMachine } from "../../lib/machineConnect";

/**
 * One connect of an account machine this surface started, by the machine's
 * account key. `attempt` names the connect: only that connect may change or
 * clear its own entry, so a slow one never overwrites a newer one.
 */
export type AccountMachineConnectState =
  | { status: "connecting"; attempt: number }
  /** `at`: when it connected, for a caller that waits a while for its row. */
  | { status: "connected"; attempt: number; targetId: string; at: number }
  | { status: "failed"; attempt: number; reason: string };

export type AccountMachineConnectFlight = {
  attempt: number;
  /** The connection's target id, or null when the connect failed (its entry says why). */
  done: Promise<string | null>;
};

/**
 * Connects account machines by their key (`connectMachine`, the same connect
 * as the Connections panel) and keeps what each connect is doing, for Add
 * project and the Run on menu. One connect per machine at a time: connecting a
 * machine that is still connecting answers the same flight.
 */
export function useAccountMachineConnects() {
  const [states, setStates] = useState<Record<string, AccountMachineConnectState>>({});
  const flightsRef = useRef(new Map<string, AccountMachineConnectFlight>());
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** Sets (or, with null, clears) `key`'s entry, only while it is still `attempt`'s. */
  const settle = useCallback((key: string, attempt: number, next: AccountMachineConnectState | null) => {
    if (!mountedRef.current) return;
    setStates((current) => {
      if (current[key]?.attempt !== attempt) return current;
      const { [key]: _previous, ...rest } = current;
      return next ? { ...rest, [key]: next } : rest;
    });
  }, []);

  const connect = useCallback((machineKey: string, name: string): AccountMachineConnectFlight => {
    const inFlight = flightsRef.current.get(machineKey);
    if (inFlight) {
      // Its entry may have been cleared meanwhile: it says "connecting" again.
      setStates((current) => (current[machineKey] ? current : { ...current, [machineKey]: { status: "connecting", attempt: inFlight.attempt } }));
      return inFlight;
    }
    const attempt = ++attemptRef.current;
    setStates((current) => ({ ...current, [machineKey]: { status: "connecting", attempt } }));
    const done = connectMachine(machineKey)
      .then(
        (address): string | null => {
          if (address.kind !== "remote") {
            settle(machineKey, attempt, { status: "failed", attempt, reason: `${name} is this computer.` });
            return null;
          }
          settle(machineKey, attempt, { status: "connected", attempt, targetId: address.targetId, at: Date.now() });
          return address.targetId;
        },
        (error: unknown) => {
          settle(machineKey, attempt, { status: "failed", attempt, reason: extractError(error) || `Couldn't connect to ${name}.` });
          return null;
        },
      )
      .finally(() => {
        if (flightsRef.current.get(machineKey)?.attempt === attempt) flightsRef.current.delete(machineKey);
      });
    const flight = { attempt, done };
    flightsRef.current.set(machineKey, flight);
    return flight;
  }, [settle]);

  /** Every entry that is not a failure goes; a connect still running then changes nothing. */
  const clearPending = useCallback(() => {
    setStates((current) => {
      let changed = false;
      const next: Record<string, AccountMachineConnectState> = {};
      for (const [key, state] of Object.entries(current)) {
        if (state.status === "failed") next[key] = state;
        else changed = true;
      }
      return changed ? next : current;
    });
  }, []);

  return { states, connect, settle, clearPending };
}
