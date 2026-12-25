import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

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
import {
  buildUstarArchive,
  extractTarToDirectory,
  parseTarArchive,
  TarRefusedError,
  zstdCompress,
  zstdDecompress,
} from "./zstdPatch";

const tempDirs: string[] = [];

function makeLayersRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-layer-applier-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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

  it("finishes a slow download that keeps moving, and times out one that stops or never ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const signer = createLayerSigner();
    const release = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10, kind: "renderer_only" });
    const archiveUrl = [...release.served.keys()].find((url) => url.endsWith("desktop.tar.zst"))!;
    const archive = new Uint8Array(release.served.get(archiveUrl)!);

    /** Sends the archive in `parts` pieces, `everyMs` apart, and stops for good after `stopAfter`. */
    const stageOverLink = async (link: { parts: number; everyMs: number; stopAfter?: number }) => {
      const { fetchImpl } = createFixtureFetch(release);
      const size = Math.ceil(archive.length / link.parts);
      let sent = 0;
      const slowBody = () => new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent === link.stopAfter) return new Promise<void>(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, link.everyMs));
          controller.enqueue(archive.slice(sent * size, (sent + 1) * size));
          sent += 1;
          if (sent === link.parts) controller.close();
        },
      }, { highWaterMark: 0 });
      const startedAt = Date.now();
      let result: Awaited<ReturnType<typeof stageLayerOffer>> | null = null;
      void stageLayerOffer(stageOptions(makeLayersRoot(), signer, release.offer, (url, init) =>
        url === archiveUrl ? Promise.resolve(new Response(slowBody())) : fetchImpl(url, init),
      )).then((value) => { result = value; });
      while (!result && Date.now() - startedAt < 30 * 60_000) await vi.advanceTimersByTimeAsync(5_000);
      return { result, seconds: (Date.now() - startedAt) / 1_000 };
    };

    const steady = await stageOverLink({ parts: 5, everyMs: 40_000 });
    expect(steady.result).toMatchObject({ ok: true });
    expect(steady.seconds).toBeGreaterThanOrEqual(200);

    const stalled = await stageOverLink({ parts: 5, everyMs: 1_000, stopAfter: 2 });
    expect(stalled.result).toMatchObject({ ok: false, stage: "download", reason: "timeout" });
    expect(stalled.seconds).toBeLessThan(90);

    const endless = await stageOverLink({ parts: 100, everyMs: 40_000 });
    expect(endless.result).toMatchObject({ ok: false, stage: "download", reason: "timeout" });
    expect(endless.seconds).toBeLessThan(330);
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

  it("never half-applies a release: a failed Desktop activation puts the Brain pointer back", async () => {
    const root = makeLayersRoot();
    const signer = createLayerSigner();
    const fixture = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10 });
    const staged = await stageLayerOffer(stageOptions(root, signer, fixture.offer, createFixtureFetch(fixture).fetchImpl));
    expect(staged.ok).toBe(true);
    if (!staged.ok) throw new Error("setup: stage failed");
    const brainStore = createLayerStore({ layersRootDir: root, component: "brain" });
    const desktopStore = createLayerStore({ layersRootDir: root, component: "desktop" });

    // The disk refuses the Desktop state write once, after the Brain one succeeded.
    const realRename = fs.renameSync;
    const desktopState = path.join(desktopStore.componentDir, "state.json");
    let refused = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (!refused && path.resolve(String(to)) === path.resolve(desktopState)) {
        refused = true;
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      return realRename(from, to);
    });
    const result = activateStagedLayerRelease({
      layersRootDir: root,
      keySet: signer.keySet,
      runtimeEnv,
      desktopLayerId: staged.staged.desktopLayerId,
      brainLayerId: staged.staged.brainLayerId,
    });
    vi.restoreAllMocks();

    expect(refused, "setup: the Desktop write was refused").toBe(true);
    expect(result).toMatchObject({ ok: false, component: "desktop" });
    // Both pointers are where they were: the next Brain start and the next
    // app boot both still run the built-in.
    expect(brainStore.readState().current).toBeNull();
    expect(desktopStore.readState().current).toBeNull();
    expect(brainStore.resolveActive({ keySet: signer.keySet, runtimeEnv }).kind).toBe("builtin");
    // The staged layers are intact, so a later apply can still use them.
    const retry = activateStagedLayerRelease({
      layersRootDir: root,
      keySet: signer.keySet,
      runtimeEnv,
      desktopLayerId: staged.staged.desktopLayerId,
      brainLayerId: staged.staged.brainLayerId,
    });
    expect(retry, JSON.stringify(retry)).toEqual({ ok: true });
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
    // Wave 4 multi-platform releases also apply on Windows (never Linux).
    expect(evaluateLayerReleaseGates({ ...base, platform: "win32" })).toEqual({ ok: true });
    // Backward compatibility: legacy Wave 3 release (no `platforms`, `platform: "darwin"`)
    // still applies on macOS and stays refused on Windows.
    const legacyWave3Fixture = buildLayerReleaseFixture({
      signer,
      version: "1.2.145-beta.1",
      seq: 10,
      editRelease: (rel) => { delete rel.platforms; },
    });
    const legacyWave3Release = parseLayerRelease(legacyWave3Fixture.releaseBytes)!;
    expect(legacyWave3Release.platform).toBe("darwin");
    expect(legacyWave3Release.platforms).toEqual(["darwin"]);
    expect(evaluateLayerReleaseGates({ ...base, release: legacyWave3Release, platform: "darwin" })).toEqual({ ok: true });
    expect(evaluateLayerReleaseGates({ ...base, release: legacyWave3Release, platform: "win32" })).toMatchObject({
      ok: false,
      gate: "platform_unsupported",
    });

    const cases: Array<[string, Partial<Parameters<typeof evaluateLayerReleaseGates>[0]>]> = [
      ["platform_unsupported", { platform: "linux" }],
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
  it("stages and delta-patches a signed Desktop+Brain release on win32 and verifies tampered tars in memory before writing", async () => {
    const root = makeLayersRoot();
    const signer = createLayerSigner();
    const first = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 10 });
    const server1 = createFixtureFetch(first);
    const staged1 = await stageLayerOffer({
      ...stageOptions(root, signer, first.offer, server1.fetchImpl),
      platform: "win32",
    });
    expect(staged1.ok).toBe(true);
    if (!staged1.ok) return;
    expect(staged1.staged.usedPatch).toEqual({ desktop: false, brain: false });

    const second = buildLayerReleaseFixture({
      signer,
      version: "1.2.145-beta.2",
      seq: 11,
      baseTars: { desktop: first.tars.desktop!, brain: first.tars.brain! },
    });
    const server2 = createFixtureFetch(second);
    const staged2 = await stageLayerOffer({
      ...stageOptions(root, signer, second.offer, server2.fetchImpl),
      effectiveVersion: "1.2.145-beta.1",
      platform: "win32",
    });
    expect(staged2.ok).toBe(true);
    if (!staged2.ok) return;
    expect(staged2.staged.usedPatch).toEqual({ desktop: true, brain: true });
    expect(staged2.staged.mediaCacheHit).toBe(true);

    // Defender-friendly pre-write verification: a tar whose file bytes do not
    // match the signed layer.json is rejected IN MEMORY without creating any
    // extracted files under staging/.
    const corruptRoot = makeLayersRoot();
    const badFixture = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.3", seq: 12, kind: "renderer_only" });
    const origTar = badFixture.tars.desktop!;
    const badTar = Buffer.from(origTar);
    const idx = badTar.indexOf("<html>1.2.145-beta.3</html>");
    expect(idx).toBeGreaterThan(0);
    badTar.write("<html>tampered!00000</html>", idx, "utf8");
    const badZst = zstdCompress(badTar, { level: 3 });
    const releaseObj = JSON.parse(badFixture.releaseBytes.toString("utf8")) as Record<string, unknown>;
    const comp = (releaseObj.components as Record<string, Record<string, unknown>>).desktop!;
    comp.tarSha256 = crypto.createHash("sha256").update(badTar).digest("hex");
    comp.tarSize = badTar.length;
    comp.full = { url: "desktop.tar.zst", sha256: crypto.createHash("sha256").update(badZst).digest("hex"), size: badZst.length };
    const resignedBytes = Buffer.from(JSON.stringify(releaseObj), "utf8");
    const base = String(badFixture.offer.releaseUrl).replace(/\/layer-release\.json$/, "");
    badFixture.served.set(`${base}/desktop.tar.zst`, badZst);
    badFixture.served.set(`${base}/layer-release.json`, resignedBytes);
    badFixture.served.set(`${base}/layer-release.json.sig`, Buffer.from(signer.sign(resignedBytes).toString("base64")));
    const badRes = await stageLayerOffer({
      ...stageOptions(corruptRoot, signer, badFixture.offer, createFixtureFetch(badFixture).fetchImpl),
      platform: "win32",
    });
    expect(badRes).toMatchObject({ ok: false, stage: "verify", reason: "file_hash_mismatch" });
    expect(fs.existsSync(path.join(corruptRoot, "desktop", "staging"))).toBe(false);
  });
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Rewrites one header's typeflag (and checksum) to forge entries a builder never makes. */
function withTypeflag(tar: Buffer, flag: string, headerOffset = 0): Buffer {
  const copy = Buffer.from(tar);
  copy.write(flag, headerOffset + 156, 1, "ascii");
  copy.fill(0x20, headerOffset + 148, headerOffset + 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += copy[headerOffset + i]!;
  copy.write(`${sum.toString(8).padStart(6, "0")}\0 `, headerOffset + 148, 8, "ascii");
  return copy;
}

function expectRefused(run: () => unknown, reason: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TarRefusedError);
    expect((error as TarRefusedError).reason).toBe(reason);
    return;
  }
  throw new Error(`expected refusal ${reason}`);
}

