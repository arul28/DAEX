import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { downloadToolTarball } from "../../../../../ade-cli/src/services/tools/download";
import { extractArchive } from "../../../../../ade-cli/src/services/tools/extract";
import { acquireToolLock } from "../../../../../ade-cli/src/services/tools/lock";
import { resolveMachineAdeDir } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { BRAND } from "../../../shared/brand";
import { compareTextNatural } from "../../../shared/formatting";
import type { Logger } from "../logging/logger";
import { expoSdkVersionKey, readJsonOrNull } from "./expoProjectDetect";

/**
 * Expo Go for the iOS Simulator, downloaded once per Expo Go release and kept
 * in the machine cache, ready for `xcrun simctl install` or a cloud iPhone.
 *
 * Where the build comes from: `GET api.expo.dev/v2/versions/latest`, then
 * `data.sdkVersions["<N>.0.0"].iosClientUrl` / `iosClientVersion`. The
 * top-level `iosUrl` / `iosVersion` are the legacy Expo Go 2.x client and are
 * never used. The archive is a universal (arm64 + x86_64) Simulator build
 * whose files sit at the archive's root, with no `.app` folder around them,
 * so it is unpacked into a folder named `ExpoGo-<version>.app`.
 *
 * Layout under the cache folder (`<machine DAEX home>/cache/expo-go`):
 *
 *   ios/sdk-58/58.0.7/ExpoGo-58.0.7.app/    the app, ready to install
 *   ios/sdk-58/58.0.7/Expo-Go-58.0.7.tar.gz  the archive as downloaded
 *   ios/sdk-58/58.0.7/meta.json              version, URL, time
 *   ios/sdk-58/58.0.7/.complete               written last; no sentinel = not usable
 *   ios/sdk-58/latest.json                    which release the API named, and when
 *
 * A release is staged in a fresh folder and renamed into place whole, so a
 * crash, a second DAEX process or a concurrent call never sees half an app.
 * Calls in one process for the same SDK share one download. When the API
 * cannot be reached, the newest complete cached release of that SDK is used.
 */

export const EXPO_GO_IOS_BUNDLE_ID = "host.exp.Exponent";
export const EXPO_VERSIONS_URL = "https://api.expo.dev/v2/versions/latest";

/** How long a cached answer from the versions API is trusted before asking again. */
export const EXPO_GO_RELEASE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const VERSIONS_FETCH_TIMEOUT_MS = 10_000;
const COMPLETE_SENTINEL = ".complete";
const STAGING_DIR = ".staging";
const LOCK_DIR = ".locks";
const DOWNLOAD_HOSTS = [
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "expo.dev",
  "api.expo.dev",
] as const;

export type ExpoGoIosRelease = {
  sdkMajor: number;
  /** The API's key for the SDK, e.g. `58.0.0`. */
  sdkVersion: string;
  /** Expo Go's own version, e.g. `58.0.7`. */
  clientVersion: string;
  url: string;
};

export type ExpoGoIosApp = ExpoGoIosRelease & {
  /** The unpacked `ExpoGo-<version>.app` folder, for `simctl install` / `daex apple install --app`. */
  appPath: string;
  /** The `.tar.gz` as downloaded (flat: no `.app` folder inside). */
  archivePath: string;
  bundleIdentifier: typeof EXPO_GO_IOS_BUNDLE_ID;
  /** True when no download happened. */
  fromCache: boolean;
  /** True when the versions API could not be reached and a cached release was used. */
  offline: boolean;
};

export type ExpoGoCacheOptions = {
  /** Defaults to {@link defaultExpoGoCacheDir}. */
  cacheDir?: string;
  /** Ask the versions API when the cached answer is older than this. 0 always asks. Default 24 h. */
  maxAgeMs?: number;
  fetchImpl?: typeof fetch;
  versionsUrl?: string;
  /** Download progress, for a status row. */
  onProgress?: (progress: { receivedBytes: number; totalBytes: number | null }) => void;
  now?: () => number;
  logger?: Logger;
};

