/**
 * DAEX-specific host adapter for the app-agnostic `src/updates/` Traffic Cop.
 *
 * Isolates all DAEX-only dependencies (`arul28/DAEX` GitHub fallback URLs,
 * Clerk email lookup, 30-day `machines.update_track` legacy heartbeat fallback,
 * Sentry failure reporting, and PostHog `ade_update_control` telemetry) outside
 * `src/updates/` so `src/updates/` stays cleanly extractable.
 */

import { captureUpdateControl, type CloudWaitUntil, type UpdateControlEvent } from "./cloud/analytics";
import { clerkUserIdsFor } from "./cloud/phoneBeta";
import { reportCloudFailure } from "./cloud/store";
import { readPublicLatestReleases } from "./latestReleases";
import type { UpdatesEnv, UpdatesRequestOptions } from "./updates/manifestEndpoint";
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

/** Health check-ins count only the account's own registered machines (`machines`). */
export async function daexMachineRegistered(db: D1Database, userId: string, machineKey: string): Promise<boolean> {
  const row = await db.prepare(
    "select 1 as found from machines where user_id = ? and machine_key = ? limit 1",
  ).bind(userId, machineKey).first<{ found: number }>();
  return row != null;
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
    resolveUpstreamVersion: async (appId, track) => {
      if (appId !== DEFAULT_APP_ID) return null;
      try {
        return (await readPublicLatestReleases())[track] ?? null;
      } catch (error) {
        reportCloudFailure("updates.upstream_version_failed", { code: error instanceof Error ? error.name : "read_error" }, "updates");
        return null;
      }
    },
    onFailure: (event, meta) => reportCloudFailure(event, meta, "updates"),
    onControlEvent: (userId: string | null, event: UpdateControlEvent, key: string, now: number) =>
      captureUpdateControl(env, waitUntil, userId, event, key, now),
    ...rest,
  };
}
