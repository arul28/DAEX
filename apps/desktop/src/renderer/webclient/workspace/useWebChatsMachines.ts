/**
 * The Chats page's machines, in the browser.
 *
 * The Chats rail lists the chats of every live machine at once
 * (`liveMachines`, by target id). The picker beside the composer chooses where
 * a new chat runs; a browser has no "This computer", so its options are the
 * account's machines, and picking one points the federated adapter's chats
 * surface at it.
 *
 * Options are keyed by `machineCatalogKey`, not by target id, because a machine
 * this browser has never dialled has no target id yet. Selecting one hands its
 * connect to `activateChats`, which keeps the newest choice. Until a machine
 * that is not connected answers, the surface still addresses the previous one:
 * `switchingTo` names the new one, and the page holds new chats meanwhile.
 */

import { useCallback, useMemo, useState } from "react";
import { useOptionalWebWorkspace, useWebMachines } from "./WebWorkspaceContext";
import type { WebMachineEntry } from "./webWorkspaceModel";
import type { FederatedWebAdapter } from "../adapter/federated";
import { isAdeCloudComputer, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";

export type WebChatsMachineOption = { id: string; name: string };

export type WebChatsMachinePicker = {
  /** `machineCatalogKey` of the machine the Chats surface is addressing. */
  machineId: string | null;
  machineLabel: string | null;
  options: WebChatsMachineOption[];
  /** Resolves to an error message, or null when the switch landed or a newer choice replaced it. */
  select(machineId: string): Promise<string | null>;
  /** The machine picked last, while it still connects. */
  switchingTo: WebChatsMachineOption | null;
  /** Target id of the machine the Chats surface addresses: where a new chat runs. */
  targetId: string | null;
  /** Every connected machine by target id: the Chats rail lists all of their chats. */
  liveMachines: Array<{ id: string; name: string; machineKey: string | null }>;
};

function entryTargetIds(machine: WebMachineEntry): string[] {
  const ids: string[] = [];
  if (machine.session?.targetId) ids.push(machine.session.targetId);
  if (machine.environment?.envId) ids.push(machine.environment.envId);
  return ids;
}

/** Null on the desktop, which lists This computer and its connected remote runtimes instead. */
export function useWebChatsMachines(): WebChatsMachinePicker | null {
  const workspace = useOptionalWebWorkspace();

  const allMachines = useWebMachines();
  // Personal chats run on the person's own computers only, never on ADE Cloud.
  const cloudIndex = useAdeCloudLaneComputers();
  const machines = useMemo(
    () => allMachines.filter((machine) =>
      !isAdeCloudComputer({ machineKey: machine.accountMachine?.machineKey ?? null, hostname: machine.accountMachine?.name ?? null }, cloudIndex)),
    [allMachines, cloudIndex],
  );

  // Kept with its adapter: a pick made on one account is never shown on the next.
  const [pick, setPick] = useState<(WebChatsMachineOption & { adapter: FederatedWebAdapter }) | null>(null);
  const switchingTo = pick && pick.adapter === workspace?.adapter ? pick : null;

  const select = useCallback(async (machineId: string): Promise<string | null> => {
    if (!workspace || switchingTo?.id === machineId) return null;
    const machine = machines.find((entry) => entry.key === machineId);
    if (!machine) return "That machine is no longer on this account.";
    const { adapter, manager } = workspace;
    // Asked of the manager, not of the last render. A connected machine is
    // switched to at once, so nothing has to wait for it.
    const live = entryTargetIds(machine).map((id) => manager.getSession(id)).find((session) => session?.state === "live");
    if (live && !switchingTo && adapter.getDisplayedTargetId() === live.targetId
      && adapter.getSelectedChatsTargetId() === live.targetId) return null;
    const next = live ? null : { id: machine.key, name: machine.name, adapter };
    setPick(next);
    try {
      await adapter.activateChats((choice) => workspace.connectMachineEntry(live ? { ...machine, session: live } : machine, choice));
      return null;
    } catch (reason) {
      return reason instanceof Error ? reason.message : String(reason);
    } finally {
      if (next) setPick((current) => (current === next ? null : current));
    }
  }, [machines, switchingTo, workspace]);

  return useMemo(() => {
    if (!workspace) return null;
    // The chats surface names its own target; a chats route reached while a
    // project tab is still bound addresses that tab's machine instead.
    const targetId = workspace.adapter.getSelectedChatsTargetId()
      ?? workspace.adapter.getActiveBinding()?.targetId
      ?? null;
    const current = targetId
      ? machines.find((machine) => entryTargetIds(machine).includes(targetId)) ?? null
      : null;
    const liveMachines: Array<{ id: string; name: string; machineKey: string | null }> = [];
    for (const machine of machines) {
      const liveTargetId = machine.status === "live" ? machine.session?.targetId : null;
      if (liveTargetId && !liveMachines.some((entry) => entry.id === liveTargetId)) {
        liveMachines.push({ id: liveTargetId, name: machine.name, machineKey: machine.accountMachine?.machineKey ?? null });
      }
    }
    // The addressed machine is connected even before its row reads "live".
    if (targetId && current && !liveMachines.some((entry) => entry.id === targetId)) {
      liveMachines.unshift({ id: targetId, name: current.name, machineKey: current.accountMachine?.machineKey ?? null });
    }
    return {
      machineId: current?.key ?? null,
      machineLabel: current?.name ?? null,
      options: machines.map((machine) => ({ id: machine.key, name: machine.name })),
      select,
      switchingTo,
      targetId,
      liveMachines,
    };
  }, [machines, select, switchingTo, workspace]);
}
