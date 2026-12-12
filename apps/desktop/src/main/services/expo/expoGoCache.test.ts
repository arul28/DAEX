import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureExpoGoIosApp, fetchExpoGoIosRelease } from "./expoGoCache";

const LEGACY_URL = "https://example.invalid/legacy-expo-go-2.25.1.tar.gz";
const SDK58_URL = "https://github.com/expo/expo-go-releases/releases/download/Expo-Go-58.0.7/Expo-Go-58.0.7.tar.gz";

const versionsFetch = (async () =>
  new Response(
    JSON.stringify({
      data: {
        iosUrl: LEGACY_URL,
        iosVersion: "2.25.1",
        expoGoSdkVersion: "58.0.0",
        sdkVersions: { "58.0.0": { iosClientUrl: SDK58_URL, iosClientVersion: "58.0.7" } },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )) as unknown as typeof fetch;

describe("expoGoCache", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("takes the per-SDK Simulator client, never the legacy top-level iosUrl, and uses only a complete cached release offline", async () => {
    const release = await fetchExpoGoIosRelease(58, { fetchImpl: versionsFetch });
    expect(release).toEqual({ sdkMajor: 58, sdkVersion: "58.0.0", clientVersion: "58.0.7", url: SDK58_URL });
    expect((await fetchExpoGoIosRelease(null, { fetchImpl: versionsFetch })).url).not.toBe(LEGACY_URL);
    await expect(fetchExpoGoIosRelease(12, { fetchImpl: versionsFetch })).rejects.toMatchObject({ code: "unknown_sdk" });

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-expo-go-"));
    dirs.push(cacheDir);
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    // A release folder without its `.complete` sentinel is half-written and must not be handed out.
    const halfWritten = path.join(cacheDir, "ios", "sdk-58", "58.0.7", "ExpoGo-58.0.7.app");
    fs.mkdirSync(halfWritten, { recursive: true });
    fs.writeFileSync(path.join(halfWritten, "Info.plist"), "host.exp.Exponent");
    await expect(ensureExpoGoIosApp(58, { cacheDir, fetchImpl: offline })).rejects.toMatchObject({ code: "offline_no_cache" });

    fs.writeFileSync(path.join(cacheDir, "ios", "sdk-58", "58.0.7", ".complete"), "");
    const cached = await ensureExpoGoIosApp(58, { cacheDir, fetchImpl: offline });
    expect(cached).toMatchObject({ clientVersion: "58.0.7", offline: true, fromCache: true, appPath: halfWritten });
  });
});
