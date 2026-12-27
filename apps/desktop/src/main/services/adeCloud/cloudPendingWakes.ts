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

/** Sleep can arrive while a wake's name, runner or machine key is still resolving. */
export function trackPendingWake(scope: Scope, stopped: Set<string>): () => void {
  const wake = { scope, stopped };
  pending.add(wake);
  return () => pending.delete(wake);
}

export async function withPendingWake<T>(scope: Scope, run: (check: (instanceId: string) => void) => Promise<T>): Promise<T> {
  const stopped = new Set<string>();
  const finish = trackPendingWake(scope, stopped);
  try {
    return await run((instanceId) => {
      if (stopped.has(instanceId)) throw new AdeExpectedError("The pending wake was cancelled. Wake the computer again to use it.", "user");
    });
  } finally {
    finish();
  }
}
