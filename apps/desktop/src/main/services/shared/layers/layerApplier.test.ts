import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  activateStagedLayerRelease,
  evaluateLayerReleaseGates,
  parseLayerOffer,
  parseLayerRelease,
  quarantineRevokedLayers,
  stageLayerOffer,
  type LayerApplierEvent,
} from "./layerApplier";
import {
  buildLayerReleaseFixture,
  createFixtureFetch,
  createLayerSigner,
  fixtureBuiltinCompat,
  fixtureRuntimeEnv,
} from "./layerRelease.testFixtures";
import { createLayerStore } from "./layerStore";

const tempDirs: string[] = [];

function makeLayersRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-layer-applier-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const builtin = fixtureBuiltinCompat();
const runtimeEnv = fixtureRuntimeEnv(builtin);

function stageOptions(layersRootDir: string, signer: ReturnType<typeof createLayerSigner>, offer: unknown, fetchImpl: ReturnType<typeof createFixtureFetch>["fetchImpl"]) {
  const parsed = parseLayerOffer(offer);
  if (!parsed) throw new Error("fixture offer did not parse");
  return {
    offer: parsed,
    layersRootDir,
    keySet: signer.keySet,
    runtimeEnv,
    builtinCompat: builtin,
    effectiveVersion: builtin.shellVersion,
    platform: "darwin" as const,
    fetchImpl,
  };
}

