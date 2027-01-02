/**
 * Two small provider operations on one cloud machine that several services
 * share: a metadata write that keeps the other keys, and a wake that rides
 * through the provider's "still changing state" answers.
 *
 * Account-level: they act on the account's cloud machines, not on a lane,
 * chat or machine through its brain, so they take no pin.
 */

import { CloudProviderError, type CloudProvider, type CloudStartOptions } from "./cloudProvider";
import { CLOUD_WAKE_RETRY_MS } from "../../../shared/wokenMachine";
import { providerWakeScope, sendWake, withPendingWake } from "./cloudPendingWakes";

/**
 * Writes `patch` into the machine's metadata, keeping every other key (the provider
 * replaces metadata on write). Reads the machine first, so a key another
 * computer wrote a moment ago survives.
 */
export async function patchCloudMetadata(
  client: CloudProvider,
  instanceId: string,
  patch: Record<string, string>,
): Promise<Record<string, string>> {
  const instance = await client.getInstance(instanceId);
  const next = { ...instance.metadata, ...patch };
  await client.setInstanceMetadata(instanceId, next);
  return next;
}

/** the provider answers these while a machine is mid-transition (still going to sleep, say) or timed out behind a proxy while waking. */
const WAKE_TRANSIENT_CODES = new Set(["try_again", "wake_failed", "wake_timeout", "host_mesh_not_ready", "http_524", "timeout"]);
/** Codes that can arrive after a slow (~120 s) proxy/request timeout where the provider may have already started waking the box. */
const WAKE_TIMEOUT_RECOVERY_CODES = new Set(["try_again", "http_524", "timeout"]);
const WAKE_AWAKE_STATUSES = new Set(["running", "starting", "waking", "updating"]);
/** A machine put to sleep a moment ago can take a few seconds to finish going to sleep; kept under the 30 s an IPC call may wait. */
const WAKE_RETRY_DEADLINE_MS = CLOUD_WAKE_RETRY_MS;
const WAKE_RETRY_DELAY_MS = 500;
/** Extra bounded status-check + follow-up retry attempts allowed after a slow first start call outlives the 15 s fast-retry window. */
const MAX_SLOW_TIMEOUT_FOLLOWUPS = 1;

/** Wakes (or starts) a box, retrying through the provider's "still changing state" answers and reconciling slow proxy timeouts. Returns the observed status. */
export async function wakeThroughTransition(
  client: CloudProvider,
  instanceId: string,
  now: () => number = () => Date.now(),
  start?: Pick<CloudStartOptions, "adProof" | "cause" | "wakeReason" | "wakeAction" | "clientSurface" | "beforeSend">,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string> {
  return withPendingWake(providerWakeScope(client), (check) => retryWake(client, instanceId, now, {
    ...start,
    beforeSend: () => { check(instanceId); start?.beforeSend?.(); },
  }, sleep));
}

async function retryWake(
  client: CloudProvider, instanceId: string, now: () => number,
  options: CloudStartOptions, sleep: (ms: number) => Promise<void>,
): Promise<string> {
  const deadline = now() + WAKE_RETRY_DEADLINE_MS;
  let slowFollowups = 0;
  for (;;) {
    options.beforeSend?.();
    try {
      return await sendWake(client, instanceId, options);
    } catch (error) {
      if (!(error instanceof CloudProviderError) || !WAKE_TRANSIENT_CODES.has(error.code)) throw error;
      const pastDeadline = now() >= deadline;
      if (pastDeadline && WAKE_TIMEOUT_RECOVERY_CODES.has(error.code)) {
        const seen = await client.getInstance(instanceId).catch(() => null);
        options.beforeSend?.();
        if (seen && WAKE_AWAKE_STATUSES.has(seen.status)) return seen.status;
        if (slowFollowups >= MAX_SLOW_TIMEOUT_FOLLOWUPS) throw error;
        slowFollowups += 1;
        await sleep(WAKE_RETRY_DELAY_MS);
        continue;
      }
      if (pastDeadline) throw error;
      await sleep(WAKE_RETRY_DELAY_MS);
    }
  }
}
