import type { RemoteRuntimeConnectionStatus } from "../../shared/types/remoteRuntime";
import {
  HEAVY_REMOTE_READ_TIMEOUT_MS,
  LIGHT_REMOTE_READ_TIMEOUT_MS,
  remoteReadTimeoutMs,
  type RemoteReadTier,
} from "../../shared/readTimeoutPolicy";

/**
 * How long one read of another machine may take, so a wedged machine never
 * holds a list. Backed by `shared/readTimeoutPolicy.ts` so renderer and main
 * agree on one rule per kind of read:
 * - `light` (default): 8 s normal, 15 s on a slow link
 * - `heavy` (git status, PRs, history, large trees): 25 s
 *
 * Kept in its own module so the cross-machine union and `projectMachines.ts`
 * (which imports the union) share it without an import cycle;
 * `projectMachines.ts` re-exports it.
 */

export type { RemoteReadTier };

/** Upper bound on one machine's light/metadata read on a normal link. */
export const MACHINE_READ_TIMEOUT_MS = LIGHT_REMOTE_READ_TIMEOUT_MS;

/** Upper bound on one machine's heavy read (git/PR/history/large trees). */
export const HEAVY_MACHINE_READ_TIMEOUT_MS = HEAVY_REMOTE_READ_TIMEOUT_MS;

/**
 * Whether the connection is in slow-connection mode while it carries calls:
 * connected (live or held for a redial) with the mode on. A link that is not
 * connected answers no read: main fails the call, or holds it for a redial
 * that a list must not wait out.
 */
export function connectionLinkSlow(connection: Pick<RemoteRuntimeConnectionStatus, "state" | "slowLink"> | null | undefined): boolean {
  return connection?.state === "connected" && connection.slowLink?.active === true;
}

/** How long a read on this connection's machine may take (`light` by default, `heavy` for git/PR/history). */
export function machineReadTimeoutForConnection(
  connection: Pick<RemoteRuntimeConnectionStatus, "state" | "slowLink"> | null | undefined,
  tier: RemoteReadTier = "light",
): number {
  return remoteReadTimeoutMs(tier, connectionLinkSlow(connection));
}
