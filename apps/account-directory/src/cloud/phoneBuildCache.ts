/**
 * Finished simulator builds that a later build may use again
 * (`cloud_phone_build_cache`, migration 0171), for every computer of an
 * account and after a restart of DAEX.
 *
 * `build.lookup` asks before anything is packed, uploaded or charged. A build
 * is recorded only when it succeeded and Revyl still has its app
 * (`recordBuild`), from the status read that ends it or from the minute tick.
 *
 * What a build makes depends on more than its source, so the server hashes all
 * of it into `cache_key` from the checked build choices. The configuration is
 * in it: a Debug build is never found for a Release one. The client names only
 * its source and native code, and only for its own account's builds.
 */

import { sha256Hex } from "../../../worker-common/src/crypto";
import type { CloudPhoneBuildLookup } from "./contract";
import { buildBundleId, readOwnBuild } from "./phoneArtifacts";
import type { PhoneBuildRow } from "./phoneBuildMeter";
import { UUID, stringArg, type WorkspaceRow } from "./phoneRevylWorkspace";
import { logCloud, type CloudEnv } from "./store";

/** Raise it when a recipe change makes an app that an older build can't stand in for. */
export const BUILD_RECIPE_VERSION = 1;
/** A recorded build is found this long. Revyl drops the saved app shell of a Release build after 30 days unused. */
const KEEP_MS = 28 * 86_400_000;
/** An account's newest builds that stay on record. */
const KEEP_PER_ACCOUNT = 40;
/** A finished build whose app Revyl can't confirm is tried again this long. */
const RECORD_WITHIN_MS = 86_400_000;
/** A content hash. `volatile-…`, what a brain sends for a source that changed while it packed, is none. */
const FINGERPRINT = /^[0-9a-f]{32,128}$/;

/** What a build is known by. */
export type BuildCacheIdentity = { cacheKey: string; source: string; native: string | null; configuration: string; image: string };
/** The choices that make a build's identity (`SourceBuild` in `phoneRevylBuild.ts`). */
export type CacheableBuild = { sub: string; scheme: string | null; clean: boolean; prebuilt: boolean; expo: boolean; devClient?: boolean; image: string; cacheKey: string };

/** The identity of the build `args` ask for, or null for one that is never kept: no fingerprint, a source that changed while it packed, or an app built elsewhere. */
export async function buildCacheIdentity(build: CacheableBuild, configuration: string, args: Record<string, unknown>): Promise<BuildCacheIdentity | null> {
  const source = stringArg(args.source_fingerprint);
  if (build.prebuilt || !source || !FINGERPRINT.test(source)) return null;
  const native = stringArg(args.native_fingerprint);
  const cacheKey = await sha256Hex(JSON.stringify([
    "ade-build", BUILD_RECIPE_VERSION, build.cacheKey, build.sub, build.scheme ?? "", configuration, build.image, build.expo, build.devClient === true,
  ]));
  return { cacheKey, source, native: build.expo && native && FINGERPRINT.test(native) ? native : null, configuration, image: build.image };
}

type CacheRow = { source_fingerprint: string; native_fingerprint: string | null; version_id: string; job: string; bundle_id: string | null; created_at: number };

/** Whether the project's Release app with this native code was built lately, so its saved shell can take new JavaScript (`phoneExpoRepack.ts`). */
export async function hasReleaseShell(env: Pick<CloudEnv, "DB">, userId: string, identity: BuildCacheIdentity | null, now: number): Promise<boolean> {
  if (!identity?.native || identity.configuration !== "Release") return false;
  return Boolean(await env.DB.prepare("select 1 from cloud_phone_build_cache where user_id = ? and cache_key = ? and native_fingerprint = ? and created_at > ? limit 1")
    .bind(userId, identity.cacheKey, identity.native, now - KEEP_MS).first());
}

/** `build.lookup`: a build that stands in for the one asked for, checked at Revyl just now. One that is gone leaves the record. */
export async function lookupBuild(env: CloudEnv, workspace: WorkspaceRow | null, identity: BuildCacheIdentity | null, now: number): Promise<CloudPhoneBuildLookup | "unread"> {
  if (!identity || !workspace?.app_id) return { match: null };
  const userId = workspace.user_id;
  // Only a Debug build's JavaScript comes from the dev server: any other configuration has it inside, so it needs the exact source.
  const native = identity.configuration === "Debug" ? identity.native : null;
  const rows = (await env.DB.prepare(`
    select source_fingerprint, native_fingerprint, version_id, job, bundle_id, created_at from cloud_phone_build_cache
    where user_id = ? and cache_key = ? and app_id = ? and created_at > ? and (source_fingerprint = ? or native_fingerprint = ?)
    order by (source_fingerprint = ?) desc, created_at desc limit 3
  `).bind(userId, identity.cacheKey, workspace.app_id, now - KEEP_MS, identity.source, native, identity.source).all<CacheRow>()).results ?? [];
  for (const row of rows) {
    const build = await readOwnBuild(env, workspace, row.version_id);
    if (build.state === "unread") return "unread";
    if (build.state === "foreign") {
      await env.DB.prepare("delete from cloud_phone_build_cache where user_id = ? and version_id = ?").bind(userId, row.version_id).run();
      continue;
    }
    await env.DB.prepare("update cloud_phone_build_cache set last_verified_at = ? where user_id = ? and version_id = ?").bind(now, userId, row.version_id).run();
    return {
      match: row.source_fingerprint === identity.source ? "source" : "native",
      version_id: row.version_id,
      job: row.job,
      bundle_id: buildBundleId(build.body) ?? row.bundle_id,
      created_at: row.created_at,
    };
  }
  return { match: await hasReleaseShell(env, userId, identity, now) ? "shell" : null };
}

