import { isUnsupportedAdeActionError } from "../../shared/codedError";
import { markExpected } from "../../shared/expectedError";
import { machineScopePin, type MachineScopePin } from "../../shared/machineScope";
import type { AccountProviderKeySummary } from "../../shared/types/apiCredentials";
import type { RemoteRuntimeConnectionSnapshot } from "../../shared/types/remoteRuntime";
import { accountReadStamp, isAccountReadCurrent } from "../state/accountScopedStorage";
import { isAdeCloudComputer } from "../state/adeCloudLaneIndex";
import { withMachineTimeout } from "../state/projectMachines";

/** How long a read waits for a computer that is connecting already. */
const HOST_WAIT_MS = 15_000;

/**
 * DAEX Web has no computer of its own, so the account's saved keys are read
 * through a connected one: the person's own first, then an awake Cloud
 * computer. Only a connection that is up counts. Nothing here dials or wakes.
 */
export function accountKeyHosts(snapshot: RemoteRuntimeConnectionSnapshot | null): MachineScopePin[] {
  return (snapshot?.connections ?? [])
    .filter((entry) => entry.state === "connected" && !entry.cloudResting && !entry.reconnectBlocked)
    .map(({ target, reconnectingSinceMs }) => ({
      pin: machineScopePin({ kind: "remote", targetId: target.id, name: target.name, hostname: target.hostname }),
      // A dropped link still shows as connected while it comes back.
      rank: (reconnectingSinceMs == null ? 0 : 2) + Number(isAdeCloudComputer({
        targetId: target.id, hostname: target.hostname ?? null, machineKey: target.pairedMachine?.machineKey ?? null,
      })),
    }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ pin }) => pin);
}

async function connectedHosts(waitMs: number): Promise<MachineScopePin[]> {
  const bridge = window.ade.remoteRuntime;
  const snapshot = await bridge.getConnectionSnapshot();
  const hosts = accountKeyHosts(snapshot);
  if (hosts.length || !waitMs || !snapshot.connections.some((entry) => entry.state === "connecting")) return hosts;
  return new Promise((resolve) => {
    let off: (() => void) | undefined;
    let done = false;
    const finish = (found: MachineScopePin[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off?.();
      resolve(found);
    };
    const timer = setTimeout(() => finish([]), waitMs);
    off = bridge.onConnectionSnapshotChanged((next) => {
      const found = accountKeyHosts(next);
      if (found.length || !next.connections.some((entry) => entry.state === "connecting")) finish(found);
    });
    if (done) off();
  });
}

/**
 * The account's saved keys and the computer that answered. A read may try the
 * next computer when one is too old, signed out or can't open the vault. A
 * change must go to `pin` and never tries another.
 */
export async function readAccountKeysOnWeb({ preferred = [], waitMs = HOST_WAIT_MS }: {
  /** Target ids to ask first, when they are connected. */
  preferred?: readonly (string | null | undefined)[];
  waitMs?: number;
} = {}): Promise<{ rows: AccountProviderKeySummary[]; pin: MachineScopePin }> {
  const stamp = accountReadStamp();
  const hosts = await connectedHosts(waitMs);
  const order = (pin: MachineScopePin) => {
    const at = pin.kind === "remote" ? preferred.indexOf(pin.targetId) : -1;
    return at < 0 ? preferred.length : at;
  };
  let failure: unknown = null;
  let outdated: unknown = null;
  for (const pin of [...hosts].sort((a, b) => order(a) - order(b))) {
    if (!isAccountReadCurrent(stamp)) break;
    try {
      const rows = await withMachineTimeout(window.ade.apiCredentials.listAccount(pin), pin.displayName, "heavy");
      if (!Array.isArray(rows)) throw new Error(`${pin.displayName} couldn’t read your saved keys.`);
      return { rows, pin };
    } catch (error) {
      if (isUnsupportedAdeActionError(error)) outdated ??= error;
      else failure ??= error;
    }
  }
  // "Too old" lets a caller use the older Cloud editor, so it is the answer
  // only when every computer says it.
  throw failure ?? outdated
    ?? markExpected(new Error("Connect one of your computers to check your saved keys."), "network");
}
