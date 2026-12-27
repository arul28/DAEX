import { AdeExpectedError } from "../../../shared/expectedError";
import type { CloudProvider, CloudStartOptions } from "./cloudProvider";

// RPC calls rebuild their action bundles. Keep only outstanding wakes, scoped
// to the account (or the caller's machines service when there is no account).
type Scope = string | object;
const pending = new Set<{ scope: Scope; stopped: Set<string>; superseded?: Set<string> }>();

export const providerWakeScope = (client: CloudProvider): Scope => client.wakeScope ?? client.account ?? client;

function checkPending(stopped: Set<string>, id: string): void {
  if (stopped.has(id)) throw new AdeExpectedError("The pending wake was cancelled. Wake the computer again to use it.", "user");
}

export function cancelPendingWakes(scope: Scope, instanceId: string, action: "sleep" | "delete" = "sleep"): void {
  for (const wake of pending) {
    if (wake.scope !== scope) continue;
    wake.stopped.add(instanceId);
    if (action === "delete") wake.superseded?.add(instanceId);
  }
}

/** Sleep can arrive while a wake's name, runner or machine key is still resolving. */
export function trackPendingWake(scope: Scope, stopped: Set<string>, superseded?: Set<string>): () => void {
  const wake = { scope, stopped, superseded };
  pending.add(wake);
  return () => pending.delete(wake);
}

/** The server can receive Sleep before an earlier wake finishes. Repeat Sleep
 * on that exact computer unless a newer wake or delete has taken its place. */
export async function sendWake(client: CloudProvider, id: string, options: CloudStartOptions, scope = providerWakeScope(client)): Promise<string> {
  const stopped = new Set<string>();
  const superseded = new Set<string>();
  const finish = trackPendingWake(scope, stopped, superseded);
  let sent = false;
  const beforeSend = () => {
    checkPending(stopped, id);
    options.beforeSend?.();
    for (const wake of pending) {
      if (wake.scope === scope && wake.stopped.has(id)) wake.superseded?.add(id);
    }
    sent = true;
  };
  try {
    // Even a lost reply can mean the server woke it. Preserve the original
    // result when no Stop intervened, including errors that allow a retry.
    const result = await client.startInstance(id, { ...options, beforeSend }).then(
      (status) => ({ status }), (error: unknown) => ({ error }),
    );
    if (sent && stopped.has(id) && !superseded.has(id)) {
      try {
        const status = await client.sleepInstance(id, () => {
          if (superseded.has(id)) checkPending(stopped, id);
        });
        if (status === "running" || status === "waking" || status === "starting") throw new Error(status);
      } catch (error) {
        if (superseded.has(id)) checkPending(stopped, id);
        throw new AdeExpectedError("The computer may have woken after Sleep. Check its status and put it to sleep again.", "user", { cause: error });
      }
    }
    checkPending(stopped, id);
    if ("error" in result) throw result.error;
    return result.status;
  } finally {
    finish();
  }
}

export async function withPendingWake<T>(scope: Scope, run: (check: (instanceId: string) => void) => Promise<T>): Promise<T> {
  const stopped = new Set<string>();
  const finish = trackPendingWake(scope, stopped);
  try {
    return await run((instanceId) => checkPending(stopped, instanceId));
  } finally {
    finish();
  }
}