describe("layerApplier", () => {
  it("stages a signed Desktop+Brain release without activating it, then fetches only ~KB patches against the cached base", async () => {
    const root = makeLayersRoot();
    const signer = createLayerSigner();
    const first = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10 });
    const server1 = createFixtureFetch(first);
    const staged1 = await stageLayerOffer(stageOptions(root, signer, first.offer, server1.fetchImpl));
    expect(staged1.ok).toBe(true);
    if (!staged1.ok) return;
    expect(staged1.staged.usedPatch).toEqual({ desktop: false, brain: false });
    expect(server1.fetched.some((url) => url.endsWith("desktop.tar.zst"))).toBe(true);
    expect(server1.fetched.some((url) => url.includes("/media/"))).toBe(true);

    // Staged, never activated: the next boot still runs the built-in.
    const desktopStore = createLayerStore({ layersRootDir: root, component: "desktop" });
    const brainStore = createLayerStore({ layersRootDir: root, component: "brain" });
    expect(desktopStore.readState().current).toBeNull();
    expect(brainStore.readState().current).toBeNull();
    // Media came from its own archive and is part of the verified desktop layer.
    expect(fs.existsSync(path.join(desktopStore.layerDirFor(first.layerIds.desktop!), "media", "logo.bin"))).toBe(true);

    const activated = activateStagedLayerRelease({
      layersRootDir: root,
      keySet: signer.keySet,
      runtimeEnv,
      desktopLayerId: staged1.staged.desktopLayerId,
      brainLayerId: staged1.staged.brainLayerId,
    });
    expect(activated).toEqual({ ok: true });
    expect(desktopStore.readState().current).toBe(first.layerIds.desktop);
    expect(brainStore.readState().current).toBe(first.layerIds.brain);

    // Next release: the cached base tars match the patches, so no full archive
    // and no media are downloaded again.
    const second = buildLayerReleaseFixture({
      signer,
      version: "1.2.145-beta.2",
      seq: 11,
      baseTars: { desktop: first.tars.desktop!, brain: first.tars.brain! },
    });
    const server2 = createFixtureFetch(second);
    const events: LayerApplierEvent[] = [];
    const staged2 = await stageLayerOffer({
      ...stageOptions(root, signer, second.offer, server2.fetchImpl),
      effectiveVersion: "1.2.145-beta.1",
      onApplierEvent: (event) => events.push(event),
    });
    expect(staged2.ok).toBe(true);
    if (!staged2.ok) return;
    expect(staged2.staged.usedPatch).toEqual({ desktop: true, brain: true });
    expect(staged2.staged.mediaCacheHit).toBe(true);
    expect(server2.fetched.filter((url) => url.endsWith(".tar.zst"))).toEqual([]);
    expect(staged2.staged.downloadBytes).toBeLessThan(64 * 1024);
    expect(events).toContainEqual({ kind: "media_cache_hit" });
  });

  it("falls back from a corrupt patch to the full archive and still verifies every file", async () => {
    const root = makeLayersRoot();
    const signer = createLayerSigner();
    const first = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10, kind: "renderer_only" });
    const ok1 = await stageLayerOffer(stageOptions(root, signer, first.offer, createFixtureFetch(first).fetchImpl));
    expect(ok1.ok).toBe(true);

    const second = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.2", seq: 11, kind: "renderer_only", baseTars: { desktop: first.tars.desktop! } });
    const patchUrl = [...second.served.keys()].find((url) => url.endsWith("desktop.patch.zst"))!;
    const patch = Buffer.from(second.served.get(patchUrl)!);
    patch[patch.length - 1] = patch[patch.length - 1]! ^ 0xff;
    second.served.set(patchUrl, patch);
    const server = createFixtureFetch(second);
    const events: LayerApplierEvent[] = [];
    const staged = await stageLayerOffer({
      ...stageOptions(root, signer, second.offer, server.fetchImpl),
      onApplierEvent: (event) => events.push(event),
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.staged.usedPatch.desktop).toBe(false);
    expect(events).toContainEqual({ kind: "patch_fallback", component: "desktop", reason: "hash_mismatch" });
    expect(server.fetched.some((url) => url.endsWith("desktop.tar.zst"))).toBe(true);
  });

  it("refuses a release whose Ed25519 signature does not verify, before downloading any code", async () => {
    const root = makeLayersRoot();
    const signer = createLayerSigner();
    const fixture = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10 });
    const releaseUrl = String(fixture.offer.releaseUrl);
    // Same bytes, one field changed after signing (e.g. a swapped artifact URL).
    fixture.served.set(releaseUrl, Buffer.from(fixture.releaseBytes.toString("utf8").replace("desktop.tar.zst", "evil.tar.zst")));
    const server = createFixtureFetch(fixture);
    const result = await stageLayerOffer(stageOptions(root, signer, fixture.offer, server.fetchImpl));
    expect(result).toMatchObject({ ok: false, stage: "release", reason: "invalid_signature" });
    expect(server.fetched.every((url) => url.includes("layer-release.json"))).toBe(true);

    // A release signed by an unknown key is refused the same way.
    const stranger = createLayerSigner("stranger");
    const foreign = buildLayerReleaseFixture({ signer: stranger, version: "1.2.145-beta.1", seq: 10 });
    const foreignResult = await stageLayerOffer(stageOptions(root, signer, foreign.offer, createFixtureFetch(foreign).fetchImpl));
    expect(foreignResult).toMatchObject({ ok: false, stage: "release", reason: "unknown_key_id" });
    expect(createLayerStore({ layersRootDir: root, component: "desktop" }).readState().current).toBeNull();
  });

  it("enforces all six local gates and falls back to the full update on each", () => {
    const signer = createLayerSigner();
    const fixture = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10 });
    const release = parseLayerRelease(fixture.releaseBytes)!;
    const offer = parseLayerOffer(fixture.offer)!;
    const base = {
      release,
      offer,
      platform: "darwin" as NodeJS.Platform,
      builtin,
      effectiveVersion: builtin.shellVersion,
      effectiveFloor: 0,
      quarantinedLayerIds: new Set<string>(),
    };
    expect(evaluateLayerReleaseGates(base)).toEqual({ ok: true });
    const cases: Array<[string, Partial<Parameters<typeof evaluateLayerReleaseGates>[0]>]> = [
      ["platform_unsupported", { platform: "win32" }],
      ["shell_compat_missing", { builtin: null }],
      ["shell_native_hash_mismatch", { builtin: fixtureBuiltinCompat({ shellNativeHash: "native-other-0000000" }) }],
      ["abi_hash_mismatch", { builtin: fixtureBuiltinCompat({ abiHash: "abi-other-000000000" }) }],
      ["schema_changed", { builtin: fixtureBuiltinCompat({ schemaFingerprint: "schema-other-00000" }) }],
      ["db_compat_changed", { builtin: fixtureBuiltinCompat({ dbCompat: 2 }) }],
      ["sync_protocol_incompatible", { builtin: fixtureBuiltinCompat({ syncProtocol: { version: 9, minSupported: 8 } }) }],
      ["not_newer", { effectiveVersion: "1.2.145-beta.1" }],
      ["seq_below_floor", { effectiveFloor: 11 }],
      ["quarantined", { quarantinedLayerIds: new Set([fixture.layerIds.brain!]) }],
      ["revoked", { revokedVersions: ["1.2.145-beta.1"] }],
      ["skipped_version", { skippedVersions: ["v1.2.145-beta.1"] }],
      ["offer_mismatch", { offer: { ...offer, seq: 99 } }],
    ];
    for (const [gate, override] of cases) {
      expect(evaluateLayerReleaseGates({ ...base, ...override })).toMatchObject({ ok: false, gate });
    }
  });

  it("quarantines only the revoked layer (idempotently) so the next boot uses previousGood, then the built-in", async () => {
    const root = makeLayersRoot();
    const signer = createLayerSigner();
    const releases = [
      buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10, kind: "brain_only" }),
      buildLayerReleaseFixture({ signer, version: "1.2.145-beta.2", seq: 11, kind: "brain_only" }),
    ];
    for (const [index, fixture] of releases.entries()) {
      const staged = await stageLayerOffer({
        ...stageOptions(root, signer, fixture.offer, createFixtureFetch(fixture).fetchImpl),
        effectiveVersion: index === 0 ? builtin.shellVersion : "1.2.145-beta.1",
      });
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      expect(activateStagedLayerRelease({ layersRootDir: root, keySet: signer.keySet, runtimeEnv, desktopLayerId: null, brainLayerId: staged.staged.brainLayerId })).toEqual({ ok: true });
    }
    const store = createLayerStore({ layersRootDir: root, component: "brain" });
    expect(store.readState().current).toBe(releases[1]!.layerIds.brain);

    const revokeBeta2 = { layersRootDir: root, components: ["desktop", "brain"] as const, revoked: { version: "1.2.145-beta.2", layerId: null }, reason: "remote_revoked" };
    const reverted = quarantineRevokedLayers(revokeBeta2);
    expect(reverted).toEqual([{ component: "brain", layerId: releases[1]!.layerIds.brain, nextCurrent: releases[0]!.layerIds.brain }]);
    expect(store.resolveActive({ keySet: signer.keySet, runtimeEnv })).toMatchObject({ kind: "layer", layerId: releases[0]!.layerIds.brain });

    // Traffic Cop keeps answering 410 until relaunch: repeating it must not
    // quarantine the good previous layer too.
    expect(quarantineRevokedLayers(revokeBeta2)).toEqual([]);
    expect(store.readState().current).toBe(releases[0]!.layerIds.brain);

    quarantineRevokedLayers({ ...revokeBeta2, revoked: { version: null, layerId: releases[0]!.layerIds.brain! } });
    expect(store.resolveActive({ keySet: signer.keySet, runtimeEnv }).kind).toBe("builtin");
    // A quarantined layer is never offered again: the gate refuses it.
    const again = await stageLayerOffer({
      ...stageOptions(root, signer, releases[1]!.offer, createFixtureFetch(releases[1]!).fetchImpl),
    });
    expect(again).toMatchObject({ ok: false, stage: "gate", reason: "quarantined" });
  });
});
