import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createLayerStore } from "./layerStore";
import type { LayerManifest, LayerPublicKeySet, LayerRuntimeEnv, LayerTelemetryEvent } from "./types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeSignedLayer(
  args: { id: string; version: string; seq: number; minSeq?: number; body?: string },
  privateKey: crypto.KeyObject,
) {
  const body = Buffer.from(args.body ?? `module.exports = { version: "${args.version}" };\n`, "utf8");
  const manifest: LayerManifest = {
    schema: 1,
    component: "desktop",
    id: args.id,
    version: args.version,
    seq: args.seq,
    ...(args.minSeq !== undefined ? { minSeq: args.minSeq } : {}),
    keyId: "active",
    entry: "main.cjs",
    shellCompat: { minShellVersion: "1.2.0" },
    files: [{ path: "main.cjs", sha256: sha256Hex(body), size: body.length }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const signatureBytes = crypto.sign(null, manifestBytes, privateKey);
  return { manifestBytes, signatureBytes, files: { "main.cjs": body } };
}

const RUNTIME: LayerRuntimeEnv = { shellVersion: "1.2.100", bakedFloor: 0 };

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("layerStore", () => {
  it("stages, activates, falls back to previousGood on quarantine, and GCs old layers", () => {
    const root = makeTempDir("ade-layer-store-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const events: LayerTelemetryEvent[] = [];
    const store = createLayerStore({
      layersRootDir: root,
      component: "desktop",
      onEvent: (event) => events.push(event),
    });

    const layer1 = makeSignedLayer({ id: "1-aaaaaaaaaaaa", version: "1.2.101", seq: 1 }, kp.privateKey);
    const layer2 = makeSignedLayer({ id: "2-bbbbbbbbbbbb", version: "1.2.102", seq: 2 }, kp.privateKey);
    const layer3 = makeSignedLayer({ id: "3-cccccccccccc", version: "1.2.103", seq: 3 }, kp.privateKey);
    const layer4 = makeSignedLayer({ id: "4-dddddddddddd", version: "1.2.104", seq: 4 }, kp.privateKey);

    for (const layer of [layer1, layer2, layer3, layer4]) {
      const staged = store.stage({ ...layer, keySet, runtimeEnv: RUNTIME });
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      const activated = store.activate(staged.layerId, { keySet, runtimeEnv: RUNTIME });
      expect(activated.ok).toBe(true);
    }

    // Mark layer3 healthy before activating layer4? Here floor is 0 until healthy,
    // mark layer3 healthy to simulate realistic progression:
    store.markHealthy("3-cccccccccccc", 3);
    expect(store.readState().floor).toBe(3);

    const activeBefore = store.resolveActive({ keySet, runtimeEnv: RUNTIME });
    expect(activeBefore.kind).toBe("layer");
    if (activeBefore.kind === "layer") {
      expect(activeBefore.layerId).toBe("4-dddddddddddd");
    }

    // Activating a layer with minSeq > previousGood.seq must NOT advance
    // newestAcceptedMinSeq before markHealthy, so quarantine still falls back to previousGood!
    const layer5 = makeSignedLayer({ id: "5-eeeeeeeeeeee", version: "1.2.105", seq: 5, minSeq: 5 }, kp.privateKey);
    const staged5 = store.stage({ ...layer5, keySet, runtimeEnv: RUNTIME });
    expect(staged5.ok).toBe(true);
    if (!staged5.ok) return;
    expect(store.activate(staged5.layerId, { keySet, runtimeEnv: RUNTIME }).ok).toBe(true);
    expect(store.readState().newestAcceptedMinSeq).toBe(0);
    store.quarantine("5-eeeeeeeeeeee", "crash_before_healthy");
    const activeAfter5 = store.resolveActive({ keySet, runtimeEnv: RUNTIME });
    expect(activeAfter5.kind).toBe("layer");
    if (activeAfter5.kind === "layer") {
      expect(activeAfter5.layerId).toBe("4-dddddddddddd");
    }

    // Quarantine layer4 -> automatically promotes layer3 (previousGood >= floor 3)!
    store.quarantine("4-dddddddddddd", "boot_crash");
    const activeAfterQuarantine = store.resolveActive({ keySet, runtimeEnv: RUNTIME });
    expect(activeAfterQuarantine.kind).toBe("layer");
    if (activeAfterQuarantine.kind === "layer") {
      expect(activeAfterQuarantine.layerId).toBe("3-cccccccccccc");
    }
    expect(events.some((e) => e.kind === "layer_quarantined" && e.layerId === "4-dddddddddddd")).toBe(true);

    // Plant a stale staging temp dir and run GC (keep = 1 previousGood)
    fs.mkdirSync(path.join(store.stagingDir, "stale.tmp"), { recursive: true });
    const gcResult = store.gc(1);
    expect(gcResult.removedStagingEntries).toContain("stale.tmp");
    expect(gcResult.removedLayerDirs).toContain("4-dddddddddddd");
    expect(gcResult.removedLayerDirs).toContain("1-aaaaaaaaaaaa");
    expect(gcResult.keptLayerDirs).toContain("3-cccccccccccc");
    expect(gcResult.keptLayerDirs).toContain("2-bbbbbbbbbbbb");
  });

  it("recovers fail-closed when state.json is corrupt while preserving anti-downgrade floor from .lkg", () => {
    const root = makeTempDir("ade-layer-corrupt-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const events: LayerTelemetryEvent[] = [];
    const store = createLayerStore({
      layersRootDir: root,
      component: "desktop",
      onEvent: (event) => events.push(event),
    });

    const layer1 = makeSignedLayer({ id: "1-aaaaaaaaaaaa", version: "1.2.101", seq: 5 }, kp.privateKey);
    const staged = store.stage({ ...layer1, keySet, runtimeEnv: RUNTIME });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    store.activate(staged.layerId, { keySet, runtimeEnv: RUNTIME });
    // Single markHealthy write must mirror immediately to `.lkg` with zero lag.
    store.markHealthy(staged.layerId, 5);

    // Corrupt primary state.json -> resolveActive must fail closed to builtin,
    // readState must preserve floor=5 from `.lkg`, AND staging seq=4 must be refused!
    fs.writeFileSync(store.statePath, "{corrupt json!!!", "utf8");

    const resolved = store.resolveActive({ keySet, runtimeEnv: RUNTIME });
    expect(resolved).toMatchObject({ kind: "builtin", reason: "store_corrupt" });
    expect(events.some((e) => e.kind === "store_corrupt")).toBe(true);
    expect(store.readState().floor).toBe(5);
    expect(store.readState().current).toBeNull();
    const downgrade = makeSignedLayer({ id: "4-downgrade000", version: "1.2.102", seq: 4 }, kp.privateKey);
    expect(store.stage({ ...downgrade, keySet, runtimeEnv: RUNTIME })).toMatchObject({
      ok: false,
      reason: "seq_below_floor",
    });
  });

  it("refuses to run any layer when signing keys are empty (fail-closed dormant mode)", () => {
    const root = makeTempDir("ade-layer-dormant-");
    const kp = generateKeyPair();
    const store = createLayerStore({ layersRootDir: root, component: "desktop" });
    const layer = makeSignedLayer({ id: "1-aaaaaaaaaaaa", version: "1.2.101", seq: 1 }, kp.privateKey);
    const staged = store.stage({ ...layer, keySet: { active: kp.publicPem }, runtimeEnv: RUNTIME });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    store.activate(staged.layerId, { keySet: { active: kp.publicPem }, runtimeEnv: RUNTIME });

    // Resolving with empty keys returns builtin immediately.
    const resolved = store.resolveActive({ keySet: { active: null, next: null }, runtimeEnv: RUNTIME });
    expect(resolved).toMatchObject({ kind: "builtin", reason: "no_keys_configured" });
  });
});
