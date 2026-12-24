import { useMemo } from "react";
import type { AdeAccountMachine } from "../../../../shared/types";
import { accountMachinePresence, machineIsAwake } from "../../../../shared/machinePresence";
import { useAccountMachines } from "../../../lib/account";
import { isAdeCloudComputer, useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import type { ProjectMachine } from "../../../state/projectMachines";
import type { MachineFacts } from "./machineFacts";

/** The computer this window knows behind an account row: the one with a page of its own. */
export function knownMachineForAccount(
  account: AdeAccountMachine,
  known: readonly ProjectMachine[],
  facts: ReadonlyMap<string, MachineFacts>,
): ProjectMachine | null {
  return known.find((machine) => machine.machineId === account.machineKey
    || facts.get(machine.machineId)?.colorKey === account.machineKey
    || (machine.deviceId != null && machine.deviceId === account.deviceId)) ?? null;
}

/**
 * Computers on the account that this window has no entry for. With the ones it
 * knows they are the whole list, so every page counts the same computers.
 */
export function useOtherAccountComputers(
  known: readonly ProjectMachine[],
  facts: ReadonlyMap<string, MachineFacts>,
): readonly { machine: AdeAccountMachine; awake: boolean }[] {
  const { machines } = useAccountMachines(true);
  const cloudIndex = useAdeCloudLaneComputers();
  return useMemo(() => machines
    .filter((machine) => !isAdeCloudComputer({ machineKey: machine.machineKey, hostname: machine.name }, cloudIndex)
      && !knownMachineForAccount(machine, known, facts))
    .map((machine) => ({ machine, awake: machineIsAwake(accountMachinePresence(machine, { connected: false })) })), [cloudIndex, facts, known, machines]);
}
