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

import { captureLayerFailure, checkAndStageFastLayer, resetIncompatibleOfferCacheForTests } from "./fastLayerUpdate";
import {
  reportLayerTelemetryToAnalytics,
  reportLayerTelemetryToSentry,
  resetLayerTelemetryDedupeForTests,
} from "./layerTelemetry";
import type { LayerPublicKeySet } from "../shared/layers/types";

const tempDirs: string[] = [];

afterEach(() => {
  sentryCaptureMock.mockReset();
  resetIncompatibleOfferCacheForTests();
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

  it("keeps expected safety declines out of Sentry issues but still reports real failures", () => {
    // The anti-downgrade floor refusing an older layer, and offers built for
    // another schema/shell: the gate working, not a failure.
    reportLayerTelemetryToSentry({ kind: "verification_failed", component: "brain", layerId: "3-old", reason: "seq_below_floor" });
    captureLayerFailure("layer_offer_rejected", "desktop", "schema_changed");
    captureLayerFailure("layer_offer_rejected", "cli", "seq_below_floor");
    expect(sentryCaptureMock).not.toHaveBeenCalled();

    // A boot that had to fall back, a bad signature, and a verify failure stay issues.
    reportLayerTelemetryToSentry({ kind: "layer_boot_fallback", component: "brain", layerId: "3-old", reason: "seq_below_floor", fallbackTarget: "builtin" });
    reportLayerTelemetryToSentry({ kind: "signature_failed", component: "desktop", layerId: "4-forged", reason: "invalid_signature" });
    captureLayerFailure("layer_verify_failed", "desktop", "seq_below_floor");
    captureLayerFailure("layer_offer_rejected", "desktop", "malformed_offer");
    expect(sentryCaptureMock).toHaveBeenCalledTimes(4);
  });
});
