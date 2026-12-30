import { describe, expect, it, vi } from "vitest";
import { eraseAccountData } from "../accountErasure";
import { handleClientMinimumRequest } from "../clientMinimum";
import { handleRequest as handleDirectoryRequest, type Env as DirectoryEnv } from "../directory";
import { createPublicLatestReader, handleLatestReleasesRequest } from "../latestReleases";
import {
  ROLLBACK_BLOCKED_DB_COMPAT,
  accountOnBeta,
  evaluateSafeReturnToStable,
  followAccountTrack,
  readUpdateTargets,
  recordBootReport,
  runCloudAutoUpdates,
  startCloudUpdate,
  UPDATE_BOOT_REPORT_MS,
} from "../cloud/updates";
import { CloudProviderError } from "../cloud/provider";
import { closedComputerStatements, type CloudEnv, type ComputerRow } from "../cloud/store";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "../../test/jwks";
import { registerBody, request as directoryRequest } from "../../test/helpers";
import { sqliteD1 } from "../../test/sqliteD1";
import { daexUpdatesOptions } from "../daexUpdatesHost";
import { handleUpdatesRequest, type UpdatesEnv, type UpdatesRequestOptions } from "./manifestEndpoint";
import { syncAutoRingRelease } from "./ringLayerOffers";
import { runUpdateRolloutCron } from "./rolloutGuard";
import { promoteRing, setAccountInstallTiming, setAccountUpdateTrack } from "./rolloutRings";
import { createUpstreamFeedCache, UPSTREAM_FRESH_MS, type UpstreamFeedCache, type UpstreamFetchResult } from "./upstreamFeedCache";

const NOW = Date.UTC(2026, 11, 9, 14, 0, 0);
const OWNER_TOKEN = "owner_secret_rollout_rings_test_token";
const FOUNDER = "user_founder";
const FRIEND = "user_friend";
const REGULAR = "user_regular";

function makeHarness() {
  const d1 = sqliteD1();
  const env: UpdatesEnv = {
    DB: d1.DB,
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_ISSUER: ISSUER,
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    CLOUD_OWNER_TOKEN: OWNER_TOKEN,
    WEB_CLIENT_ORIGIN: "https://app.daex.dev",
  };

  async function admin(method: "GET" | "POST", path: string, body?: unknown, token = OWNER_TOKEN, now = NOW) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    return handleUpdatesRequest(
      new Request(`https://account.ade-app.dev${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      daexUpdatesOptions(env, { now }),
    );
  }

  async function authed(
    userId: string,
    method: "GET" | "PUT",
    path: string,
    options: { body?: unknown; origin?: string; fetchUpstream?: (url: string) => Promise<UpstreamFetchResult | null> } = {},
  ) {
    const token = await mintToken({ sub: userId, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (options.origin) headers.origin = options.origin;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    return handleUpdatesRequest(
      new Request(`https://account.ade-app.dev${path}`, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      }),
      env,
      daexUpdatesOptions(env, { now: NOW, fetchUpstream: options.fetchUpstream }),
    );
  }

  async function anon(
    method: "GET",
    path: string,
    options: Pick<UpdatesRequestOptions, "fetchUpstream" | "upstreamCache" | "onFailure"> = {},
  ) {
    return handleUpdatesRequest(
      new Request(`https://account.ade-app.dev${path}`, { method }),
      env,
      daexUpdatesOptions(env, { now: NOW, ...options }),
    );
  }

  return { ...d1, env, admin, authed, anon };
}

