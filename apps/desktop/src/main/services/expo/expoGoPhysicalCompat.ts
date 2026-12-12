import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../../shared/brand";
import { defaultExpoGoCacheDir, EXPO_VERSIONS_URL } from "./expoGoCache";
import { detectExpoProject, readJsonOrNull } from "./expoProjectDetect";

/**
 * App Store Expo Go SDK compatibility checker for physical iPhones.
 *
 * Unlike iOS Simulators (which can install archived `ExpoGo-<sdk>.app` builds
 * from `expoGoCache.ts`), a physical iPhone can ONLY install the single current
 * Expo Go build distributed on Apple's App Store, which strictly supports one
 * Expo SDK major at a time (`data.expoGoSdkVersion` from Expo's versions API).
 */

export const APP_STORE_EXPO_GO_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const VERSIONS_FETCH_TIMEOUT_MS = 8_000;
const CACHE_FILENAME = "appstore-expo-go-sdk.json";

export type ExpoGoCompatOptionId = "dev_build" | "appdrop_ipa" | "expo_upgrade";

export type ExpoGoCompatOption = {
  id: ExpoGoCompatOptionId;
  label: string;
  command: string;
  description: string;
};

export type ExpoGoPhysicalCompatResult = {
  compatible: boolean;
  projectSdk: number | null;
  appStoreSdk: number | null;
  reason: string;
  options: ExpoGoCompatOption[];
  fromCache: boolean;
  offline: boolean;
  likelyNeedsDevBuild?: boolean;
};

export type ExpoGoPhysicalCompatOptions = {
  /** Override project SDK major (still runs project detection when `projectDir` is supplied). */
  projectSdkMajor?: number | null;
  /** Project folder used for static Expo SDK & native-code detection. */
  projectDir?: string | null;
  /** Set when Metro or preview routing already determined this app requires a custom dev build. */
  forceNeedsDevBuild?: boolean;
  cacheDir?: string;
  maxAgeMs?: number;
  fetchImpl?: typeof fetch;
  versionsUrl?: string;
  now?: () => number;
  /** Optional cancellation signal for callers that short-circuit before the network request finishes. */
  signal?: AbortSignal;
};

type CachedAppStoreSdk = {
  appStoreSdk: number;
  checkedAt: number;
};

type ExpoVersionsApiBody = {
  data?: {
    expoGoSdkVersion?: unknown;
    sdkVersions?: Record<string, { iosClientVersion?: unknown; iosClientUrl?: unknown } | undefined>;
  };
};

const inFlightByKey = new Map<string, Promise<{ appStoreSdk: number; fromCache: boolean; offline: boolean }>>();

function parseMajor(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return null;
  const match = /^v?(\d+)/.exec(raw.trim());
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Extracts the current App Store Expo Go SDK major from Expo's `/v2/versions/latest` response. */
export function parseAppStoreExpoGoSdkMajor(body: unknown): number | null {
  const data = (body as ExpoVersionsApiBody | null | undefined)?.data;
  if (!data || typeof data !== "object") return null;
  const direct = parseMajor(data.expoGoSdkVersion);
  if (direct !== null) return direct;
  const sdkVersions = data.sdkVersions;
  if (!sdkVersions || typeof sdkVersions !== "object") return null;
  let newest: number | null = null;
  for (const [key, entry] of Object.entries(sdkVersions)) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.iosClientVersion !== "string" && typeof entry.iosClientUrl !== "string") continue;
    const major = parseMajor(key);
    if (major !== null && (newest === null || major > newest)) newest = major;
  }
  return newest;
}

async function writeCacheAtomic(file: string, entry: CachedAppStoreSdk): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  await fs.promises.rename(tmp, file);
}

/**
 * Fetches (and caches) the current Expo SDK major supported by the App Store
 * Expo Go iOS app. Falls back to the last cached value when offline.
 */
