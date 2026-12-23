import { useCallback, useMemo, useRef, useState } from "react";
import type { ChatEventWait, CreateEventWaitArgs } from "../../../shared/chatEventWait";
import type { OpenProjectBinding } from "../../../shared/types";
import { plainErrorText } from "../../lib/plainError";
import { accountReadStamp } from "../../state/accountScopedStorage";
import { isReadStillOwned, useAccountOwnedReadEpoch, useOnAccountOwnedDrop } from "../../state/accountOwnedCaches";
import { machineScopedId, useForeignMachineReads, type MachineReadLoad } from "../../state/foreignMachineReads";
import { machineBlockedReason, type LaneMachine } from "../../state/laneMachineRouting";
import { onMachine } from "../../state/projectMachines";
import { BRAND } from "../../../shared/brand";
import { useGatedReadEffect } from "../app/pageReadGate";

/** One wait on the machine of its chat. An id is only unique on its own machine. */
export type EventWaitEntry = {
  key: string;
  wait: ChatEventWait;
  machine: LaneMachine;
};

const NO_WAITS: readonly ChatEventWait[] = [];

function entryKey(machine: LaneMachine, waitId: string): string {
  return machine.isActiveBinding ? waitId : machineScopedId(machine.machineId, waitId);
}

function withWait(waits: readonly ChatEventWait[], wait: ChatEventWait): ChatEventWait[] {
  return [wait, ...waits.filter((candidate) => candidate.id !== wait.id)];
}

/**
 * The project's one-time event waits, from every machine that holds it: the tab
 * machine's own read plus the shared foreign-read loop, like the rules.
 *
 * Reads only while `open` (a waits view is on screen). One read brings the
 * active and the recent waits, so changing between those views asks nothing.
 * There is no timer: the workspace calls `refreshTab` on the tab machine's
 * `event-waits-updated`, and other machines answer again on Refresh or on an
 * action here.
 */
export function useEventWaits({
  active,
  open,
  machines,
  tabPin,
}: {
  /** The page is shown. */
  active: boolean;
  /** A waits view is the one picked on the page. */
  open: boolean;
  machines: readonly LaneMachine[];
  tabPin: OpenProjectBinding | null;
}) {
  const tabPinKey = tabPin?.key ?? null;
  const tabPinRef = useRef(tabPin);
  tabPinRef.current = tabPin;
  const shown = active && open;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  /** Kept with the copy it was read from, so another copy never shows it. */
  const [own, setOwn] = useState<{ pinKey: string; waits: ChatEventWait[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const accountReadEpoch = useAccountOwnedReadEpoch(tabPinKey);

  const refreshTab = useCallback(async () => {
    const pin = tabPinRef.current;
    if (!pin || !shownRef.current) return;
    const seq = ++seqRef.current;
    const stamp = accountReadStamp();
    const isCurrent = () => seqRef.current === seq && tabPinRef.current?.key === pin.key && isReadStillOwned(pin.key, stamp);
    setLoading(true);
    try {
      const waits = await window.ade.agentChat.listEventWaits({ includeHistory: true }, pin);
      if (!isCurrent()) return;
      setOwn({ pinKey: pin.key, waits });
      setError(null);
    } catch (cause) {
      if (isCurrent()) setError(plainErrorText(cause, `${BRAND.NAME} couldn't read the event waits.`));
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }, []);

  useGatedReadEffect(() => {
    void refreshTab();
  }, [accountReadEpoch, refreshTab, tabPinKey], active, open && Boolean(tabPinKey));

  useOnAccountOwnedDrop(tabPinKey, () => {
    seqRef.current += 1;
    setLoading(false);
    setOwn(null);
    setError(null);
  });

  const readWaits = useCallback(
    (machine: LaneMachine & { pin: OpenProjectBinding }) =>
      window.ade.agentChat.listEventWaits({ includeHistory: true }, machine.pin),
    [],
  );
  const foreign = useForeignMachineReads<ChatEventWait[]>(machines, readWaits, shown);
  const { dataByMachine: foreignWaits, refresh: refreshForeign, setMachineData } = foreign;

  const ownWaits = own && own.pinKey === tabPinKey ? own.waits : null;
  const waitsOf = useCallback(
    (machine: LaneMachine): readonly ChatEventWait[] =>
      (machine.isActiveBinding ? ownWaits : foreignWaits[machine.machineId]) ?? NO_WAITS,
    [foreignWaits, ownWaits],
  );
  /** Newest first. */
  const entries = useMemo<EventWaitEntry[]>(
    () => machines
      .flatMap((machine) => waitsOf(machine).map((wait) => ({ key: entryKey(machine, wait.id), wait, machine })))
      .sort((a, b) => Date.parse(b.wait.createdAt) - Date.parse(a.wait.createdAt)),
    [machines, waitsOf],
  );

  /**
   * Shows what a call that ran on `machine` returned at once, then reads that
   * machine again: a read sent before the call may still be on its way.
   */
  const commitRef = useRef<(machine: LaneMachine, pin: OpenProjectBinding, wait: ChatEventWait) => void>(() => undefined);
  commitRef.current = (machine, pin, wait) => {
    if (!machine.isActiveBinding) {
      const current = machines.find(candidate => candidate.machineId === machine.machineId);
      if (!current || current.isActiveBinding) return;
      // A result from a replaced checkout is not one of the new checkout's waits.
      if (current.pin?.key === pin.key) setMachineData(machine.machineId, withWait(waitsOf(machine), wait));
      if (shown) foreign.refreshMachine(machine.machineId);
      return;
    }
    if (tabPinRef.current?.key !== pin.key) return;
    setOwn((current) => ({ pinKey: pin.key, waits: withWait(current?.pinKey === pin.key ? current.waits : [], wait) }));
    void refreshTab();
  };

  const callOn = useCallback(async (
    machine: LaneMachine,
    call: (pin: OpenProjectBinding) => Promise<ChatEventWait>,
  ): Promise<ChatEventWait> => {
    const blocked = machineBlockedReason(machine);
    if (blocked || !machine.pin) throw new Error(`${blocked ?? `${machine.machineName} is unavailable`}.`);
    const stamp = accountReadStamp();
    const wait = await onMachine(call(machine.pin), machine, "heavy");
    if (!isReadStillOwned(machine.pin.key, stamp)) throw new Error("The account changed. Refresh to see its waits.");
    commitRef.current(machine, machine.pin, wait);
    return wait;
  }, []);

  const cancel = useCallback(
    ({ wait, machine }: EventWaitEntry) =>
      callOn(machine, (pin) => window.ade.agentChat.cancelEventWait({ sessionId: wait.sessionId, id: wait.id }, pin)),
    [callOn],
  );

  /** Resolves with the new wait's list key. */
  const create = useCallback(
    async (machine: LaneMachine, args: CreateEventWaitArgs): Promise<string> => {
      const wait = await callOn(machine, (pin) => window.ade.agentChat.createEventWait(args, pin));
      return entryKey(machine, wait.id);
    },
    [callOn],
  );

  const refresh = useCallback(() => {
    void refreshTab();
    refreshForeign();
  }, [refreshForeign, refreshTab]);

  return {
    entries,
    /** The tab machine has not answered yet. */
    loadingFirst: loading && !ownWaits,
    loading,
    error,
    /** Per-machine read state for machines other than the tab's. */
    loads: foreign.loadByMachine as Readonly<Record<string, MachineReadLoad>>,
    refresh,
    refreshTab,
    cancel,
    create,
  };
}
