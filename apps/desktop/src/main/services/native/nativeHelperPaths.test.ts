import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createLayerStore, resolveLayersRootDir } from "../shared/layers/layerStore";
import type { LayerManifest, LayerPublicKeySet, LayerRuntimeEnv } from "../shared/layers/types";
import {
  effectiveInstalledDesktopAppVersion,
  type InstalledDesktopApp,
  resolveAdeSigningState,
  standaloneNativeHelperCandidates,
  resolveMacDesktopDriverBinary,
  resolveMusicHostExecutable,
  resolveNowPlayingHelperBinary,
} from "./nativeHelperPaths";

// Spotlight, codesign and plutil answer for whatever this machine has
// installed; no case here may depend on that.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(() => ({ status: 1, stdout: "", stderr: "" })),
}));

/** Where the native helpers are, and nothing else. */
describe("native helper paths", () => {
  it("resolves the Mac Desktop driver in resources/native, and nowhere off macOS", () => {
    expect(resolveMacDesktopDriverBinary({
      isPackaged: true,
      resourcesPath: "/Applications/ADE.app/Contents/Resources",
      appPath: "/repo/apps/desktop",
      platform: "darwin",
    })).toBe(path.join(
      "/Applications/ADE.app/Contents/Resources",
      "native",
      "ade-desktop-driver",
    ));
    expect(resolveMacDesktopDriverBinary({
      isPackaged: false,
      resourcesPath: "/unused",
      appPath: "/repo/apps/desktop",
      platform: "darwin",
    })).toBe(path.join(
      "/repo/apps/desktop",
      "resources",
      "native",
      "ade-desktop-driver",
    ));
    // Windows and Linux hosts cannot host a display, and must learn that by
    // reading rather than by catching.
    // The runtime service asks with nothing but a platform; that must resolve
    // rather than throw.
    expect(resolveMacDesktopDriverBinary({ platform: "darwin" })).toContain(
      path.join("native", "ade-desktop-driver"),
    );
    expect(resolveMacDesktopDriverBinary({ platform: "win32" })).toBeNull();
    for (const platform of ["win32", "linux"] as const) {
      expect(resolveMacDesktopDriverBinary({
        isPackaged: true,
        resourcesPath: "C:\\Program Files\\ADE\\resources",
        appPath: "C:\\repo\\apps\\desktop",
        platform,
      })).toBeNull();
    }
  });


  it("finds the music host on Windows and macOS only, and the Now Playing helper only on Windows once it is on disk", () => {
    const resources = fs.mkdtempSync(path.join(os.tmpdir(), "ade-native-helpers-"));
    try {
      const packaged = { isPackaged: true, resourcesPath: resources, appPath: "/unused" };
      // Not built yet: the widget says the helper is missing instead of failing to spawn.
      expect(resolveNowPlayingHelperBinary({ ...packaged, platform: "win32" })).toBeNull();
      fs.mkdirSync(path.join(resources, "native"));
      fs.writeFileSync(path.join(resources, "native", "ade-now-playing.exe"), "");
      expect(resolveNowPlayingHelperBinary({ ...packaged, platform: "win32" })).toBe(path.join(resources, "native", "ade-now-playing.exe"));
      expect(resolveMusicHostExecutable({ ...packaged, platform: "win32", env: {} }))
        .toBe(path.join(resources, "native", "ade-music-host", "ade-music-host.exe"));

      expect(resolveMusicHostExecutable({ ...packaged, platform: "darwin", env: {} }))
        .toBe(path.join(resources, "native", "ade-music-host", "ade-music-host"));

      for (const platform of ["darwin", "linux"] as const) {
        expect(resolveNowPlayingHelperBinary({ ...packaged, platform })).toBeNull();
      }
      // No host at all on Linux, even when an override names a real file.
      expect(resolveMusicHostExecutable({ ...packaged, platform: "linux", env: { ADE_MUSIC_HOST_PATH: path.join(resources, "native", "ade-now-playing.exe") } })).toBeNull();
    } finally {
      fs.rmSync(resources, { recursive: true, force: true });
    }
  });

  it("ignores a driver path override that is not an executable file", () => {
    const debug = vi.fn();
    // A stale or misspelled override used to be returned verbatim, and the
    // health card then said the installation was missing its driver.
    const resolved = resolveMacDesktopDriverBinary({
      platform: "darwin",
      env: { ADE_MAC_DESKTOP_DRIVER_PATH: path.join("/nonexistent", "ade-desktop-driver") },
      logger: { debug },
    });
    expect(resolved).not.toBe(path.join("/nonexistent", "ade-desktop-driver"));
    expect(debug).toHaveBeenCalledWith(
      "mac_desktop.driver_path_override_ignored",
      { path: path.join("/nonexistent", "ade-desktop-driver") },
    );
  });

  it("honours an override that names a real executable", () => {
    // `process.execPath` is the one file every host is guaranteed to have and
    // to be allowed to execute.
    expect(resolveMacDesktopDriverBinary({
      platform: "darwin",
      env: { ADE_MAC_DESKTOP_DRIVER_PATH: process.execPath },
    })).toBe(process.execPath);
  });

  // A standalone brain (`~/.ade/bin/ade serve`) has no resources of its own:
  // the brain's runtime archive and the installed app are where its helpers
  // are. The driver prefers the app's signed copy (its TCC grants belong to
  // that binary); the rest prefer the archive (the brain's own protocol).
  it.each([
    ["ade-desktop-driver", "app", ["app", "runtime"]],
    ["ade-sim-helper", "runtime", ["runtime", "app"]],
  ] as const)("orders %s candidates %s first and skips another channel's app", (binaryName, prefer, order) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-native-home-"));
    const app = (name: string, bundleId: string) => {
      const contents = path.join(home, "Applications", `${name}.app`, "Contents");
      fs.mkdirSync(contents, { recursive: true });
      fs.writeFileSync(path.join(contents, "Info.plist"), `<plist><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`);
      return path.join(contents, "Resources", "native", binaryName);
    };
    const own = app("VLTest", "com.ade.desktop.alpha");
    // Named like this channel's app, but its bundle says it is the stable one.
    app("ADE Alpha", "com.ade.desktop");
    const env = {
      ADE_HOME: path.join(home, ".ade-alpha"),
      ADE_PACKAGE_CHANNEL: "alpha",
      ADE_DESKTOP_APP_NAME: "VLTest",
      ADE_RUNTIME_ROOT: path.join(home, "runtime"),
    };
    const runtime = path.join(home, "runtime", "native", binaryName);
    const candidates = standaloneNativeHelperCandidates({ binaryName, prefer, platform: "darwin", env, homeDir: home });
    const positions = { app: candidates.indexOf(own), runtime: candidates.indexOf(runtime) };
    expect(positions.app).toBeGreaterThanOrEqual(0);
    expect(positions.runtime).toBeGreaterThanOrEqual(0);
    expect(positions[order[0]]).toBeLessThan(positions[order[1]]);
    expect(candidates).not.toContain(path.join(home, "Applications", "ADE Alpha.app", "Contents", "Resources", "native", binaryName));
  });

  describe("ade signing marker", () => {
    function packagedResources(marker: string | null): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-signing-"));
      if (marker !== null) {
        fs.mkdirSync(path.join(dir, "ade-cli"), { recursive: true });
        fs.writeFileSync(path.join(dir, "ade-cli", "signing"), marker);
      }
      return dir;
    }

    it("reads the identity and ad-hoc markers from a packaged app", () => {
      const identity = packagedResources("identity");
      expect(resolveAdeSigningState({
        platform: "darwin",
        isPackaged: true,
        resourcesPath: identity,
      })).toBe("identity");

      const adhoc = packagedResources("adhoc");
      expect(resolveAdeSigningState({
        platform: "darwin",
        isPackaged: true,
        resourcesPath: adhoc,
      })).toBe("adhoc");
    });

    it("treats a packaged app with no marker as ad-hoc", () => {
      // Packaged and no marker is the case where macOS drops the grant; saying
      // so is the whole point of the note.
      expect(resolveAdeSigningState({
        platform: "darwin",
        isPackaged: true,
        resourcesPath: packagedResources(null),
      })).toBe("adhoc");
    });

    it("never calls a development build ad-hoc", () => {
      // A dev rebuild losing a grant is noise, not a warning worth showing.
      const dir = packagedResources("adhoc");
      expect(resolveAdeSigningState({
        platform: "darwin",
        isPackaged: false,
        resourcesPath: dir,
      })).toBe("identity");
    });

    it("answers unknown off macOS", () => {
      expect(resolveAdeSigningState({ platform: "win32" })).toBe("unknown");
      expect(resolveAdeSigningState({ platform: "linux" })).toBe("unknown");
    });
  });
});