export async function fetchAppStoreExpoGoSdkMajor(
  options: Pick<ExpoGoPhysicalCompatOptions, "cacheDir" | "maxAgeMs" | "fetchImpl" | "versionsUrl" | "now" | "signal"> = {},
): Promise<{ appStoreSdk: number; fromCache: boolean; offline: boolean } | null> {
  const cacheDir = path.resolve(options.cacheDir ?? defaultExpoGoCacheDir());
  const cacheFile = path.join(cacheDir, CACHE_FILENAME);
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? APP_STORE_EXPO_GO_CACHE_TTL_MS;

  const cached = await readJsonOrNull<CachedAppStoreSdk>(cacheFile);
  const validCache =
    cached
    && typeof cached.appStoreSdk === "number"
    && Number.isSafeInteger(cached.appStoreSdk)
    && cached.appStoreSdk > 0
    && typeof cached.checkedAt === "number"
    && Number.isFinite(cached.checkedAt)
      ? cached
      : null;

  if (validCache && maxAgeMs > 0 && now() - validCache.checkedAt < maxAgeMs) {
    return { appStoreSdk: validCache.appStoreSdk, fromCache: true, offline: false };
  }

  if (options.signal?.aborted) {
    return null;
  }

  const raceWithSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve, reject) => {
      const onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };

  const key = `${cacheFile}|${options.versionsUrl ?? EXPO_VERSIONS_URL}`;
  const shareInFlight = !options.fetchImpl;
  let fetchPromise = shareInFlight ? inFlightByKey.get(key) : undefined;
  const createdShared = !fetchPromise;
  if (!fetchPromise) {
    const timeoutSignal = AbortSignal.timeout(VERSIONS_FETCH_TIMEOUT_MS);
    // Shared fetches use only the timeout signal so one waiter cancelling never aborts sibling waiters;
    // injected `fetchImpl` calls compose the waiter's signal directly so hanging test mocks cancel cleanly.
    const fetchSignal = !shareInFlight && options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;
    fetchPromise = (async (): Promise<{ appStoreSdk: number; fromCache: boolean; offline: boolean }> => {
      const fetchImpl = options.fetchImpl ?? fetch;
      const response = await fetchImpl(options.versionsUrl ?? EXPO_VERSIONS_URL, {
        headers: { accept: "application/json", "user-agent": `${BRAND.NAME} (Expo Go compat)` },
        signal: fetchSignal,
      });
      if (!response.ok) {
        throw new Error(`Expo versions API returned HTTP ${response.status}`);
      }
      const parsed = parseAppStoreExpoGoSdkMajor(await response.json());
      if (parsed === null) {
        throw new Error("Expo versions API response did not include an App Store Expo Go SDK version.");
      }
      await writeCacheAtomic(cacheFile, { appStoreSdk: parsed, checkedAt: now() }).catch(() => undefined);
      return { appStoreSdk: parsed, fromCache: false, offline: false };
    })();
    if (shareInFlight) {
      inFlightByKey.set(key, fetchPromise);
      void fetchPromise.finally(() => {
        if (inFlightByKey.get(key) === fetchPromise) {
          inFlightByKey.delete(key);
        }
      }).catch(() => undefined);
    }
  }

  try {
    return await raceWithSignal(fetchPromise, options.signal);
  } catch {
    if (options.signal?.aborted) return null;
    if (validCache) {
      return { appStoreSdk: validCache.appStoreSdk, fromCache: true, offline: true };
    }
    return null;
  } finally {
    if (createdShared && !shareInFlight && inFlightByKey.get(key) === fetchPromise) {
      inFlightByKey.delete(key);
    }
  }
}

function buildMismatchOptions(appStoreSdk: number | null): ExpoGoCompatOption[] {
  const options: ExpoGoCompatOption[] = [
    {
      id: "appdrop_ipa",
      label: "Install standalone build via AppDrop ($0)",
      command: `${BRAND.CLI} apple share`,
      description: "Builds an unsigned ARM64 .ipa (no Apple Developer account required) and creates a 1-tap AppDrop install link for your iPhone.",
    },
    {
      id: "dev_build",
      label: "Build & run directly on your iPhone (Mac)",
      command: `${BRAND.CLI} apple run --on my-iphone`,
      description: "Compiles a custom dev build onto your attached or Wi-Fi paired iPhone.",
    },
  ];
  if (appStoreSdk !== null) {
    options.push({
      id: "expo_upgrade",
      label: `Upgrade project to Expo SDK ${appStoreSdk}`,
      command: `npx expo install expo@^${appStoreSdk}.0.0 && npx expo install --fix`,
      description: `Matches the App Store Expo Go app (SDK ${appStoreSdk}) so 1-tap Expo Go preview works directly on your iPhone.`,
    });
  }
  return options;
}

function buildNonExpoResult(): ExpoGoPhysicalCompatResult {
  return {
    compatible: false,
    projectSdk: null,
    appStoreSdk: null,
    reason: "This project is not an Expo app, so it cannot run in Expo Go.",
    options: [
      {
        id: "appdrop_ipa",
        label: "Install standalone build via AppDrop ($0)",
        command: `${BRAND.CLI} apple share`,
        description: "Builds an unsigned ARM64 .ipa and shares a 1-tap iPhone install link via AppDrop.",
      },
      {
        id: "dev_build",
        label: "Run directly on your iPhone (Mac)",
        command: `${BRAND.CLI} apple run --on my-iphone`,
        description: "Builds and installs directly onto your attached physical iPhone.",
      },
    ],
    fromCache: false,
    offline: false,
    likelyNeedsDevBuild: true,
  };
}

