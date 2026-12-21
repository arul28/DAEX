import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const sentryCaptureMock = vi.fn();
vi.mock("../../../shared/sentry/capture", () => ({
  captureError: (...args: unknown[]) => sentryCaptureMock(...args),
  addSentryBreadcrumb: () => {},
  sendSentryLog: () => {},
}));

import {
  captureLayerFailure,
  checkAndStageFastLayer,
  resetIncompatibleOfferCacheForTests,
  resetTransientLayerFailureStateForTests,
} from "./fastLayerUpdate";
import {
  reportLayerTelemetryToAnalytics,
  reportLayerTelemetryToSentry,
  resetLayerTelemetryDedupeForTests,
} from "./layerTelemetry";
import { stageLayerOffer } from "../shared/layers/layerApplier";
import {
  buildLayerReleaseFixture,
  createFixtureFetch,
  createLayerSigner,
  fixtureBuiltinCompat,
  fixtureRuntimeEnv,
} from "../shared/layers/layerRelease.testFixtures";
import type { LayerPublicKeySet } from "../shared/layers/types";

const tempDirs: string[] = [];

afterEach(() => {
  sentryCaptureMock.mockReset();
  resetIncompatibleOfferCacheForTests();
  resetTransientLayerFailureStateForTests();
  resetLayerTelemetryDedupeForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("fastLayerUpdate & layerTelemetry contracts", () => {
  async function assertIncompatibleGateCached(tc: {
    platform: "win32" | "darwin";
    shellVersion: string;
    offerVersion: string;
    seq: number;
    releaseShellCompat: { minShellVersion?: string; shellNativeHash: string };
    builtinNativeHash: string;
    expectedReason: string;
  }): Promise<void> {
    const layersRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fast-layer-cache-"));
    tempDirs.push(layersRootDir);

    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const keySet: LayerPublicKeySet = { active: publicPem };
    const layerId = `${tc.seq}-layer01`;

    const releaseBody = JSON.stringify({
      schema: 1,
      appId: "daex",
      platform: tc.platform,
      platforms: ["darwin", "win32"],
      kind: "renderer_only",
      version: tc.offerVersion,
      seq: tc.seq,
      keyId: "active",
      shellCompat: {
        ...tc.releaseShellCompat,
        abiHash: "abi-1",
        schemaFingerprint: "schema-1",
        dbCompat: 1,
        syncProtocol: { version: 3, minSupported: 2 },
      },
      components: {
        desktop: {
          layerId,
          tarSha256: "a".repeat(64),
          tarSize: 100,
          full: { url: "https://updates.ade-app.dev/layer.tar.zst", sha256: "b".repeat(64), size: 50 },
          patches: [],
        },
        brain: null,
      },
      media: null,
    });
    const sigBase64 = crypto.sign(null, Buffer.from(releaseBody, "utf8"), privateKey).toString("base64");

    const fetchArtifact = vi.fn(async (url: string) => {
      if (url.endsWith(".sig")) return new Response(sigBase64, { status: 200 });
      if (url.endsWith("layer-release.json")) return new Response(releaseBody, { status: 200 });
      throw new Error(`Unexpected archive download: ${url}`);
    });
    const fetchOffer = vi.fn(async () => ({
      kind: "ok" as const,
      version: tc.offerVersion,
      layerOffer: {
        schema: 1,
        kind: "renderer_only",
        version: tc.offerVersion,
        seq: tc.seq,
        releaseUrl: "https://updates.ade-app.dev/layer-release.json",
        signatureUrl: "https://updates.ade-app.dev/layer-release.json.sig",
        layerId,
        downloadBytes: 50,
      },
    }));

    const deps = {
      surface: "desktop" as const,
      platform: tc.platform,
      trafficCopBaseUrl: "https://updates.ade-app.dev",
      auth: { accessToken: "tok", machineId: "m1" },
      track: "beta" as const,
      effectiveVersion: tc.shellVersion,
      shellVersion: tc.shellVersion,
      activeLayerIds: { desktop: null, brain: null },
      layersRootDir,
      layerRuntime: {
        keySet,
        builtinShellCompat: {
          schema: 1 as const,
          shellVersion: tc.shellVersion,
          shellNativeHash: tc.builtinNativeHash,
          abiHash: "abi-1",
          schemaFingerprint: "schema-1",
          dbCompat: 1,
          syncProtocol: { version: 3, minSupported: 2 },
          electronVersion: "44.0.0",
          modulesAbi: "140",
        },
        runtimeEnv: {
          shellVersion: tc.shellVersion,
          shellNativeHash: tc.builtinNativeHash,
          abiHash: "abi-1",
          requireShellCompatHashes: true,
        },
      },
      fetchOffer,
      fetchArtifact,
    };

    const first = await checkAndStageFastLayer(deps);
    expect(first).toEqual({ kind: "fallback", stage: "gate", reason: tc.expectedReason });
    expect(fetchArtifact).toHaveBeenCalledTimes(2);
    expect(sentryCaptureMock).not.toHaveBeenCalled();

    // Second check hits the incompatible-offer cache and avoids re-downloading the release.
    const second = await checkAndStageFastLayer(deps);
    expect(second).toEqual({ kind: "fallback", stage: "gate", reason: tc.expectedReason });
    expect(fetchArtifact).toHaveBeenCalledTimes(2);
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  }

  it("keeps the shell_native_hash_mismatch gate intact, avoids Sentry spam, and caches incompatible offers", async () => {
    await assertIncompatibleGateCached({
      platform: "win32",
      shellVersion: "1.0.0-beta.9",
      offerVersion: "1.0.0-beta.10",
      seq: 10,
      releaseShellCompat: { shellNativeHash: "native-other-shell-hash" },
      builtinNativeHash: "native-this-windows-shell",
      expectedReason: "shell_native_hash_mismatch",
    });
  });

  it("gates shell_too_old before downloading tar archives, avoids Sentry spam, and caches incompatible offers", async () => {
    await assertIncompatibleGateCached({
      platform: "darwin",
      shellVersion: "1.2.148-beta.6",
      offerVersion: "1.2.149-beta.1",
      seq: 1002149001,
      releaseShellCompat: { minShellVersion: "1.2.149-beta.1", shellNativeHash: "native-same" },
      builtinNativeHash: "native-same",
      expectedReason: "shell_too_old",
    });
  });

  it("ignores layer_not_newer_than_shell in telemetry and deduplicates repeated genuine boot failures", () => {
    const captureInternal = vi.fn();

    reportLayerTelemetryToSentry({
      kind: "layer_boot_fallback",
      component: "desktop",
      layerId: "1-stale",
      reason: "layer_not_newer_than_shell",
      fallbackTarget: "builtin",
    });
    reportLayerTelemetryToAnalytics(
      { captureInternal },
      {
        kind: "layer_boot_fallback",
        component: "desktop",
        layerId: "1-stale",
        reason: "layer_not_newer_than_shell",
        fallbackTarget: "builtin",
      },
    );
    expect(sentryCaptureMock).not.toHaveBeenCalled();
    expect(captureInternal).not.toHaveBeenCalled();

    const realFailure = {
      kind: "layer_boot_fallback" as const,
      component: "desktop" as const,
      layerId: "2-corrupt",
      reason: "file_hash_mismatch",
      fallbackTarget: "builtin" as const,
    };
    reportLayerTelemetryToSentry(realFailure);
    reportLayerTelemetryToSentry(realFailure);
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
  });

  it("keeps expected safety declines out of Sentry issues across every step but still reports real failures", () => {
    // Expected safety/compatibility declines are filtered across every step,
    // not only layer_offer_rejected.
    reportLayerTelemetryToSentry({ kind: "verification_failed", component: "brain", layerId: "3-old", reason: "seq_below_floor" });
    reportLayerTelemetryToSentry({ kind: "verification_failed", component: "desktop", layerId: "3-old", reason: "shell_too_old" });
    reportLayerTelemetryToSentry({ kind: "layer_boot_fallback", component: "desktop", layerId: "3-gone", reason: "manifest_missing", fallbackTarget: "builtin" });
    captureLayerFailure("layer_offer_rejected", "desktop", "schema_changed");
    captureLayerFailure("layer_offer_rejected", "cli", "seq_below_floor");
    captureLayerFailure("layer_verify_failed", "desktop", "shell_too_old");
    captureLayerFailure("layer_verify_failed", "desktop", "seq_below_floor");
    captureLayerFailure("layer_apply_failed", "desktop", "shell_native_hash_mismatch");
    expect(sentryCaptureMock).not.toHaveBeenCalled();

    // Real failures, revoked reverts, and corrupted archives still capture to Sentry.
    reportLayerTelemetryToSentry({ kind: "layer_boot_fallback", component: "brain", layerId: "3-old", reason: "seq_below_floor", fallbackTarget: "builtin" });
    reportLayerTelemetryToSentry({ kind: "signature_failed", component: "desktop", layerId: "4-forged", reason: "invalid_signature" });
    captureLayerFailure("layer_verify_failed", "desktop", "file_hash_mismatch");
    captureLayerFailure("layer_offer_rejected", "desktop", "malformed_offer");
    captureLayerFailure("layer_revoked_revert", "desktop", "revoked");
    expect(sentryCaptureMock).toHaveBeenCalledTimes(5);
  });

  it("suppresses transient download failures until 3 consecutive failures for the same layer and maps timeouts distinctly", async () => {
    const layersRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fast-layer-transient-"));
    tempDirs.push(layersRootDir);

    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const keySet: LayerPublicKeySet = { active: publicKey.export({ type: "spki", format: "pem" }).toString() };
    const offer = {
      schema: 1 as const,
      kind: "renderer_only" as const,
      version: "1.2.150-beta.10",
      seq: 100,
      releaseUrl: "https://updates.ade-app.dev/layer-release.json",
      signatureUrl: "https://updates.ade-app.dev/layer-release.json.sig",
      layerId: "100-layer01",
      downloadBytes: 50,
    };

    const timeoutRes = await stageLayerOffer({
      offer,
      offerBaseUrl: "https://updates.ade-app.dev",
      layersRootDir,
      keySet,
      runtimeEnv: { shellVersion: "1.2.150-beta.9", shellNativeHash: "n", abiHash: "a", requireShellCompatHashes: true },
      builtinCompat: {
        schema: 1,
        shellVersion: "1.2.150-beta.9",
        shellNativeHash: "n",
        abiHash: "a",
        schemaFingerprint: "s",
        dbCompat: 1,
        syncProtocol: { version: 3, minSupported: 2 },
        electronVersion: "44.0.0",
        modulesAbi: "140",
      },
      effectiveVersion: "1.2.150-beta.9",
      platform: "darwin",
      fetchImpl: async () => {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      },
    });
    expect(timeoutRes).toMatchObject({ ok: false, stage: "download", reason: "timeout" });

    // Transient patch fallbacks never alert Sentry directly.
    captureLayerFailure("layer_patch_fallback", "desktop", "network");
    captureLayerFailure("layer_patch_fallback", "desktop", "timeout");
    captureLayerFailure("layer_patch_fallback", "desktop", "http_503");
    expect(sentryCaptureMock).not.toHaveBeenCalled();

    // 1st and 2nd consecutive transient failures for a layer are suppressed; 3rd alerts Sentry.
    const layerA = `${layersRootDir}\ndesktop\n1.2.150-beta.10\n100`;
    const layerB = `${layersRootDir}\ndesktop\n1.2.150-beta.11\n101`;
    captureLayerFailure("layer_download_failed", "desktop", "network", {}, "darwin", layerA);
    captureLayerFailure("layer_download_failed", "desktop", "timeout", {}, "darwin", layerA);
    captureLayerFailure("layer_download_failed", "desktop", "http_429", {}, "darwin", layerB);
    expect(sentryCaptureMock).not.toHaveBeenCalled();

    captureLayerFailure("layer_download_failed", "desktop", "http_503", {}, "darwin", layerA);
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    expect(sentryCaptureMock.mock.calls[0]?.[1]).toMatchObject({
      tags: { step: "layer_download_failed", reason: "http_503" },
      extra: { consecutiveFailures: 3 },
    });

    // End-to-end checkAndStageFastLayer streak resets on a successful stage.
    sentryCaptureMock.mockReset();
    const signer = createLayerSigner();
    const builtin = fixtureBuiltinCompat({ shellVersion: "1.2.150-beta.9" });
    const fixture = buildLayerReleaseFixture({
      signer,
      version: "1.2.150-beta.12",
      seq: 102,
      kind: "renderer_only",
      builtin,
    });
    const okFetch = createFixtureFetch(fixture).fetchImpl;
    let mode: "fail" | "ok" = "fail";
    const toggleFetch: typeof okFetch = async (url, init) => {
      if (mode === "fail") return new Response("unavailable", { status: 503 });
      return okFetch(url, init);
    };
    const e2eDeps = {
      surface: "desktop" as const,
      platform: "darwin" as const,
      trafficCopBaseUrl: "https://cdn.daex.test",
      auth: { accessToken: "tok", machineId: "m1" },
      track: "beta" as const,
      effectiveVersion: "1.2.150-beta.9",
      shellVersion: "1.2.150-beta.9",
      activeLayerIds: { desktop: null, brain: null },
      layersRootDir,
      layerRuntime: {
        keySet: signer.keySet,
        builtinShellCompat: builtin,
        runtimeEnv: fixtureRuntimeEnv(builtin),
      },
      fetchOffer: async () => ({ kind: "ok" as const, version: String(fixture.offer.version), layerOffer: fixture.offer }),
      fetchArtifact: toggleFetch,
    };

    expect(await checkAndStageFastLayer(e2eDeps)).toMatchObject({ kind: "fallback", stage: "download", reason: "http_503" });
    expect(await checkAndStageFastLayer(e2eDeps)).toMatchObject({ kind: "fallback", stage: "download", reason: "http_503" });
    expect(sentryCaptureMock).not.toHaveBeenCalled();

    mode = "ok";
    expect(await checkAndStageFastLayer(e2eDeps)).toMatchObject({ kind: "staged" });

    // After success resets the streak, two new failures stay quiet and only the 3rd alerts.
    mode = "fail";
    expect(await checkAndStageFastLayer(e2eDeps)).toMatchObject({ kind: "fallback", stage: "download", reason: "http_503" });
    expect(await checkAndStageFastLayer(e2eDeps)).toMatchObject({ kind: "fallback", stage: "download", reason: "http_503" });
    expect(sentryCaptureMock).not.toHaveBeenCalled();
    expect(await checkAndStageFastLayer(e2eDeps)).toMatchObject({ kind: "fallback", stage: "download", reason: "http_503" });
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
  });
});