type CachedRelease = { clientVersion: string; url: string; sdkVersion: string; checkedAt: number };

export class ExpoGoCacheError extends Error {
  constructor(
    message: string,
    readonly code: "unknown_sdk" | "no_ios_client" | "offline_no_cache" | "bad_archive" | "bad_response",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ExpoGoCacheError";
  }
}

/** `<machine DAEX home>/cache/expo-go`; follows `ADE_HOME`. */
export function defaultExpoGoCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveMachineAdeDir(env), "cache", "expo-go");
}

const sdkDir = (cacheDir: string, sdkMajor: number) => path.join(cacheDir, "ios", `sdk-${sdkMajor}`);
const appName = (clientVersion: string) => `ExpoGo-${clientVersion}.app`;
const archiveName = (clientVersion: string) => `Expo-Go-${clientVersion}.tar.gz`;
const SAFE_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

async function exists(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fs.promises.rename(temp, file);
}

/** The cached app for one release, when its sentinel and Info.plist are both there. */
async function completeCachedApp(cacheDir: string, release: ExpoGoIosRelease): Promise<{ appPath: string; archivePath: string } | null> {
  const versionDir = path.join(sdkDir(cacheDir, release.sdkMajor), release.clientVersion);
  const appPath = path.join(versionDir, appName(release.clientVersion));
  const complete = await Promise.all([
    exists(path.join(versionDir, COMPLETE_SENTINEL)),
    exists(path.join(appPath, "Info.plist")),
  ]);
  return complete.every(Boolean) ? { appPath, archivePath: path.join(versionDir, archiveName(release.clientVersion)) } : null;
}

/** Orders `major.minor.patch[-pre]` versions; a prerelease sorts below its release (`58.0.7-beta.1` < `58.0.7`). */
function compareVersions(a: string, b: string): number {
  const parse = (version: string) => {
    const [core = "", pre] = version.split(/[-+]/, 2);
    return { parts: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre: pre ?? null };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (pa.parts[index] ?? 0) - (pb.parts[index] ?? 0);
    if (diff) return diff;
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return compareTextNatural(pa.pre, pb.pre);
}

/** The newest complete cached release of an SDK, for when the API is out of reach. */
async function newestCachedRelease(cacheDir: string, sdkMajor: number): Promise<ExpoGoIosRelease | null> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(sdkDir(cacheDir, sdkMajor));
  } catch {
    return null;
  }
  const versions = entries.filter((entry) => SAFE_VERSION.test(entry)).sort(compareVersions).reverse();
  for (const clientVersion of versions) {
    const meta = await readJsonOrNull<{ url?: unknown }>(path.join(sdkDir(cacheDir, sdkMajor), clientVersion, "meta.json"));
    const release: ExpoGoIosRelease = {
      sdkMajor,
      sdkVersion: expoSdkVersionKey(sdkMajor),
      clientVersion,
      url: typeof meta?.url === "string" ? meta.url : "",
    };
    if (await completeCachedApp(cacheDir, release)) return release;
  }
  return null;
}

/** The newest SDK with any complete cached release, for an unpinned project with no network. */
async function newestCachedSdk(cacheDir: string): Promise<number | null> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(path.join(cacheDir, "ios"));
  } catch {
    return null;
  }
  const majors = entries
    .map((entry) => /^sdk-(\d+)$/.exec(entry)?.[1])
    .filter((major): major is string => Boolean(major))
    .map(Number)
    .sort((a, b) => b - a);
  for (const major of majors) {
    if (await newestCachedRelease(cacheDir, major)) return major;
  }
  return null;
}

type VersionsResponse = {
  data?: {
    expoGoSdkVersion?: unknown;
    sdkVersions?: Record<string, { iosClientUrl?: unknown; iosClientVersion?: unknown } | undefined>;
  };
};