/**
 * The version a brain reports for the installed app (`desktopAppVersion`). A
 * fast update leaves the shell binary at its old version, so the active
 * desktop layer decides it, but only when the boot shim would load that layer.
 */
describe("installed desktop app version with a desktop fast layer", () => {
  const SHELL = "1.2.145-beta.12";
  const LAYER = "1.2.145-beta.13";
  const NATIVE_HASH = "native-sha256-aaaaaaaaaaaaaaaa";
  const ABI_HASH = "abi-sha256-bbbbbbbbbbbbbbbb";

  function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-effective-version-"));
    const adeHome = path.join(root, "home", ".ade");
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const keySet: LayerPublicKeySet = { active: publicKey.export({ type: "spki", format: "pem" }).toString(), activeKeyId: "active" };
    const store = createLayerStore({ layersRootDir: resolveLayersRootDir(adeHome), component: "desktop" });
    const app = (version: string, platform: NodeJS.Platform = "darwin", updatable = true): InstalledDesktopApp => {
      const appPath = path.join(root, `shell-${version}`, platform === "darwin" ? "ADE.app" : "ADE.exe");
      const resources = platform === "darwin" ? path.join(appPath, "Contents", "Resources") : path.join(path.dirname(appPath), "resources");
      const compatDir = path.join(resources, "app.asar.unpacked", "dist");
      fs.mkdirSync(compatDir, { recursive: true });
      fs.writeFileSync(path.join(compatDir, "shell-compat.json"), JSON.stringify({
        schema: 1, shellVersion: version, shellNativeHash: NATIVE_HASH, abiHash: ABI_HASH,
        schemaFingerprint: "schema-sha256-cccccccccccccccc", dbCompat: 1, syncProtocol: 3,
      }));
      return { platform, path: appPath, name: "ADE", version, updatable };
    };
    const runtimeEnv: LayerRuntimeEnv = {
      shellVersion: SHELL, bakedFloor: 0, shellNativeHash: NATIVE_HASH, abiHash: ABI_HASH, requireShellCompatHashes: true,
    };
    const activateLayer = (): string => {
      const body = Buffer.from("module.exports = {};\n", "utf8");
      const manifest: LayerManifest = {
        schema: 1, component: "desktop", id: "1002145013-desktop", version: LAYER, seq: 1002145013, keyId: "active", entry: "main.cjs",
        shellCompat: { minShellVersion: SHELL, shellNativeHash: NATIVE_HASH, abiHash: ABI_HASH },
        files: [{ path: "main.cjs", sha256: crypto.createHash("sha256").update(body).digest("hex"), size: body.length }],
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifest), "utf8");
      const staged = store.stage({
        manifestBytes, signatureBytes: crypto.sign(null, manifestBytes, privateKey), files: { "main.cjs": body }, keySet, runtimeEnv,
      });
      if (!staged.ok) throw new Error(staged.detail);
      const activated = store.activate(staged.layerId, { keySet, runtimeEnv });
      if (!activated.ok) throw new Error(activated.detail);
      return staged.layerId;
    };
    const read = (installed: InstalledDesktopApp) =>
      effectiveInstalledDesktopAppVersion(installed, { env: { ADE_HOME: adeHome }, layerKeySet: keySet });
    return { root, store, app, activateLayer, read };
  }

  it("reports the active layer over the shell binary, and the shell when the layer is quarantined", () => {
    const t = setup();
    try {
      expect(t.read(t.app(SHELL))).toBe(SHELL);
      const layerId = t.activateLayer();
      expect(t.read(t.app(SHELL))).toBe(LAYER);
      expect(t.read(t.app(SHELL, "win32"))).toBe(LAYER);
      t.store.quarantine(layerId, "test");
      expect(t.read(t.app(SHELL))).toBe(SHELL);
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("keeps the shell version for a newer shell binary, a shell without shell-compat, and an Alpha app", () => {
    const t = setup();
    try {
      t.activateLayer();
      expect(t.read(t.app("1.2.145-beta.14"))).toBe("1.2.145-beta.14");
      expect(t.read(t.app(SHELL, "darwin", false))).toBe(SHELL);
      const noCompat = t.app(SHELL);
      fs.rmSync(path.join(noCompat.path, "Contents", "Resources"), { recursive: true, force: true });
      expect(t.read({ ...noCompat, path: path.join(t.root, "missing", "ADE.app") })).toBe(SHELL);
    } finally {
      fs.rmSync(t.root, { recursive: true, force: true });
    }
  });
});