describe("zstdPatch codec (fast-layer archives)", () => {
  it("rebuilds a multi-MB release tar from a small dictionary delta patch and refuses the wrong base", () => {
    const shared = crypto.randomBytes(3 * 1024 * 1024);
    const baseTar = buildUstarArchive([
      { path: "main.cjs", data: shared.subarray(0, 2 * 1024 * 1024) },
      { path: "renderer/assets/index.js", data: shared.subarray(2 * 1024 * 1024) },
    ]);
    const nextTar = buildUstarArchive([
      { path: "main.cjs", data: Buffer.concat([shared.subarray(0, 1024 * 1024), Buffer.from("changed"), shared.subarray(1024 * 1024, 2 * 1024 * 1024)]) },
      { path: "renderer/assets/index.js", data: shared.subarray(2 * 1024 * 1024) },
      { path: "renderer/assets/new.js", data: Buffer.from("export const added = 1;\n") },
    ]);

    const patch = zstdCompress(nextTar, { dictionary: baseTar, level: 9 });
    const full = zstdCompress(nextTar, { level: 3 });
    // Random payload: the full archive barely compresses, the delta is tiny.
    expect(full.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(patch.length).toBeLessThan(64 * 1024);

    const rebuilt = zstdDecompress(patch, { dictionary: baseTar, maxOutputBytes: nextTar.length });
    expect(rebuilt.equals(nextTar)).toBe(true);
    expect(zstdDecompress(full, { maxOutputBytes: nextTar.length }).equals(nextTar)).toBe(true);

    // A wrong or missing base never yields the release tar (throws, or the
    // signed tar SHA-256 the applier checks next cannot match).
    for (const dictionary of [crypto.randomBytes(baseTar.length), null]) {
      let wrong: Buffer | null = null;
      try {
        wrong = zstdDecompress(patch, { dictionary, maxOutputBytes: nextTar.length });
      } catch {
        wrong = null;
      }
      expect(wrong?.equals(nextTar) ?? false).toBe(false);
    }
    // The output cap holds even for a valid frame.
    expect(() => zstdDecompress(full, { maxOutputBytes: 1024 })).toThrow();
  });

  it("extracts only regular files and refuses symlinks, links, devices and unsafe paths before writing", () => {
    const good = buildUstarArchive([
      { path: "a.txt", data: Buffer.from("a") },
      { path: "dir/b.bin", data: Buffer.from("b"), mode: 0o755 },
      { path: `deep/${"x".repeat(120)}.js`, data: Buffer.from("long name") },
    ]);
    const dest = makeTempDir("daex-zstd-tar-");
    const result = extractTarToDirectory(good, path.join(dest, "ok"));
    expect(result.files.sort()).toEqual(["a.txt", `deep/${"x".repeat(120)}.js`, "dir/b.bin"].sort());
    expect(fs.readFileSync(path.join(dest, "ok", "dir", "b.bin"), "utf8")).toBe("b");

    const twoEntries = buildUstarArchive([
      { path: "safe.txt", data: Buffer.from("written first?") },
      { path: "link", data: Buffer.alloc(0) },
    ]);
    const secondHeader = 512 + 512;
    const cases: Array<{ tar: Buffer; reason: string }> = [
      { tar: withTypeflag(twoEntries, "2", secondHeader), reason: "symlink_refused" },
      { tar: withTypeflag(twoEntries, "1", secondHeader), reason: "hardlink_refused" },
      { tar: withTypeflag(twoEntries, "3", secondHeader), reason: "device_refused" },
      { tar: withTypeflag(twoEntries, "6", secondHeader), reason: "device_refused" },
      { tar: buildUstarArchive([{ path: "../escape.txt", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "/etc/escape.txt", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "a\\b.txt", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "C:/Windows/evil.txt", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "main.cjs:ads", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "CON.cjs", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "Dup.txt", data: Buffer.from("1") }, { path: "dup.txt", data: Buffer.from("2") }]), reason: "duplicate_entry" },
    ];
    for (const [index, { tar, reason }] of cases.entries()) {
      const target = path.join(dest, `refused-${index}`);
      expectRefused(() => extractTarToDirectory(tar, target), reason);
      // Validation runs before any write: nothing (not even safe.txt) lands.
      expect(fs.existsSync(target)).toBe(false);
    }
  });

  it("enforces entry, byte and count caps", () => {
    const big = buildUstarArchive([{ path: "big.bin", data: Buffer.alloc(4096) }]);
    expectRefused(() => parseTarArchive(big, { maxEntryBytes: 1024 }), "entry_too_large");
    const many = buildUstarArchive(Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.txt`, data: Buffer.from("x") })));
    expectRefused(() => parseTarArchive(many, { maxEntries: 3 }), "too_many_entries");
    const total = buildUstarArchive([{ path: "a", data: Buffer.alloc(800) }, { path: "b", data: Buffer.alloc(800) }]);
    expectRefused(() => parseTarArchive(total, { maxTotalBytes: 1000 }), "archive_too_large");
    const corrupt = Buffer.from(big);
    corrupt[10] = corrupt[10]! ^ 0xff;
    expectRefused(() => parseTarArchive(corrupt), "corrupt_archive");
  });
});