function seedCloudComputer(
  d1: ReturnType<typeof sqliteD1>,
  overrides: Partial<ComputerRow> & { instance_id: string; user_id: string },
): ComputerRow {
  const row: ComputerRow = {
    instance_id: overrides.instance_id,
    user_id: overrides.user_id,
    type: overrides.type ?? "medium",
    cpu: 4,
    memory_gb: 8,
    disk_gb: 30,
    multiplier_milli: 1000,
    status: overrides.status ?? "running",
    status_changed_at: overrides.status_changed_at ?? NOW,
    awake_since: overrides.awake_since ?? NOW,
    last_awake_at: overrides.last_awake_at ?? NOW,
    free_wake_started_at: overrides.free_wake_started_at ?? null,
    free_wake_until: overrides.free_wake_until ?? null,
    delete_warned_7d_at: null,
    delete_warned_1d_at: null,
    cold_storage: 0,
    channel: overrides.channel ?? "beta",
    template_version: overrides.template_version ?? "ade@60",
    previous_template: overrides.previous_template ?? "ade@58",
    update_state: overrides.update_state ?? null,
    update_started_at: overrides.update_started_at ?? null,
    update_reason: overrides.update_reason ?? null,
    update_failed_template: overrides.update_failed_template ?? null,
    update_error: overrides.update_error ?? null,
    update_expects_report: overrides.update_expects_report ?? 1,
    updated_at: overrides.updated_at ?? NOW,
    ade_version: overrides.ade_version ?? "1.2.143-beta.5",
    provider: overrides.provider ?? null,
    os: overrides.os ?? null,
    created_at: NOW - 3600_000,
    deleted_at: null,
    name: "lane-1",
    machine_key: "mk-cloud-1",
    idle_claimed_at: null,
    network_denied_at: null,
    network_deny_tried_at: null,
  } as unknown as ComputerRow;

  d1.exec(`
    insert into cloud_computers (
      instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli,
      status, status_changed_at, awake_since, last_awake_at,
      cold_storage, channel, template_version, previous_template, update_state, update_started_at,
      update_reason, update_failed_template, update_error, update_expects_report, updated_at,
      ade_version, provider, os, created_at, deleted_at, name, machine_key
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    row.instance_id, row.user_id, row.type, row.cpu, row.memory_gb, row.disk_gb, row.multiplier_milli,
    row.status, row.status_changed_at, row.awake_since, row.last_awake_at,
    row.cold_storage, row.channel, row.template_version, row.previous_template, row.update_state, row.update_started_at,
    row.update_reason, row.update_failed_template, row.update_error, row.update_expects_report ?? 1, row.updated_at,
    row.ade_version ?? null, row.provider ?? null, row.os ?? null, NOW - 3600_000, null, "lane-1", "mk-cloud-1",
  );
  return row;
}

describe("Traffic Cop rollout rings, caching isolation, and kill switch", () => {
  it("isolates founder, friends, default, and signed-out clients with zero isolate-cache bleed", async () => {
    const h = makeHarness();

    expect((await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder", note: "Arul" })).status).toBe(200);
    expect((await h.admin("POST", "/updates/admin/assign-account", { userId: FRIEND, ringName: "friends" })).status).toBe(200);

    const pin = (track: "stable" | "beta", ringName: string, version: string) =>
      h.admin("POST", "/updates/admin/pin-release", {
        track,
        ringName,
        targetVersion: version,
        platforms: [
          { platform: "*", manifestJson: { version, tag: `v${version}`, track, dbCompat: 1 } },
          {
            platform: "darwin",
            manifestYml: `version: ${version}\npath: https://github.com/arul28/DAEX/releases/download/v${version}/DAEX-${version}-arm64-mac.zip\n`,
            manifestJson: { version, tag: `v${version}`, track, dbCompat: 1 },
          },
          {
            platform: "win32",
            manifestYml: `version: ${version}\npath: https://github.com/arul28/DAEX/releases/download/v${version}/DAEX-Setup-${version}.exe\n`,
            manifestJson: { version, tag: `v${version}`, track, dbCompat: 1 },
          },
        ],
      });

    // Rejects invalid pins: empty manifest body, relative YAML path, or version mismatch.
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "beta", ringName: "founder", targetVersion: "1.2.150-beta.1", platform: "*",
    })).status).toBe(400);
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "beta", ringName: "founder", targetVersion: "1.2.150-beta.1", platform: "win32",
      manifestYml: "version: 1.2.150-beta.1\npath: DAEX-Setup-1.2.150-beta.1.exe\n",
    })).status).toBe(400);
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "beta", ringName: "founder", targetVersion: "1.2.150-beta.1", platform: "darwin",
      manifestYml: "version: 1.2.149-beta.1\npath: https://github.com/arul28/DAEX/releases/download/v1.2.149-beta.1/DAEX.zip\n",
    })).status).toBe(400);

    expect((await pin("beta", "founder", "1.2.150-beta.1")).status).toBe(200);
    expect((await pin("beta", "friends", "1.2.149-beta.4")).status).toBe(200);
    expect((await pin("beta", "default", "1.2.148-beta.2")).status).toBe(200);
    expect((await pin("stable", "founder", "1.2.149")).status).toBe(200);
    expect((await pin("stable", "default", "1.2.147")).status).toBe(200);

    // Interleaved feed reads across rings + signed-out must never bleed.
    const founderMac = await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest-mac.yml");
    const regularMac = await h.authed(REGULAR, "GET", "/updates/feed/beta/latest-mac.yml");
    const friendMac = await h.authed(FRIEND, "GET", "/updates/feed/beta/latest-mac.yml");
    const anonMac = await h.anon("GET", "/updates/feed/beta/latest-mac.yml");

    expect(founderMac.status).toBe(200);
    expect(await founderMac.text()).toContain("version: 1.2.150-beta.1");
    expect(founderMac.headers.get("cache-control")).toBe("private, no-store");
    expect(founderMac.headers.get("vary")).toContain("Authorization");
    expect(founderMac.headers.get("x-daex-update-resolved-ring")).toBe("founder");

    expect(await friendMac.text()).toContain("version: 1.2.149-beta.4");
    expect(friendMac.headers.get("cache-control")).toBe("private, no-store");

    expect(await regularMac.text()).toContain("version: 1.2.148-beta.2");
    expect(regularMac.headers.get("cache-control")).toBe("private, no-store");

    expect(await anonMac.text()).toContain("version: 1.2.148-beta.2");
    expect(anonMac.headers.get("cache-control")).toBe("no-store");
    expect(anonMac.headers.get("vary")).toContain("Authorization");

    // Friend has no stable override, so it falls back cleanly to default ring's stable pin.
    const friendStable = await h.authed(FRIEND, "GET", "/updates/feed/stable/latest-mac.yml");
    expect(friendStable.status).toBe(200);
    expect(await friendStable.text()).toContain("version: 1.2.147");
    expect(friendStable.headers.get("x-daex-update-ring")).toBe("friends");
    expect(friendStable.headers.get("x-daex-update-resolved-ring")).toBe("default");

    // Ring-aware /releases/latest never bleeds between founder and regular.
    const founderToken = await mintToken({ sub: FOUNDER, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
    const regularToken = await mintToken({ sub: REGULAR, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
    const latestFounder = await handleLatestReleasesRequest(
      new Request("https://account.ade-app.dev/releases/latest", { headers: { authorization: `Bearer ${founderToken}` } }),
      h.env,
    );
    const latestRegular = await handleLatestReleasesRequest(
      new Request("https://account.ade-app.dev/releases/latest", { headers: { authorization: `Bearer ${regularToken}` } }),
      h.env,
    );
    expect(await latestFounder.json()).toEqual({ stable: "1.2.149", beta: "1.2.150-beta.1" });
    expect(latestFounder.headers.get("cache-control")).toBe("private, no-store");
    expect(latestFounder.headers.get("vary")).toContain("Authorization");
    expect(await latestRegular.json()).toEqual({ stable: "1.2.147", beta: "1.2.148-beta.2" });
    expect(latestRegular.headers.get("cache-control")).toBe("private, no-store");

    // Ring-aware /client/minimum clamps global minimum so regular users are never blocked behind founder's version.
    h.exec(
      "insert into client_minimums (id, body, updated_at) values (1, ?, ?)",
      JSON.stringify({ desktop: { stable: "1.2.149", beta: "1.2.150-beta.1" }, ios: { appStore: null, testFlight: null, betaApp: null } }),
      new Date(NOW).toISOString(),
    );
    const minFounder = await handleClientMinimumRequest(
      new Request("https://account.ade-app.dev/client/minimum", { headers: { authorization: `Bearer ${founderToken}` } }),
      h.env,
      NOW,
    );
    const minRegular = await handleClientMinimumRequest(
      new Request("https://account.ade-app.dev/client/minimum", { headers: { authorization: `Bearer ${regularToken}` } }),
      h.env,
      NOW,
    );
    const minAnon = await handleClientMinimumRequest(
      new Request("https://account.ade-app.dev/client/minimum"),
      h.env,
      NOW,
    );
    expect((await minFounder.json() as { desktop: unknown }).desktop).toEqual({ stable: "1.2.149", beta: "1.2.150-beta.1" });
    expect(minFounder.headers.get("cache-control")).toBe("private, no-store");
    expect(minFounder.headers.get("vary")).toContain("Authorization");

    expect((await minRegular.json() as { desktop: unknown }).desktop).toEqual({ stable: "1.2.147", beta: "1.2.148-beta.2" });
    expect(minRegular.headers.get("cache-control")).toBe("private, no-store");

    expect((await minAnon.json() as { desktop: unknown }).desktop).toEqual({ stable: "1.2.147", beta: "1.2.148-beta.2" });
    expect(minAnon.headers.get("cache-control")).toBe("no-store");
    expect(minAnon.headers.get("vary")).toContain("Authorization");

    // Signed-out machine (revoked with sign_out = 1) must NOT see founder's private ring on /client/minimum or /updates/feed.
    h.exec(
      "insert into revoked_machines (user_id, machine_key, revoked_at, reason, sign_out) values (?, ?, ?, 'removed', 1)",
      FOUNDER,
      "mk-signed-out",
      NOW,
    );
    const minSignedOut = await handleClientMinimumRequest(
      new Request("https://account.ade-app.dev/client/minimum", {
        headers: { authorization: `Bearer ${founderToken}`, "x-ade-machine-key": "mk-signed-out" },
      }),
      h.env,
      NOW,
    );
    expect((await minSignedOut.json() as { desktop: unknown }).desktop).toEqual({ stable: "1.2.147", beta: "1.2.148-beta.2" });
    const feedSignedOut = await handleUpdatesRequest(
      new Request("https://account.ade-app.dev/updates/feed/beta/latest-mac.yml", {
        headers: { authorization: `Bearer ${founderToken}`, "x-ade-machine-key": "mk-signed-out" },
      }),
      h.env,
      daexUpdatesOptions(h.env, { now: NOW }),
    );
    expect(feedSignedOut.status).toBe(403);

    // Wildcard '*' pin on a ring resolves before falling back to default ring's platform row.
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "stable",
      ringName: "friends",
      targetVersion: "1.2.148",
      platform: "*",
      manifestYml: "version: 1.2.148\npath: https://github.com/arul28/DAEX/releases/download/v1.2.148/DAEX-1.2.148.zip\n",
    })).status).toBe(200);
    const friendWildcardStable = await h.authed(FRIEND, "GET", "/updates/feed/stable/latest-mac.yml");
    expect(friendWildcardStable.status).toBe(200);
    expect(await friendWildcardStable.text()).toContain("version: 1.2.148");
    expect(friendWildcardStable.headers.get("x-daex-update-resolved-ring")).toBe("friends");
    expect((await h.admin("POST", "/updates/admin/unpin-release", { track: "stable", ringName: "friends" })).status).toBe(200);

    // Promote founder -> friends atomically.
    const promoted = await h.admin("POST", "/updates/admin/promote-ring", {
      track: "beta",
      fromRing: "founder",
      toRing: "friends",
    });
    expect(promoted.status).toBe(200);
    const friendAfter = await h.authed(FRIEND, "GET", "/updates/feed/beta/latest-mac.yml");
    expect(await friendAfter.text()).toContain("version: 1.2.150-beta.1");

    // Pinned tags lists every distinct version/tag currently referenced by any ring.
    const tagsRes = await h.admin("GET", "/updates/admin/pinned-tags");
    expect(tagsRes.status).toBe(200);
    const tagsBody = await tagsRes.json() as { versions: string[]; tags: string[] };
    expect(tagsBody.versions).toEqual(["1.2.147", "1.2.148-beta.2", "1.2.149", "1.2.150-beta.1"]);
    expect(tagsBody.tags).toEqual(["v1.2.147", "v1.2.148-beta.2", "v1.2.149", "v1.2.150-beta.1"]);
  });

  it("falls back cleanly to GitHub when no ring row is pinned and still enforces instant revocation", async () => {
    const h = makeHarness();
    const fetchUpstream = async (url: string): Promise<UpstreamFetchResult | null> => {
      if (url.endsWith("/beta-feed/latest-mac.yml")) {
        return { status: 200, body: "version: 1.2.142-beta.8\npath: DAEX-1.2.142-beta.8.zip # installer\n" };
      }
      if (url.endsWith("/beta-feed/beta.json")) {
        return { status: 200, body: JSON.stringify({ version: "1.2.142-beta.8", tag: "v1.2.142-beta.8", track: "beta" }) };
      }
      return { status: 404, body: "not found" };
    };

    const anonFeed = await h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream });
    expect(anonFeed.status).toBe(200);
    expect(anonFeed.headers.get("x-daex-update-source")).toBe("github");
    expect(anonFeed.headers.get("x-daex-update-version")).toBe("1.2.142-beta.8");
    const anonFeedText = await anonFeed.text();
    expect(anonFeedText).toContain("1.2.142-beta.8");
    // Relative asset paths in upstream YAML are rewritten to absolute GitHub release URLs, preserving inline comments.
    expect(anonFeedText).toContain("path: https://github.com/arul28/DAEX/releases/download/v1.2.142-beta.8/DAEX-1.2.142-beta.8.zip # installer");

    // Instant kill switch revokes the GitHub-served build with zero CDN wait.
    expect((await h.admin("POST", "/updates/admin/revoke", { version: "1.2.142-beta.8", reason: "crash on startup" })).status).toBe(200);

    const blockedFeed = await h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream });
    expect(blockedFeed.status).toBe(410);
    expect(blockedFeed.headers.get("x-daex-update-revoked")).toBe("1");

    const blockedManifest = await h.anon("GET", "/updates/manifest?track=beta&platform=darwin", { fetchUpstream });
    expect(blockedManifest.status).toBe(200);
    expect(await blockedManifest.json()).toMatchObject({
      revoked: true,
      revokedReason: "crash on startup",
      targetVersion: null,
      manifestYml: null,
    });
  });

  it("keeps the public GitHub feed through a 429 without ever serving a revoked build from it", async () => {
    const h = makeHarness();
    let clock = NOW;
    const upstreamCache = createUpstreamFeedCache({ now: () => clock, random: () => 0.5, openCache: async () => null, db: null });
    const answers: Array<UpstreamFetchResult | null> = [
      { status: 200, body: "version: 1.2.142-beta.8\npath: DAEX-1.2.142-beta.8.zip\n" },
      { status: 429, body: "rate limited", retryAfterS: 120 },
    ];
    const asked: string[] = [];
    const fetchUpstream = async (url: string) => {
      asked.push(url);
      return answers.shift() ?? { status: 500, body: "" };
    };
    const feed = () => h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream, upstreamCache });

    expect((await feed()).status).toBe(200);
    clock += UPSTREAM_FRESH_MS + 1;
    // GitHub answers 429: the last good copy serves, and the URL rests instead of asking again.
    const throughLimit = await feed();
    expect(throughLimit.status).toBe(200);
    expect(throughLimit.headers.get("x-daex-update-version")).toBe("1.2.142-beta.8");
    expect((await feed()).status).toBe(200);
    expect(asked).toHaveLength(2);

    // A revocation applies to the kept copy at once.
    expect((await h.admin("POST", "/updates/admin/revoke", { version: "1.2.142-beta.8", reason: "crash on startup" })).status).toBe(200);
    expect((await feed()).status).toBe(410);
    const manifest = await h.anon("GET", "/updates/manifest?track=beta&platform=darwin", { fetchUpstream, upstreamCache });
    expect(await manifest.json()).toMatchObject({ revoked: true, targetVersion: null, manifestYml: null });

    // No copy at all: a 429 is busy with a Retry-After, never a 502, and the rest skips GitHub.
    const empty = createUpstreamFeedCache({ now: () => clock, random: () => 0.5, openCache: async () => null, db: null });
    let limitedAsks = 0;
    const limited = async () => {
      limitedAsks += 1;
      return { status: 429, body: "", retryAfterS: 120 };
    };
    for (let i = 0; i < 2; i += 1) {
      const busy = await h.anon("GET", "/updates/feed/stable/latest-mac.yml", { fetchUpstream: limited, upstreamCache: empty });
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("120");
      expect(busy.headers.get("x-daex-update-halted")).toBeNull();
      expect(((await busy.json()) as { error: { code: string } }).error.code).toBe("upstream_busy");
    }
    expect(limitedAsks).toBe(1);

    // GitHub 403 rate-limit responses (x-ratelimit-remaining: 0 / retry-after) also emit 503 busy, not 502.
    const empty403 = createUpstreamFeedCache({ now: () => clock, random: () => 0.5, openCache: async () => null, db: null });
    let rateLimited403Asks = 0;
    const rateLimited403 = async () => {
      rateLimited403Asks += 1;
      return { status: 403, body: "API rate limit exceeded", retryAfterS: 90, rateLimited: true };
    };
    for (let i = 0; i < 2; i += 1) {
      const busy = await h.anon("GET", "/updates/feed/stable/latest-mac.yml", {
        fetchUpstream: rateLimited403,
        upstreamCache: empty403,
      });
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("90");
      expect(((await busy.json()) as { error: { code: string } }).error.code).toBe("upstream_busy");
    }
    expect(rateLimited403Asks).toBe(1);

    // A new isolate in the same colo honors that 429's rest without asking GitHub, and a
    // 429 after it is reported once an hour for the colo, not once per isolate.
    const kept = new Map<string, Response>();
    const colo = {
      match: async (key: string) => kept.get(key)?.clone(),
      put: async (key: string, response: Response) => { kept.set(key, response); },
    } as unknown as Cache;
    const reported: string[] = [];
    limitedAsks = 0;
    const feedFromNewIsolate = async () => (await h.anon("GET", "/updates/feed/stable/latest-mac.yml", {
      fetchUpstream: limited,
      upstreamCache: createUpstreamFeedCache({ now: () => clock, random: () => 0.5, openCache: async () => colo, db: null }),
      onFailure: (event) => { reported.push(event); },
    })).status;
    expect([await feedFromNewIsolate(), await feedFromNewIsolate()]).toEqual([503, 503]);
    expect(limitedAsks).toBe(1);
    clock += 120_001;
    expect(await feedFromNewIsolate()).toBe(503);
    expect(limitedAsks).toBe(2);
    expect(reported).toEqual(["updates.upstream_feed_status"]);
    clock += 60 * 60_000;
    expect(await feedFromNewIsolate()).toBe(503);
    expect(reported).toHaveLength(2);

    // A 404 after a good copy is reused while fresh (no repeat GitHub reads), and a
    // later 429 still answers with the good copy, never the 404.
    const missing = createUpstreamFeedCache({ now: () => clock, random: () => 0.5, openCache: async () => null, db: null });
    const missingAnswers: UpstreamFetchResult[] = [
      { status: 200, body: "version: 1.2.143-beta.1\npath: DAEX-1.2.143-beta.1.zip\n" },
      { status: 404, body: "not found" },
      { status: 429, body: "", retryAfterS: 60 },
    ];
    let missingAsks = 0;
    const missingFeed = () => h.anon("GET", "/updates/feed/beta/latest-mac.yml", {
      fetchUpstream: async () => { missingAsks += 1; return missingAnswers.shift() ?? { status: 500, body: "" }; },
      upstreamCache: missing,
    });
    expect((await missingFeed()).status).toBe(200);
    clock += UPSTREAM_FRESH_MS + 1;
    expect((await missingFeed()).status).toBe(404);
    expect((await missingFeed()).status).toBe(404);
    expect(missingAsks).toBe(2);
    clock += UPSTREAM_FRESH_MS + 1;
    const afterMiss = await missingFeed();
    expect(afterMiss.status).toBe(200);
    expect(afterMiss.headers.get("x-daex-update-version")).toBe("1.2.143-beta.1");
    expect(missingAsks).toBe(3);
  });

  it("persists public upstream copies, 429 rest, 1h report dedupe, and refresh lease in D1 across fresh isolates without Cache API", async () => {
    const h = makeHarness();
    let clock = NOW;
    const newIsolate = () => createUpstreamFeedCache({ now: () => clock, random: () => 0.5, openCache: async () => null });

    let asks = 0;
    let releaseSlowRefresh: (() => void) | null = null;
    let slowRefreshStarted!: () => void;
    const waitSlowStarted = new Promise<void>((resolve) => { slowRefreshStarted = resolve; });
    const answers: Array<() => Promise<UpstreamFetchResult>> = [
      async () => ({ status: 200, body: "version: 1.2.160-beta.1\npath: DAEX-1.2.160-beta.1.zip\n" }),
      // Slow refresh holding the D1 lease: a concurrent isolate must serve the stale good copy without asking GitHub.
      () => new Promise<UpstreamFetchResult>((resolve) => {
        slowRefreshStarted();
        releaseSlowRefresh = () => resolve({ status: 429, body: "rate limited", retryAfterS: 120 });
      }),
    ];
    const fetchUpstream = async () => {
      asks += 1;
      return (answers.shift() ?? (async () => ({ status: 429, body: "", retryAfterS: 120 })))();
    };

    // Isolate 1 fetches 200 and writes to D1; fresh Isolate 2 serves from D1 with zero GitHub calls.
    const first = await h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream, upstreamCache: newIsolate() });
    expect([first.status, first.headers.get("x-daex-update-version"), asks]).toEqual([200, "1.2.160-beta.1", 1]);
    const second = await h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream, upstreamCache: newIsolate() });
    expect([second.status, second.headers.get("x-daex-update-version"), asks]).toEqual([200, "1.2.160-beta.1", 1]);

    // After fresh TTL expires: Isolate 3 acquires the D1 refresh lease; concurrent Isolate 4 serves stale without hitting GitHub.
    clock += UPSTREAM_FRESH_MS + 1;
    const slow = h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream, upstreamCache: newIsolate() });
    await waitSlowStarted;
    const concurrent = await h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream, upstreamCache: newIsolate() });
    expect([concurrent.status, concurrent.headers.get("x-daex-update-version"), asks]).toEqual([200, "1.2.160-beta.1", 2]);

    // Slow refresh receives 429: serves stale good copy and persists global 429 rest in D1.
    releaseSlowRefresh!();
    const after429 = await slow;
    expect([after429.status, after429.headers.get("x-daex-update-version")]).toEqual([200, "1.2.160-beta.1"]);

    // Fresh Isolate 5 honors the D1 rest window and serves stale with zero GitHub calls.
    clock += 10_000;
    const resting = await h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream, upstreamCache: newIsolate() });
    expect([resting.status, resting.headers.get("x-daex-update-version"), asks]).toEqual([200, "1.2.160-beta.1", 2]);

    // Overlapping refresh race: two isolates read the same stale row; the first hits 429 and releases its lease,
    // and the second must see rest_until_ms in the guarded lease update and never hit GitHub during Retry-After.
    clock += 130_000;
    let releaseSecondLease!: () => void;
    const secondLeaseGate = new Promise<void>((resolve) => { releaseSecondLease = resolve; });
    let secondReachedLease!: () => void;
    const waitSecondAtLease = new Promise<void>((resolve) => { secondReachedLease = resolve; });
    const delayedLeaseDb = new Proxy(h.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes("set refresh_lease_until_ms = ?")) return stmt;
            return new Proxy(stmt, {
              get(sTarget, sProp, sReceiver) {
                if (sProp === "bind") {
                  return (...args: unknown[]) => {
                    const bound = sTarget.bind(...args);
                    return new Proxy(bound, {
                      get(bTarget, bProp, bReceiver) {
                        if (bProp === "run") {
                          return async () => {
                            secondReachedLease();
                            await secondLeaseGate;
                            return bTarget.run();
                          };
                        }
                        return Reflect.get(bTarget, bProp, bReceiver);
                      },
                    });
                  };
                }
                return Reflect.get(sTarget, sProp, sReceiver);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const cachedUrl = String(h.rows("select url from upstream_feed_cache limit 1")[0]?.url ?? "");
    expect(cachedUrl).toContain("latest-mac.yml");
    const secondIso = createUpstreamFeedCache({ now: () => clock, random: () => 0.5, openCache: async () => null, db: delayedLeaseDb });
    const secondRead = secondIso.read(cachedUrl, fetchUpstream);
    await waitSecondAtLease;
    // Isolate A runs to completion, gets 429, saves rest_until_ms, and releases its lease before Isolate B runs the lease UPDATE.
    const firstIso = newIsolate();
    const first429 = await firstIso.read(cachedUrl, fetchUpstream, undefined, h.DB);
    expect([first429?.kind, asks]).toEqual(["answer", 3]);
    releaseSecondLease();
    const secondRes = await secondRead;
    expect([secondRes?.kind, asks]).toEqual(["answer", 3]);

    // Instant kill switch revokes the D1-cached version immediately.
    expect((await h.admin("POST", "/updates/admin/revoke", { version: "1.2.160-beta.1", reason: "bad build" })).status).toBe(200);
    expect((await h.anon("GET", "/updates/feed/beta/latest-mac.yml", { fetchUpstream, upstreamCache: newIsolate() })).status).toBe(410);

    // Cold-start 429 (no good copy): D1 enforces rest and 1-hour Sentry dedupe across fresh isolates without Cache API.
    let coldAsks = 0;
    const reported: string[] = [];
    const coldFeed = async () => (await h.anon("GET", "/updates/feed/stable/latest-mac.yml", {
      fetchUpstream: async () => { coldAsks += 1; return { status: 429, body: "", retryAfterS: 120 }; },
      upstreamCache: newIsolate(),
      onFailure: (event) => { reported.push(event); },
    })).status;
    expect([await coldFeed(), await coldFeed()]).toEqual([503, 503]);
    expect(coldAsks).toBe(1);
    expect(reported).toEqual(["updates.upstream_feed_status"]);
    clock += 120_001;
    expect(await coldFeed()).toBe(503);
    expect(coldAsks).toBe(2);
    expect(reported).toEqual(["updates.upstream_feed_status"]);
    clock += 60 * 60_000;
    expect(await coldFeed()).toBe(503);
    expect(coldAsks).toBe(3);
    expect(reported).toHaveLength(2);
  });

  it("keeps only settled public releases: overlapping reads never share one, and a late failure never wipes a newer answer", async () => {
    let clock = NOW;
    const reads: Array<{ resolve: (value: { stable: string | null; beta: string | null }) => void }> = [];
    const reader = createPublicLatestReader({
      read: () => new Promise((resolve) => { reads.push({ resolve }); }),
      nowMs: () => clock,
    });
    const first = reader.refresh();
    const second = reader.refresh();
    // Each overlapping request does its own read: no Promise crosses requests.
    expect(reads).toHaveLength(2);
    reads[1]!.resolve({ stable: "1.2.149", beta: "1.2.150-beta.1" });
    expect(await second).toEqual({ stable: "1.2.149", beta: "1.2.150-beta.1" });
    // The first read settles late with an older Stable and no Beta: the newer answer stays.
    reads[0]!.resolve({ stable: "1.2.148", beta: null });
    expect(await first).toEqual({ stable: "1.2.149", beta: "1.2.150-beta.1" });
    // Within the interval the settled answer serves with no read at all.
    clock += 60_000;
    expect(await reader.refresh()).toEqual({ stable: "1.2.149", beta: "1.2.150-beta.1" });
    expect(reads).toHaveLength(2);
    // A later read that failed Stable settles first: an earlier read's newer Stable still lands.
    clock += 10 * 60_000;
    const earlier = reader.refresh();
    const laterRead = reader.refresh();
    reads[3]!.resolve({ stable: null, beta: "1.2.151-beta.1" });
    await laterRead;
    reads[2]!.resolve({ stable: "1.2.151", beta: "1.2.150-beta.2" });
    expect(await earlier).toEqual({ stable: "1.2.151", beta: "1.2.151-beta.1" });
  });

  it("enforces instant platform-scoped revocation, ring-scoped halts, and blocks promoting revoked versions", async () => {
    const h = makeHarness();
    await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder" });
    await h.admin("POST", "/updates/admin/pin-release", {
      track: "beta",
      ringName: "founder",
      targetVersion: "1.2.151-beta.1",
      platforms: [
        { platform: "*", manifestJson: { version: "1.2.151-beta.1", track: "beta" } },
        { platform: "darwin", manifestYml: "version: 1.2.151-beta.1\n" },
        { platform: "win32", manifestYml: "version: 1.2.151-beta.1\n" },
      ],
    });
    await h.admin("POST", "/updates/admin/pin-release", {
      track: "beta",
      ringName: "default",
      targetVersion: "1.2.150-beta.2",
      platforms: [{ platform: "darwin", manifestYml: "version: 1.2.150-beta.2\n" }],
    });

    // Platform-specific revocation blocks only win32, not darwin.
    await h.admin("POST", "/updates/admin/revoke", { version: "1.2.151-beta.1", platform: "win32", reason: "nsis installer bug" });
    expect((await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest.yml")).status).toBe(410);
    expect((await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest-mac.yml")).status).toBe(200);

    // /releases/latest without ?platform= resolves the '*' pin and conservatively flags it blocked
    // when win32 is revoked (explicit stop signal), while ?platform=darwin still offers macOS.
    const founderToken = await mintToken({ sub: FOUNDER, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
    const latestAny = await handleLatestReleasesRequest(
      new Request("https://account.ade-app.dev/releases/latest", { headers: { authorization: `Bearer ${founderToken}` } }),
      h.env,
      { readGithubFallback: async () => ({ stable: null, beta: null }) },
    );
    expect(await latestAny.json()).toEqual({ stable: null, beta: null, blocked: { stable: false, beta: true } });
    const latestMac = await handleLatestReleasesRequest(
      new Request("https://account.ade-app.dev/releases/latest?platform=darwin", { headers: { authorization: `Bearer ${founderToken}` } }),
      h.env,
      { readGithubFallback: async () => ({ stable: null, beta: null }) },
    );
    expect(await latestMac.json()).toEqual({ stable: null, beta: "1.2.151-beta.1" });

    // Platform-only pin without '*' clamps conservatively against GitHub so neither
    // the pinned platform nor unpinned platforms are offered a build they cannot install.
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "stable",
      ringName: "founder",
      targetVersion: "1.2.150",
      platform: "win32",
      manifestYml: "version: 1.2.150\npath: https://github.com/arul28/DAEX/releases/download/v1.2.150/DAEX-Setup-1.2.150.exe\n",
    })).status).toBe(200);
    const clampedDown = await handleLatestReleasesRequest(
      new Request("https://account.ade-app.dev/releases/latest", { headers: { authorization: `Bearer ${founderToken}` } }),
      h.env,
      { readGithubFallback: async () => ({ stable: "1.2.152", beta: null }) },
    );
    expect((await clampedDown.json() as { stable: string | null }).stable).toBe("1.2.150");
    const clampedToGithub = await handleLatestReleasesRequest(
      new Request("https://account.ade-app.dev/releases/latest", { headers: { authorization: `Bearer ${founderToken}` } }),
      h.env,
      { readGithubFallback: async () => ({ stable: "1.2.148", beta: null }) },
    );
    expect((await clampedToGithub.json() as { stable: string | null }).stable).toBe("1.2.148");
    const unknownFallback = await handleLatestReleasesRequest(
      new Request("https://account.ade-app.dev/releases/latest", { headers: { authorization: `Bearer ${founderToken}` } }),
      h.env,
      { readGithubFallback: async () => ({ stable: null, beta: null }) },
    );
    expect((await unknownFallback.json() as { stable: string | null }).stable).toBeNull();

    // Promoting a ring containing a revoked platform build is refused (409).
    const refusedPromote = await h.admin("POST", "/updates/admin/promote-ring", {
      track: "beta",
      fromRing: "founder",
      toRing: "friends",
    });
    expect(refusedPromote.status).toBe(409);

    // Ring-scoped halt stops default without stopping founder.
    await h.admin("POST", "/updates/admin/halt", { track: "beta", ringName: "default", reason: "pausing general beta" });
    expect((await h.authed(REGULAR, "GET", "/updates/feed/beta/latest-mac.yml")).status).toBe(503);
    expect((await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest-mac.yml")).status).toBe(200);

    // Wildcard track halt stops founder too; resume re-opens immediately.
    await h.admin("POST", "/updates/admin/halt", { track: "beta", ringName: "*", reason: "global beta stop" });
    expect((await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest-mac.yml")).status).toBe(503);
    await h.admin("POST", "/updates/admin/resume", { track: "beta", ringName: "*" });
    expect((await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest-mac.yml")).status).toBe(200);

    // Admin routes reject missing/wrong owner tokens and normal Clerk account tokens.
    const accountToken = await mintToken({ sub: FOUNDER, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
    expect((await h.admin("GET", "/updates/admin/status", undefined, accountToken)).status).toBe(401);
    expect((await h.admin("GET", "/updates/admin/status", undefined, "")).status).toBe(401);
  });

  it("supports multi-app isolation via appId without cross-app bleed", async () => {
    const h = makeHarness();
    await h.admin("POST", "/updates/admin/assign-account", { appId: "other-app", userId: FOUNDER, ringName: "canary" });
    await h.admin("POST", "/updates/admin/pin-release", {
      appId: "other-app",
      track: "stable",
      ringName: "canary",
      targetVersion: "2.0.0",
      platform: "darwin",
      manifestYml: "version: 2.0.0\n",
    });
    await h.admin("POST", "/updates/admin/pin-release", {
      appId: "daex",
      track: "stable",
      ringName: "default",
      targetVersion: "1.2.148",
      platform: "darwin",
      manifestYml: "version: 1.2.148\n",
    });

    const otherApp = await h.authed(FOUNDER, "GET", "/updates/feed/stable/latest-mac.yml?appId=other-app");
    const daexApp = await h.authed(FOUNDER, "GET", "/updates/feed/stable/latest-mac.yml");
    expect(await otherApp.text()).toContain("version: 2.0.0");
    expect(await daexApp.text()).toContain("version: 1.2.148");
  });

  it("sync-auto-ring moves only auto-marked rings forward, pins and offer together, keeping the marks", async () => {
    const h = makeHarness();
    const base = (version: string) => `https://github.com/arul28/DAEX/releases/download/v${version}/`;
    const offer = (version: string, seq: number) => ({
      releaseUrl: `${base(version)}layer-release.json`,
      signatureUrl: `${base(version)}layer-release.json.sig`,
      version,
      tag: `v${version}`,
      seq,
      shellCompat: { minShellVersion: version, shellNativeHash: "c".repeat(64), abiHash: "d".repeat(64) },
      kind: "desktop_and_brain",
    });
    const platforms = (version: string) => [
      { platform: "*", manifestJson: { version } },
      { platform: "darwin", manifestYml: `version: ${version}\npath: ${base(version)}DAEX.zip\n` },
      { platform: "win32", manifestYml: `version: ${version}\npath: ${base(version)}DAEX-Setup.exe\n` },
      { platform: "linux-x64", manifestYml: `version: ${version}\npath: ${base(version)}DAEX.AppImage\n` },
    ];
    const pin = (ringName: string, version: string) => h.admin("POST", "/updates/admin/pin-release", {
      track: "beta", ringName, targetVersion: version, platforms: platforms(version),
    });
    const sync = async (ringName: string, version: string, seq: number) => h.admin("POST", "/updates/admin/sync-auto-ring", {
      track: "beta", ringName, targetVersion: version, platforms: platforms(version), layerOffer: offer(version, seq),
    });
    const rows = (ringName: string) => Object.fromEntries(h.rows(
      "select platform, target_version, auto_layer_offer, json_extract(layer_offer_json, '$.version') as offer from update_rings where ring_name = ? order by platform",
      ringName,
    ).map((row) => [row.platform, row]));

    for (const ring of ["default", "friends", "founder"]) expect((await pin(ring, "1.2.144-beta.5")).status).toBe(200);
    // founder: darwin marked auto; win32 deliberately not (its layers are paused).
    expect((await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "founder", platform: "darwin", layerOffer: offer("1.2.144-beta.5", 1002144005), auto: true,
    })).status).toBe(200);
    const before = { default: rows("default"), friends: rows("friends") };

    // Stable's default has no pin, beta's default and friends have no auto mark: nothing moves.
    expect(await (await h.admin("POST", "/updates/admin/sync-auto-ring", {
      track: "stable", ringName: "default", targetVersion: "1.2.145", platforms: platforms("1.2.145"), layerOffer: offer("1.2.145", 1002145000),
    })).json()).toMatchObject({ pinned: [], changed: [] });
    expect(await (await sync("default", "1.2.145-beta.1", 1002145001)).json()).toMatchObject({ pinned: [], changed: [] });
    const friends = (await (await sync("friends", "1.2.145-beta.1", 1002145001)).json()) as { pinned: unknown[]; changed: unknown[] };
    expect(friends).toMatchObject({ pinned: [], changed: [] });

    const moved = (await (await sync("founder", "1.2.145-beta.1", 1002145001)).json()) as {
      pinned: Array<{ platform: string; fromVersion: string }>;
      changed: Array<{ platform: string }>;
    };
    expect(moved.pinned.map((p) => p.platform).sort()).toEqual(["*", "darwin", "linux-x64"]);
    expect(moved.changed.map((c) => c.platform)).toEqual(["darwin"]);
    expect(rows("founder")).toMatchObject({
      "*": { target_version: "1.2.145-beta.1", auto_layer_offer: 0 },
      darwin: { target_version: "1.2.145-beta.1", auto_layer_offer: 1, offer: "1.2.145-beta.1" },
      "linux-x64": { target_version: "1.2.145-beta.1" },
      win32: { target_version: "1.2.144-beta.5", auto_layer_offer: 0, offer: null },
    });
    // A founder Mac whose shell no longer matches the layer gets this beta's full update.
    await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder" });
    expect(await (await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest-mac.yml")).text()).toContain("version: 1.2.145-beta.1");

    // A late job of an older beta never moves anything back.
    const late = (await (await sync("founder", "1.2.144-beta.9", 1002144009)).json()) as { pinned: unknown[]; changed: unknown[] };
    expect(late).toMatchObject({ pinned: [], changed: [] });
    expect(rows("founder").darwin).toMatchObject({ target_version: "1.2.145-beta.1", offer: "1.2.145-beta.1", auto_layer_offer: 1 });
    // A job that loses every race for a pin (another job keeps moving it
    // between the read and the write) never commits its offer beside it.
    let raced = 0;
    const racingDb = {
      prepare: (sql: string) => h.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        raced += 1;
        h.exec("update update_rings set target_version = ? where ring_name = 'founder' and platform = 'darwin'", `1.2.145-beta.${raced + 1}`);
        return h.DB.batch(statements);
      },
    } as unknown as D1Database;
    const lost = await syncAutoRingRelease(racingDb, {
      track: "beta", ringName: "founder", targetVersion: "1.2.146-beta.1", platforms: platforms("1.2.146-beta.1"),
      offer: offer("1.2.146-beta.1", 1002146001), now: NOW,
    });
    expect(raced).toBe(3);
    expect(lost.changed).toEqual([]);
    expect(lost.pinned.map((p) => p.platform).sort()).toEqual(["*", "linux-x64"]);
    expect(rows("founder").darwin).toMatchObject({ target_version: "1.2.145-beta.4", offer: "1.2.145-beta.1", auto_layer_offer: 1 });

    // The rings it must never touch are exactly as they were.
    expect({ default: rows("default"), friends: rows("friends") }).toEqual(before);
  });

  it("promote-ring carries founder's layer offer onto friends only when friends opts in", async () => {
    const h = makeHarness();
    const base = (version: string) => `https://github.com/arul28/DAEX/releases/download/v${version}/`;
    const offer = (version: string, seq: number) => ({
      releaseUrl: `${base(version)}layer-release.json`,
      signatureUrl: `${base(version)}layer-release.json.sig`,
      version,
      tag: `v${version}`,
      seq,
      shellCompat: { minShellVersion: "1.2.170-beta.1" },
      kind: "renderer_only",
    });
    const pinWithOffer = (ringName: string, version: string, seq: number) => h.admin("POST", "/updates/admin/pin-release", {
      track: "beta",
      ringName,
      targetVersion: version,
      platforms: ["darwin", "win32", "linux-x64"].map((platform) => ({ platform, manifestYml: `version: ${version}\npath: ${base(version)}DAEX.bin\n` })),
      layerOffer: offer(version, seq),
    });
    // linux-x64 never has layers in practice; it rides here to prove the carry is per pin, not per platform list.
    const promote = (fromRing: string, toRing: string, extra: Record<string, unknown> = {}) =>
      h.admin("POST", "/updates/admin/promote-ring", { track: "beta", fromRing, toRing, ...extra });
    const rows = (ringName: string) => Object.fromEntries(h.rows(
      "select platform, target_version, auto_layer_offer, json_extract(layer_offer_json, '$.version') as offer from update_rings where track = 'beta' and ring_name = ? order by platform",
      ringName,
    ).map((row) => [row.platform, row]));

    expect((await pinWithOffer("founder", "1.2.171-beta.1", 1002171001)).status).toBe(200);

    // Not opted in: friends gets the full update only, as before.
    expect((await promote("founder", "friends")).status).toBe(200);
    expect(rows("friends").darwin).toMatchObject({ target_version: "1.2.171-beta.1", offer: null, auto_layer_offer: 0 });

    // --include-layers --auto: friends takes the offer on its pins and keeps the mark for later promotions.
    const setup = await promote("founder", "friends", { includeLayerOffers: true, autoLayerOffer: true, platforms: ["darwin", "win32"] });
    expect(setup.status).toBe(200);
    expect(((await setup.json()) as { promoted: Array<{ platform: string; hasLayerOffer: boolean; autoLayerOffer: boolean }> }).promoted)
      .toEqual([
        expect.objectContaining({ platform: "darwin", hasLayerOffer: true, autoLayerOffer: true }),
        expect.objectContaining({ platform: "win32", hasLayerOffer: true, autoLayerOffer: true }),
      ]);

    // The next release: a plain promotion carries the newer offer onto the marked pins only.
    expect((await pinWithOffer("founder", "1.2.172-beta.1", 1002172001)).status).toBe(200);
    expect((await promote("founder", "friends")).status).toBe(200);
    expect(rows("friends")).toMatchObject({
      darwin: { target_version: "1.2.172-beta.1", offer: "1.2.172-beta.1", auto_layer_offer: 1 },
      win32: { target_version: "1.2.172-beta.1", offer: "1.2.172-beta.1", auto_layer_offer: 1 },
      "linux-x64": { target_version: "1.2.172-beta.1", offer: null, auto_layer_offer: 0 },
    });
    // A friend's Mac is offered the fast layer.
    await h.admin("POST", "/updates/admin/assign-account", { userId: FRIEND, ringName: "friends" });
    const managed = (await (await h.authed(FRIEND, "GET", "/updates/manifest?track=beta&platform=darwin")).json()) as { layerOffer: { version: string } | null };
    expect(managed.layerOffer?.version).toBe("1.2.172-beta.1");

    // Beta's default not opted in: the full update only, no offer or mark.
    expect((await promote("friends", "default")).status).toBe(200);
    const defaultRows = () => h.rows("select target_version, json_extract(layer_offer_json, '$.version') as offer, auto_layer_offer from update_rings where track = 'beta' and ring_name = 'default' order by platform")
      .map((row) => [row.target_version, row.offer, row.auto_layer_offer]);
    expect(defaultRows()).toEqual([["1.2.172-beta.1", null, 0], ["1.2.172-beta.1", null, 0], ["1.2.172-beta.1", null, 0]]);
    // Opted in (--include-layers --auto): beta's default takes the offer like any ring.
    expect((await promote("friends", "default", { includeLayerOffers: true, autoLayerOffer: true, platforms: ["darwin"] })).status).toBe(200);
    expect(defaultRows()).toEqual([["1.2.172-beta.1", "1.2.172-beta.1", 1], ["1.2.172-beta.1", null, 0], ["1.2.172-beta.1", null, 0]]);

    // An automatic promotion never moves a pin back that the release pipeline
    // moved between its read and its write: the pin keeps the newer build.
    expect((await pinWithOffer("founder", "1.2.173-beta.1", 1002173001)).status).toBe(200);
    const racingDb = {
      prepare: (sql: string) => h.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        h.exec("update update_rings set target_version = '1.2.174-beta.1' where track = 'beta' and ring_name = 'default' and platform = 'darwin'");
        return h.DB.batch(statements);
      },
    } as unknown as D1Database;
    const raced = await promoteRing(racingDb, {
      track: "beta", fromRing: "founder", toRing: "default", expectedVersion: "1.2.173-beta.1", refuseIfHalted: true, now: NOW,
    });
    expect(raced.ok).toBe(true);
    expect(defaultRows()).toEqual([["1.2.174-beta.1", "1.2.172-beta.1", 1], ["1.2.173-beta.1", null, 0], ["1.2.173-beta.1", null, 0]]);
  });

  it("offers a signed layer only to an explicitly pinned ring, and halts, revocations and an unoffered default never get one", async () => {
    const h = makeHarness();
    const offer = (version: string, seq: number) => ({
      releaseUrl: `https://github.com/arul28/DAEX/releases/download/v${version}/layer-release.json`,
      signatureUrl: `https://github.com/arul28/DAEX/releases/download/v${version}/layer-release.json.sig`,
      version,
      tag: `v${version}`,
      seq,
      shellCompat: { minShellVersion: "1.2.144-beta.5", shellNativeHash: "a".repeat(64), abiHash: "b".repeat(64) },
      kind: "renderer_only",
    });
    const managed = async (userId: string) => (await (await h.authed(userId, "GET", "/updates/manifest?track=beta&platform=darwin")).json()) as {
      layerOffer: { version: string; seq: number; updatedAt: number } | null;
      resolvedRing: string;
    };
    const policy = async (userId: string) => (await (await h.authed(userId, "GET", "/updates/policy?platform=darwin")).json()) as {
      effectiveTargets: Record<"stable" | "beta", { layerOffer: { version: string } | null }>;
    };
    await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder" });
    await h.admin("POST", "/updates/admin/assign-account", { userId: FRIEND, ringName: "friends" });
    const shellPin = (ringName: string) => h.admin("POST", "/updates/admin/pin-release", {
      track: "beta",
      ringName,
      targetVersion: "1.2.144-beta.5",
      platform: "darwin",
      manifestYml: "version: 1.2.144-beta.5\npath: https://github.com/arul28/DAEX/releases/download/v1.2.144-beta.5/DAEX.zip\n",
    });
    expect((await shellPin("founder")).status).toBe(200);
    expect((await shellPin("default")).status).toBe(200);

    // A ring with no pin is refused an offer; stable default takes one but serves nobody at its default 0%.
    expect((await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "stable", ringName: "default", platform: "darwin", layerOffer: offer("1.2.145-beta.1", 1002145001),
    })).status).toBe(400);
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "stable", ringName: "default", targetVersion: "1.2.144-beta.5", platform: "darwin",
      manifestYml: "version: 1.2.144-beta.5\n", layerOffer: offer("1.2.145-beta.1", 1002145001),
    })).status).toBe(200);
    expect(((await (await h.authed(REGULAR, "GET", "/updates/manifest?track=stable&platform=darwin")).json()) as { layerOffer: unknown }).layerOffer).toBeNull();
    expect((await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "friends", platform: "darwin", layerOffer: offer("1.2.145-beta.1", 1002145001),
    })).status).toBe(400);
    expect((await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "founder", platform: "darwin", layerOffer: { ...offer("1.2.145-beta.1", 1002145001), releaseUrl: "http://x" },
    })).status).toBe(400);

    const set = await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "founder", platform: "darwin", layerOffer: offer("1.2.145-beta.1", 1002145001), auto: true,
    });
    expect(set.status).toBe(200);

    const founder = await managed(FOUNDER);
    expect(founder.resolvedRing).toBe("founder");
    expect(founder.layerOffer).toMatchObject({ version: "1.2.145-beta.1", seq: 1002145001, updatedAt: NOW });
    expect((await policy(FOUNDER)).effectiveTargets.beta.layerOffer?.version).toBe("1.2.145-beta.1");
    // The friends account falls back to the default pin: no offer. Neither do default or signed-out callers.
    expect((await managed(FRIEND)).layerOffer).toBeNull();
    expect((await policy(FRIEND)).effectiveTargets.beta.layerOffer).toBeNull();
    expect((await managed(REGULAR)).layerOffer).toBeNull();
    expect(((await (await h.anon("GET", "/updates/manifest?track=beta&platform=darwin")).json()) as { layerOffer: unknown }).layerOffer).toBeNull();
    // The electron-updater feed stays byte-for-byte what it was.
    expect(await (await h.authed(FOUNDER, "GET", "/updates/feed/beta/latest-mac.yml")).text()).not.toContain("layer");

    // The offered release stays protected from prune.
    const pinned = (await (await h.admin("GET", "/updates/admin/pinned-tags")).json()) as { tags: string[] };
    expect(pinned.tags).toEqual(expect.arrayContaining(["v1.2.144-beta.5", "v1.2.145-beta.1"]));

    // A halt or a revocation of the layer version suppresses the offer at once.
    await h.admin("POST", "/updates/admin/halt", { track: "beta", ringName: "founder", reason: "layer crash" });
    expect((await managed(FOUNDER)).layerOffer).toBeNull();
    // The fast-layer client, which sends what it runs, reads a halt as 503.
    const layerClient = (query: string) => h.authed(FOUNDER, "GET", `/updates/manifest?track=beta&platform=darwin&${query}`);
    const halted = await layerClient("currentVersion=1.2.145-beta.1&layerId=1002145001-abc");
    expect(halted.status).toBe(503);
    expect(halted.headers.get("x-daex-update-halted")).toBe("1");
    expect((await policy(FOUNDER)).effectiveTargets.beta.layerOffer).toBeNull();
    await h.admin("POST", "/updates/admin/resume", { track: "beta", ringName: "founder" });
    await h.admin("POST", "/updates/admin/revoke", { version: "1.2.145-beta.1", reason: "bad layer" });
    expect((await managed(FOUNDER)).layerOffer).toBeNull();
    // A client running the revoked version gets 410 naming its layer, so it reverts.
    const revoked = await layerClient("currentVersion=1.2.145-beta.1&layerId=1002145001-abc");
    expect(revoked.status).toBe(410);
    expect(revoked.headers.get("x-daex-update-revoked")).toBe("1");
    expect(await revoked.json()).toMatchObject({ version: "1.2.145-beta.1", layerId: "1002145001-abc", reason: "bad layer" });
    expect((await layerClient("currentVersion=1.2.144-beta.5")).status).toBe(200);
    expect((await policy(FOUNDER)).effectiveTargets.beta.layerOffer).toBeNull();
    await h.admin("POST", "/updates/admin/unrevoke", { version: "1.2.145-beta.1" });

    // The release pipeline updates only pins marked auto; clear removes the offer.
    const auto = await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "founder", layerOffer: offer("1.2.145-beta.2", 1002145002), onlyIfAuto: true,
    });
    expect(((await auto.json()) as { changed: unknown[] }).changed).toHaveLength(1);
    expect((await managed(FOUNDER)).layerOffer?.version).toBe("1.2.145-beta.2");
    // A late automatic job of an older release never replaces a newer offer.
    const stale = await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "founder", layerOffer: offer("1.2.145-beta.1", 1002145001), onlyIfAuto: true,
    });
    expect(((await stale.json()) as { changed: unknown[] }).changed).toHaveLength(0);
    expect((await managed(FOUNDER)).layerOffer?.version).toBe("1.2.145-beta.2");
    await h.admin("POST", "/updates/admin/clear-layer-offer", { track: "beta", ringName: "founder", auto: false });
    expect((await managed(FOUNDER)).layerOffer).toBeNull();
    const notAuto = await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "founder", layerOffer: offer("1.2.145-beta.3", 1002145003), onlyIfAuto: true,
    });
    expect(((await notAuto.json()) as { changed: unknown[] }).changed).toHaveLength(0);

    // A re-pin clears the offer but keeps, and reports, the pin's auto mark.
    await h.admin("POST", "/updates/admin/set-layer-offer", { track: "beta", ringName: "founder", platform: "darwin", auto: true, layerOffer: offer("1.2.145-beta.3", 1002145003) });
    const repinned = (await (await shellPin("founder")).json()) as { pinned: Array<{ hasLayerOffer: boolean; autoLayerOffer: boolean }> };
    expect(repinned.pinned[0]).toMatchObject({ hasLayerOffer: false, autoLayerOffer: true });
    expect((await managed(FOUNDER)).layerOffer).toBeNull();

    // A promotion never carries a layer offer to the next ring.
    await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "founder", platform: "darwin", layerOffer: offer("1.2.145-beta.3", 1002145003),
    });
    expect((await h.admin("POST", "/updates/admin/promote-ring", { track: "beta", fromRing: "founder", toRing: "default" })).status).toBe(200);
    expect((await managed(REGULAR)).layerOffer).toBeNull();
    expect((await managed(FOUNDER)).layerOffer?.version).toBe("1.2.145-beta.3");

    // Ring-only win32 layer offers: founder gets win32 layerOffer; default,
    // signed-out, halts, and win32 revocations always get null; onlyIfAuto
    // updates both darwin and win32 auto-marked pins in one call.
    const winManifest = async (userId: string) =>
      (await (await h.authed(userId, "GET", "/updates/manifest?track=beta&platform=win32")).json()) as {
        resolvedRing: string;
        layerOffer: { version: string; seq: number } | null;
      };
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "beta",
      ringName: "founder",
      targetVersion: "1.2.144-beta.5",
      platform: "win32",
      manifestYml: "version: 1.2.144-beta.5\npath: https://github.com/arul28/DAEX/releases/download/v1.2.144-beta.5/DAEX-Setup.exe\n",
    })).status).toBe(200);
    expect((await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta",
      ringName: "founder",
      platform: "win32",
      layerOffer: offer("1.2.145-beta.3", 1002145003),
      auto: true,
    })).status).toBe(200);
    expect((await winManifest(FOUNDER)).layerOffer?.version).toBe("1.2.145-beta.3");
    expect((await winManifest(REGULAR)).layerOffer).toBeNull();
    expect(((await (await h.anon("GET", "/updates/manifest?track=beta&platform=win32")).json()) as { layerOffer: unknown }).layerOffer).toBeNull();
    // Auto-roll advances both darwin and win32 pins together when marked auto.
    const autoBoth = (await (await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta",
      ringName: "founder",
      layerOffer: offer("1.2.145-beta.4", 1002145004),
      onlyIfAuto: true,
    })).json()) as { changed: Array<{ platform: string }> };
    expect(autoBoth.changed.map((c) => c.platform).sort()).toEqual(["darwin", "win32"]);
    expect((await winManifest(FOUNDER)).layerOffer?.version).toBe("1.2.145-beta.4");
    expect((await managed(FOUNDER)).layerOffer?.version).toBe("1.2.145-beta.4");
    // A win32 revocation blocks win32 offer + returns 410 for win32 running it, leaving darwin intact.
    await h.admin("POST", "/updates/admin/revoke", { version: "1.2.145-beta.4", platform: "win32", reason: "win32 regression" });
    expect((await winManifest(FOUNDER)).layerOffer).toBeNull();
    expect((await managed(FOUNDER)).layerOffer?.version).toBe("1.2.145-beta.4");
    const winRevoked = await h.authed(FOUNDER, "GET", "/updates/manifest?track=beta&platform=win32&currentVersion=1.2.145-beta.4&layerId=1002145004-win");
    expect(winRevoked.status).toBe(410);
  });
});

