import {
  isRemoteConnectStoppedError,
  isRemoteOutcomeUnknownError,
  isRuntimeUpdateInProgressError,
} from "../../shared/runtimeErrors";
import { isProjectHostTransportDrop } from "../../shared/syncHostRecoveryUi";
import { isConnectionTroubleText } from "./format";

export function isAttachmentConnectionError(error: unknown): boolean {
  const reason = error instanceof Error ? error.message : String(error);
  return isRemoteOutcomeUnknownError(error)
    || isProjectHostTransportDrop(error)
    || isConnectionTroubleText(reason)
    || /socket hang up|failed to fetch|network ?error|network request failed|ETIMEDOUT|^timeout$/i.test(reason);
}

/** Let a brief disconnect settle. */
async function oneSecond(): Promise<boolean> {
  await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
  return true;
}

/**
 * Only retry the save, leaving clipboard reads, conversion, chips and sends alone.
 * `settle` waits until a retry can work, and resolves false when none can.
 */
export async function withAttachmentRetry<T>(
  save: () => Promise<T>,
  canRetry?: () => boolean,
  settle: () => Promise<boolean> = oneSecond,
): Promise<T> {
  try {
    return await save();
  } catch (error) {
    if (!canRetry || !isAttachmentConnectionError(error)
      || isRemoteConnectStoppedError(error) || isRuntimeUpdateInProgressError(error)
      || /manually disconnected/i.test(String(error))) throw error;
    // A removed image or a switched draft must not start another request
    // when the wait ends.
    if (!await settle() || !canRetry()) throw error;
    return await save();
  }
}
