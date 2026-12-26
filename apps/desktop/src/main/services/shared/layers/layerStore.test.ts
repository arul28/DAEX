import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createLayerStore, isWindowsTransientLockError, retryWindowsSyncLock } from "./layerStore";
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
  it("records when a layer was applied, not when it was staged, and keeps it across later state writes", () => {
    const root = makeTempDir("ade-layer-store-activated-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    let now = 1_000;
    const store = createLayerStore({ layersRootDir: root, component: "desktop", nowMs: () => now });

    const staged = store.stage({ ...makeSignedLayer({ id: "1-aaaaaaaaaaaa", version: "1.2.101", seq: 1 }, kp.privateKey), keySet, runtimeEnv: RUNTIME });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    now = 8 * 60 * 60_000 + 0.75; // applied hours after it was staged
    expect(store.activate(staged.layerId, { keySet, runtimeEnv: RUNTIME }).ok).toBe(true);
    now += 60_000;
    store.markHealthy(staged.layerId, 1);

    // A fresh store reads the persisted file, as the next launch does.
    const reread = createLayerStore({ layersRootDir: root, component: "desktop" }).readState();
    expect(reread.current).toBe("1-aaaaaaaaaaaa");
    expect(reread.activated).toEqual({ layerId: "1-aaaaaaaaaaaa", atMs: 8 * 60 * 60_000 });
    expect(reread.updatedAtMs).toBe(8 * 60 * 60_000 + 60_000.75);
  });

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

  it("serializes overlapping cross-process recordStrike writes via .state.lock and reaps dead-PID locks", async () => {
    const root = makeTempDir("ade-layer-lock-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    let releaseHolder: (() => void) | null = null;
    let observedContention = false;
    const store = createLayerStore({
      layersRootDir: root,
      component: "desktop",
      onStateLockContended: () => {
        observedContention = true;
        releaseHolder?.();
        releaseHolder = null;
      },
    });

    const layer = makeSignedLayer({ id: "1-aaaaaaaaaaaa", version: "1.2.101", seq: 1 }, kp.privateKey);
    const staged = store.stage({ ...layer, keySet, runtimeEnv: RUNTIME });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    store.activate(staged.layerId, { keySet, runtimeEnv: RUNTIME });

    const lockPath = path.join(store.componentDir, ".state.lock");

    // 1. Obtain a guaranteed-dead PID from an exited helper and write a FRESH
    // timestamp so only the dead-PID branch (not age) can reap `.state.lock`.
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const deadPid = deadChild.pid!;
    await new Promise<void>((resolve, reject) => {
      deadChild.once("error", reject);
      deadChild.once("close", () => resolve());
    });
    fs.writeFileSync(lockPath, `${deadPid}\n${Date.now()}\nstale-dead-token\n`, "utf8");
    const strike1 = store.recordStrike(staged.layerId, "first_crash", { strikeThreshold: 3 });
    expect(strike1.strikes).toBe(1);
    expect(strike1.quarantined).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);

    // 2. Deterministic cross-process overlap without wall-clock sleeps:
    // helper acquires `.state.lock`, announces LOCKED, and waits for a
    // synchronous release signal file created inside `onStateLockContended`
    // (proven only after parent actually hits EEXIST in `acquireStateLock`).
    // Once signaled, helper commits strike 2, releases `.state.lock`, and exits;
    // parent then acquires `.state.lock`, reads strike 2, and commits strike 3
    // (quarantining) with ZERO lost strikes.
    const releaseSignalPath = path.join(root, "release-lock.signal");
    const helperScript = `
      const fs = require("node:fs");
      const lockPath = process.argv[1];
      const statePath = process.argv[2];
      const layerId = process.argv[3];
      const releasePath = process.argv[4];
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, process.pid + "\\n" + Date.now() + "\\nchild-token\\n");
      fs.closeSync(fd);
      process.stdout.write("LOCKED\\n");
      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(releasePath)) {
        Atomics.wait(waitBuf, 0, 0, 5);
      }
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      state.strikes[layerId] = { count: 2, lastStrikeAtMs: Date.now(), lastReason: "child_crash" };
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\\n");
      fs.unlinkSync(lockPath);
      process.exit(0);
    `;
    const child = spawn(
      process.execPath,
      ["-e", helperScript, lockPath, store.statePath, staged.layerId, releaseSignalPath],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let out = "";
    let err = "";
    let resolveLocked!: () => void;
    let rejectLocked!: (error: Error) => void;
    const lockedReady = new Promise<void>((resolve, reject) => {
      resolveLocked = resolve;
      rejectLocked = reject;
    });
    const childClosed = new Promise<number | null>((resolve, reject) => {
      child.once("error", (spawnError) => {
        rejectLocked(spawnError);
        reject(spawnError);
      });
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
        if (out.includes("LOCKED")) resolveLocked();
      });
      child.stderr.on("data", (chunk) => {
        err += String(chunk);
      });
      child.once("close", (code) => {
        if (!out.includes("LOCKED")) {
          rejectLocked(new Error(`Lock helper closed without LOCKED (code=${code}): ${err}`));
        }
        resolve(code);
      });
    });

    await lockedReady;
    observedContention = false;
    releaseHolder = () => {
      fs.writeFileSync(releaseSignalPath, "1", "utf8");
    };

    const strike3 = store.recordStrike(staged.layerId, "parent_crash", { strikeThreshold: 3 });
    const exitCode = await childClosed;

    expect(exitCode).toBe(0);
    expect(observedContention).toBe(true);
    expect(strike3.strikes).toBe(3);
    expect(strike3.quarantined).toBe(true);
    expect(store.readState().quarantined[staged.layerId]).toBeDefined();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("retries transient Windows EBUSY/EPERM/EACCES file locks with bounded jitter/backoff and fails cleanly when exhausted", () => {
    const waits: number[] = [];
    const seenCodes: string[] = [];
    let calls = 0;
    const errors = ["EBUSY", "EPERM", "EACCES"];
    const value = retryWindowsSyncLock(
      () => {
        const code = errors[calls];
        calls += 1;
        if (code) throw Object.assign(new Error(`locked ${code}`), { code });
        return "promoted";
      },
      {
        platform: "win32",
        waitsMs: [0, 10, 20, 40],
        jitterFraction: 0.25,
        random: () => 1,
        sleep: (ms) => waits.push(ms),
        onRetry: ({ code }) => seenCodes.push(code),
      },
    );
    expect(value).toBe("promoted");
    expect(calls).toBe(4);
    expect(seenCodes).toEqual(["EBUSY", "EPERM", "EACCES"]);
    expect(waits).toEqual([13, 25]);

    // Non-transient errors (e.g. ENOSPC) fail immediately without retrying.
    let nonTransientCalls = 0;
    expect(() => retryWindowsSyncLock(
      () => {
        nonTransientCalls += 1;
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      },
      { platform: "win32", waitsMs: [1, 2], sleep: () => {} },
    )).toThrow(/no space/);
    expect(nonTransientCalls).toBe(1);

    // Exhausted retries propagate the lock error cleanly, and platform gating keeps POSIX EACCES/EPERM distinct.
    let exhaustedCalls = 0;
    const busyErr = Object.assign(new Error("still busy"), { code: "EBUSY" });
    expect(() => retryWindowsSyncLock(
      () => {
        exhaustedCalls += 1;
        throw busyErr;
      },
      { platform: "win32", waitsMs: [0, 1], sleep: () => {} },
    )).toThrow(/still busy/);
    expect(exhaustedCalls).toBe(3);
    expect(isWindowsTransientLockError(busyErr, "win32")).toBe(true);
    expect(isWindowsTransientLockError(busyErr, "darwin")).toBe(false);
    expect(isWindowsTransientLockError(Object.assign(new Error("denied"), { code: "EACCES" }), "linux")).toBe(false);
  });

  it("retires stale layer selections cleanly after a shell upgrade without emitting failure telemetry", () => {
    const root = makeTempDir("ade-layer-retire-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const events: unknown[] = [];
    const store = createLayerStore({
      layersRootDir: root,
      component: "desktop",
      onEvent: (event) => events.push(event),
    });

    const staged = store.stage({
      ...makeSignedLayer({ id: "1-oldshell001", version: "1.2.101", seq: 1 }, kp.privateKey),
      keySet,
      runtimeEnv: RUNTIME,
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(store.activate(staged.layerId, { keySet, runtimeEnv: RUNTIME }).ok).toBe(true);
    expect(store.readState().current).toBe(staged.layerId);

    // Shell upgrades to 1.2.101 (same version as the previously active layer)
    // and also advances its baked anti-downgrade floor above the old layer's seq.
    const upgradedRuntime: LayerRuntimeEnv = { ...RUNTIME, shellVersion: "1.2.101", bakedFloor: 5 };
    const first = store.resolveActive({ keySet, runtimeEnv: upgradedRuntime });
    expect(first).toEqual({
      kind: "builtin",
      reason: "layer_not_newer_than_shell",
      fallbackFrom: staged.layerId,
    });
    expect(events).toEqual([]);
    expect(store.readState().current).toBeNull();
    expect(store.readState().previousGood).toEqual([]);

    // Subsequent boots see no active layer and emit zero telemetry.
    const second = store.resolveActive({ keySet, runtimeEnv: upgradedRuntime });
    expect(second).toEqual({
      kind: "builtin",
      reason: "no_active_layer",
      fallbackFrom: null,
    });
    expect(events).toEqual([]);
  });

  it("retires a selected layer whose directory is gone without telemetry when the shell already supersedes it, and reports a newer one", () => {
    const root = makeTempDir("ade-layer-missing-superseded-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const events: LayerTelemetryEvent[] = [];
    const store = createLayerStore({ layersRootDir: root, component: "desktop", onEvent: (event) => events.push(event) });
    const oldShell: LayerRuntimeEnv = { shellVersion: "1.2.148-beta.4", bakedFloor: 0 };
    const activateThenDelete = (id: string, version: string, seq: number) => {
      const staged = store.stage({ ...makeSignedLayer({ id, version, seq }, kp.privateKey), keySet, runtimeEnv: oldShell });
      expect(staged.ok).toBe(true);
      if (!staged.ok) throw new Error("stage failed");
      expect(store.activate(staged.layerId, { keySet, runtimeEnv: oldShell }).ok).toBe(true);
      fs.rmSync(path.join(root, "desktop", staged.layerId), { recursive: true, force: true });
      return staged.layerId;
    };

    // A full upgrade to 1.2.149-beta.1 left state.json naming a 1.2.148-beta.5 layer whose files are gone.
    const oldId = activateThenDelete("1002148005-aaaaaaaaaaaa", "1.2.148-beta.5", 1002148005);
    const newShell: LayerRuntimeEnv = { shellVersion: "1.2.149-beta.1", bakedFloor: 0 };
    expect(store.resolveActive({ keySet, runtimeEnv: newShell })).toEqual({
      kind: "builtin", reason: "layer_not_newer_than_shell", fallbackFrom: oldId,
    });
    expect(events).toEqual([]);
    expect(store.readState().current).toBeNull();

    // A missing layer newer than the shell is still a real failure.
    const newerId = activateThenDelete("1002150001-bbbbbbbbbbbb", "1.2.150-beta.1", 1002150001);
    expect(store.resolveActive({ keySet, runtimeEnv: newShell })).toMatchObject({ kind: "builtin", reason: "manifest_missing" });
    expect(events).toEqual([expect.objectContaining({ kind: "layer_boot_fallback", layerId: newerId, reason: "manifest_missing" })]);
  });

  it("retires a persisted selection whose seq falls below a monotonic floor so fallback does not repeat every boot", () => {
    const root = makeTempDir("ade-layer-below-floor-retire-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const events: LayerTelemetryEvent[] = [];
    const store = createLayerStore({
      layersRootDir: root,
      component: "desktop",
      onEvent: (event) => events.push(event),
    });

    const staged = store.stage({
      ...makeSignedLayer({ id: "2-newervers01", version: "1.2.105", seq: 2 }, kp.privateKey),
      keySet,
      runtimeEnv: RUNTIME,
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(store.activate(staged.layerId, { keySet, runtimeEnv: RUNTIME }).ok).toBe(true);

    // Same shell version, but bakedFloor rose past seq 2.
    const raisedFloorRuntime: LayerRuntimeEnv = { ...RUNTIME, bakedFloor: 5 };
    const first = store.resolveActive({ keySet, runtimeEnv: raisedFloorRuntime });
    expect(first).toEqual({
      kind: "builtin",
      reason: "seq_below_floor",
      fallbackFrom: staged.layerId,
    });
    expect(events.some((event) => event.kind === "layer_boot_fallback" && event.reason === "seq_below_floor")).toBe(true);
    expect(store.readState().current).toBeNull();

    events.length = 0;
    const second = store.resolveActive({ keySet, runtimeEnv: raisedFloorRuntime });
    expect(second).toEqual({
      kind: "builtin",
      reason: "no_active_layer",
      fallbackFrom: null,
    });
    expect(events).toEqual([]);
  });

  it("prunes GC-deleted entries from previousGood and self-heals dirty manifest_missing state without losing safety floors", () => {
    const root = makeTempDir("ade-layer-gc-phantom-");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const events: LayerTelemetryEvent[] = [];
    const store = createLayerStore({
      layersRootDir: root,
      component: "desktop",
      onEvent: (event) => events.push(event),
    });

    // Activate 5 layers so previousGood holds 4 IDs; mark layer 4 healthy with minSeq + quarantine layer 5.
    for (const [id, version, seq, minSeq] of [
      ["1-aaaaaaaaaaaa", "1.2.101", 1, undefined],
      ["2-bbbbbbbbbbbb", "1.2.102", 2, undefined],
      ["3-cccccccccccc", "1.2.103", 3, undefined],
      ["4-dddddddddddd", "1.2.104", 4, 3],
      ["5-eeeeeeeeeeee", "1.2.105", 5, undefined],
    ] as const) {
      const staged = store.stage({ ...makeSignedLayer({ id, version, seq, minSeq }, kp.privateKey), keySet, runtimeEnv: RUNTIME });
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;
      expect(store.activate(staged.layerId, { keySet, runtimeEnv: RUNTIME }).ok).toBe(true);
    }
    store.markHealthy("4-dddddddddddd", 4, 3);
    store.quarantine("5-eeeeeeeeeeee", "boot_crash");

    // 1. gc(2) deletes layer 1 on disk AND prunes state.previousGood to the kept set.
    const gcResult = store.gc(2);
    expect(gcResult.removedLayerDirs).toContain("1-aaaaaaaaaaaa");
    const afterGc = store.readState();
    expect(afterGc.current).toBe("4-dddddddddddd");
    expect(afterGc.previousGood).toEqual(["3-cccccccccccc", "2-bbbbbbbbbbbb"]);
    expect(afterGc.floor).toBe(4);
    expect(afterGc.newestAcceptedMinSeq).toBe(3);
    expect(afterGc.quarantined["5-eeeeeeeeeeee"]).toBeDefined();

    // 2. Simulate an already-dirty machine from an older build where gc() deleted
    // previousGood[2] on disk without pruning state.json, and a full shell upgrade
    // supersedes current + previousGood[0..1]. Even with an unparseable/high-seq
    // phantom ID, resolveActive retires it silently and never promotes it into current.
    const dirtyState = {
      ...afterGc,
      previousGood: [...afterGc.previousGood, "9999999999999-phantom00001"],
    };
    const serialized = `${JSON.stringify(dirtyState, null, 2)}\n`;
    fs.writeFileSync(`${store.statePath}.lkg`, serialized, "utf8");
    fs.writeFileSync(store.statePath, serialized, "utf8");
    events.length = 0;

    const upgradedRuntime: LayerRuntimeEnv = { shellVersion: "1.2.104", bakedFloor: 0 };
    const resolved = store.resolveActive({ keySet, runtimeEnv: upgradedRuntime });
    expect(resolved).toEqual({
      kind: "builtin",
      reason: "layer_not_newer_than_shell",
      fallbackFrom: "4-dddddddddddd",
    });
    expect(events).toEqual([]);
    const healed = store.readState();
    expect(healed.current).toBeNull();
    expect(healed.previousGood).toEqual([]);
    expect(healed.floor).toBe(4);
    expect(healed.newestAcceptedMinSeq).toBe(3);
    expect(healed.quarantined["5-eeeeeeeeeeee"]).toBeDefined();

    // 3. When state.current itself is genuinely manifest_missing (newer than shell),
    // resolveActive emits layer_boot_fallback ONCE and retires it so the next boot is clean.
    const missingCurrentState = {
      ...healed,
      current: "1002150001-missingcur01",
    };
    const missingSerialized = `${JSON.stringify(missingCurrentState, null, 2)}\n`;
    fs.writeFileSync(`${store.statePath}.lkg`, missingSerialized, "utf8");
    fs.writeFileSync(store.statePath, missingSerialized, "utf8");

    const firstMissing = store.resolveActive({ keySet, runtimeEnv: upgradedRuntime });
    expect(firstMissing).toEqual({
      kind: "builtin",
      reason: "manifest_missing",
      fallbackFrom: "1002150001-missingcur01",
    });
    expect(events).toEqual([
      expect.objectContaining({
        kind: "layer_boot_fallback",
        layerId: "1002150001-missingcur01",
        reason: "manifest_missing",
        fallbackTarget: "builtin",
      }),
    ]);
    expect(store.readState().current).toBeNull();
    expect(store.readState().floor).toBe(4);
    expect(store.readState().newestAcceptedMinSeq).toBe(3);
    expect(store.readState().quarantined["5-eeeeeeeeeeee"]).toBeDefined();

    events.length = 0;
    expect(store.resolveActive({ keySet, runtimeEnv: upgradedRuntime })).toEqual({
      kind: "builtin",
      reason: "no_active_layer",
      fallbackFrom: null,
    });
    expect(events).toEqual([]);
  });
});