describe("Account-wide track switch and DAEX Cloud safe return to Stable", () => {
  it("resolves canonical account_update_tracks over legacy heartbeat fallback and flips via PUT /updates/track", async () => {
    const h = makeHarness();
    // Legacy desktop on beta with no account_update_tracks row yet -> accountOnBeta stays true.
    h.exec("insert into machines (user_id, machine_key, update_track, last_seen_at) values (?, ?, ?, ?)", FOUNDER, "mk-1", "beta", NOW);
    expect(await accountOnBeta({ DB: h.DB }, FOUNDER, NOW)).toBe(true);

    const policyBefore = await (await h.authed(FOUNDER, "GET", "/updates/policy")).json() as {
      track: string;
      trackSource: string;
    };
    expect(policyBefore.track).toBe("beta");
    expect(policyBefore.trackSource).toBe("heartbeat_fallback");

    // Account explicitly switches to stable via PUT /updates/track -> canonical track overrides stale machine heartbeat.
    const switched = await h.authed(FOUNDER, "PUT", "/updates/track", { body: { track: "stable" } });
    expect(switched.status).toBe(200);
    expect(switched.headers.get("cache-control")).toBe("private, no-store");
    expect(await accountOnBeta({ DB: h.DB }, FOUNDER, NOW)).toBe(false);

    const policyAfter = await (await h.authed(FOUNDER, "GET", "/updates/policy")).json() as {
      track: string;
      trackSource: string;
    };
    expect(policyAfter.track).toBe("stable");
    expect(policyAfter.trackSource).toBe("account");
  });

  it("answers no install timing until the account picks one, and picking one picks no track", async () => {
    const h = makeHarness();
    const policy = async () => await (await h.authed(FOUNDER, "GET", "/updates/policy")).json();
    expect(await policy()).toMatchObject({ installTiming: null, trackSource: "default" });
    expect((await h.authed(FOUNDER, "PUT", "/updates/install-timing", { body: { installTiming: "never" } })).status).toBe(400);
    const saved = await h.authed(FOUNDER, "PUT", "/updates/install-timing", { body: { installTiming: "manual" } });
    expect(await saved.json()).toMatchObject({ ok: true, installTiming: "manual" });
    expect(await policy()).toMatchObject({ installTiming: "manual", trackSource: "default" });
    expect(await (await h.authed(REGULAR, "GET", "/updates/policy")).json()).toMatchObject({ installTiming: null });
  });

  it("holds Beta Cloud computer when Stable is behind on version or dbCompat, and returns to Stable once Stable catches up", async () => {
    const h = makeHarness();
    const cloudEnv = { DB: h.DB } as unknown as CloudEnv;
    const computer = seedCloudComputer(h, {
      instance_id: "inst-safe-return",
      user_id: FOUNDER,
      channel: "beta",
      template_version: "ade@60",
      ade_version: "1.2.143-beta.5",
    });
    await setAccountUpdateTrack(h.DB, FOUNDER, "stable", NOW);

    // Stable is behind (1.2.142 < 1.2.143-beta.5): MUST stay on beta.
    h.exec("insert into cloud_settings (key, value, updated_at) values ('template_version_stable', 'ade@55', ?)", NOW);
    h.exec("insert into cloud_settings (key, value, updated_at) values ('template_ade_version_stable', '1.2.142', ?)", NOW);
    h.exec("insert into cloud_settings (key, value, updated_at) values ('template_db_compat_stable', '1', ?)", NOW);
    await followAccountTrack(cloudEnv, computer, NOW);
    expect(computer.channel).toBe("beta");

    // Stable semver catches up to 1.2.143, BUT disk has db_compat_level = 2 while Stable is at 1: MUST still hold on beta.
    h.exec("update cloud_settings set value = '1.2.143' where key = 'template_ade_version_stable'");
    h.exec("update cloud_settings set value = 'ade@62' where key = 'template_version_stable'");
    h.exec(
      "insert into cloud_computer_update_meta (instance_id, db_compat_level, updated_at) values (?, 2, ?)",
      computer.instance_id,
      NOW,
    );
    const evalBehindCompat = await evaluateSafeReturnToStable(cloudEnv, computer, await readUpdateTargets(cloudEnv));
    expect(evalBehindCompat).toMatchObject({ safe: false, reason: "db_compat_behind" });
    await followAccountTrack(cloudEnv, computer, NOW);
    expect(computer.channel).toBe("beta");

    // Once Stable's dbCompat reaches 2 as well: safely returns Cloud computer to stable!
    h.exec("update cloud_settings set value = '2' where key = 'template_db_compat_stable'");
    await followAccountTrack(cloudEnv, computer, NOW);
    expect(computer.channel).toBe("stable");
    expect(h.rows("select channel from cloud_computers where instance_id = ?", computer.instance_id)).toEqual([{ channel: "stable" }]);
  });

  it("supports safe return to Stable for DAEX Cloud Macs once the Stable release catches up, with no floor raised", async () => {
    const h = makeHarness();
    const cloudEnv = { DB: h.DB } as unknown as CloudEnv;
    const mac = seedCloudComputer(h, {
      instance_id: "mac-safe-return",
      user_id: FOUNDER,
      provider: "nomac",
      os: "macos",
      channel: "beta",
      template_version: "mac",
      ade_version: "1.2.144-beta.2",
    });
    await setAccountUpdateTrack(h.DB, FOUNDER, "stable", NOW);

    h.exec("insert into cloud_settings (key, value, updated_at) values ('mac_min_version_stable', '1.2.143', ?), ('mac_release_version_stable', '1.2.143', ?)", NOW, NOW);
    await followAccountTrack(cloudEnv, mac, NOW);
    expect(mac.channel).toBe("beta");

    // Linux template_db_compat_stable = 2 must NOT authorize a Cloud Mac whose disk is at dbCompat = 2;
    // only mac_db_compat_stable = 2 authorizes the Mac return.
    h.exec("insert into cloud_computer_update_meta (instance_id, db_compat_level, updated_at) values (?, 2, ?)", mac.instance_id, NOW);
    h.exec("insert into cloud_settings (key, value, updated_at) values ('template_db_compat_stable', '2', ?)", NOW);
    h.exec("update cloud_settings set value = '1.2.144' where key = 'mac_release_version_stable'");
    await followAccountTrack(cloudEnv, mac, NOW);
    expect(mac.channel).toBe("beta");

    h.exec("insert into cloud_settings (key, value, updated_at) values ('mac_db_compat_stable', '2', ?)", NOW);
    await followAccountTrack(cloudEnv, mac, NOW);
    expect(mac.channel).toBe("stable");
  });
});

