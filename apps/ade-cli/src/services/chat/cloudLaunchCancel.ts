/**
 * Cancels a DAEX Cloud launch whose parent chat was deleted. Nobody is left to
 * ask again, and a launch that goes on spends credits, so a cancel that throws
 * (DAEX Cloud can't be reached for a moment) is tried again for a while.
 */
import { isChatLaunchAlreadyStartedMessage } from "../../../../desktop/src/shared/chatLaunch";
import { expectedErrorKind } from "../../../../desktop/src/shared/expectedError";
import { errorMessage } from "../account/machineBridge";

export type CancelCloudLaunch = (input: { launchId: string; parentChatSessionId: string }) => Promise<unknown>;

/** Waits between tries: about six minutes in all, longer than a launch takes to start its chat. */
export const CLOUD_LAUNCH_CANCEL_RETRY_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000];

/** True when cancel failed because the Cloud launch's agent or lane already started. */
export function isCloudLaunchAlreadyStartedError(error: unknown): boolean {
  const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : null;
  return code === "launch_started" || isChatLaunchAlreadyStartedMessage(errorMessage(error));
}

/** True when retrying `lane_launch_cancel` cannot succeed (already started, declined, user refusal, or permanent 4xx). */
export function isPermanentCloudLaunchCancelError(error: unknown): boolean {
  const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : null;
  if (code === "account_token_stale") return false;
  if (isCloudLaunchAlreadyStartedError(error)) return true;
  if (code === "cloud_declined" || (error instanceof Error && error.name === "CloudDeclined")) return true;
  if (expectedErrorKind(error) === "user") return true;
  const status = error && typeof error === "object" && typeof (error as { status?: unknown }).status === "number"
    ? (error as { status: number }).status
    : null;
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
  return false;
}

/** Settles with the first answer, or rejects with the last error. Calls for one launch share its tries. */
export function createCloudLaunchCancel(
  cancel: CancelCloudLaunch,
  logger?: {
    info?(event: string, meta?: Record<string, unknown>): void;
    warn(event: string, meta?: Record<string, unknown>): void;
  } | null,
): CancelCloudLaunch {
  const running = new Map<string, Promise<unknown>>();

  const run = async (input: Parameters<CancelCloudLaunch>[0]): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await cancel(input);
      } catch (error) {
        if (isPermanentCloudLaunchCancelError(error)) {
          const meta = { ...input, attempt: attempt + 1, error: errorMessage(error) };
          if (isCloudLaunchAlreadyStartedError(error)) {
            logger?.info?.("cloud_launch_cancel.permanent", meta);
          } else {
            logger?.warn("cloud_launch_cancel.permanent", meta);
          }
          throw error;
        }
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
