/**
 * Cancels a DAEX Cloud launch whose parent chat was deleted. Nobody is left to
 * ask again, and a launch that goes on spends credits, so a cancel that throws
 * (DAEX Cloud can't be reached for a moment) is tried again for a while.
 */
import { errorMessage } from "../account/machineBridge";

export type CancelCloudLaunch = (input: { launchId: string; parentChatSessionId: string }) => Promise<unknown>;

/** Waits between tries: about six minutes in all, longer than a launch takes to start its chat. */
export const CLOUD_LAUNCH_CANCEL_RETRY_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000];

/** Settles with the first answer, or rejects with the last error. Calls for one launch share its tries. */
export function createCloudLaunchCancel(
  cancel: CancelCloudLaunch,
  logger?: { warn(event: string, meta?: Record<string, unknown>): void } | null,
): CancelCloudLaunch {
  const running = new Map<string, Promise<unknown>>();

  const run = async (input: Parameters<CancelCloudLaunch>[0]): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await cancel(input);
      } catch (error) {
        const waitMs = CLOUD_LAUNCH_CANCEL_RETRY_MS[attempt];
        if (waitMs === undefined) throw error;
        logger?.warn("cloud_launch_cancel.retrying", { ...input, attempt: attempt + 1, waitMs, error: errorMessage(error) });
        await new Promise<void>((resolve) => { setTimeout(resolve, waitMs).unref?.(); });
      }
    }
  };

  return (input) => {
    const known = running.get(input.launchId);
    if (known) return known;
    const tries = run(input).finally(() => { running.delete(input.launchId); });
    running.set(input.launchId, tries);
    return tries;
  };
}
