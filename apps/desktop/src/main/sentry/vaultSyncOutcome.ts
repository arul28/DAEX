import type { VaultSyncOutcome } from "../../shared/sentry/logBridge";
import type { AccountVaultResult } from "../../shared/types/accountVault";

// Keep the outcome local to this error. Neither the vault reply nor a new
// property on the error should reach the renderer.
const outcomes = new WeakMap<Error, VaultSyncOutcome>();

export function markVaultSyncFailure(error: Error, result: AccountVaultResult<unknown>): void {
  if (!result.ok) {
    outcomes.set(error, "bridge_failure");
    return;
  }
  const status = result.value;
  outcomes.set(error, status === "unavailable" || status === "failed" ? status : "unknown");
}

export function readVaultSyncOutcome(error: unknown): VaultSyncOutcome | undefined {
  return error instanceof Error ? outcomes.get(error) : undefined;
}
