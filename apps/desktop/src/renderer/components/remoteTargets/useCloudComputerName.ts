/**
 * The name of one DAEX Cloud computer, for a sentence about that computer
 * ("Waking checkout-redesign…"). Machine labels say "DAEX Cloud" for every
 * cloud computer (`machineLabelForBinding`), which doesn't tell which one a
 * sign-in wakes.
 */
import { isCloudMachineDefaultName } from "../../../shared/adeCloud";
import type { OpenProjectBinding } from "../../../shared/types";
import { adeCloudInstanceIdForBinding, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { lastCloudMachinesResult } from "./useCloudMachines";

/**
 * The computer's own name, else the name of the one lane on it, else
 * `fallback` (also for a machine that is not a DAEX Cloud computer). Reads the
 * lists the window already has; never asks the account.
 */
export function useCloudComputerName(
  computer: { pin?: OpenProjectBinding | null; instanceId?: string | null },
  fallback: string,
): string {
  const index = useAdeCloudLaneComputers();
  const instanceId = computer.instanceId || adeCloudInstanceIdForBinding(computer.pin, index);
  if (!instanceId) return fallback;
  const list = lastCloudMachinesResult();
  const own = list?.state === "ok"
    ? list.machines.find((machine) => machine.instanceId === instanceId)?.name?.trim()
    : null;
  if (own && !isCloudMachineDefaultName(own)) return own;
  const lanes = index.computers.filter((lane) => lane.instanceId === instanceId);
  return (lanes.length === 1 && lanes[0]!.laneName.trim()) || fallback;
}
