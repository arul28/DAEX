import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkExpoGoPhysicalCompatibility } from "./expoGoPhysicalCompat";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-expo-compat-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("expoGoPhysicalCompat contract", () => {
  it("reports SDK mismatch with actionable fallback options and caches App Store SDK version", async () => {
    const cacheDir = await makeTempDir();
    let networkCalls = 0;

    const fetchImpl: typeof fetch = async () => {
      networkCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            expoGoSdkVersion: "54.0.0",
            sdkVersions: {
              "52.0.0": { iosClientVersion: "52.0.4", iosClientUrl: "https://expo.dev/52.tar.gz" },
              "54.0.0": { iosClientVersion: "54.0.1", iosClientUrl: "https://expo.dev/54.tar.gz" },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const mismatch = await checkExpoGoPhysicalCompatibility({
      projectSdkMajor: 52,
      cacheDir,
      fetchImpl,
      now: () => 1_700_000_000_000,
    });
    expect(mismatch.compatible).toBe(false);
    expect(mismatch.projectSdk).toBe(52);
    expect(mismatch.appStoreSdk).toBe(54);
    expect(mismatch.fromCache).toBe(false);
    expect(mismatch.options.map((o) => o.id)).toEqual(["appdrop_ipa", "dev_build", "expo_upgrade"]);
    expect(networkCalls).toBe(1);

    // Second call within TTL hits disk cache and returns compatible for SDK 54 without network.
    const matched = await checkExpoGoPhysicalCompatibility({
      projectSdkMajor: 54,
      cacheDir,
      fetchImpl,
      now: () => 1_700_000_060_000,
    });
    expect(matched.compatible).toBe(true);
    expect(matched.fromCache).toBe(true);
    expect(matched.options).toEqual([]);
    expect(networkCalls).toBe(1);
  });

  it("falls back to stale disk cache cleanly when offline", async () => {
    const cacheDir = await makeTempDir();
    // Seed cache
    await checkExpoGoPhysicalCompatibility({
      projectSdkMajor: 54,
      cacheDir,
      fetchImpl: async () => new Response(JSON.stringify({ data: { expoGoSdkVersion: "54.0.0" } }), { status: 200 }),
      now: () => 1_700_000_000_000,
    });

    // Advance past TTL and fail network
    const offline = await checkExpoGoPhysicalCompatibility({
      projectSdkMajor: 53,
      cacheDir,
      maxAgeMs: 1_000,
      now: () => 1_700_000_100_000,
      fetchImpl: async () => {
        throw new Error("network down");
      },
    });
    expect(offline.compatible).toBe(false);
    expect(offline.appStoreSdk).toBe(54);
    expect(offline.offline).toBe(true);
    expect(offline.fromCache).toBe(true);
  });

  it("short-circuits before fetching Expo versions when forceNeedsDevBuild or custom native code is present", async () => {
    const cacheDir = await makeTempDir();
    let networkCalls = 0;

    // 1. forceNeedsDevBuild short-circuits with zero network requests.
    const forced = await checkExpoGoPhysicalCompatibility({
      projectSdkMajor: 54,
      forceNeedsDevBuild: true,
      cacheDir,
      fetchImpl: async () => {
        networkCalls += 1;
        return new Response(JSON.stringify({ data: { expoGoSdkVersion: "54.0.0" } }), { status: 200 });
      },
    });
    expect(forced.compatible).toBe(false);
    expect(forced.likelyNeedsDevBuild).toBe(true);
    expect(networkCalls).toBe(0);

    // 2. Project with expo-dev-client aborts a hanging network request immediately instead of stalling 8s.
    const projectDir = await makeTempDir();
    await fs.promises.writeFile(
      path.join(projectDir, "package.json"),
      JSON.stringify({ dependencies: { expo: "~54.0.0", "expo-dev-client": "~5.0.0" } }),
      "utf8",
    );
    let aborted = false;
    const startedAt = Date.now();
    const detected = await checkExpoGoPhysicalCompatibility({
      projectDir,
      cacheDir,
      fetchImpl: (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      }),
    });
    const elapsedMs = Date.now() - startedAt;
    expect(detected.compatible).toBe(false);
    expect(detected.likelyNeedsDevBuild).toBe(true);
    expect(detected.projectSdk).toBe(54);
    expect(aborted).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it("shares one in-flight iTunes lookup across concurrent callers and respects individual caller AbortSignal", async () => {
    const cacheDir = await makeTempDir();
    let fetchCalls = 0;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      await fetchGate;
      return new Response(
        JSON.stringify({ data: { expoGoSdkVersion: "54.0.0", sdkVersions: { "54.0.0": { iosClientVersion: "54.0.9" } } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const controllerA = new AbortController();
    const callerA = checkExpoGoPhysicalCompatibility({ projectSdkMajor: 54, cacheDir, fetchImpl, signal: controllerA.signal });
    const callerB = checkExpoGoPhysicalCompatibility({ projectSdkMajor: 54, cacheDir, fetchImpl });
    // Aborting caller A must NOT abort the shared lookup for caller B or return cached true.
    controllerA.abort();
    const resA = await callerA;
    expect(resA.compatible).toBe(false);
    expect(resA.appStoreSdk).toBeNull();
    releaseFetch();
    const resB = await callerB;
    expect(resB.compatible).toBe(true);
    expect(resB.appStoreSdk).toBe(54);
    expect(fetchCalls).toBe(1);
  });
});