function buildDevBuildResult(
  projectSdk: number | null,
  appStoreSdk: number | null = null,
  fromCache = false,
  offline = false,
): ExpoGoPhysicalCompatResult {
  return {
    compatible: false,
    projectSdk,
    appStoreSdk,
    reason: "This Expo project includes custom native code or expo-dev-client, which Expo Go on a physical iPhone cannot load.",
    options: buildMismatchOptions(null),
    fromCache,
    offline,
    likelyNeedsDevBuild: true,
  };
}

/**
 * Checks whether an Expo project can open in the App Store Expo Go app on a
 * physical iPhone. Returns structured compatibility + actionable fallback options.
 */
export async function checkExpoGoPhysicalCompatibility(
  options: ExpoGoPhysicalCompatOptions,
): Promise<ExpoGoPhysicalCompatResult> {
  let projectSdk = options.projectSdkMajor ?? null;
  let likelyNeedsDevBuild = options.forceNeedsDevBuild === true;

  // Short-circuit before any network fetch when the caller already knows a custom dev build is required.
  if (likelyNeedsDevBuild) {
    if (options.projectDir) {
      const detected = await detectExpoProject(options.projectDir);
      if (!detected.isExpo) return buildNonExpoResult();
      if (projectSdk === null) projectSdk = detected.sdkMajor;
    }
    return buildDevBuildResult(projectSdk);
  }

  let latest: { appStoreSdk: number; fromCache: boolean; offline: boolean } | null;
  if (options.projectDir) {
    // Run local project detection and App Store SDK lookup in parallel, composing any caller signal
    // so aborting on non-Expo or custom native code never overwrites caller cancellation.
    const fetchAbort = new AbortController();
    const composedSignal = options.signal ? AbortSignal.any([options.signal, fetchAbort.signal]) : fetchAbort.signal;
    const detectPromise = detectExpoProject(options.projectDir);
    const latestPromise = fetchAppStoreExpoGoSdkMajor({ ...options, signal: composedSignal });
    void latestPromise.catch(() => null);

    const detected = await detectPromise;
    if (!detected.isExpo) {
      fetchAbort.abort();
      return buildNonExpoResult();
    }
    if (projectSdk === null) projectSdk = detected.sdkMajor;
    likelyNeedsDevBuild = likelyNeedsDevBuild || detected.likelyNeedsDevBuild;
    if (likelyNeedsDevBuild) {
      fetchAbort.abort();
      return buildDevBuildResult(projectSdk);
    }

    latest = await latestPromise;
  } else {
    latest = await fetchAppStoreExpoGoSdkMajor(options);
  }

  const appStoreSdk = latest?.appStoreSdk ?? null;
  const fromCache = latest?.fromCache ?? false;
  const offline = latest?.offline ?? (latest === null);

  if (projectSdk === null) {
    return {
      compatible: false,
      projectSdk: null,
      appStoreSdk,
      reason: "Could not determine this project's Expo SDK version from package.json or node_modules.",
      options: buildMismatchOptions(appStoreSdk),
      fromCache,
      offline,
    };
  }

  if (appStoreSdk === null) {
    return {
      compatible: false,
      projectSdk,
      appStoreSdk: null,
      reason: `Could not reach Expo's versions API to verify whether Expo SDK ${projectSdk} matches the App Store Expo Go app.`,
      options: buildMismatchOptions(null),
      fromCache,
      offline: true,
    };
  }

  if (projectSdk !== appStoreSdk) {
    const direction = projectSdk < appStoreSdk ? "older than" : "newer than";
    return {
      compatible: false,
      projectSdk,
      appStoreSdk,
      reason: `This project uses Expo SDK ${projectSdk}, which is ${direction} the App Store Expo Go app (SDK ${appStoreSdk}). Simulators can install older Expo Go builds, but physical iPhones can only run App Store Expo Go (SDK ${appStoreSdk}).`,
      options: buildMismatchOptions(appStoreSdk),
      fromCache,
      offline,
    };
  }

  return {
    compatible: true,
    projectSdk,
    appStoreSdk,
    reason: `Expo SDK ${projectSdk} matches the current App Store Expo Go app.`,
    options: [],
    fromCache,
    offline,
  };
}