describe("Cloud /booted database health check and DB-compat rollback guard", () => {
  it("rolls back immediately when /booted reports dbHealthy: false on a compatible disk", async () => {
    const h = makeHarness();
    const cloudEnv = { DB: h.DB } as unknown as CloudEnv;
    const computer = seedCloudComputer(h, {
      instance_id: "inst-boot-unhealthy",
      user_id: FOUNDER,
      status: "running",
      channel: "beta",
      template_version: "ade@60",
      previous_template: "ade@58",
    });
    const providerCalls: Array<{ id: string; target: string }> = [];
    const provider = {
      updateInstance: async (id: string, target: string) => {
        providerCalls.push({ id, target });
        return "running";
      },
    };

    await startCloudUpdate(cloudEnv, provider, computer, {
      reason: "idle",
      target: "ade@61",
      expectsReport: true,
      now: NOW,
    });
    expect(providerCalls).toEqual([{ id: "inst-boot-unhealthy", target: "ade@61" }]);

    // New image boots, but DB open fails (dbCompat still 1 -> safe to roll back to ade@60).
    const boot = await recordBootReport(cloudEnv, computer, "1.2.144-beta.1", NOW + 60_000, {
      health: { dbHealthy: false, dbCompatLevel: 1, dbHealthError: "project_db_migration_failed" },
      provider,
    });
    expect(boot.dbHealthy).toBe(false);
    expect(boot.rollbackOutcome).toBe("rolled_back");
    expect(providerCalls).toEqual([
      { id: "inst-boot-unhealthy", target: "ade@61" },
      { id: "inst-boot-unhealthy", target: "ade@60" },
    ]);
    expect(computer.template_version).toBe("ade@60");
    expect(computer.update_state).toBe("failed");
    expect(computer.update_reason).toBe("rollback");

    // If the rollback itself boots with dbHealthy: false, it settles as rollback_failed immediately.
    const failedRollbackBoot = await recordBootReport(cloudEnv, computer, "1.2.143-beta.5", NOW + 120_000, {
      health: { dbHealthy: false, dbCompatLevel: 1, dbHealthError: "rollback_db_corrupt" },
      provider,
    });
    expect(failedRollbackBoot.dbHealthy).toBe(false);
    expect(failedRollbackBoot.rollbackOutcome).toBe("rollback_failed");
    expect(computer.update_started_at).toBeNull();
  });

  it("defers unhealthy-boot rollback while provider.updateInstance is in flight and restores meta on provider refusal", async () => {
    const h = makeHarness();
    const cloudEnv = { DB: h.DB } as unknown as CloudEnv;

    // 1. Provider refusal restores previous_db_compat_level and clears in_flight_started_at.
    const computerRefused = seedCloudComputer(h, {
      instance_id: "inst-refused",
      user_id: FOUNDER,
      status: "running",
      channel: "beta",
      template_version: "ade@60",
      previous_template: "ade@58",
    });
    h.exec(
      "insert into cloud_computer_update_meta (instance_id, db_compat_level, previous_db_compat_level, in_flight_started_at, updated_at) values (?, 2, 1, null, ?)",
      computerRefused.instance_id,
      NOW - 10_000,
    );
    await expect(startCloudUpdate(
      cloudEnv,
      { updateInstance: async () => { throw new Error("provider refused"); } },
      computerRefused,
      { reason: "manual", target: "ade@61", expectsReport: true, now: NOW },
    )).rejects.toThrow("provider refused");
    expect(h.rows("select previous_db_compat_level, in_flight_started_at from cloud_computer_update_meta where instance_id = ?", computerRefused.instance_id))
      .toEqual([{ previous_db_compat_level: 1, in_flight_started_at: null }]);

    // 2. Unhealthy /booted arriving mid-updateInstance runs rollback sequentially AFTER updateInstance resolves.
    const computerRace = seedCloudComputer(h, {
      instance_id: "inst-race",
      user_id: FOUNDER,
      status: "running",
      channel: "beta",
      template_version: "ade@60",
      previous_template: "ade@58",
    });
    const events: string[] = [];
    let midBootPromise: Promise<unknown> | null = null;
    const raceProvider = {
      updateInstance: async (_id: string, target: string) => {
        events.push(`start:${target}`);
        if (target === "ade@61") {
          // Simulate /booted arriving while provider.updateInstance("ade@61") is still in flight.
          const row = h.rows("select * from cloud_computers where instance_id = ?", computerRace.instance_id)[0] as unknown as ComputerRow;
          midBootPromise = recordBootReport(cloudEnv, row, "1.2.144-beta.1", NOW + 1_000, {
            health: { dbHealthy: false, dbCompatLevel: 1, dbHealthError: "early_boot_crash" },
            provider: raceProvider,
          });
          await midBootPromise;
        }
        events.push(`end:${target}`);
        return "running";
      },
    };
    await startCloudUpdate(cloudEnv, raceProvider, computerRace, {
      reason: "idle",
      target: "ade@61",
      expectsReport: true,
      now: NOW,
    });
    expect(await midBootPromise).toMatchObject({ dbHealthy: false, rollbackOutcome: "none" });
    // Rollback to ade@60 must start strictly AFTER ade@61 finished (no overlapping provider calls).
    expect(events).toEqual(["start:ade@61", "end:ade@61", "start:ade@60", "end:ade@60"]);
    expect(computerRace.template_version).toBe("ade@60");
    expect(computerRace.update_reason).toBe("rollback");

    // 3. A subsequent manual repair update clears prior unhealthy boot state and is NOT auto-rejected.
    const repairCalls: string[] = [];
    await startCloudUpdate(
      cloudEnv,
      { updateInstance: async (_id, target) => { repairCalls.push(target); return "running"; } },
      computerRace,
      { reason: "manual", target: "ade@62", expectsReport: true, now: NOW + 300_000 },
    );
    expect(repairCalls).toEqual(["ade@62"]);
    expect(computerRace.template_version).toBe("ade@62");
    expect(computerRace.update_state).toBe("updating");
  });

  it("refuses unsafe rollback when a failed update already raised persistent-disk dbCompatLevel", async () => {
    const h = makeHarness();
    const cloudEnv = { DB: h.DB } as unknown as CloudEnv;
    const computer = seedCloudComputer(h, {
      instance_id: "inst-compat-block",
      user_id: FOUNDER,
      status: "running",
      channel: "beta",
      template_version: "ade@60",
      previous_template: "ade@58",
    });
    const providerCalls: Array<{ id: string; target: string }> = [];
    const provider = {
      updateInstance: async (id: string, target: string) => {
        providerCalls.push({ id, target });
        return "running";
      },
    };

    await startCloudUpdate(cloudEnv, provider, computer, {
      reason: "idle",
      target: "ade@62",
      expectsReport: true,
      now: NOW,
    });

    // Disk was migrated to dbCompatLevel = 2, then a project DB failed to open.
    const boot = await recordBootReport(cloudEnv, computer, "1.2.145-beta.1", NOW + 60_000, {
      health: { dbHealthy: false, dbCompatLevel: 2, dbHealthError: "schema_v2_corrupt" },
      provider,
    });
    expect(boot.dbHealthy).toBe(false);
    expect(boot.rollbackOutcome).toBe("blocked_db_compat");
    // Provider must NOT be called to downgrade back to ade@60!
    expect(providerCalls).toEqual([{ id: "inst-compat-block", target: "ade@62" }]);
    expect(computer.template_version).toBe("ade@62");
    expect(computer.update_error).toBe(ROLLBACK_BLOCKED_DB_COMPAT);

    // Timeout cron also respects the same DB-compat guard.
    const computer2 = seedCloudComputer(h, {
      instance_id: "inst-timeout-compat-block",
      user_id: FOUNDER,
      status: "running",
      channel: "beta",
      template_version: "ade@60",
      previous_template: "ade@58",
    });
    await startCloudUpdate(cloudEnv, provider, computer2, {
      reason: "idle",
      target: "ade@63",
      expectsReport: true,
      now: NOW,
    });
    h.exec("update cloud_computer_update_meta set db_compat_level = 2 where instance_id = ?", computer2.instance_id);
    await runCloudAutoUpdates(cloudEnv, provider, [computer2], NOW + UPDATE_BOOT_REPORT_MS + 1000);
    expect(providerCalls).toEqual([
      { id: "inst-compat-block", target: "ade@62" },
      { id: "inst-timeout-compat-block", target: "ade@63" },
    ]);
    expect(computer2.update_error).toBe(ROLLBACK_BLOCKED_DB_COMPAT);
  });

  it("skips in-flight or fresh wake-updates and reconciles invalid_request/524 via getInstance without firing failure", async () => {
    const h = makeHarness();
    const cloudEnv = { DB: h.DB } as unknown as CloudEnv;
    h.exec("insert into cloud_accounts (user_id, plan, included_milli, period_start, period_end, created_at, updated_at) values (?, 'paid', 100000, ?, ?, ?, ?)", FOUNDER, NOW - 86_400_000, NOW + 86_400_000, NOW - 86_400_000, NOW);
    const base = { user_id: FOUNDER, status: "sleeping", awake_since: null, update_state: "updating", update_reason: "wake" } as const;
    const inFlight = seedCloudComputer(h, { ...base, instance_id: "inst-inflight", status_changed_at: NOW - 90_000, update_started_at: NOW - 90_000 });
    h.exec("insert into cloud_computer_update_meta (instance_id, in_flight_started_at, updated_at) values (?, ?, ?)", inFlight.instance_id, NOW - 90_000, NOW - 90_000);
    const abandoned = seedCloudComputer(h, { ...base, instance_id: "inst-abandoned", status_changed_at: NOW - 5 * 60_000, update_started_at: NOW - 5 * 60_000 });
    h.exec("insert into cloud_computer_update_meta (instance_id, in_flight_started_at, updated_at) values (?, ?, ?)", abandoned.instance_id, NOW - 5 * 60_000, NOW - 5 * 60_000);
    const inGrace = seedCloudComputer(h, { ...base, instance_id: "inst-grace", status_changed_at: NOW - 30_000, update_started_at: NOW - 90_000 });
    const raced = seedCloudComputer(h, { ...base, instance_id: "inst-raced", status_changed_at: NOW - 90_000, update_started_at: NOW - 90_000 });
    const timedOut524 = seedCloudComputer(h, { ...base, instance_id: "inst-524", status_changed_at: NOW - 90_000, update_started_at: NOW - 90_000 });

    const starts: string[] = [];
    const gets: string[] = [];
    const provider = {
      updateInstance: async () => "running",
      startInstance: async (id: string) => {
        starts.push(id);
        if (id === abandoned.instance_id) return "waking";
        if (id === raced.instance_id) throw new CloudProviderError("Instance is already running", "invalid_request", 400);
        throw new CloudProviderError("Origin timeout", "http_524", 524);
      },
      getInstance: async (id: string) => {
        gets.push(id);
        const status = id === abandoned.instance_id ? "sleeping" : id === raced.instance_id ? "running" : "waking";
        return { id, status } as Awaited<ReturnType<NonNullable<Parameters<typeof runCloudAutoUpdates>[1]["getInstance"]>>>;
      },
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await runCloudAutoUpdates(cloudEnv, provider, [inFlight, abandoned, inGrace, raced, timedOut524], NOW);
    } finally {
      const failedLogs = errors.mock.calls.map((args) => args.join(" ")).filter((line) => line.includes("cloud.wake_update_cron_start_failed"));
      errors.mockRestore();
      expect(failedLogs).toEqual([]);
    }
    expect(starts).toEqual([abandoned.instance_id, raced.instance_id, timedOut524.instance_id]);
    expect(gets).toEqual([abandoned.instance_id, raced.instance_id, timedOut524.instance_id]);
    expect(h.rows("select in_flight_started_at from cloud_computer_update_meta where instance_id = ?", abandoned.instance_id)).toEqual([{ in_flight_started_at: null }]);
    const rows = Object.fromEntries(h.rows("select instance_id, status from cloud_computers").map((r) => [r.instance_id, r.status]));
    expect(rows).toMatchObject({ "inst-inflight": "sleeping", "inst-abandoned": "waking", "inst-grace": "sleeping", "inst-raced": "running", "inst-524": "waking" });
  });
});

