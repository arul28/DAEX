import { wasReportedToSentry } from "../../../desktop/src/shared/sentry/capture";
import type { SnapshotFailure } from "../../../desktop/src/shared/sentry/isolatedFailures";
import {
  isLocalServiceDefect,
  reportBrainServiceProblem,
  type BrainServiceFailure,
} from "../../../desktop/src/main/services/shared/brainServiceProblem";

export { isLocalServiceDefect, reportBrainServiceProblem };

type SyncStage = "account_publish" | "settings_sync" | "vault_sync" | "passwords_sync";
export type SyncFault<S extends SyncStage> = BrainServiceFailure[S][number] | null;

/** Count completed attempts, never ticks, joined callers, or elapsed time alone. */
export function createSyncStallTracker<S extends SyncStage>(stage: S) {
  let episode: { fault: SyncFault<S>; first: number; last: number; attempts: number; reported: boolean } | null = null;
  return (fault: SyncFault<S>, now = Date.now(), snapshotFailure?: SnapshotFailure): void => {
    if (!fault) {
      episode = null;
      return;
    }
    // Allow the cache's ten-minute maximum backoff, but discard stale observations after sleep.
    if (episode?.fault !== fault || now < episode.last || now - episode.last > 15 * 60_000) {
      episode = { fault, first: now, last: now, attempts: 1, reported: false };
      return;
    }
    episode.last = now;
    episode.attempts += 1;
    if (!episode.reported && episode.attempts >= 3 && now - episode.first >= 5 * 60_000) {
      episode.reported = true;
      // Only the attempt crossing the threshold supplies the category. Mixed failures share one episode.
      reportBrainServiceProblem(stage, fault, snapshotFailure);
    }
  };
}

export function syncRequestFault(operation: "pull" | "upload", error: unknown) {
  try {
    if (!(error instanceof Error) || wasReportedToSentry(error)) return null;
    if ((error.name === "PushRelayUnreachableError" && (error as NodeJS.ErrnoException).code === "invalid_response")
      || (operation === "upload" && error.message === "Account relay returned an incomplete write response.")) {
      return `${operation}_stalled_invalid_response` as const;
    }
    if (isLocalServiceDefect(error)) return `${operation}_stalled_defect` as const;
  } catch {
    // An unknown thrown value is not evidence of a broken response.
  }
  return null;
}
