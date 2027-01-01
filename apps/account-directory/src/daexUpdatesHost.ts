/**
 * DAEX-specific host adapter for the app-agnostic `src/updates/` Traffic Cop.
 *
 * Isolates all DAEX-only dependencies (`arul28/DAEX` GitHub fallback URLs,
 * Clerk email lookup, 30-day `machines.update_track` legacy heartbeat fallback,
 * Sentry failure reporting, and PostHog `ade_update_control` telemetry) outside
 * `src/updates/` so `src/updates/` stays cleanly extractable.
 */

import * as Sentry from "@sentry/cloudflare";

import { captureUpdateControl, type CloudWaitUntil, type UpdateControlEvent } from "./cloud/analytics";
import { isCloudBlockedForRequest } from "./cloud/blocks";
import { clerkUserIdsFor } from "./cloud/phoneBeta";
import { admitThrottledReport, logCloud, reportCloudFailure, takeRequest, type CloudEnv } from "./cloud/store";
import { readPublicLatestReleases } from "./latestReleases";
import type { UpdateFailureReport, UpdatesEnv, UpdatesRequestOptions } from "./updates/manifestEndpoint";
import { DEFAULT_APP_ID, type UpdateTrack } from "./updates/types";

const DAEX_GITHUB_RELEASES_BASE = "https://github.com/arul28/DAEX/releases";

/** A computer of the person's own not seen for this long no longer says which track they use. */
export const DAEX_LEGACY_TRACK_SEEN_MS = 30 * 24 * 60 * 60_000;

export function daexUpstreamFeedUrl(appId: string, track: UpdateTrack, filename: string): string | null {
  if (appId !== DEFAULT_APP_ID) return null;
  if (track === "beta") {
    const betaAsset = filename === "release-manifest.json" ? "beta.json" : filename;
    return `${DAEX_GITHUB_RELEASES_BASE}/download/beta-feed/${betaAsset}`;
  }
  return `${DAEX_GITHUB_RELEASES_BASE}/latest/download/${filename}`;
}

export function daexUpstreamReleaseBaseUrl(appId: string, version: string): string | null {
  if (appId !== DEFAULT_APP_ID) return null;
  const clean = version.trim().replace(/^v/i, "");
  return `${DAEX_GITHUB_RELEASES_BASE}/download/v${encodeURIComponent(clean)}/`;
}

export async function daexLegacyHeartbeatTrack(
  db: D1Database,
  userId: string,
  now: number,
): Promise<UpdateTrack | null> {
  const legacyBeta = await db.prepare(
    "select 1 as found from machines where user_id = ? and update_track = 'beta' and last_seen_at >= ? limit 1",
  ).bind(userId, now - DAEX_LEGACY_TRACK_SEEN_MS).first<{ found: number }>();
  return legacyBeta != null ? "beta" : null;
}

/** The batch resolver supplies at most one chunk of accounts without a canonical track. */
export async function daexLegacyHeartbeatTracks(
  db: D1Database,
  userIds: readonly string[],
  now: number,
): Promise<Map<string, UpdateTrack>> {
  if (!userIds.length) return new Map();
  const rows = await db.prepare(`
    select distinct user_id from machines
    where user_id in (select value from json_each(?)) and update_track = 'beta' and last_seen_at >= ?
  `).bind(JSON.stringify(userIds), now - DAEX_LEGACY_TRACK_SEEN_MS).all<{ user_id: string }>();
  return new Map<string, UpdateTrack>((rows.results ?? []).map(({ user_id }) => [user_id, "beta"]));
}

/** Health check-ins count only the account's own live (non-signed-out) registered machines (`machines`). */
export async function daexMachineRegistered(db: D1Database, userId: string, machineKey: string): Promise<boolean> {
  const row = await db.prepare(`
    select 1 as found from machines
    where user_id = ?1 and machine_key = ?2
      and not exists (
        select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1
      )
    limit 1
  `).bind(userId, machineKey).first<{ found: number }>();
  return row != null;
}

/**
 * A machine newly failing an update, as a Sentry warning grouped by ring,
 * platform, update kind and reason: a friend's broken fast layer or rollback
 * is one issue the owner sees, with the ring in its tags. Closed fields only;
 * the account and machine stay in D1 (`update_health_reports`, hashed).
 */
export function reportDaexUpdateFailure(report: UpdateFailureReport): void {
  const reason = report.failureReason ?? "other";
  const fingerprint = ["updates", "health_failure", report.ringName, report.platform, report.updateKind, reason];
  logCloud("updates.health_failure", {
    ring: report.ringName, platform: report.platform, track: report.track, version: report.version,
    updateKind: report.updateKind, outcome: report.outcome, reason, inAudience: report.inAudience,
  });
  // Once per fingerprint an hour per isolate; the Worker's event budget bounds the rest.
  if (!admitThrottledReport(fingerprint.join(":"))) return;
  Sentry.captureMessage(`updates.health_failure: ${report.outcome} on ${report.ringName}`, {
    level: "warning",
    fingerprint,
    tags: {
      area: "updates",
      ring: report.ringName,
      platform: report.platform,
      track: report.track,
      update_kind: report.updateKind,
      layer_applied: report.updateKind === "layer_fast",
      outcome: report.outcome,
      failure_reason: reason,
      shell_version: report.shellVersion ?? "unknown",
      in_audience: report.inAudience,
    },
    extra: { version: report.version },
  });
}

export function daexUpdatesOptions(
  env: Pick<UpdatesEnv, "DB" | "CLERK_SECRET_KEY"> & {
    POSTHOG_PROJECT_TOKEN?: string;
    POSTHOG_HOST?: string;
  },
  overrides: UpdatesRequestOptions & { waitUntil?: CloudWaitUntil } = {},
): UpdatesRequestOptions {
  const { waitUntil, ...rest } = overrides;
  return {
    resolveUpstreamUrl: daexUpstreamFeedUrl,
    resolveUpstreamReleaseBaseUrl: daexUpstreamReleaseBaseUrl,
    resolveEmailUserIds: (email) => clerkUserIdsFor(env, email),
    resolveFallbackTrack: (userId, now) => daexLegacyHeartbeatTrack(env.DB, userId, now),
    verifyMachine: (userId, machineKey) => daexMachineRegistered(env.DB, userId, machineKey),
    isAccountBlocked: (userId, request) => isCloudBlockedForRequest(env as CloudEnv, userId, request),
    admitAccountWrite: (userId, kind, now) => takeRequest(env, userId, kind === "health" ? "updates_health" : "settings", now),
    resolveUpstreamVersion: async (appId, track) => {
      if (appId !== DEFAULT_APP_ID) return null;
      try {
        return (await readPublicLatestReleases(env.DB))[track] ?? null;
      } catch (error) {
        reportCloudFailure("updates.upstream_version_failed", { code: error instanceof Error ? error.name : "read_error" }, "updates");
        return null;
      }
    },
    onFailure: (event, meta) => reportCloudFailure(event, meta, "updates"),
    onUpdateFailureReported: (report) => reportDaexUpdateFailure(report),
    onControlEvent: (userId: string | null, event: UpdateControlEvent, key: string, now: number) =>
      captureUpdateControl(env, waitUntil, userId, event, key, now),
    ...rest,
  };
}
