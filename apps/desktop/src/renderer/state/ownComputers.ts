import { useEffect, useMemo, useState } from "react";
import { isWebClientMode } from "../lib/webClientMode";
import { adeCloudLaneIndexReadAtMs, isAdeCloudComputer, useAdeCloudLaneComputers } from "./adeCloudLaneIndex";
import { refreshCloudMachines } from "../components/remoteTargets/useCloudMachines";
import { useOptionalWebWorkspace, useWebMachines } from "../webclient/workspace/WebWorkspaceContext";
import type { WebMachineEntry } from "../webclient/workspace/webWorkspaceModel";
import { registerAccountOwnedCache } from "./accountOwnedCaches";

/**
 * The machines of the account that are the person's own computers: every
 * web machine row that is not one of the account's ADE Cloud computers.
 * Empty on the desktop (the desktop is a computer of its own).
 */
export function useOwnWebComputers(): WebMachineEntry[] {
  const machines = useWebMachines();
  const index = useAdeCloudLaneComputers();
  const own = useMemo(
    () => machines.filter((machine) =>
      // A machine this browser only remembers (no longer on the account) counts while it is connected.
      (!machine.rememberedOnly || machine.status === "live")
      // The account directory names its DAEX Cloud computers, also before the index below is read again.
      && !machine.accountMachine?.cloud
      && !isAdeCloudComputer({ machineKey: machine.accountMachine?.machineKey ?? null }, index)),
    [index, machines],
  );
  // A cloud computer made since the last read of the account's computers (a
  // launch from this page, the phone, another window) is not in the index yet
  // and would count as the person's own: read the list again, once per key.
  useEffect(() => {
    const unseen = own.flatMap((machine) => {
      const key = machine.accountMachine?.machineKey?.trim();
      return key && !checkedMachineKeys.has(key) ? [key] : [];
    });
    if (!unseen.length) return;
    const seenAt = Date.now();
    const check = refreshCloudMachines().then(() => (adeCloudLaneIndexReadAtMs() ?? 0) >= seenAt, () => false);
    for (const key of unseen) checkedMachineKeys.set(key, check);
    while (checkedMachineKeys.size > MAX_CHECKED_MACHINE_KEYS) {
      const oldest = checkedMachineKeys.keys().next().value;
      if (!oldest) break;
      checkedMachineKeys.delete(oldest);
    }
  }, [own]);
  return own;
}

/** Machine keys the account's cloud computers were read again for (`useOwnWebComputers`), and whether that read came in. */
const MAX_CHECKED_MACHINE_KEYS = 256;
const checkedMachineKeys = new Map<string, Promise<boolean>>();

/**
 * Whether one of `own` (`useOwnWebComputers`) is surely the person's own, for what can't be taken back: it is
 * on, which a deleted DAEX Cloud computer never is, and a read of the cloud computers made after it showed
 * here doesn't have it. Null while that read runs. Call it after `useOwnWebComputers` in the same component.
 */
export function useSureOwnWebComputer(own: readonly WebMachineEntry[]): boolean | null {
  const [checked, setChecked] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const online = own.flatMap((machine) => {
    const key = machine.accountMachine?.machineKey?.trim();
    return key && machine.status !== "offline" ? [key] : [];
  });
  const onlineKeys = online.join("\n");
  useEffect(() => {
    let alive = true;
    for (const key of onlineKeys ? onlineKeys.split("\n") : []) {
      void checkedMachineKeys.get(key)?.then((read) => {
        if (alive) setChecked((keys) => (keys.get(key) === read ? keys : new Map([...keys, [key, read]])));
      });
    }
    return () => { alive = false; };
  }, [onlineKeys]);
  if (online.some((key) => checked.get(key))) return true;
  return online.every((key) => checked.has(key)) ? false : null;
}

registerAccountOwnedCache("cloud: checked own-computer machine keys", () => {
  checkedMachineKeys.clear();
});

/**
 * Whether the person has a computer of their own on this client: always on
 * the desktop; on the web, a machine of the account that is not ADE Cloud.
 * Features that run on such a computer (a chat with no project) hide
 * without one; nothing says a computer is needed.
 */
export function useHasOwnComputer(): boolean {
  const workspace = useOptionalWebWorkspace();
  const own = useOwnWebComputers();
  if (!isWebClientMode() || !workspace) return true;
  return own.length > 0;
}
