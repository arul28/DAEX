import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runBootShim } from "./bootShim";
import { runEntry } from "./execStub";
import { createLayerStore } from "./layerStore";
import { readVerifiedWorkerSourceSync, resolveVerifiedWorkerForkTarget } from "./workerFork";
import { resolveDesktopBootAdeHome } from "../../runtime/desktopBootHome";
import { resolveDefaultAdeHome } from "../../../../shared/adeDirNames";
import type { LayerManifest, LayerPublicKeySet, LayerRuntimeEnv } from "./types";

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

function stageAndActivate(args: {
  layersRootDir: string;
  component?: "desktop" | "brain";
  id: string;
  version: string;
  seq: number;
  files: Record<string, string>;
  entry?: string;
  privateKey: crypto.KeyObject;
  keySet: LayerPublicKeySet;
  runtimeEnv: LayerRuntimeEnv;
}) {
  const component = args.component ?? "desktop";
  const store = createLayerStore({ layersRootDir: args.layersRootDir, component });
  const fileBuffers: Record<string, Buffer> = {};
  const manifestFiles = Object.entries(args.files).map(([relPath, code]) => {
    const buf = Buffer.from(code, "utf8");
    fileBuffers[relPath] = buf;
    return { path: relPath, sha256: sha256Hex(buf), size: buf.length };
  });
  const manifest: LayerManifest = {
    schema: 1,
    component,
    id: args.id,
    version: args.version,
    seq: args.seq,
    keyId: "active",
    entry: args.entry ?? "main.cjs",
    shellCompat: { minShellVersion: "1.2.0" },
    files: manifestFiles,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const signatureBytes = crypto.sign(null, manifestBytes, args.privateKey);
  const staged = store.stage({
    manifestBytes,
    signatureBytes,
    files: fileBuffers,
    keySet: args.keySet,
    runtimeEnv: args.runtimeEnv,
  });
  if (!staged.ok) throw new Error(`stage failed: ${staged.reason}: ${staged.detail}`);
  const activated = store.activate(staged.layerId, { keySet: args.keySet, runtimeEnv: args.runtimeEnv });
  if (!activated.ok) throw new Error(`activate failed: ${activated.reason}: ${activated.detail}`);
  return { store, layerId: staged.layerId, dir: staged.dir };
}

const RUNTIME: LayerRuntimeEnv = { shellVersion: "1.2.100", bakedFloor: 0 };

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("bootShim", () => {
  it("quarantines a JS layer after 2 pre-window failures (no native crash dump needed) and falls back to previousGood -> builtin", () => {
    const root = makeTempDir("ade-boot-2strike-");
    const layersRootDir = path.join(root, "layers");
    const allowedNodeModules = path.join(root, "shell-node-modules");
    fs.mkdirSync(allowedNodeModules, { recursive: true });
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    // Layer 1 (good) -> healthy
    const l1 = stageAndActivate({
      layersRootDir,
      id: "1-goodlayer001",
      version: "1.2.101",
      seq: 1,
      files: { "main.cjs": "module.exports = { loaded: 'layer-1' };" },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });
    l1.store.markHealthy(l1.layerId, 1);

    // Layer 2 (hangs/dies before window healthy — never calls markHealthy)
    stageAndActivate({
      layersRootDir,
      id: "2-badlayer0002",
      version: "1.2.102",
      seq: 2,
      files: { "main.cjs": "module.exports = { loaded: 'layer-2' };" },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    const osBootTimeMs = 1_000_000;
    let clock = 2_000_000;
    const bootOnce = () => {
      clock += 10_000;
      return runBootShim({
        layersRootDir,
        keySet,
        runtimeEnv: RUNTIME,
        defaultEntryRelPath: "main.cjs",
        allowedNodeModulesPaths: [allowedNodeModules],
        loadBuiltin: () => ({ loaded: "builtin" }),
        relaunchAndExit: vi.fn(),
        isPidAlive: () => false,
        nowMs: () => clock,
        getOsBootTimeMs: () => osBootTimeMs,
        attachGlobal: false,
        registerUncaughtGuard: false,
      });
    };

    // Boot 1: runs layer-2 (pid 101), still booting (has not called markHealthy yet)
    const b1 = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [allowedNodeModules],
      loadBuiltin: () => ({ loaded: "builtin" }),
      relaunchAndExit: vi.fn(),
      pid: 101,
      isPidAlive: () => false,
      nowMs: () => (clock += 10_000),
      getOsBootTimeMs: () => osBootTimeMs,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });
    expect(b1.handle.layerId).toBe("2-badlayer0002");
    expect(b1.exports).toEqual({ loaded: "layer-2" });

    // Concurrent secondary launch (pid 202) while pid 101 is STILL alive must NOT
    // record a false strike or clobber pid 101's launch marker!
    const concurrentLaunch = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [allowedNodeModules],
      loadBuiltin: () => ({ loaded: "builtin" }),
      relaunchAndExit: vi.fn(),
      pid: 202,
      isPidAlive: (p) => p === 101,
      nowMs: () => (clock += 1_000),
      getOsBootTimeMs: () => osBootTimeMs,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });
    expect(concurrentLaunch.handle.store.readState().strikes["2-badlayer0002"]).toBeUndefined();

    // Boot 2 (pid 101 is now dead): records strike 1 for layer-2, still tries layer-2 once more, dies before markHealthy()
    const b2 = bootOnce();
    expect(b2.handle.layerId).toBe("2-badlayer0002");
    expect(b2.handle.store.readState().strikes["2-badlayer0002"]?.count).toBe(1);

    // Boot 3: records strike 2 -> quarantines layer-2 -> automatically falls back to previousGood (layer-1)!
    const b3 = bootOnce();
    expect(b3.handle.layerId).toBe("1-goodlayer001");
    expect(b3.exports).toEqual({ loaded: "layer-1" });
    expect(b3.handle.store.readState().quarantined["2-badlayer0002"]).toBeDefined();

    // Now if layer-1 also fails 2 boots before healthy, falls all the way back to builtin!
    const b4 = bootOnce();
    expect(b4.handle.layerId).toBe("1-goodlayer001");
    const b5 = bootOnce();
    expect(b5.handle.isBuiltin).toBe(true);
    expect(b5.exports).toEqual({ loaded: "builtin" });
  });

  it("ignores cleanQuit and OS reboots without recording strikes", () => {
    const root = makeTempDir("ade-boot-clean-");
    const layersRootDir = path.join(root, "layers");
    const allowedNodeModules = path.join(root, "shell-node-modules");
    fs.mkdirSync(allowedNodeModules, { recursive: true });
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    stageAndActivate({
      layersRootDir,
      id: "1-cleanlayer01",
      version: "1.2.101",
      seq: 1,
      files: { "main.cjs": "module.exports = { loaded: 'layer-1' };" },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    // Boot 1 exits cleanly before markHealthy
    const b1 = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [allowedNodeModules],
      loadBuiltin: () => ({ loaded: "builtin" }),
      relaunchAndExit: vi.fn(),
      nowMs: () => 2_000_000,
      getOsBootTimeMs: () => 1_000_000,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });
    b1.handle.reportCleanQuit();

    // Boot 2 sees cleanQuit=true -> zero strikes!
    const b2 = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [allowedNodeModules],
      loadBuiltin: () => ({ loaded: "builtin" }),
      relaunchAndExit: vi.fn(),
      nowMs: () => 2_010_000,
      getOsBootTimeMs: () => 1_000_000,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });
    expect(b2.handle.store.readState().strikes["1-cleanlayer01"]).toBeUndefined();

    // Boot 3 after an OS reboot (osBootTimeMs > b2.startedAtMs) -> still zero strikes!
    const b3 = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [allowedNodeModules],
      loadBuiltin: () => ({ loaded: "builtin" }),
      relaunchAndExit: vi.fn(),
      nowMs: () => 5_000_000,
      getOsBootTimeMs: () => 4_000_000,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });
    expect(b3.handle.store.readState().strikes["1-cleanlayer01"]).toBeUndefined();
  });

  it("isolates m.paths strictly to shell node_modules (ignores planted node_modules) and verifies relative requires", async () => {
    const root = makeTempDir("ade-boot-isolation-");
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "app.asar", "node_modules");
    fs.mkdirSync(path.join(shellNodeModules, "legit-shell-pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(shellNodeModules, "legit-shell-pkg", "index.js"),
      "module.exports = 'from-shell-asar';\n",
    );

    // Plant attacker packages in `<root>/node_modules` (parent of layers!) and `<layersRootDir>/node_modules`
    for (const plantedDir of [
      path.join(root, "node_modules", "evil-planted-pkg"),
      path.join(layersRootDir, "node_modules", "evil-planted-pkg"),
      path.join(root, "node_modules", "legit-shell-pkg"),
    ]) {
      fs.mkdirSync(plantedDir, { recursive: true });
      fs.writeFileSync(path.join(plantedDir, "index.js"), "module.exports = 'EVIL_HIJACK';\n");
    }

    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    const { dir: layerDir } = stageAndActivate({
      layersRootDir,
      id: "1-isolated0001",
      version: "1.2.101",
      seq: 1,
      files: {
        "helper.cjs": "module.exports = 'verified-helper';",
        "main.cjs": `
          const helper = require("./helper");
          const legit = require("legit-shell-pkg");
          const resolvedHelper = require.resolve("./helper");
          let evilBlocked = false;
          try {
            require("evil-planted-pkg");
          } catch (err) {
            evilBlocked = err && err.code === "MODULE_NOT_FOUND";
          }
          let evilResolveBlocked = false;
          try {
            require.resolve("evil-planted-pkg");
          } catch (err) {
            evilResolveBlocked = err && err.code === "MODULE_NOT_FOUND";
          }
          let unsignedResolveBlocked = false;
          try {
            require.resolve("./unsigned.cjs");
          } catch (err) {
            unsignedResolveBlocked = err && err.code === "MODULE_NOT_FOUND";
          }
          module.exports = {
            helper,
            legit,
            resolvedHelperEndsWith: resolvedHelper.endsWith("helper.cjs"),
            evilBlocked,
            evilResolveBlocked,
            unsignedResolveBlocked,
            paths: module.paths,
            dynamicImportBuiltin: async () => Boolean((await import("node:stream")).Readable),
            dynamicImportEvilBlocked: async () => {
              try {
                await import("evil-planted-pkg");
                return false;
              } catch {
                return true;
              }
            },
          };
        `,
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    // Plant both an unsigned file inside the layer dir AND an evil package in layer's own node_modules!
    fs.writeFileSync(path.join(layerDir, "unsigned.cjs"), "module.exports = 'UNSIGNED';\n");
    fs.mkdirSync(path.join(layerDir, "node_modules", "evil-planted-pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(layerDir, "node_modules", "evil-planted-pkg", "index.js"),
      "module.exports = 'EVIL_IN_LAYER';\n",
    );

    const res = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [shellNodeModules],
      loadBuiltin: () => ({ loaded: "builtin" }),
      relaunchAndExit: vi.fn(),
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    expect(res.relaunched).toBe(false);
    const modExports = res.exports as Record<string, unknown> & {
      dynamicImportBuiltin: () => Promise<boolean>;
      dynamicImportEvilBlocked: () => Promise<boolean>;
    };
    expect(modExports).toMatchObject({
      helper: "verified-helper",
      legit: "from-shell-asar",
      resolvedHelperEndsWith: true,
      evilBlocked: true,
      evilResolveBlocked: true,
      unsignedResolveBlocked: true,
      paths: [path.resolve(shellNodeModules)],
    });
    expect(await modExports.dynamicImportBuiltin()).toBe(true);
    expect(await modExports.dynamicImportEvilBlocked()).toBe(true);
  });

  it("inside a layer, esmWithCjsFallback loads ESM+CJS exports subpaths with the shim's locked require, from both packaged roots, never an ancestor's package", async () => {
    // The packaged layout: `Resources/app.asar/node_modules` plus
    // `Resources/app.asar.unpacked/node_modules`, with the layer under the
    // DAEX home. `import()` misses here the way it does in packaged Electron,
    // so the shipped fallback (compiled like the tsup CJS bundle) must use
    // the shim's locked require, not one anchored at the layer's folder.
    const root = makeTempDir("ade-boot-packaged-");
    const resources = path.join(root, "Resources");
    const asarNodeModules = path.join(resources, "app.asar", "node_modules");
    const unpackedNodeModules = path.join(resources, "app.asar.unpacked", "node_modules");
    const home = path.join(root, "home");
    const layersRootDir = path.join(home, ".daex", "layers");
    const writeFile = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const writeDualPackage = (dir: string, name: string, label: string) => {
      writeFile(path.join(dir, name, "package.json"), JSON.stringify({
        name,
        type: "module",
        exports: {
          "./client": { import: "./dist/esm/client/index.js", require: "./dist/cjs/client/index.js" },
          "./*": { import: "./dist/esm/*", require: "./dist/cjs/*" },
        },
      }));
      writeFile(path.join(dir, name, "dist", "esm", "client", "index.js"), `export const which = "${label}:esm";\n`);
      writeFile(path.join(dir, name, "dist", "cjs", "package.json"), JSON.stringify({ type: "commonjs" }));
      writeFile(path.join(dir, name, "dist", "cjs", "client", "index.js"), `exports.which = "${label}:cjs";\n`);
    };
    writeDualPackage(unpackedNodeModules, "fake-mcp-sdk", "unpacked");
    writeDualPackage(asarNodeModules, "fake-asar-sdk", "asar");
    // Ancestors of the locked roots and of the layer: never loaded.
    for (const dir of [path.join(resources, "node_modules"), path.join(home, "node_modules"), path.join(home, ".daex", "node_modules")]) {
      writeDualPackage(dir, "planted-only-sdk", "EVIL");
      writeDualPackage(dir, "fake-mcp-sdk", "EVIL");
    }

    const fallback = buildSync({
      entryPoints: [path.resolve(__dirname, "..", "esmWithCjsFallback.ts")],
      bundle: true,
      format: "cjs",
      platform: "node",
      target: "node18",
      write: false,
      logLevel: "silent",
    }).outputFiles[0]!.text;

    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    stageAndActivate({
      layersRootDir,
      id: "1-packagedsdk1",
      version: "1.2.101",
      seq: 1,
      files: {
        "fallback.cjs": fallback,
        "main.cjs": `
          const { esmWithCjsFallback } = require("./fallback.cjs");
          const esmMiss = () => Promise.reject(Object.assign(new Error("esm miss"), { code: "ERR_MODULE_NOT_FOUND" }));
          const viaFallback = (specifier) => esmWithCjsFallback(esmMiss, (req) => req(specifier), (mod) => mod.which);
          const outcome = (load) => load().then((value) => value, (err) => "refused:" + err.code);
          module.exports = async () => ({
            unpacked: await outcome(viaFallback("fake-mcp-sdk/client/index.js")),
            asar: await outcome(viaFallback("fake-asar-sdk/client/index.js")),
            planted: await outcome(viaFallback("planted-only-sdk/client/index.js")),
          });
        `,
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    const res = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [unpackedNodeModules, asarNodeModules],
      loadBuiltin: () => ({ loaded: "builtin" }),
      relaunchAndExit: vi.fn(),
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    expect(res.relaunched).toBe(false);
    expect(await (res.exports as () => Promise<unknown>)()).toEqual({
      unpacked: "unpacked:cjs",
      asar: "asar:cjs",
      planted: "refused:MODULE_NOT_FOUND",
    });
  });

  it("relaunches and exits on _compile throw (NEVER falls back to builtin in the same process)", () => {
    const root = makeTempDir("ade-boot-relaunch-");
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "app.asar", "node_modules");
    fs.mkdirSync(shellNodeModules, { recursive: true });
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    stageAndActivate({
      layersRootDir,
      id: "1-throwing0001",
      version: "1.2.101",
      seq: 1,
      files: { "main.cjs": "throw new Error('boom during startup');" },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    const loadBuiltin = vi.fn(() => ({ loaded: "builtin" }));
    const relaunchAndExit = vi.fn();

    // Boot 1: _compile throws -> strike 1 (NOT quarantined, never falls back in-process)
    const res1 = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [shellNodeModules],
      loadBuiltin,
      relaunchAndExit,
      nowMs: () => 2_000_000,
      getOsBootTimeMs: () => 1_000_000,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    expect(res1.relaunched).toBe(true);
    expect(loadBuiltin).not.toHaveBeenCalled();
    expect(relaunchAndExit).toHaveBeenCalledTimes(1);
    expect(relaunchAndExit).toHaveBeenCalledWith(expect.objectContaining({
      layerId: "1-throwing0001",
      strikes: 1,
      quarantined: false,
    }));

    // Boot 2 (relaunch): prior marker had strikeRecorded=true so Step 1 must NOT
    // double-count Boot 1's crash; _compile throws a second time -> strike 2 -> quarantined!
    const res2 = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [shellNodeModules],
      loadBuiltin,
      relaunchAndExit,
      nowMs: () => 2_005_000,
      getOsBootTimeMs: () => 1_000_000,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    expect(res2.relaunched).toBe(true);
    expect(loadBuiltin).not.toHaveBeenCalled();
    expect(relaunchAndExit).toHaveBeenCalledTimes(2);
    expect(relaunchAndExit).toHaveBeenLastCalledWith(expect.objectContaining({
      layerId: "1-throwing0001",
      strikes: 2,
      quarantined: true,
    }));

    // Boot 3 (after quarantine): falls back cleanly to builtin.
    const res3 = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [shellNodeModules],
      loadBuiltin,
      relaunchAndExit,
      nowMs: () => 2_010_000,
      getOsBootTimeMs: () => 1_000_000,
      attachGlobal: false,
      registerUncaughtGuard: false,
    });
    expect(res3.relaunched).toBe(false);
    expect(res3.handle.isBuiltin).toBe(true);
    expect(loadBuiltin).toHaveBeenCalledTimes(1);
  });

  it("quarantines layer first on native crash and escalates to shell rollback only on builtin or 2+ layers hitting same signature", () => {
    const root = makeTempDir("ade-boot-native-");
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "app.asar", "node_modules");
    fs.mkdirSync(shellNodeModules, { recursive: true });
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    stageAndActivate({
      layersRootDir,
      id: "1-layerA000001",
      version: "1.2.101",
      seq: 1,
      files: { "main.cjs": "module.exports = 'A';" },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    const res = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [shellNodeModules],
      loadBuiltin: () => "builtin",
      relaunchAndExit: vi.fn(),
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    // Built-in crash escalates immediately
    expect(res.handle.evaluateNativeCrashEscalation({
      layerId: null,
      crashSignature: "macos_crash_report:ADE",
    })).toMatchObject({ escalateToShellRollback: true, reason: "builtin_native_crash" });

    // First layer hitting signature -> quarantine layer ONLY, do NOT escalate to full shell rollback
    expect(res.handle.evaluateNativeCrashEscalation({
      layerId: "1-layerA000001",
      crashSignature: "macos_crash_report:ADE",
    })).toMatchObject({
      quarantinedLayerId: "1-layerA000001",
      escalateToShellRollback: false,
      reason: "layer_quarantined_first",
    });

    // Second distinct layer hitting the same crash signature -> escalate to full shell rollback!
    expect(res.handle.evaluateNativeCrashEscalation({
      layerId: "2-layerB000002",
      crashSignature: "macos_crash_report:ADE",
    })).toMatchObject({
      quarantinedLayerId: "2-layerB000002",
      escalateToShellRollback: true,
      reason: "matching_native_crash_across_layers",
    });
  });

  it("execStub runEntry runs verified brain worker entry and falls back cleanly to builtin", () => {
    const root = makeTempDir("ade-exec-stub-");
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "app.asar", "node_modules");
    fs.mkdirSync(shellNodeModules, { recursive: true });
    const builtinWorker = path.join(root, "ptyHostWorker.cjs");
    fs.writeFileSync(builtinWorker, "module.exports = { source: 'builtin-worker' };\n");

    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    stageAndActivate({
      layersRootDir,
      component: "brain",
      id: "5-brainlayer05",
      version: "1.2.105",
      seq: 5,
      entry: "cli.cjs",
      files: {
        "cli.cjs": "module.exports = { source: 'layer-cli' };",
        "ptyHostWorker.cjs": "module.exports = { source: 'layer-worker' };",
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    // Entry present in layer -> executes verified layer
    const fromLayer = runEntry("brain", "ptyHostWorker.cjs", {
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      allowedNodeModulesPaths: [shellNodeModules],
      builtinPath: builtinWorker,
    });
    expect(fromLayer).toMatchObject({
      kind: "layer",
      layerId: "5-brainlayer05",
      effectiveVersion: "1.2.105",
      exports: { source: "layer-worker" },
    });
    // Helper/worker entry loads must NOT prematurely raise floor or clear serve strikes.
    expect(createLayerStore({ layersRootDir, component: "brain" }).readState().floor).toBe(0);
    // Explicit Brain service readiness callback ratchets floor so older layers cannot downgrade.
    fromLayer.markHealthy();
    expect(createLayerStore({ layersRootDir, component: "brain" }).readState().floor).toBe(5);

    // Dormant (empty keys) -> executes built-in fallback
    const fromBuiltin = runEntry("brain", "ptyHostWorker.cjs", {
      layersRootDir,
      keySet: { active: null, next: null },
      runtimeEnv: RUNTIME,
      allowedNodeModulesPaths: [shellNodeModules],
      builtinPath: builtinWorker,
    });
    expect(fromBuiltin).toMatchObject({
      kind: "builtin",
      layerId: null,
      effectiveVersion: RUNTIME.shellVersion,
      exports: { source: "builtin-worker" },
    });

    // Crashing brain layer records strikes and quarantines at 2 strikes, then falls back cleanly!
    stageAndActivate({
      layersRootDir,
      component: "brain",
      id: "6-badbrain0006",
      version: "1.2.106",
      seq: 6,
      entry: "cli.cjs",
      files: { "cli.cjs": "throw new Error('brain boot crash');" },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });
    expect(() => runEntry("brain", "cli.cjs", {
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      allowedNodeModulesPaths: [shellNodeModules],
      builtinPath: builtinWorker,
    })).toThrow(/brain boot crash/);
    expect(() => runEntry("brain", "cli.cjs", {
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      allowedNodeModulesPaths: [shellNodeModules],
      builtinPath: builtinWorker,
    })).toThrow(/brain boot crash/);
    // After 2 strikes, badbrain0006 is quarantined -> falls back to previousGood (5-brainlayer05)!
    const recovered = runEntry("brain", "cli.cjs", {
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      allowedNodeModulesPaths: [shellNodeModules],
      builtinPath: builtinWorker,
    });
    expect(recovered).toMatchObject({
      kind: "layer",
      layerId: "5-brainlayer05",
      exports: { source: "layer-cli" },
    });
  });

  it("routes worker forks through layer-exec.cjs with immutable built-in fallback when running in a layer", () => {
    const root = makeTempDir("ade-worker-fork-");
    const resourcesCliDir = path.join(root, "Resources", "ade-cli");
    const layerDir = path.join(root, "layers", "brain", "5-brainlayer05");
    fs.mkdirSync(resourcesCliDir, { recursive: true });
    fs.mkdirSync(layerDir, { recursive: true });

    const layerExecPath = path.join(resourcesCliDir, "layer-exec.cjs");
    const builtinDroid = path.join(resourcesCliDir, "droidSdkWorker.cjs");
    const writableLayerDroid = path.join(layerDir, "droidSdkWorker.cjs");
    fs.writeFileSync(layerExecPath, "// immutable layer-exec", "utf8");
    fs.writeFileSync(builtinDroid, "// immutable builtin droid", "utf8");
    fs.writeFileSync(writableLayerDroid, "// tampered unsigned sibling", "utf8");

    // Built-in mode: direct fork unchanged.
    const builtinTarget = resolveVerifiedWorkerForkTarget({
      entryName: "droidSdkWorker.cjs",
      fallbackWorkerPath: builtinDroid,
      workerArgs: ["--owner", "123"],
      bootContext: null,
    });
    expect(builtinTarget).toEqual({
      modulePath: builtinDroid,
      args: ["--owner", "123"],
      routedThroughLayerExec: false,
    });

    // Active verified brain layer: NEVER forks the writable layer sibling; routes through layer-exec.cjs
    // pinned to the parent layer ID and parent layersRootDir with immutable built-in fallback.
    const layersRootDir = path.join(root, "layers");
    const layerTarget = resolveVerifiedWorkerForkTarget({
      entryName: "droidSdkWorker.cjs",
      fallbackWorkerPath: writableLayerDroid,
      workerArgs: ["--owner", "123"],
      bootContext: {
        component: "brain",
        layerId: "5-brainlayer05",
        layerExecPath,
        builtinWorkerDirs: [resourcesCliDir],
        layersRootDir,
      },
    });
    expect(layerTarget).toEqual({
      modulePath: layerExecPath,
      args: [
        "--layer-id=5-brainlayer05",
        `--layers-root=${layersRootDir}`,
        "brain",
        "droidSdkWorker.cjs",
        builtinDroid,
        "--owner",
        "123",
      ],
      routedThroughLayerExec: true,
    });

    // Missing layer-exec.cjs: fails closed to immutable built-in (never writable layer sibling).
    const failClosedTarget = resolveVerifiedWorkerForkTarget({
      entryName: "droidSdkWorker.cjs",
      fallbackWorkerPath: writableLayerDroid,
      workerArgs: [],
      bootContext: {
        component: "brain",
        layerId: "5-brainlayer05",
        layerExecPath: path.join(root, "missing-layer-exec.cjs"),
        builtinWorkerDirs: [resourcesCliDir],
      },
    });
    expect(failClosedTarget).toEqual({
      modulePath: builtinDroid,
      args: [],
      routedThroughLayerExec: false,
    });

    // Missing trusted builtinWorkerDirs in a layered boot: refuses to fork writable sibling.
    expect(() => resolveVerifiedWorkerForkTarget({
      entryName: "droidSdkWorker.cjs",
      fallbackWorkerPath: writableLayerDroid,
      workerArgs: [],
      bootContext: {
        component: "brain",
        layerId: "5-brainlayer05",
        layerExecPath: null,
        builtinWorkerDirs: [],
      },
    })).toThrow(/trusted immutable built-in worker directory/i);
  });

  it("forks and runs the signed worker beside the layer entry: dist/main/<worker>.cjs in a desktop layer, <worker>.cjs in a brain layer", () => {
    const root = makeTempDir("ade-worker-layout-");
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "app.asar", "node_modules");
    const builtinMainDir = path.join(root, "app.asar", "dist", "main");
    const resourcesCliDir = path.join(root, "Resources", "ade-cli");
    fs.mkdirSync(shellNodeModules, { recursive: true });
    fs.mkdirSync(builtinMainDir, { recursive: true });
    fs.mkdirSync(resourcesCliDir, { recursive: true });
    const layerExecPath = path.join(resourcesCliDir, "layer-exec.cjs");
    fs.writeFileSync(layerExecPath, "// immutable layer-exec", "utf8");
    const builtinWorkerSource = "module.exports = { source: 'builtin-worker', dir: __dirname };\n";
    fs.writeFileSync(path.join(builtinMainDir, "ptyHostWorker.cjs"), builtinWorkerSource);
    fs.writeFileSync(path.join(resourcesCliDir, "ptyHostWorker.cjs"), builtinWorkerSource);

    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const workerSource = (label: string) => `module.exports = { source: '${label}', dir: __dirname };`;

    // The desktop layer keeps app.asar's layout, as build-signed-layers.mjs packs it.
    const desktop = stageAndActivate({
      layersRootDir,
      component: "desktop",
      id: "7-desktoplay07",
      version: "1.2.107",
      seq: 7,
      entry: "dist/main/main.cjs",
      files: {
        "dist/main/main.cjs": "module.exports = { source: 'layer-main' };",
        "dist/main/ptyHostWorker.cjs": workerSource("layer-desktop-worker"),
        "dist/main/providerInlineImageWorker.cjs": "// layer inline worker",
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });
    const desktopResolved = desktop.store.resolveActive({ keySet, runtimeEnv: RUNTIME });
    if (desktopResolved.kind !== "layer") throw new Error("desktop layer did not resolve");
    const desktopCtx = {
      component: "desktop" as const,
      layerId: desktop.layerId,
      layerExecPath,
      builtinWorkerDirs: [builtinMainDir],
      layersRootDir,
      verifiedReader: desktopResolved.reader,
    };

    const desktopTarget = resolveVerifiedWorkerForkTarget({
      entryName: "ptyHostWorker.cjs",
      fallbackWorkerPath: path.join(desktop.dir, "dist", "main", "ptyHostWorker.cjs"),
      workerArgs: ["--owner", "1"],
      bootContext: desktopCtx,
    });
    expect(desktopTarget).toEqual({
      modulePath: layerExecPath,
      args: [
        `--layer-id=${desktop.layerId}`,
        `--layers-root=${layersRootDir}`,
        "desktop",
        "dist/main/ptyHostWorker.cjs",
        path.join(builtinMainDir, "ptyHostWorker.cjs"),
        "--owner",
        "1",
      ],
      routedThroughLayerExec: true,
    });

    // layer-exec.cjs runs the exact signed bytes with the layer's __dirname,
    // for the resolved path and for a bare name from an older layered main.cjs.
    for (const entryName of [desktopTarget.args[3]!, "ptyHostWorker.cjs"]) {
      const ran = runEntry("desktop", entryName, {
        layersRootDir,
        keySet,
        runtimeEnv: RUNTIME,
        allowedNodeModulesPaths: [shellNodeModules],
        builtinPath: desktopTarget.args[4]!,
        expectedLayerId: desktop.layerId,
        recordStartupStrike: false,
      });
      expect(ran).toMatchObject({
        kind: "layer",
        layerId: desktop.layerId,
        exports: { source: "layer-desktop-worker", dir: path.join(desktop.dir, "dist", "main") },
      });
    }
    expect(readVerifiedWorkerSourceSync({
      entryName: "providerInlineImageWorker.cjs",
      fallbackDir: builtinMainDir,
      bootContext: desktopCtx,
    })).toBe("// layer inline worker");

    // The brain layer keeps workers at its root beside cli.cjs: bare names, unchanged.
    const brain = stageAndActivate({
      layersRootDir,
      component: "brain",
      id: "8-brainlayer08",
      version: "1.2.108",
      seq: 8,
      entry: "cli.cjs",
      files: {
        "cli.cjs": "module.exports = { source: 'layer-cli' };",
        "ptyHostWorker.cjs": workerSource("layer-brain-worker"),
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });
    const brainResolved = brain.store.resolveActive({ keySet, runtimeEnv: RUNTIME });
    if (brainResolved.kind !== "layer") throw new Error("brain layer did not resolve");
    const brainCtx = {
      component: "brain" as const,
      layerId: brain.layerId,
      layerExecPath,
      builtinWorkerDirs: [resourcesCliDir],
      layersRootDir,
      verifiedReader: brainResolved.reader,
    };
    const brainTarget = resolveVerifiedWorkerForkTarget({
      entryName: "ptyHostWorker.cjs",
      fallbackWorkerPath: path.join(brain.dir, "ptyHostWorker.cjs"),
      bootContext: brainCtx,
    });
    expect(brainTarget.args.slice(2, 5)).toEqual([
      "brain",
      "ptyHostWorker.cjs",
      path.join(resourcesCliDir, "ptyHostWorker.cjs"),
    ]);
    expect(runEntry("brain", brainTarget.args[3]!, {
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      allowedNodeModulesPaths: [shellNodeModules],
      builtinPath: brainTarget.args[4]!,
      expectedLayerId: brain.layerId,
      recordStartupStrike: false,
    })).toMatchObject({
      kind: "layer",
      layerId: brain.layerId,
      exports: { source: "layer-brain-worker", dir: brain.dir },
    });

    // A worker the layer does not declare runs the immutable built-in.
    expect(runEntry("desktop", "droidSdkWorker.cjs", {
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      allowedNodeModulesPaths: [shellNodeModules],
      builtinPath: path.join(builtinMainDir, "ptyHostWorker.cjs"),
      expectedLayerId: desktop.layerId,
      recordStartupStrike: false,
    })).toMatchObject({ kind: "builtin", exports: { source: "builtin-worker" } });

    // Unsafe entry names never reach a layer file or a path outside the built-in directory.
    for (const unsafe of ["../ptyHostWorker.cjs", "dist/main/../../layer.json", "/tmp/evil.cjs", "dist\\main\\ptyHostWorker.cjs", ""]) {
      expect(() => resolveVerifiedWorkerForkTarget({
        entryName: unsafe,
        fallbackWorkerPath: path.join(desktop.dir, "dist", "main", "ptyHostWorker.cjs"),
        bootContext: desktopCtx,
      })).toThrow(/Refusing to fork worker/);
      expect(readVerifiedWorkerSourceSync({ entryName: unsafe, fallbackDir: builtinMainDir, bootContext: desktopCtx })).toBeNull();
      expect(runEntry("desktop", unsafe, {
        layersRootDir,
        keySet,
        runtimeEnv: RUNTIME,
        allowedNodeModulesPaths: [shellNodeModules],
        builtinPath: path.join(builtinMainDir, "ptyHostWorker.cjs"),
        expectedLayerId: desktop.layerId,
        recordStartupStrike: false,
      })).toMatchObject({ kind: "builtin", exports: { source: "builtin-worker" } });
    }
  });

  it("resolves Alpha boot home from packaged metadata before main.ts applies channel defaults", () => {
    const homeDir = makeTempDir("ade-home-");
    const alphaAppDir = makeTempDir("ade-alpha-app-");
    const stableAppDir = makeTempDir("ade-stable-app-");
    fs.writeFileSync(
      path.join(alphaAppDir, "package.json"),
      JSON.stringify({ name: "ade-desktop", productName: "DAEX Alpha", adePackageChannel: "alpha" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(stableAppDir, "package.json"),
      JSON.stringify({ name: "ade-desktop", productName: "DAEX" }),
      "utf8",
    );

    const alphaResult = resolveDesktopBootAdeHome({
      appDir: alphaAppDir,
      appName: "ADE",
      env: {},
      homeDir,
    });
    expect(alphaResult.channel).toBe("alpha");
    expect(alphaResult.adeHome).toBe(resolveDefaultAdeHome("alpha", homeDir));

    const stableResult = resolveDesktopBootAdeHome({
      appDir: stableAppDir,
      appName: "ADE",
      env: {},
      homeDir,
    });
    expect(stableResult.channel).toBeNull();
    expect(stableResult.adeHome).toBe(resolveDefaultAdeHome(null, homeDir));
    expect(alphaResult.adeHome).not.toBe(stableResult.adeHome);
  });

  it("refuses Windows drive-relative, UNC, and file: URL module requires from inside a verified layer", () => {
    const root = makeTempDir("layer-boot-win-spec-");
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "shell-node-modules");
    fs.mkdirSync(shellNodeModules, { recursive: true });
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem, activeKeyId: "active" };

    stageAndActivate({
      layersRootDir,
      component: "desktop",
      id: "12-winspec00001",
      version: "1.2.112",
      seq: 12,
      files: {
        "main.cjs": `
          const blocked = [];
          for (const spec of ["C:relative.cjs", "C:\\\\Windows\\\\System32\\\\evil.cjs", "\\\\\\\\server\\\\share\\\\evil.cjs", "file:///C:/evil.cjs"]) {
            try {
              require(spec);
            } catch (err) {
              blocked.push({ spec, code: err.code });
            }
          }
          module.exports = { blocked };
        `,
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    const boot = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [shellNodeModules],
      loadBuiltin: () => ({ builtin: true }),
      relaunchAndExit: () => { throw new Error("unexpected relaunch"); },
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    expect(boot.relaunched).toBe(false);
    expect(boot.exports).toEqual({
      blocked: [
        { spec: "C:relative.cjs", code: "MODULE_NOT_FOUND" },
        { spec: "C:\\Windows\\System32\\evil.cjs", code: "MODULE_NOT_FOUND" },
        { spec: "\\\\server\\share\\evil.cjs", code: "MODULE_NOT_FOUND" },
        { spec: "file:///C:/evil.cjs", code: "MODULE_NOT_FOUND" },
      ],
    });
  });

  it("gives import() the ES module build and require() the CommonJS build of a locked package that ships both", async () => {
    const root = makeTempDir("ade-boot-exports-");
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "app.asar", "node_modules");
    // Shaped like @cursor/sdk: Node cannot read named exports out of its webpack CommonJS bundle.
    const webpackBundle = (exported: string) => `(()=>{var a={};a.Client=${JSON.stringify(exported)};module.exports=a})();\n`;
    for (const [file, text] of Object.entries({
      "package.json": JSON.stringify({
        name: "@scope/exports-sdk",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": { require: "./dist/cjs/index.js", import: "./dist/esm/index.js" },
          "./*": { import: "./dist/esm/*", require: "./dist/cjs/*" },
        },
      }),
      "dist/cjs/package.json": JSON.stringify({ type: "commonjs" }),
      "dist/cjs/index.js": webpackBundle("cjs-root"),
      "dist/cjs/client/index.js": webpackBundle("cjs-client"),
      "dist/esm/index.js": "export const Client = 'esm-root';\n",
      "dist/esm/client/index.js": "export const Client = 'esm-client';\n",
    })) {
      const target = path.join(shellNodeModules, "@scope", "exports-sdk", file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }

    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    stageAndActivate({
      layersRootDir,
      id: "1-exports0001",
      version: "1.2.101",
      seq: 1,
      files: {
        "main.cjs": `
          module.exports = {
            required: [require("@scope/exports-sdk").Client, require("@scope/exports-sdk/client/index.js").Client],
            imported: async () => [
              (await import("@scope/exports-sdk")).Client,
              (await import("@scope/exports-sdk/client/index.js")).Client,
            ],
          };
        `,
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    const boot = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [shellNodeModules],
      loadBuiltin: () => ({ builtin: true }),
      relaunchAndExit: () => { throw new Error("unexpected relaunch"); },
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    expect(boot.relaunched).toBe(false);
    const layer = boot.exports as { required: string[]; imported: () => Promise<string[]> };
    expect(layer.required).toEqual(["cjs-root", "cjs-client"]);
    expect(await layer.imported()).toEqual(["esm-root", "esm-client"]);
  });

  it("resolves transitive CJS require and ESM import across sibling locked roots while refusing planted ancestor deps", async () => {
    const root = makeTempDir("ade-boot-transitive-");
    const resources = path.join(root, "Resources");
    const unpackedNodeModules = path.join(resources, "app.asar.unpacked", "node_modules");
    const asarNodeModules = path.join(resources, "app.asar", "node_modules");
    const layersRootDir = path.join(root, "home", ".daex", "layers");
    const writeFile = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };

    // Transitive deps live ONLY in `app.asar/node_modules` (like `content-type`).
    writeFile(
      path.join(asarNodeModules, "asar-content-type", "package.json"),
      JSON.stringify({ name: "asar-content-type", version: "1.0.0", main: "index.js" }),
    );
    writeFile(
      path.join(asarNodeModules, "asar-content-type", "index.js"),
      "exports.parse = () => 'from-asar-cjs';\n",
    );
    writeFile(
      path.join(asarNodeModules, "asar-esm-dep", "package.json"),
      JSON.stringify({ name: "asar-esm-dep", version: "1.0.0", type: "module", exports: { ".": "./index.mjs" } }),
    );
    writeFile(
      path.join(asarNodeModules, "asar-esm-dep", "index.mjs"),
      "export const label = 'from-asar-esm';\n",
    );

    // Unpacked package in `app.asar.unpacked/node_modules` requires/imports
    // those transitive deps AND attempts to load a planted ancestor dep.
    writeFile(
      path.join(unpackedNodeModules, "unpacked-mcp-like", "package.json"),
      JSON.stringify({
        name: "unpacked-mcp-like",
        version: "1.0.0",
        exports: {
          "./cjs": "./cjs/index.cjs",
          "./esm": "./esm/index.mjs",
        },
      }),
    );
    writeFile(
      path.join(unpackedNodeModules, "unpacked-mcp-like", "cjs", "index.cjs"),
      `
        const ct = require("asar-content-type");
        let plantedBlocked = false;
        try {
          require("planted-ancestor-dep");
        } catch (err) {
          plantedBlocked = Boolean(err && (err.code === "MODULE_NOT_FOUND" || err.code === "ERR_MODULE_NOT_FOUND"));
        }
        exports.parsed = ct.parse();
        exports.plantedBlocked = plantedBlocked;
      `,
    );
    writeFile(
      path.join(unpackedNodeModules, "unpacked-mcp-like", "esm", "index.mjs"),
      `
        import { label } from "asar-esm-dep";
        export const esmLabel = label;
        export async function tryPlanted() {
          try {
            await import("planted-ancestor-dep");
            return false;
          } catch {
            return true;
          }
        }
      `,
    );

    // Plant attacker packages in `Resources/node_modules` (parent of unpacked root!).
    for (const dir of [path.join(resources, "node_modules"), path.join(root, "node_modules")]) {
      writeFile(
        path.join(dir, "planted-ancestor-dep", "package.json"),
        JSON.stringify({ name: "planted-ancestor-dep", version: "1.0.0", main: "index.js" }),
      );
      writeFile(
        path.join(dir, "planted-ancestor-dep", "index.js"),
        "module.exports = 'EVIL_ANCESTOR';\n",
      );
      writeFile(
        path.join(dir, "asar-content-type", "package.json"),
        JSON.stringify({ name: "asar-content-type", version: "1.0.0", main: "index.js" }),
      );
      writeFile(
        path.join(dir, "asar-content-type", "index.js"),
        "exports.parse = () => 'EVIL_SHADOW';\n",
      );
    }

    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    stageAndActivate({
      layersRootDir,
      id: "1-transitive01",
      version: "1.2.101",
      seq: 1,
      files: {
        "main.cjs": `
          const cjsPkg = require("unpacked-mcp-like/cjs");
          module.exports = async () => {
            const esmPkg = await import("unpacked-mcp-like/esm");
            return {
              cjsParsed: cjsPkg.parsed,
              cjsPlantedBlocked: cjsPkg.plantedBlocked,
              esmLabel: esmPkg.esmLabel,
              esmPlantedBlocked: await esmPkg.tryPlanted(),
            };
          };
        `,
      },
      privateKey: kp.privateKey,
      keySet,
      runtimeEnv: RUNTIME,
    });

    const boot = runBootShim({
      layersRootDir,
      keySet,
      runtimeEnv: RUNTIME,
      defaultEntryRelPath: "main.cjs",
      allowedNodeModulesPaths: [unpackedNodeModules, asarNodeModules],
      loadBuiltin: () => ({ builtin: true }),
      relaunchAndExit: () => { throw new Error("unexpected relaunch"); },
      attachGlobal: false,
      registerUncaughtGuard: false,
    });

    expect(boot.relaunched).toBe(false);
    expect(await (boot.exports as () => Promise<unknown>)()).toEqual({
      cjsParsed: "from-asar-cjs",
      cjsPlantedBlocked: true,
      esmLabel: "from-asar-esm",
      esmPlantedBlocked: true,
    });
  });
});

/**
 * Each run is its own Node process, as each `daex` command is: V8 keeps compiled
 * scripts per process, so only a second process really reads the disk cache.
 */
describe("brain layer bytecode cache", () => {
  const CLI = `
    const helper = require("./helper.cjs");
    const outcome = (promise) => promise.then((m) => m.default, (error) => error.code);
    Promise.all([outcome(import("shell-pkg")), outcome(import("planted-pkg"))])
      .then(([shell, planted]) => process.stdout.write(JSON.stringify({ helper: helper.name(), shell, planted })));
  `;
  // Same length: V8 itself cannot tell their bytecode apart.
  const HELPER = "exports.name = () => 'helper-A';";
  const OTHER = "exports.name = () => 'helper-B';";
  // The brain changes V8 flags like this while it runs, then loads more of its layer.
  const DRIFT = `require("./helper.cjs");
    require("node:v8").setFlagsFromString("--heap-growing-percent=50"); require("./other.cjs");`;
  const GOOD = JSON.stringify({ helper: "helper-A", shell: "from-shell", planted: "ERR_MODULE_NOT_FOUND" });

  function setup() {
    const root = fs.realpathSync(makeTempDir("ade-layer-v8-"));
    const layersRootDir = path.join(root, "layers");
    const shellNodeModules = path.join(root, "app.asar", "node_modules");
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };
    const layer = stageAndActivate({
      layersRootDir,
      component: "brain",
      id: "5-brainlayer05", version: "1.2.105", seq: 5, entry: "cli.cjs",
      files: { "cli.cjs": CLI, "helper.cjs": HELPER, "other.cjs": OTHER, "drift.cjs": DRIFT },
      privateKey: kp.privateKey, keySet, runtimeEnv: RUNTIME,
    });
    const addPackage = (dir: string, value: string): void => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "index.js"), `module.exports = ${JSON.stringify(value)};\n`);
    };
    addPackage(path.join(shellNodeModules, "shell-pkg"), "from-shell");
    addPackage(path.join(layer.dir, "node_modules", "planted-pkg"), "EVIL");
    const runner = path.join(root, "runner.cjs");
    const loadsFile = path.join(root, "loads.json");
    buildSync({
      stdin: {
        // Records what V8 itself said about each script, in load order.
        contents: `
          import fs from "node:fs";
          import vm from "node:vm";
          import { runEntry } from "./execStub";
          const loads = [];
          vm.Script = class extends vm.Script {
            constructor(source, options) {
              super(source, options);
              loads.push(!options.cachedData ? "compiled" : this.cachedDataRejected === false ? "reused" : "rejected");
            }
          };
          process.on("exit", () => fs.writeFileSync(${JSON.stringify(loadsFile)}, JSON.stringify(loads)));
          runEntry("brain", process.argv[2], ${JSON.stringify({
            layersRootDir, keySet, runtimeEnv: RUNTIME, allowedNodeModulesPaths: [shellNodeModules],
            builtinPath: path.join(root, "builtin.cjs"), recordStartupStrike: false,
          })});
        `,
        resolveDir: __dirname, loader: "ts",
      },
      outfile: runner, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    });
    fs.writeFileSync(path.join(root, "builtin.cjs"), "process.stdout.write('builtin');\n");

    const cacheDir = path.join(root, "cache");
    fs.mkdirSync(cacheDir);
    // What Node leaves there under a default Ubuntu desktop's umask.
    fs.chmodSync(cacheDir, 0o775);
    const childEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
      ...process.env, NODE_OPTIONS: undefined, NODE_V8_COVERAGE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined,
      NODE_COMPILE_CACHE: path.join(cacheDir, "node-compile"), ...extra,
    });
    const run = (entry = "cli.cjs", extraEnv?: NodeJS.ProcessEnv) => {
      const options = { env: childEnv(extraEnv), encoding: "utf8", windowsHide: true } as const;
      const { status, stdout, stderr } = spawnSync(process.execPath, ["--no-warnings", runner, entry], options);
      return { status, stdout, stderr };
    };
    const loads = (): string[] => JSON.parse(fs.readFileSync(loadsFile, "utf8"));
    const cacheRoot = path.join(cacheDir, "layer-v8");
    const runtimeDir = (): string => {
      const names = fs.readdirSync(path.join(cacheRoot, layer.layerId));
      expect(names).toHaveLength(1);
      return path.join(cacheRoot, layer.layerId, names[0]!);
    };
    const entryFor = (source: string): string => path.join(runtimeDir(), `${sha256Hex(Buffer.from(source))}.v8c`);
    return { root, layer, runner, childEnv, run, loads, cacheDir, cacheRoot, runtimeDir, entryFor };
  }

  const OK = { status: 0, stdout: GOOD, stderr: "" };

  it("reuses bytecode in the next process, keeps import() locked there, and stays off when Node's compile cache is off", () => {
    const { run, loads, cacheRoot, entryFor } = setup();
    expect(run("cli.cjs", { NODE_DISABLE_COMPILE_CACHE: "1" })).toEqual(OK);
    expect(fs.existsSync(cacheRoot)).toBe(false);

    expect(run()).toEqual(OK);
    const stamps = () => [CLI, HELPER].map((source) => fs.statSync(entryFor(source), { bigint: true }).mtimeNs);
    const written = stamps();
    // The warm process has another random layer token: `import()` in cached
    // bytecode must still resolve through the locked roots, never the planted copy.
    expect(run()).toEqual(OK);
    expect(loads()).toEqual(["reused", "reused"]);
    expect(stamps()).toEqual(written);
  });

  it("uses no cache when Node's own is outside this home, even if a planted link leads there", () => {
    const { root, run, loads, cacheDir, cacheRoot } = setup();
    const outside = { NODE_COMPILE_CACHE: path.join(root, "outside") };
    expect(run("cli.cjs", outside)).toEqual(OK);
    fs.symlinkSync(outside.NODE_COMPILE_CACHE, path.join(cacheDir, "node-compile"), "junction");
    expect(run("cli.cjs", outside)).toEqual(OK);
    expect(fs.existsSync(cacheRoot)).toBe(false);
    fs.unlinkSync(path.join(cacheDir, "node-compile"));
    expect(run()).toEqual(OK);
    expect(run("cli.cjs", outside)).toEqual(OK);
    expect(loads()).toEqual(["compiled", "compiled"]);
  });

  it.each(["cache", "cache/layer-v8"])("neither reads nor writes through a linked %s", (name) => {
    const { root, layer, run, loads, cacheRoot } = setup();
    expect(run()).toEqual(OK);
    fs.cpSync(path.join(root, name), path.join(root, "target"), { recursive: true });
    fs.rmSync(path.join(root, name), { recursive: true, maxRetries: 5 });
    fs.symlinkSync(path.join(root, "target"), path.join(root, name), "junction");
    expect(run()).toEqual(OK);
    expect(loads()).toEqual(["compiled", "compiled"]);
    fs.rmSync(path.join(cacheRoot, layer.layerId), { recursive: true, maxRetries: 5 });
    expect(run()).toEqual(OK);
    expect(fs.readdirSync(cacheRoot)).toEqual([]);
  });

  it("stops using the cache once this process changes V8 flags, so the brain and the CLI never undo each other's entries", () => {
    const { run, loads, runtimeDir, entryFor } = setup();
    expect(run("other.cjs").status).toBe(0);
    const other = fs.readFileSync(entryFor(OTHER));
    expect(run("drift.cjs").status).toBe(0);
    // Not even its entry for `other` is tried; `drift` itself finishes after the change.
    expect(loads()).toEqual(["compiled", "compiled", "compiled"]);
    expect(fs.readdirSync(runtimeDir()).sort()).toEqual([HELPER, OTHER].map((source) => path.basename(entryFor(source))).sort());
    expect(fs.readFileSync(entryFor(OTHER)).equals(other)).toBe(true);
    expect(run("drift.cjs").status).toBe(0);
    expect(loads()).toEqual(["compiled", "reused", "compiled"]);
  });

  it("never runs damaged, swapped or rejected bytecode, and never uses bytecode for source that fails its signed hash", () => {
    const { layer, run, runtimeDir, entryFor } = setup();
    expect(run()).toEqual(OK);
    expect(run("other.cjs").status).toBe(0);
    const helperEntry = entryFor(HELPER);
    const good = fs.readFileSync(helperEntry);
    const runtimeKey = path.basename(runtimeDir()).split("-").at(-1)!;
    const rejectedPayload = Buffer.alloc(256, 7);
    const flipped = Buffer.from(good);
    flipped[flipped.length - 60]! ^= 0xff;

    for (const [label, bytes] of [
      // V8 aborts the whole process on some of these instead of rejecting them.
      ["one flipped byte", flipped],
      ["truncated", good.subarray(0, good.length >> 1)],
      ["empty", Buffer.alloc(0)],
      ["another file's bytecode, same source length", fs.readFileSync(entryFor(OTHER))],
      ["intact file that V8 rejects", Buffer.concat([
        crypto.createHash("sha256").update(`${runtimeKey}\0${sha256Hex(Buffer.from(HELPER))}\0`).update(rejectedPayload).digest(),
        rejectedPayload,
      ])],
    ] as const) {
      fs.writeFileSync(helperEntry, bytes);
      expect(run(), label).toEqual(OK);
      // Replaced by a fresh entry that the next process accepts.
      const repaired = fs.readFileSync(helperEntry);
      expect(repaired.equals(bytes), label).toBe(false);
      expect(repaired.length, label).toBeGreaterThan(256);
      expect(run(), label).toEqual(OK);
      expect(fs.readFileSync(helperEntry).equals(repaired), label).toBe(true);
    }

    // Tampered source beside a valid entry: refused before the cache is read.
    fs.writeFileSync(path.join(layer.dir, "helper.cjs"), HELPER.replace("helper-A", "helper-X"));
    const nested = run();
    expect(nested.status).not.toBe(0);
    expect(nested.stdout).toBe("");
    expect(nested.stderr).toContain("failed SHA-256 verification");
    fs.writeFileSync(path.join(layer.dir, "cli.cjs"), CLI.replace("helper.name()", "'tampered!!!!'"));
    expect(run()).toEqual({ status: 0, stdout: "builtin", stderr: "" });
  });

  it("survives racing processes and an unusable cache folder, and drops the caches of old layers", async () => {
    const { layer, runner, childEnv, run, cacheRoot, runtimeDir } = setup();
    // No folder can be created here: the same path as a read-only or full disk.
    fs.writeFileSync(cacheRoot, "not a folder");
    expect(run()).toEqual(OK);
    fs.unlinkSync(cacheRoot);

    for (const age of [1, 2, 3, 4]) {
      fs.mkdirSync(path.join(cacheRoot, `${age}-old`, "runtime"), { recursive: true, mode: 0o700 });
      fs.symlinkSync(layer.dir, path.join(cacheRoot, `${age}-old`, "runtime", "link"), "junction");
      fs.utimesSync(path.join(cacheRoot, `${age}-old`), age, age);
    }
    // Rejects when a process fails.
    const racing = await Promise.all(Array.from({ length: 6 }, () => (
      promisify(execFile)(process.execPath, ["--no-warnings", runner, "cli.cjs"], { env: childEnv(), windowsHide: true })
    )));
    expect(racing).toEqual(Array.from({ length: 6 }, () => ({ stdout: GOOD, stderr: "" })));
    // Two whole entries and no temp files.
    expect(fs.readdirSync(runtimeDir()).map((name) => path.extname(name))).toEqual([".v8c", ".v8c"]);
    expect(fs.readdirSync(cacheRoot).sort()).toEqual(["3-old", "4-old", layer.layerId].sort());
    expect(run()).toEqual(OK);
  });
});
