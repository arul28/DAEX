import type { AdeSyncClient } from "../sync/client";
import type { WebMachineWorkspaceSnapshot } from "./WebMachineSessionManager";

// ---------------------------------------------------------------------------
// Waking the account's cloud machines from the browser.
//
// The browser never holds the cloud credential. Every ADE brain of the account can
// wake the account's cloud machines (the phone's cloud page uses the same
// `cloud.write` command), so the web asks a machine this tab is already
// connected to.
// ---------------------------------------------------------------------------

const WRITE_ACTION = "cloud.write";

/** Live sessions that offer the cloud commands, the active one first. */
function cloudCapableClients(
  snapshot: WebMachineWorkspaceSnapshot,
  getClient: (targetId: string) => AdeSyncClient | null,
  action: string,
): Array<{ targetId: string; client: AdeSyncClient }> {
  const live = snapshot.sessions
    .filter((session) => session.state === "live")
    .sort((left, right) => right.lastUsedAt - left.lastUsedAt);
  const capable: Array<{ targetId: string; client: AdeSyncClient }> = [];
  for (const session of live) {
    const client = getClient(session.targetId);
    if (!client) continue;
    if (!client.getCommandDescriptors().some((descriptor) => descriptor.action === action)) continue;
    capable.push({ targetId: session.targetId, client });
  }
  return capable;
}

/**
 * Wake one cloud machine through a connected machine, else through the
 * account server (`wakeThroughServer`): no computer of the person's own is
 * connected, or each one that is failed to ask (its own link just died, it is
 * going to sleep itself). Throws the cloud's own refusal.
 */
export async function wakeWebCloudMachine(args: {
  snapshot: WebMachineWorkspaceSnapshot;
  getClient: (targetId: string) => AdeSyncClient | null;
  machineKey: string;
  /** False when the account server has no ADE Cloud computer with this key. */
  wakeThroughServer?: (machineKey: string) => Promise<boolean>;
}): Promise<void> {
  let lastError: unknown = new Error("Connect to one of your machines first: it wakes the cloud machine for you.");
  for (const { client } of cloudCapableClients(args.snapshot, args.getClient, WRITE_ACTION)) {
    try {
      await client.sendCommand(WRITE_ACTION, { action: "wake", args: { machine: args.machineKey } }, { timeoutMs: 90_000 });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  if (args.wakeThroughServer && await args.wakeThroughServer(args.machineKey)) return;
  throw lastError instanceof Error ? lastError : new Error("The cloud machine could not be woken.");
}
