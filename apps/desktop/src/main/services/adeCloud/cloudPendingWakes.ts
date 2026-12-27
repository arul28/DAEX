import { AdeExpectedError } from "../../../shared/expectedError";

// RPC calls rebuild their action bundles. Keep only outstanding wakes, scoped
// to the account (or the caller's machines service when there is no account).
type Scope = string | object;
const pending = new Set<{ scope: Scope; stopped: Set<string> }>();

export function cancelPendingWakes(scope: Scope, instanceId: string): void {
  for (const wake of pending) {
    if (wake.scope === scope) wake.stopped.add(instanceId);
  }
}

/** Sleep can arrive while the wake's name or machine key is still resolving. */
export async function withPendingWake<T>(scope: Scope, run: (check: (instanceId: string) => void) => Promise<T>): Promise<T> {
  const wake = { scope, stopped: new Set<string>() };
  pending.add(wake);
  try {
    return await run((instanceId) => {
      if (wake.stopped.has(instanceId)) throw new AdeExpectedError("The pending wake was cancelled. Wake the computer again to use it.", "user");
    });
  } finally {
    pending.delete(wake);
  }
}