/** The build's identity goes on its claim, so its end is recorded even with no DAEX app open. Never throws: the claim is made, so the build goes on and is only not recorded. */
export async function holdIdentity(env: Pick<CloudEnv, "DB">, claim: string, identity: BuildCacheIdentity): Promise<void> {
  await env.DB.prepare("update cloud_phone_builds set cache_key = ?, source_fingerprint = ?, native_fingerprint = ?, cache_configuration = ?, cache_image = ?, recipe_version = ? where id = ?")
    .bind(identity.cacheKey, identity.source, identity.native, identity.configuration, identity.image, BUILD_RECIPE_VERSION, claim).run()
    .catch((error: unknown) => logCloud("cloud.phone_build_record_failed", { claim, message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
}

const WORKED = new Set(["success", "succeeded", "completed"]);

/**
 * Records a build that ended, from Revyl's status of it. Only a success whose
 * app is this account's own simulator build is kept. A failed build leaves the
 * claim's identity, and one that Revyl can't confirm now keeps it for the next
 * read or the minute tick. Never throws: a build that isn't recorded only
 * costs the next one its reuse.
 */
export async function recordBuild(env: CloudEnv, workspace: WorkspaceRow, row: PhoneBuildRow, status: Record<string, unknown> | null, now: number): Promise<void> {
  const { cache_key: cacheKey, source_fingerprint: source } = row;
  if (!cacheKey || !source || !row.job) return;
  try {
    const drop = (): Promise<unknown> => env.DB.prepare("update cloud_phone_builds set cache_key = null where id = ?").bind(row.id).run();
    const version = stringArg(status?.version_id);
    if (!WORKED.has(String(status?.status ?? "").toLowerCase()) || !version || !UUID.test(version) || row.recipe_version !== BUILD_RECIPE_VERSION) {
      await drop();
      return;
    }
    const build = await readOwnBuild(env, workspace, version);
    if (build.state === "unread") return;
    if (build.state === "foreign" || !workspace.app_id) {
      await drop();
      return;
    }
    const userId = workspace.user_id;
    await env.DB.batch([
      // An account that is being deleted gets no new row.
      env.DB.prepare(`
        insert into cloud_phone_build_cache (user_id, cache_key, source_fingerprint, native_fingerprint, configuration, image, recipe_version, app_id, version_id, job, bundle_id, created_at, last_verified_at)
        select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where exists (select 1 from cloud_accounts where user_id = ? and deleted_at is null)
        on conflict (user_id, cache_key, source_fingerprint) do update set
          native_fingerprint = coalesce(excluded.native_fingerprint, cloud_phone_build_cache.native_fingerprint), app_id = excluded.app_id, version_id = excluded.version_id, job = excluded.job,
          bundle_id = excluded.bundle_id, created_at = excluded.created_at, last_verified_at = excluded.last_verified_at
      `).bind(userId, cacheKey, source, row.native_fingerprint, row.cache_configuration ?? "", row.cache_image ?? "", BUILD_RECIPE_VERSION,
        workspace.app_id, version, row.job, buildBundleId(build.body), now, now, userId),
      env.DB.prepare("update cloud_phone_builds set cache_key = null where id = ?").bind(row.id),
      env.DB.prepare(`delete from cloud_phone_build_cache where user_id = ?1 and rowid not in (
        select rowid from cloud_phone_build_cache where user_id = ?1 order by created_at desc limit ?2)`).bind(userId, KEEP_PER_ACCOUNT),
    ]);
  } catch (error) {
    logCloud("cloud.phone_build_record_failed", { userId: workspace.user_id, message: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
  }
}

/** The minute tick's part: builds that ended and are not on record yet, a few a run. One past its time is given up. */
export async function unrecordedBuilds(env: Pick<CloudEnv, "DB">, now: number, limit: number): Promise<PhoneBuildRow[]> {
  await env.DB.prepare("update cloud_phone_builds set cache_key = null where cache_key is not null and ended_at is not null and ended_at < ?").bind(now - RECORD_WITHIN_MS).run();
  return (await env.DB.prepare("select * from cloud_phone_builds where cache_key is not null and ended_at is not null and job is not null and job <> 'unknown' order by random() limit ?")
    .bind(limit).all<PhoneBuildRow>()).results ?? [];
}

/** Old rows go, a bounded number a run. */
export async function pruneBuildCache(env: Pick<CloudEnv, "DB">, now: number): Promise<void> {
  await env.DB.prepare("delete from cloud_phone_build_cache where rowid in (select rowid from cloud_phone_build_cache where created_at < ? order by created_at limit 500)")
    .bind(now - KEEP_MS).run();
}
