import fs from "node:fs";

import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import {
  reportTrafficCopUpdateHealth,
  type TrafficCopAuthContext,
  type TrafficCopPlatform,
  type TrafficCopUpdateHealthReport,
} from "../../../shared/trafficCopClient";
import type { AutoUpdateSnapshot, UpdateTransactionResult } from "../../../shared/types";
import { SEMVER_RE, updateTrackOfVersion } from "../../../shared/updateTrack";
import type { Logger } from "../logging/logger";
import { writeFileAtomic } from "../state/durableFile";

/**
 * Best-effort update health check-ins to Traffic Cop (`POST /updates/health`).
 *
 * At most one send per `(version, outcome)` per machine: a sent key is kept
 * in a small file beside the app's state, so ordinary restarts never resend.
 * Signed out, offline, or no machine key: skipped silently and tried again
 * on a later launch. Never throws, never blocks the caller (5 s timeout).
 */

export const UPDATE_HEALTH_REPORT_TIMEOUT_MS = 5_000;
const MAX_SENT_KEYS = 50;

export type UpdateHealthReportResult = "sent" | "duplicate" | "skipped" | "failed";

export type SentKeysStore = {
  read: () => readonly string[];
  write: (keys: readonly string[]) => void;
};

export type UpdateHealthReporterDeps = {
  store: SentKeysStore;
  getBaseUrl: () => string | null;
  getAuth: () => Promise<TrafficCopAuthContext | null>;
  send?: typeof reportTrafficCopUpdateHealth;
  platform?: TrafficCopPlatform;
  logger?: Pick<Logger, "info" | "warn">;
};

export type UpdateHealthReporter = {
  report: (report: TrafficCopUpdateHealthReport) => Promise<UpdateHealthReportResult>;
};

const reportKey = (report: Pick<TrafficCopUpdateHealthReport, "version" | "outcome">): string =>
  `${report.version.trim().replace(/^v/i, "")}:${report.outcome}`;

/** A JSON list of sent keys at `filePath`; unreadable or missing reads as empty. */
export function createFileSentKeysStore(filePath: string): SentKeysStore {
  return {
    read: () => {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const keys = (parsed as { sent?: unknown } | null)?.sent;
        return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [];
      } catch {
        return [];
      }
    },
    write: (keys) => writeFileAtomic(filePath, `${JSON.stringify({ sent: keys })}\n`),
  };
}

