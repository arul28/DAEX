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
});