/**
 * Asks the versions API which Expo Go release serves an SDK (`null`: the SDK
 * the current Expo Go targets). Never reads the legacy top-level `iosUrl`.
 */
export async function fetchExpoGoIosRelease(
  sdkMajor: number | null,
  options: Pick<ExpoGoCacheOptions, "fetchImpl" | "versionsUrl"> = {},
): Promise<ExpoGoIosRelease> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(options.versionsUrl ?? EXPO_VERSIONS_URL, {
    headers: { accept: "application/json", "user-agent": `${BRAND.NAME} (Expo Go cache)` },
    signal: AbortSignal.timeout(VERSIONS_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new ExpoGoCacheError(`The Expo versions API answered HTTP ${response.status}.`, "bad_response");
  const body = (await response.json()) as VersionsResponse;
  const sdkVersions = body.data?.sdkVersions;
  if (!sdkVersions || typeof sdkVersions !== "object") {
    throw new ExpoGoCacheError("The Expo versions API answer has no sdkVersions.", "bad_response");
  }
  let major = sdkMajor;
  if (major === null) {
    const fromApi = typeof body.data?.expoGoSdkVersion === "string" ? Number.parseInt(body.data.expoGoSdkVersion, 10) : NaN;
    if (!Number.isSafeInteger(fromApi) || fromApi <= 0) {
      throw new ExpoGoCacheError("The Expo versions API does not say which SDK Expo Go targets.", "bad_response");
    }
    major = fromApi;
  }
  const sdkVersion = expoSdkVersionKey(major);
  const entry = sdkVersions[sdkVersion];
  if (!entry) {
    const known = Object.keys(sdkVersions).map((key) => Number.parseInt(key, 10)).filter(Number.isFinite).sort((a, b) => a - b);
    throw new ExpoGoCacheError(
      `Expo SDK ${major} is not a release Expo knows (known: ${known.slice(-6).join(", ")}).`,
      "unknown_sdk",
    );
  }
  const url = entry.iosClientUrl;
  const clientVersion = entry.iosClientVersion;
  if (typeof url !== "string" || typeof clientVersion !== "string" || !url.startsWith("https://") || !SAFE_VERSION.test(clientVersion)) {
    throw new ExpoGoCacheError(`Expo does not publish an iOS Simulator Expo Go for SDK ${major}.`, "no_ios_client");
  }
  return { sdkMajor: major, sdkVersion, clientVersion, url };
}

/**
 * A flat archive unpacks straight into the `.app` folder. Should Expo ever
 * wrap it in one `.app` folder, that folder's contents move up instead, so the
 * result is always `<appPath>/Info.plist`.
 */
async function normalizeAppFolder(appPath: string): Promise<void> {
  if (await exists(path.join(appPath, "Info.plist"))) return;
  const entries = (await fs.promises.readdir(appPath)).filter((entry) => entry !== ".DS_Store" && !entry.startsWith("._"));
  const wrapped = entries.length === 1 && entries[0]!.endsWith(".app") ? path.join(appPath, entries[0]!) : null;
  if (!wrapped || !(await exists(path.join(wrapped, "Info.plist")))) {
    throw new ExpoGoCacheError("The Expo Go archive has no Info.plist; it is not an app.", "bad_archive");
  }
  const holding = `${appPath}.wrapped-${randomUUID()}`;
  await fs.promises.rename(wrapped, holding);
  await fs.promises.rm(appPath, { recursive: true, force: true });
  await fs.promises.rename(holding, appPath);
}

/** Info.plist (binary or XML) names Expo Go's bundle identifier as a plain ASCII string either way. */
async function assertExpoGoInfoPlist(appPath: string): Promise<void> {
  const plist = await fs.promises.readFile(path.join(appPath, "Info.plist"));
  if (!plist.includes(Buffer.from(EXPO_GO_IOS_BUNDLE_ID, "ascii"))) {
    throw new ExpoGoCacheError(`The downloaded app is not Expo Go (its Info.plist does not name ${EXPO_GO_IOS_BUNDLE_ID}).`, "bad_archive");
  }
}

async function downloadRelease(cacheDir: string, release: ExpoGoIosRelease, options: ExpoGoCacheOptions): Promise<{ appPath: string; archivePath: string }> {
  const parent = sdkDir(cacheDir, release.sdkMajor);
  const versionDir = path.join(parent, release.clientVersion);
  const staging = path.join(cacheDir, STAGING_DIR, `${release.clientVersion}-${process.pid}-${randomUUID()}`);
  try {
    await fs.promises.mkdir(staging, { recursive: true });
    const archivePath = path.join(staging, archiveName(release.clientVersion));
    await downloadToolTarball(release.url, archivePath, {
      allowedHosts: DOWNLOAD_HOSTS,
      onProgress: options.onProgress,
    });
    const appPath = path.join(staging, appName(release.clientVersion));
    await extractArchive(archivePath, appPath, { archive: "tar.gz", stripComponents: 0 });
    await normalizeAppFolder(appPath);
    await assertExpoGoInfoPlist(appPath);
    await fs.promises.writeFile(
      path.join(staging, "meta.json"),
      `${JSON.stringify({ ...release, bundleIdentifier: EXPO_GO_IOS_BUNDLE_ID, downloadedAt: new Date((options.now ?? Date.now)()).toISOString() }, null, 2)}\n`,
    );
    await fs.promises.writeFile(path.join(staging, COMPLETE_SENTINEL), "");

    await fs.promises.mkdir(parent, { recursive: true });
    // A folder left without its sentinel (a crash before this rename existed, a hand edit) is not a release.
    if ((await exists(versionDir)) && !(await completeCachedApp(cacheDir, release))) {
      await fs.promises.rm(versionDir, { recursive: true, force: true });
    }
    try {
      await fs.promises.rename(staging, versionDir);
    } catch (error) {
      // Another process finished the same release first: theirs is as good as ours.
      const code = (error as NodeJS.ErrnoException).code;
      if (!(code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM") || !(await completeCachedApp(cacheDir, release))) throw error;
    }
    const placed = await completeCachedApp(cacheDir, release);
    if (!placed) throw new ExpoGoCacheError("Expo Go was unpacked but did not land in the cache.", "bad_archive");
    return placed;
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

function releaseIsCompleteSync(cacheDir: string, release: ExpoGoIosRelease): boolean {
  const versionDir = path.join(sdkDir(cacheDir, release.sdkMajor), release.clientVersion);
  return fs.existsSync(path.join(versionDir, COMPLETE_SENTINEL)) && fs.existsSync(path.join(versionDir, appName(release.clientVersion), "Info.plist"));
}

/**
 * {@link downloadRelease} under a cross-process lock per release, so two DAEX
 * processes never remove or replace each other's copy. A process that waited
 * and finds the release finished uses it without touching it.
 */
async function downloadReleaseLocked(cacheDir: string, release: ExpoGoIosRelease, options: ExpoGoCacheOptions): Promise<{ appPath: string; archivePath: string }> {
  const lock = await acquireToolLock({
    lockPath: path.join(cacheDir, LOCK_DIR, `ios-sdk-${release.sdkMajor}-${release.clientVersion}.lock`),
    isSatisfied: () => releaseIsCompleteSync(cacheDir, release),
  });
  if (lock.kind === "satisfied") {
    const done = await completeCachedApp(cacheDir, release);
    if (done) return done;
    throw new ExpoGoCacheError(`Another ${BRAND.NAME} process finished Expo Go, but it is not in the cache.`, "bad_archive");
  }
  try {
    return (await completeCachedApp(cacheDir, release)) ?? (await downloadRelease(cacheDir, release, options));
  } finally {
    await lock.release();
  }
}

async function ensure(sdkMajor: number | null, options: ExpoGoCacheOptions): Promise<ExpoGoIosApp> {
  const cacheDir = path.resolve(options.cacheDir ?? defaultExpoGoCacheDir());
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? EXPO_GO_RELEASE_CHECK_INTERVAL_MS;
  const result = (release: ExpoGoIosRelease, paths: { appPath: string; archivePath: string }, fromCache: boolean, offline: boolean): ExpoGoIosApp => ({
    ...release,
    ...paths,
    bundleIdentifier: EXPO_GO_IOS_BUNDLE_ID,
    fromCache,
    offline,
  });

  // Fresh answer on disk and its release complete: no network at all.
  if (sdkMajor !== null) {
    const latest = await readJsonOrNull<CachedRelease>(path.join(sdkDir(cacheDir, sdkMajor), "latest.json"));
    if (latest && SAFE_VERSION.test(latest.clientVersion) && now() - latest.checkedAt < maxAgeMs) {
      const release: ExpoGoIosRelease = { sdkMajor, sdkVersion: latest.sdkVersion, clientVersion: latest.clientVersion, url: latest.url };
      const cached = await completeCachedApp(cacheDir, release);
      if (cached) return result(release, cached, true, false);
    }
  }

  let release: ExpoGoIosRelease;
  try {
    release = await fetchExpoGoIosRelease(sdkMajor, options);
  } catch (error) {
    // An SDK the API says does not exist will not appear offline either.
    if (error instanceof ExpoGoCacheError && (error.code === "unknown_sdk" || error.code === "no_ios_client")) throw error;
    const major = sdkMajor ?? (await newestCachedSdk(cacheDir));
    const fallback = major === null ? null : await newestCachedRelease(cacheDir, major);
    const paths = fallback ? await completeCachedApp(cacheDir, fallback) : null;
    options.logger?.warn("expo_go.versions_unreachable", {
      sdkMajor,
      usingCached: fallback?.clientVersion ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
    if (fallback && paths) return result(fallback, paths, true, true);
    throw new ExpoGoCacheError(
      `Could not reach Expo to find Expo Go${sdkMajor === null ? "" : ` for SDK ${sdkMajor}`}, and none is cached yet (${error instanceof Error ? error.message : String(error)}).`,
      "offline_no_cache",
      { cause: error },
    );
  }

  const cached = await completeCachedApp(cacheDir, release);
  const paths = cached ?? (await downloadReleaseLocked(cacheDir, release, options));
  await fs.promises.mkdir(sdkDir(cacheDir, release.sdkMajor), { recursive: true });
  await writeJsonAtomic(path.join(sdkDir(cacheDir, release.sdkMajor), "latest.json"), {
    clientVersion: release.clientVersion,
    url: release.url,
    sdkVersion: release.sdkVersion,
    checkedAt: now(),
  } satisfies CachedRelease);
  return result(release, paths, Boolean(cached), false);
}

const inFlight = new Map<string, Promise<ExpoGoIosApp>>();

/**
 * The Expo Go Simulator app for an SDK major (`null`: the SDK Expo Go
 * currently targets), downloading and unpacking it on first use. Concurrent
 * calls for the same cache and SDK share one download.
 */
export function ensureExpoGoIosApp(sdkMajor: number | null, options: ExpoGoCacheOptions = {}): Promise<ExpoGoIosApp> {
  if (sdkMajor !== null && (!Number.isSafeInteger(sdkMajor) || sdkMajor <= 0)) {
    return Promise.reject(new ExpoGoCacheError(`${String(sdkMajor)} is not an Expo SDK version.`, "unknown_sdk"));
  }
  const key = `${path.resolve(options.cacheDir ?? defaultExpoGoCacheDir())}\0${sdkMajor ?? "current"}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const started = ensure(sdkMajor, options).finally(() => inFlight.delete(key));
  inFlight.set(key, started);
  return started;
}