describe("Machine heartbeat runningVersion and account erasure", () => {
  it("persists runningVersion on machine heartbeat, coalesces when omitted, and erases update tables on account delete", async () => {
    const h = makeHarness();
    const token = await mintToken({ sub: FOUNDER, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
    const dirEnv: DirectoryEnv = {
      DB: h.DB,
      CLERK_JWKS_URL: jwksEndpoint(),
      CLERK_ISSUER: ISSUER,
      CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
      ACTIVITY_RELAY: { fetch: async () => new Response("ok") } as unknown as DirectoryEnv["ACTIVITY_RELAY"],
    };

    const first = await handleDirectoryRequest(
      directoryRequest("POST", "/account/machines/register", token, {
        ...registerBody("mk-ver-1"),
        runningVersion: "1.2.143-beta.4",
      }),
      dirEnv,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ runningVersion: "1.2.143-beta.4" });

    // Omitting runningVersion on a subsequent heartbeat coalesces rather than erasing it.
    const second = await handleDirectoryRequest(
      directoryRequest("POST", "/account/machines/register", token, registerBody("mk-ver-1")),
      dirEnv,
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ runningVersion: "1.2.143-beta.4" });

    // Updating runningVersion updates the row cleanly.
    const third = await handleDirectoryRequest(
      directoryRequest("POST", "/account/machines/register", token, {
        ...registerBody("mk-ver-1"),
        runningVersion: "1.2.143-beta.5",
      }),
      dirEnv,
    );
    expect(third.status).toBe(200);
    expect(await third.json()).toMatchObject({ runningVersion: "1.2.143-beta.5" });

    // Account erasure clears the ring, the track and the install timing.
    expect((await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder" })).status).toBe(200);
    await setAccountUpdateTrack(h.DB, FOUNDER, "beta", NOW);
    await setAccountInstallTiming(h.DB, FOUNDER, "manual", NOW);
    expect(h.rows("select ring_name from account_update_rings where user_id = ?", FOUNDER)).toEqual([{ ring_name: "founder" }]);
    expect(h.rows("select track from account_update_tracks where user_id = ?", FOUNDER)).toEqual([{ track: "beta" }]);
    const erased = await eraseAccountData(
      {
        DB: h.DB,
        DIRECTORY_AUTH_SECRET: "dir-secret",
        PUSH_RELAY_URL: "https://relay.test",
        ACTIVITY_RELAY: { fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) } as unknown as Fetcher,
      } as unknown as Parameters<typeof eraseAccountData>[0],
      FOUNDER,
    );
    expect(erased).toBeNull();
    expect(h.rows("select * from account_update_rings where user_id = ?", FOUNDER)).toEqual([]);
    expect(h.rows("select * from account_update_tracks where user_id = ?", FOUNDER)).toEqual([]);
    expect(h.rows("select * from account_update_install_timing where user_id = ?", FOUNDER)).toEqual([]);

    // Closing a DAEX Cloud computer cleans up its cloud_computer_update_meta row.
    const cloudComp = seedCloudComputer(h, { instance_id: "inst-close-clean", user_id: REGULAR });
    h.exec("insert into cloud_computer_update_meta (instance_id, db_compat_level, updated_at) values (?, 2, ?)", cloudComp.instance_id, NOW);
    await h.DB.batch(closedComputerStatements({ DB: h.DB } as unknown as CloudEnv, cloudComp, { who: "user", reason: "deleted", events: null }, NOW + 1000));
    expect(h.rows("select * from cloud_computer_update_meta where instance_id = ?", cloudComp.instance_id)).toEqual([]);
  });
});

describe("Traffic Cop health check-ins, auto-brake and staged auto-promotion", () => {
  const HOUR = 60 * 60_000;

  function registerMachines(h: ReturnType<typeof makeHarness>, userId: string, keys: readonly string[]) {
    for (const key of keys) h.exec("insert into machines (user_id, machine_key, created_at) values (?, ?, ?)", userId, key, NOW);
  }

  async function checkIn(
    h: ReturnType<typeof makeHarness>,
    userId: string | null,
    machineKey: string | null,
    body: Record<string, unknown>,
    now = NOW,
  ) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (userId) headers.authorization = `Bearer ${await mintToken({ sub: userId, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID })}`;
    if (machineKey) headers["x-ade-machine-key"] = machineKey;
    return handleUpdatesRequest(
      new Request("https://account.ade-app.dev/updates/health", { method: "POST", headers, body: JSON.stringify(body) }),
      h.env,
      // Tests never read GitHub: an upstream-fed check-in sees no upstream version.
      daexUpdatesOptions(h.env, { now, resolveUpstreamVersion: async () => null }),
    );
  }

  type BrakeRow = { platform: string; status: string; failing: number; machines: number; reason: string | null };
  async function health(h: ReturnType<typeof makeHarness>, version: string, now = NOW) {
    const res = await h.admin("GET", `/updates/admin/health?track=beta&version=${version}`, undefined, OWNER_TOKEN, now);
    expect(res.status).toBe(200);
    return (await res.json()) as {
      versions: { total: { healthy: number; rolledBack: number; failed: number; machines: number }; brakes: BrakeRow[]; topFailureReasons: { reason: string }[] }[];
    };
  }
  const revocations = async (h: ReturnType<typeof makeHarness>) =>
    ((await (await h.admin("GET", "/updates/admin/status")).json()) as { revokedReleases: { version: string; platform: string; reason: string }[] }).revokedReleases;

  it("dedupes check-ins per machine with sticky failures, and auto-brakes on distinct accounts only when enabled, once, respecting a manual unrevoke", async () => {
    const h = makeHarness();
    const V = "1.2.170-beta.1";
    const users = Array.from({ length: 10 }, (_, i) => `user_${i + 1}`);
    for (const user of users) registerMachines(h, user, ["k"]);
    registerMachines(h, "user_1", ["k2"]);
    const report = (user: string, outcome: string, extra: Record<string, unknown> = {}, key = "k") =>
      checkIn(h, user, key, { track: "beta", version: V, platform: "darwin", outcome, ...extra });
    // The brake only ever revokes a version Traffic Cop pins on that track.
    expect((await h.admin("POST", "/updates/admin/pin-release", {
      track: "beta", ringName: "default", targetVersion: V,
      platforms: ["darwin", "win32"].map((platform) => ({ platform, manifestYml: `version: ${V}\npath: https://github.com/arul28/DAEX/releases/download/v${V}/DAEX.zip\n` })),
    })).status).toBe(200);

    // Same sign-in as /updates/policy, plus a registered machine key; bad fields are refused.
    expect((await checkIn(h, null, "k", { track: "beta", version: V, platform: "darwin", outcome: "failed" })).status).toBe(401);
    expect((await checkIn(h, "user_1", null, { track: "beta", version: V, platform: "darwin", outcome: "failed" })).status).toBe(400);
    expect((await checkIn(h, "user_1", "not-registered", { track: "beta", version: V, platform: "darwin", outcome: "failed" })).status).toBe(403);
    expect((await report("user_1", "exploded")).status).toBe(400);
    expect((await checkIn(h, "user_1", "k", { track: "beta", version: V, platform: "*", outcome: "failed" })).status).toBe(400);
    expect((await checkIn(h, "user_1", "k", { track: "stable", version: V, platform: "darwin", outcome: "failed" })).status).toBe(400);
    expect(h.rows("select * from update_health_reports")).toHaveLength(0);

    // A crash-looping machine counts once, and a later healthy check-in never hides its failure.
    for (let i = 0; i < 10; i += 1) expect((await report("user_1", "failed", { failureReason: "/Users/someone/secret path" })).status).toBe(200);
    expect(await (await report("user_1", "healthy")).json()).toEqual({ ok: true, outcome: "failed" });
    expect(h.rows("select outcome, recovered, failure_reason from update_health_reports")).toEqual([
      { outcome: "failed", recovered: 1, failure_reason: "other" },
    ]);
    expect(String(h.rows("select machine_hash from update_health_reports")[0]?.machine_hash)).not.toContain("k");
    // A second machine of the same account is a second machine but still one failing account.
    await report("user_1", "failed", {}, "k2");
    let view = await health(h, V);
    expect(view.versions[0]?.total).toEqual({ healthy: 0, rolledBack: 0, failed: 2, machines: 2 });
    expect(view.versions[0]?.brakes).toEqual([expect.objectContaining({ platform: "darwin", status: "ok", failing: 2, failingAccounts: 1 })]);

    // Healthy first, rolled back later (a delayed quarantine): the failure wins. Observe-only: would trip, writes nothing.
    await report("user_2", "healthy");
    await report("user_2", "rolled_back", { failureReason: "crash_loop" });
    view = await health(h, V);
    expect(view.versions[0]?.total).toEqual({ healthy: 0, rolledBack: 1, failed: 2, machines: 3 });
    expect(view.versions[0]?.brakes[0]).toMatchObject({ status: "would_trip", reason: "auto_brake:2/2_failed_on_darwin" });
    expect(await revocations(h)).toEqual([]);
    expect(h.rows("select * from update_auto_brakes")).toEqual([]);

    // Brake on: the next failing check-in revokes the version on that platform only.
    const policySet = await h.admin("POST", "/updates/admin/policy", { track: "beta", autoBrakeEnabled: true });
    expect(await policySet.json()).toMatchObject({ policy: { autoBrakeEnabled: true, autoPromoteEnabled: false, brakeMinFailures: 2 } });
    await report("user_3", "failed", { failureReason: "transaction_health" });
    expect(await revocations(h)).toEqual([expect.objectContaining({ version: V, platform: "darwin", reason: "auto_brake:3/3_failed_on_darwin" })]);

    // A version the account's ring never offered counts nowhere, so it can never be braked.
    const U = "1.2.169-beta.1";
    for (const user of ["user_1", "user_2"]) await checkIn(h, user, "k", { track: "beta", version: U, platform: "darwin", outcome: "failed" });
    const outside = (await health(h, U)).versions[0] as unknown as { outsideAudience: number; brakes: unknown[] };
    expect(outside).toMatchObject({ outsideAudience: 2, brakes: [] });
    expect((await revocations(h)).map((rev) => rev.version)).toEqual([V]);

    // Idempotent: more failures from machines already counted change nothing.
    await report("user_3", "failed");
    await report("user_1", "failed");
    expect(h.rows("select failed_count, reason from update_auto_brakes")).toEqual([{ failed_count: 3, reason: "auto_brake:3/3_failed_on_darwin" }]);
    expect((await health(h, V)).versions[0]?.brakes[0]?.status).toBe("braked");

    // The owner unrevokes: the brake holds off until a NEW account fails.
    await h.admin("POST", "/updates/admin/unrevoke", { version: V, platform: "darwin" });
    await report("user_1", "failed", {}, "k2");
    for (const user of users.slice(4)) await report(user, "healthy");
    expect(await revocations(h)).toEqual([]);
    expect((await health(h, V)).versions[0]?.brakes[0]?.status).toBe("held_by_owner");
    await report("user_4", "failed");
    expect(await revocations(h)).toEqual([expect.objectContaining({ platform: "darwin", reason: "auto_brake:4/10_failed_on_darwin" })]);

    // The owner's own revocation, later lifted, is not put back by the brake either.
    await h.admin("POST", "/updates/admin/revoke", { version: V, platform: "win32", reason: "owner hold" });
    for (const user of ["user_1", "user_2"]) await checkIn(h, user, "k", { track: "beta", version: V, platform: "win32", outcome: "failed" });
    await h.admin("POST", "/updates/admin/unrevoke", { version: V, platform: "win32" });
    await h.admin("POST", "/updates/admin/evaluate-rollouts", { track: "beta", dryRun: false });
    expect((await revocations(h)).map((rev) => rev.platform)).toEqual(["darwin"]);

    // One account cannot flood the table.
    for (let minor = 0; minor < 60; minor += 1) {
      const res = await checkIn(h, "user_10", "k", { track: "beta", version: `1.3.${minor}-beta.1`, platform: "linux-x64", outcome: "healthy" });
      if (res.status === 429) break;
      expect(res.status).toBe(200);
    }
    expect(h.rows("select count(*) as n from update_health_reports where version like '1.3.%'")).toEqual([{ n: 49 }]);

    // Check-ins past 30 days are pruned by the cron (minute 23).
    const rows = h.rows("select count(*) as n from update_health_reports")[0]?.n;
    const later = NOW + 31 * 24 * HOUR + 23 * 60_000;
    expect((await runUpdateRolloutCron(h.DB, later)).pruned).toBe(rows);
    expect(h.rows("select * from update_health_reports")).toEqual([]);
  });

  it("serves beta's default ring fast layers end to end (fallback, sync, health, auto-brake, halt, clear) while stable default serves none at 0%", async () => {
    const h = makeHarness();
    const base = (version: string) => `https://github.com/arul28/DAEX/releases/download/v${version}/`;
    const offer = (version: string, seq: number) => ({
      releaseUrl: `${base(version)}layer-release.json`,
      signatureUrl: `${base(version)}layer-release.json.sig`,
      version,
      tag: `v${version}`,
      seq,
      shellCompat: { minShellVersion: "1.2.180-beta.1", shellNativeHash: "c".repeat(64), abiHash: "d".repeat(64) },
      kind: "desktop_and_brain",
    });
    const platforms = (version: string) => ["darwin", "win32"].map((platform) => ({
      platform, manifestYml: `version: ${version}\npath: ${base(version)}DAEX.bin\n`,
    }));
    const manifest = async (userId: string | null, track = "beta") => {
      const path = `/updates/manifest?track=${track}&platform=darwin`;
      return (await (await (userId ? h.authed(userId, "GET", path) : h.anon("GET", path))).json()) as {
        resolvedRing: string; revoked: boolean; layerOffer: { version: string } | null;
      };
    };
    const policy = async (userId: string) => (await (await h.authed(userId, "GET", "/updates/policy?platform=darwin")).json()) as {
      effectiveTargets: Record<"stable" | "beta", { layerOffer: { version: string } | null }>;
    };
    const V1 = "1.2.180-beta.1";
    const V2 = "1.2.180-beta.2";
    for (const track of ["beta", "stable"]) {
      expect((await h.admin("POST", "/updates/admin/pin-release", { track, ringName: "default", targetVersion: V1, platforms: platforms(V1) })).status).toBe(200);
    }
    // friends is assigned but pins nothing: it falls back to default. founder pins its own build with no offer.
    await h.admin("POST", "/updates/admin/assign-account", { userId: FRIEND, ringName: "friends" });
    await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder" });
    expect((await h.admin("POST", "/updates/admin/pin-release", { track: "beta", ringName: "founder", targetVersion: V1, platforms: platforms(V1) })).status).toBe(200);

    // Stable default holds an offer too, but its layer rollout starts at 0%; beta default's is 100%.
    expect((await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "stable", ringName: "default", layerOffer: offer(V1, 1002180001),
    })).status).toBe(200);
    expect((await h.admin("POST", "/updates/admin/set-layer-offer", {
      track: "beta", ringName: "default", layerOffer: offer(V1, 1002180001), auto: true,
    })).status).toBe(200);

    // Unassigned and falling-back Beta accounts get it on /manifest and /policy; a ring's own
    // offer-less pin, signed-out callers and stable never do.
    for (const userId of [REGULAR, FRIEND]) {
      expect((await manifest(userId)).layerOffer?.version).toBe(V1);
      expect((await policy(userId)).effectiveTargets).toMatchObject({ beta: { layerOffer: { version: V1 } }, stable: { layerOffer: null } });
    }
    expect((await manifest(FOUNDER)).layerOffer).toBeNull();
    expect((await manifest(null)).layerOffer).toBeNull();
    expect((await manifest(REGULAR, "stable")).layerOffer).toBeNull();

    // The beta pipeline moves beta default (pins and offer) and leaves stable default alone.
    const synced = (await (await h.admin("POST", "/updates/admin/sync-auto-ring", {
      track: "beta", ringName: "default", targetVersion: V2, platforms: platforms(V2), layerOffer: offer(V2, 1002180002),
    })).json()) as { pinned: Array<{ platform: string }>; changed: Array<{ platform: string }> };
    expect(synced.pinned.map((p) => p.platform).sort()).toEqual(["darwin", "win32"]);
    expect(synced.changed.map((c) => c.platform).sort()).toEqual(["darwin", "win32"]);
    expect((await manifest(REGULAR)).layerOffer?.version).toBe(V2);
    expect(h.rows("select distinct target_version, json_extract(layer_offer_json, '$.version') as offer from update_rings where track = 'stable'")).toEqual([{ target_version: V1, offer: V1 }]);

    // Default-ring machines' check-ins count in the audience, and two failing accounts brake the
    // release: the revocation ends the full update and the fast layer together.
    await h.admin("POST", "/updates/admin/policy", { track: "beta", autoBrakeEnabled: true });
    registerMachines(h, REGULAR, ["k"]);
    registerMachines(h, FRIEND, ["k"]);
    expect((await checkIn(h, REGULAR, "k", {
      track: "beta", version: V2, platform: "darwin", outcome: "rolled_back", updateKind: "layer_fast", failureReason: "crash_loop", shellVersion: V1,
    })).status).toBe(200);
    expect(h.rows("select ring_name, in_audience, update_kind, shell_version from update_health_reports")).toEqual([
      { ring_name: "default", in_audience: 1, update_kind: "layer_fast", shell_version: V1 },
    ]);
    expect(await revocations(h)).toEqual([]);
    await checkIn(h, FRIEND, "k", { track: "beta", version: V2, platform: "darwin", outcome: "failed", updateKind: "layer_fast" });
    expect(await revocations(h)).toEqual([expect.objectContaining({ version: V2, platform: "darwin" })]);
    expect(await manifest(REGULAR)).toMatchObject({ revoked: true, layerOffer: null });
    await h.admin("POST", "/updates/admin/unrevoke", { version: V2, platform: "darwin" });
    expect((await manifest(REGULAR)).layerOffer?.version).toBe(V2);

    // One-command kill switches: a beta halt, then clearing the offer (and its auto mark).
    await h.admin("POST", "/updates/admin/halt", { track: "beta", ringName: "default", reason: "layer crash" });
    expect((await manifest(REGULAR)).layerOffer).toBeNull();
    expect((await policy(FRIEND)).effectiveTargets.beta.layerOffer).toBeNull();
    await h.admin("POST", "/updates/admin/resume", { track: "beta", ringName: "default" });
    expect((await manifest(REGULAR)).layerOffer?.version).toBe(V2);
    await h.admin("POST", "/updates/admin/clear-layer-offer", { track: "beta", ringName: "default", auto: false });
    expect((await manifest(REGULAR)).layerOffer).toBeNull();
    expect(h.rows("select max(auto_layer_offer) as auto from update_rings where ring_name = 'default'")).toEqual([{ auto: 0 }]);
  });

  it("rolls stable default fast layers out by a stable per-account percentage, with 0%, halts and revocations as instant stops", async () => {
    const h = makeHarness();
    const V = "1.2.181";
    const base = `https://github.com/arul28/DAEX/releases/download/v${V}/`;
    const layerOffer = {
      releaseUrl: `${base}layer-release.json`, signatureUrl: `${base}layer-release.json.sig`, version: V, tag: `v${V}`, seq: 1002181999,
      shellCompat: { minShellVersion: "1.2.180", shellNativeHash: "c".repeat(64), abiHash: "d".repeat(64) }, kind: "desktop_and_brain",
    };
    const pin = (ringName: string) => h.admin("POST", "/updates/admin/pin-release", {
      track: "stable", ringName, targetVersion: V, platform: "darwin", manifestYml: `version: ${V}\npath: ${base}DAEX.zip\n`, layerOffer,
    });
    const offered = async (userId: string | null) => {
      const path = "/updates/manifest?track=stable&platform=darwin";
      const body = (await (await (userId ? h.authed(userId, "GET", path) : h.anon("GET", path))).json()) as { layerOffer: { version: string } | null };
      return body.layerOffer?.version === V;
    };
    const setPercent = (layerRolloutPercent: unknown) => h.admin("POST", "/updates/admin/policy", { track: "stable", layerRolloutPercent });
    const users = Array.from({ length: 40 }, (_, i) => `user_rollout_${i}`);
    const servedAt = async (percent: number) => {
      expect((await setPercent(percent)).status).toBe(200);
      const served = new Set<string>();
      for (const userId of users) if (await offered(userId)) served.add(userId);
      return served;
    };

    expect((await pin("default")).status).toBe(200);
    // Defaults: stable 0%, beta 100%; out-of-range values are refused.
    const policies = (await (await h.admin("GET", "/updates/admin/policy")).json()) as { policies: Array<{ track: string; layerRolloutPercent: number }> };
    expect(Object.fromEntries(policies.policies.map((p) => [p.track, p.layerRolloutPercent]))).toEqual({ beta: 100, stable: 0 });
    for (const bad of [101, -1, 12.5, "10"]) expect((await setPercent(bad)).status).toBe(400);
    for (const userId of users) expect(await offered(userId)).toBe(false);

    // Each step only adds accounts; a repeated read gives the same answer; signed-out callers never get one.
    const steps = [10, 25, 50, 100];
    const served: Set<string>[] = [];
    for (const percent of steps) served.push(await servedAt(percent));
    for (let i = 1; i < served.length; i += 1) for (const userId of served[i - 1]!) expect(served[i]!.has(userId)).toBe(true);
    expect(served[3]!.size).toBe(users.length);
    expect(served[2]!.size).toBeGreaterThan(users.length * 0.25);
    expect(served[2]!.size).toBeLessThan(users.length * 0.75);
    expect(await servedAt(50)).toEqual(served[2]);
    expect(await offered(null)).toBe(false);
    const inside = [...served[2]!][0]!;
    const outside = users.find((userId) => !served[2]!.has(userId))!;
    const stableOffer = async (userId: string) => ((await (await h.authed(userId, "GET", "/updates/policy?platform=darwin")).json()) as {
      effectiveTargets: { stable: { layerOffer: { version: string } | null } };
    }).effectiveTargets.stable.layerOffer?.version ?? null;
    expect(await stableOffer(inside)).toBe(V);
    expect(await stableOffer(outside)).toBeNull();

    // A named ring falling back to default is gated; one with its own pin is not.
    await h.admin("POST", "/updates/admin/assign-account", { userId: outside, ringName: "friends" });
    expect(await offered(outside)).toBe(false);
    await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder" });
    expect((await pin("founder")).status).toBe(200);
    expect((await setPercent(0)).status).toBe(200);
    expect(await offered(FOUNDER)).toBe(true);
    expect(await offered(inside)).toBe(false);

    // At 100%, a halt or a revocation still ends the offer at once.
    expect((await setPercent(100)).status).toBe(200);
    await h.admin("POST", "/updates/admin/halt", { track: "stable", ringName: "default", reason: "hold" });
    expect(await offered(inside)).toBe(false);
    await h.admin("POST", "/updates/admin/resume", { track: "stable", ringName: "default" });
    await h.admin("POST", "/updates/admin/revoke", { version: V, platform: "darwin", reason: "bad layer" });
    expect(await offered(inside)).toBe(false);
    await h.admin("POST", "/updates/admin/unrevoke", { version: V, platform: "darwin" });
    expect(await offered(inside)).toBe(true);

    // Stable default fast-layer check-ins count in the audience and trip the auto-brake like beta's,
    // even when healthy full updates of the same release (accounts outside the rollout) outnumber them.
    await h.admin("POST", "/updates/admin/policy", { track: "stable", autoBrakeEnabled: true });
    const [first, second, ...rest] = users;
    for (const userId of users) registerMachines(h, userId, ["k"]);
    for (const userId of rest.slice(0, 20)) {
      await checkIn(h, userId, "k", { track: "stable", version: V, platform: "darwin", outcome: "healthy", updateKind: "full" });
    }
    const fail = { track: "stable", version: V, platform: "darwin", outcome: "rolled_back", updateKind: "layer_fast", failureReason: "crash_loop" };
    expect((await checkIn(h, first!, "k", fail)).status).toBe(200);
    expect(h.rows("select ring_name, in_audience from update_health_reports where update_kind = 'layer_fast'")).toEqual([{ ring_name: "default", in_audience: 1 }]);
    expect(await revocations(h)).toEqual([]);
    // A full update that later works on that machine keeps its layer failure counted.
    await checkIn(h, first!, "k", { track: "stable", version: V, platform: "darwin", outcome: "healthy", updateKind: "full" });
    expect((await checkIn(h, second!, "k", fail)).status).toBe(200);
    expect(await revocations(h)).toEqual([expect.objectContaining({ version: V, platform: "darwin" })]);
  });

  it("promotes founder -> friends -> default only when enabled, soaked, healthy and failure-free, never backwards, and an unmarked default pin gets no layer offer", async () => {
    const h = makeHarness();
    const OLD = "1.2.170-beta.1";
    const NEW = "1.2.171-beta.1";
    await h.admin("POST", "/updates/admin/assign-account", { userId: FOUNDER, ringName: "founder" });
    await h.admin("POST", "/updates/admin/assign-account", { userId: FRIEND, ringName: "friends" });
    registerMachines(h, FOUNDER, ["f1", "f2", "f3"]);
    registerMachines(h, FRIEND, ["fr1", "fr2", "fr3", "fr4", "fr5"]);
    registerMachines(h, REGULAR, ["r1"]);
    const pin = (ringName: string, version: string, layerOffer?: unknown) => h.admin("POST", "/updates/admin/pin-release", {
      track: "beta",
      ringName,
      targetVersion: version,
      platforms: [
        { platform: "darwin", manifestYml: `version: ${version}\npath: https://github.com/arul28/DAEX/releases/download/v${version}/DAEX.zip\n` },
        { platform: "win32", manifestYml: `version: ${version}\npath: https://github.com/arul28/DAEX/releases/download/v${version}/DAEX.exe\n` },
      ],
      ...(layerOffer ? { layerOffer } : {}),
    });
    expect((await pin("founder", NEW, {
      releaseUrl: `https://github.com/arul28/DAEX/releases/download/v${NEW}/layer-release.json`,
      signatureUrl: `https://github.com/arul28/DAEX/releases/download/v${NEW}/layer-release.json.sig`,
      version: NEW,
      tag: `v${NEW}`,
      seq: 1002171001,
      shellCompat: { minShellVersion: OLD },
      kind: "renderer_only",
    })).status).toBe(200);
    expect((await pin("friends", OLD)).status).toBe(200);
    expect((await pin("default", OLD)).status).toBe(200);
    for (const key of ["f1", "f2"]) await checkIn(h, FOUNDER, key, { track: "beta", version: NEW, platform: "darwin", outcome: "healthy" });

    type Stage = { fromRing: string; toRing: string; status: string; blockers: string[] };
    const evaluate = async (now: number, dryRun = true) => {
      const res = await h.admin("POST", "/updates/admin/evaluate-rollouts", { track: "beta", dryRun }, OWNER_TOKEN, now);
      expect(res.status).toBe(200);
      return ((await res.json()) as { promotions: Stage[] }).promotions;
    };
    const ringVersions = (ring: string) => h.rows("select target_version, layer_offer_json from update_rings where track = 'beta' and ring_name = ?", ring);

    // Soaking, then ready; observe-only never moves a pin even when asked to apply.
    expect((await evaluate(NOW + HOUR))[0]).toMatchObject({ status: "blocked", blockers: ["soaking"] });
    expect((await evaluate(NOW + HOUR))[1]).toMatchObject({ status: "blocked", blockers: expect.arrayContaining(["not_newer"]) });
    expect((await evaluate(NOW + 3 * HOUR, false))[0]).toMatchObject({ status: "ready_to_promote", blockers: [] });
    expect(ringVersions("friends").every((row) => row.target_version === OLD)).toBe(true);

    // Halts and revocations block it.
    await h.admin("POST", "/updates/admin/halt", { track: "beta", ringName: "friends", reason: "hold" });
    expect((await evaluate(NOW + 3 * HOUR))[0]?.blockers).toContain("halted");
    await h.admin("POST", "/updates/admin/resume", { track: "beta", ringName: "friends" });
    await h.admin("POST", "/updates/admin/revoke", { version: NEW, platform: "win32", reason: "bad installer" });
    expect((await evaluate(NOW + 3 * HOUR))[0]?.blockers).toContain("revoked");
    await h.admin("POST", "/updates/admin/unrevoke", { version: NEW, platform: "win32" });

    // On: founder -> friends moves every platform, drops the layer offer, and the second stage starts its own soak.
    await h.admin("POST", "/updates/admin/policy", { track: "beta", autoPromoteEnabled: true });
    const first = await evaluate(NOW + 3 * HOUR, false);
    expect(first[0]).toMatchObject({ status: "promoted" });
    expect(first[1]).toMatchObject({ status: "blocked", blockers: expect.arrayContaining(["soaking", "not_enough_healthy"]) });
    expect(ringVersions("friends")).toEqual([
      { target_version: NEW, layer_offer_json: null },
      { target_version: NEW, layer_offer_json: null },
    ]);

    // friends -> default once five friends machines are healthy and six hours have passed; an unmarked default pin gets no layer offer.
    for (const key of ["fr1", "fr2", "fr3", "fr4", "fr5"]) await checkIn(h, FRIEND, key, { track: "beta", version: NEW, platform: "win32", outcome: "healthy" });
    const second = await runUpdateRolloutCron(h.DB, NOW + 10 * HOUR + 3 * 60_000);
    expect(second.evaluated).toBe(1);
    expect(ringVersions("default")).toEqual([
      { target_version: NEW, layer_offer_json: null },
      { target_version: NEW, layer_offer_json: null },
    ]);

    // Never backwards: an older founder pin is not newer than friends.
    expect((await pin("founder", OLD)).status).toBe(200);
    expect((await evaluate(NOW + 20 * HOUR))[0]?.blockers).toContain("not_newer");

    // A late crash report from a ring that has since moved past the version still counts.
    const LATE = "1.2.171-beta.2";
    expect((await pin("founder", LATE)).status).toBe(200);
    const late = await checkIn(h, FOUNDER, "f3", { track: "beta", version: NEW, platform: "darwin", outcome: "rolled_back", failureReason: "crash_loop" });
    expect(late.status).toBe(200);
    expect(h.rows("select in_audience from update_health_reports where version = ? and outcome = 'rolled_back'", NEW)).toEqual([{ in_audience: 1 }]);
    await h.exec("delete from update_health_reports where version = ? and outcome = 'rolled_back'", NEW);

    // A failure from someone never offered the version is ignored; one from its ring blocks it.
    const NEXT = "1.2.172-beta.1";
    expect((await pin("founder", NEXT)).status).toBe(200);
    for (const key of ["f1", "f2"]) await checkIn(h, FOUNDER, key, { track: "beta", version: NEXT, platform: "darwin", outcome: "healthy" });
    await checkIn(h, REGULAR, "r1", { track: "beta", version: NEXT, platform: "darwin", outcome: "rolled_back", failureReason: "layer_quarantined" });
    expect((await evaluate(NOW + 30 * HOUR))[0]).toMatchObject({ status: "ready_to_promote" });
    await checkIn(h, FOUNDER, "f3", { track: "beta", version: NEXT, platform: "win32", outcome: "rolled_back", failureReason: "crash_loop" });
    const blocked = await evaluate(NOW + 30 * HOUR, false);
    expect(blocked[0]).toMatchObject({ status: "blocked", blockers: ["failures_reported"] });
    expect(ringVersions("friends").every((row) => row.target_version === NEW)).toBe(true);
  });
});