export function createUpdateHealthReporter(deps: UpdateHealthReporterDeps): UpdateHealthReporter {
  const inFlight = new Set<string>();

  const remember = (key: string): void => {
    const kept = deps.store.read().filter((entry) => entry !== key);
    kept.push(key);
    deps.store.write(kept.slice(-MAX_SENT_KEYS));
  };

  const attempt = async (key: string, report: TrafficCopUpdateHealthReport): Promise<UpdateHealthReportResult> => {
    if (deps.store.read().includes(key)) return "duplicate";
    const baseUrl = deps.getBaseUrl();
    const auth = await deps.getAuth().catch((error: unknown) => {
      // Treated as signed out (skipped, tried next launch), but an auth read that throws is not expected.
      deps.logger?.warn("autoUpdate.health_report_auth_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      return null;
    });
    const accessToken = auth?.accessToken?.trim();
    const machineKey = auth?.machineKey?.trim();
    if (!baseUrl || !accessToken || !machineKey) return "skipped";
    const { ok, status } = await (deps.send ?? reportTrafficCopUpdateHealth)({
      baseUrl,
      accessToken,
      machineKey,
      report,
      platform: deps.platform,
      timeoutMs: UPDATE_HEALTH_REPORT_TIMEOUT_MS,
    });
    // A 400 is this build's own bad field: sending it again never helps.
    if (ok || status === 400) {
      remember(key);
      deps.logger?.info("autoUpdate.health_reported", { version: report.version, outcome: report.outcome, status });
      return ok ? "sent" : "failed";
    }
    deps.logger?.info("autoUpdate.health_report_refused", { outcome: report.outcome, status });
    return "failed";
  };

  return {
    report: async (report) => {
      const key = reportKey(report);
      if (inFlight.has(key)) return "duplicate";
      inFlight.add(key);
      try {
        return await attempt(key, report);
      } catch (error) {
        deps.logger?.warn("autoUpdate.health_report_failed", {
          outcome: report.outcome,
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
        });
        return "failed";
      } finally {
        inFlight.delete(key);
      }
    },
  };
}

/** Matches the server's check-in retention: older crash-referee quarantines are not reported. */
const QUARANTINE_REPORT_WINDOW_MS = 30 * 24 * 60 * 60_000;

/**
 * The check-ins one launch owes, once its boot is healthy and its post-update
 * transaction (when one ran) has finished:
 * - the running version: `healthy`, or `failed` when the transaction failed;
 * - each version the crash referee quarantined recently: `rolled_back`;
 * - an install that quit but came back on the old version: `failed`.
 * The reporter's sent keys make every one of them a one-time send.
 */
export function collectLaunchHealthReports(args: {
  runningVersion: string;
  shellVersion: string | null;
  layerApplied: boolean;
  transaction: UpdateTransactionResult | null;
  lastInstallFailed: { targetVersion: string } | null;
  quarantined: readonly { version: string; quarantinedAtMs: number }[];
  now: number;
}): TrafficCopUpdateHealthReport[] {
  const reports: TrafficCopUpdateHealthReport[] = [];
  const shellVersion = args.shellVersion ?? null;
  for (const entry of args.quarantined) {
    if (args.now - entry.quarantinedAtMs > QUARANTINE_REPORT_WINDOW_MS) continue;
    // A layer's quarantine key (`<shell>#<layerId>`) is no release version; the server would refuse it for good.
    if (!SEMVER_RE.test(entry.version)) continue;
    reports.push({
      version: entry.version,
      track: updateTrackOfVersion(entry.version),
      outcome: "rolled_back",
      updateKind: "full",
      failureReason: "crash_loop",
      shellVersion,
    });
  }
  const failedTarget = args.lastInstallFailed?.targetVersion;
  if (failedTarget && failedTarget !== args.runningVersion) {
    reports.push({
      version: failedTarget,
      track: updateTrackOfVersion(failedTarget),
      outcome: "failed",
      updateKind: "full",
      failureReason: "install_not_landed",
      shellVersion,
    });
  }
  const failedStep = args.transaction && !args.transaction.ok
    ? (args.transaction.steps.find((step) => step.status === "failed")?.id ?? "health")
    : null;
  reports.push({
    version: args.runningVersion,
    track: updateTrackOfVersion(args.runningVersion),
    outcome: failedStep ? "failed" : "healthy",
    updateKind: args.layerApplied ? "layer_fast" : "full",
    failureReason: failedStep ? `transaction_${failedStep}` : null,
    shellVersion,
  });
  return reports;
}

/**
 * One launch's check-ins: waits for `ready` (a healthy boot and the
 * post-update transaction) plus `delayMs`, then sends what
 * `collectLaunchHealthReports` lists. Never rejects; a failure is a warning.
 */
export async function runLaunchHealthCheckIns(args: {
  reporter: UpdateHealthReporter;
  ready: Promise<unknown>;
  delayMs: number;
  getSnapshot: () => Pick<AutoUpdateSnapshot, "updateTransaction" | "lastInstallFailed">;
  readQuarantined: () => readonly { version: string; quarantinedAtMs: number }[];
  running: { version: string; shellVersion: string | null; layerApplied: boolean };
  logger?: Pick<Logger, "info" | "warn">;
}): Promise<void> {
  const warn = (step: string, error: unknown): void => {
    args.logger?.warn("autoUpdate.health_reports_skipped", {
      step,
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
    });
  };
  try {
    await args.ready;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, args.delayMs).unref?.();
    });
    let quarantined: readonly { version: string; quarantinedAtMs: number }[] = [];
    try {
      quarantined = args.readQuarantined();
    } catch (error) {
      // The running version still checks in; only the rollbacks are missing.
      warn("read_quarantined", error);
    }
    const snapshot = args.getSnapshot();
    const reports = collectLaunchHealthReports({
      runningVersion: args.running.version,
      shellVersion: args.running.shellVersion,
      layerApplied: args.running.layerApplied,
      transaction: snapshot.updateTransaction ?? null,
      lastInstallFailed: snapshot.lastInstallFailed,
      quarantined,
      now: Date.now(),
    });
    for (const report of reports) await args.reporter.report(report);
  } catch (error) {
    warn("launch", error);
  }
}
