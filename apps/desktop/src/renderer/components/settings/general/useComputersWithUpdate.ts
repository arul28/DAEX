import { useAutoUpdateSnapshot } from "../../app/useAutoUpdateSnapshot";
import { machineUpdateTargetVersion } from "../../remoteTargets/remoteMachineModel";
import { useKnownAdeVersions } from "../../remoteTargets/machineUpdates";
import { useCloudSelfUpdates } from "../../remoteTargets/useCloudSelfUpdates";
import { useMachineFacts } from "../machines/machineFacts";
import { useSettingsMachines } from "../machines/settingsMachinesContext";

/** This computer has a downloaded build it does not run yet. */
export function updateReadyHere(snapshot: { status: string; version: string | null; currentVersion: string }): boolean {
  return snapshot.status === "ready" && Boolean(snapshot.version) && snapshot.version !== snapshot.currentVersion;
}

/**
 * Machine ids that have an update ready to install, this one included. Cloud
 * computers update themselves, so they never appear here.
 */
export function useComputerUpdateIds(): ReadonlySet<string> {
  const { machines } = useSettingsMachines();
  const snapshot = useAutoUpdateSnapshot();
  const facts = useMachineFacts(machines, snapshot.currentVersion || null);
  const known = useKnownAdeVersions();
  const cloud = useCloudSelfUpdates(machines.length > 1);
  const ids = new Set<string>();
  for (const machine of machines) {
    if (machine.isThisMachine) {
      if (updateReadyHere(snapshot)) ids.add(machine.machineId);
      continue;
    }
    if (!machine.online) continue;
    const fact = facts.get(machine.machineId);
    if (!fact?.connected || cloud.boxFor(fact.colorKey)) continue;
    if (machineUpdateTargetVersion(fact.connected, known) != null) ids.add(machine.machineId);
  }
  return ids;
}

/**
 * How many computers have an update to install, this one included. Cloud
 * computers update themselves, so they never count.
 */
export function useComputersWithUpdate(): number {
  return useComputerUpdateIds().size;
}
