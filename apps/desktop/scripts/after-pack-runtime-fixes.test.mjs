import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

import asar from "@electron/asar";
import { FuseState, FuseV1Options, FuseVersion, getCurrentFuseWire } from "@electron/fuses";
import {
  runtimeFetchedToolPackageNames,
  RUNTIME_FETCHED_TOOL_EXPLANATION,
} from "./runtime-fetched-tool-packages.mjs";

const require = createRequire(import.meta.url);
const {
  applyElectronFuses,
  assertNoRuntimeFetchedToolPackages,
  assertPackagedRuntimeTargets,
  buildElectronFuseConfig,
  packagedRuntimeTargetsForContext,
  resolveElectronFuseTargetPath,
} = require("./after-pack-runtime-fixes.cjs");

function makeResources(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-afterpack-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resourcesRoot = path.join(root, "Resources");
  const runtimeRoot = path.join(resourcesRoot, "app.asar.unpacked");
  fs.mkdirSync(path.join(runtimeRoot, "node_modules"), { recursive: true });
  return { root, resourcesRoot, runtimeRoot };
}

function writeAsar(root, resourcesRoot, files) {
  const staging = path.join(root, "asar-src");
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(staging, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
  }
  return asar.createPackage(staging, path.join(resourcesRoot, "app.asar"));
}

function run(resourcesRoot, runtimeRoot) {
  return assertNoRuntimeFetchedToolPackages(
    resourcesRoot,
    runtimeRoot,
    runtimeFetchedToolPackageNames,
    RUNTIME_FETCHED_TOOL_EXPLANATION,
  );
}

test("a clean packaged tree passes the gate", async (t) => {
  const { root, resourcesRoot, runtimeRoot } = makeResources(t);
  fs.mkdirSync(path.join(runtimeRoot, "node_modules", "@openai", "codex"), { recursive: true });
  fs.mkdirSync(path.join(runtimeRoot, "node_modules", "@opencode", "cli"), { recursive: true });
  await writeAsar(root, resourcesRoot, {
    "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs": "export const query = () => {};\n",
    "node_modules/@opencode/cli/package.json": "{}\n",
  });

  assert.doesNotThrow(() => run(resourcesRoot, runtimeRoot));
});

test("a native tool package left in the unpacked tree fails the build", async (t) => {
  const { root, resourcesRoot, runtimeRoot } = makeResources(t);
  fs.mkdirSync(
    path.join(runtimeRoot, "node_modules", "@openai", "codex-darwin-arm64", "vendor"),
    { recursive: true },
  );
  await writeAsar(root, resourcesRoot, { "package.json": "{}\n" });

  assert.throws(
    () => run(resourcesRoot, runtimeRoot),
    (error) => {
      assert.match(error.message.replaceAll("\\", "/"), /@openai\/codex-darwin-arm64/);
      assert.match(error.message, /fetched into the machine tools cache at runtime/);
      return true;
    },
  );
});

// The regression the gate actually exists for. Dropping a package from
// `asarUnpack` without a matching `!` exclusion in `build.files` does not remove
// it - electron-builder packs it *inside* app.asar, where no directory check on
// the unpacked tree can see it, and where the afterPack prune cannot reach it
// either.
test("a native tool package packed inside app.asar fails the build", async (t) => {
  const { root, resourcesRoot, runtimeRoot } = makeResources(t);
  await writeAsar(root, resourcesRoot, {
    "node_modules/@opencode/cli-windows-x64-baseline/bin/opencode.exe": "MZ\n",
    "node_modules/@opencode/cli/package.json": "{}\n",
  });

  assert.throws(
    () => run(resourcesRoot, runtimeRoot),
    (error) => {
      assert.match(error.message, /app\.asar!\/node_modules\/@opencode\/cli-windows-x64-baseline/);
      return true;
    },
  );
});

// A universal build leaves per-arch sidecars beside the merged app; a scan that
// only looked at the one runtimeRoot electron-builder handed the hook would miss
// half the payload.
test("the gate scans per-arch sidecars a universal build leaves behind", async (t) => {
  const { root, resourcesRoot, runtimeRoot } = makeResources(t);
  fs.mkdirSync(
    path.join(resourcesRoot, "app-x64.asar.unpacked", "node_modules", "@opencode", "cli-darwin-x64"),
    { recursive: true },
  );
  await writeAsar(root, resourcesRoot, { "package.json": "{}\n" });

  assert.throws(
    () => run(resourcesRoot, runtimeRoot),
    (error) => {
      assert.match(error.message.replaceAll("\\", "/"), /app-x64\.asar\.unpacked.*@opencode\/cli-darwin-x64/s);
      return true;
    },
  );
});

// The `!` patterns in build.files are the mechanism that keeps these packages out
// of the package in the first place. This drives electron-builder's own matcher
// with the real config, so an over-broad pattern that also swallowed the JS SDK
// (or a missing pattern) is caught without a full packaged build.
test("build.files drops exactly the native tool packages and nothing else", () => {
  let fileMatcher;
  try {
    fileMatcher = require("app-builder-lib/out/fileMatcher.js");
  } catch {
    // app-builder-lib is only present where packaging is possible.
    return;
  }
  const pkg = require("../package.json");
  const appDir = path.sep === "\\" ? "C:\\app" : "/app";
  // Mirrors getNodeModuleFileMatcher: keep only the negations, then prepend **/*.
  const matcher = new fileMatcher.FileMatcher(appDir, path.join(appDir, "out"), (value) => value);
  for (const pattern of pkg.build.files) {
    if (typeof pattern === "string" && pattern.startsWith("!")) matcher.addPattern(pattern);
  }
  assert.ok(!matcher.isEmpty(), "build.files must carry the exclusion patterns");
  matcher.prependPattern("**/*");
  const filter = matcher.createFilter();
  const ships = (relativePath) =>
    filter(path.join(appDir, relativePath), { isDirectory: () => false, isFile: () => true });

  for (const packageName of runtimeFetchedToolPackageNames) {
    assert.equal(
      ships(path.join("node_modules", ...packageName.split("/"), "package.json")),
      false,
      `${packageName} must be excluded by build.files`,
    );
  }
  for (const relativePath of [
    "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
    "node_modules/@openai/codex/bin/codex.js",
    "node_modules/@opencode/cli/package.json",
    "node_modules/@cursor/sdk-darwin-arm64/bin/rg",
    "node_modules/cpu-features/build/Release/cpufeatures.node",
    "node_modules/node-pty/lib/index.js",
  ]) {
    assert.equal(ships(relativePath), true, `${relativePath} must keep shipping`);
  }
});

test("afterPack rejects Resources/runtime on macOS, Windows, and Linux deb while staging it for Linux AppImage", (t) => {
  assert.deepEqual(packagedRuntimeTargetsForContext({ appOutDir: "/out/mac-arm64" }, "darwin", {}), []);
  assert.deepEqual(packagedRuntimeTargetsForContext({ appOutDir: "/out/win-unpacked" }, "win32", {}), []);
  assert.deepEqual(
    packagedRuntimeTargetsForContext({ appOutDir: "/out/linux-unpacked" }, "linux", { ADE_LINUX_APPIMAGE_BUILD: "0" }),
    [],
  );
  assert.deepEqual(
    packagedRuntimeTargetsForContext({ appOutDir: "/out/linux-unpacked" }, "linux", { ADE_LINUX_APPIMAGE_BUILD: "1" }),
    ["linux-x64"],
  );
  assert.deepEqual(
    packagedRuntimeTargetsForContext({ appOutDir: "/out/linux-arm64-unpacked" }, "linux", { ADE_LINUX_APPIMAGE_BUILD: "1" }),
    ["linux-arm64"],
  );

  // macOS, Windows, and Linux .deb pass without Resources/runtime and fail if any runtime payload sneaks in.
  for (const [platform, appOutDir, env] of [
    ["darwin", "/out/mac-arm64", {}],
    ["win32", "/out/win-unpacked", {}],
    ["linux", "/out/linux-unpacked", { ADE_LINUX_APPIMAGE_BUILD: "0" }],
  ]) {
    const { resourcesRoot } = makeResources(t);
    assert.doesNotThrow(() => assertPackagedRuntimeTargets(resourcesRoot, { appOutDir }, platform, { env }));

    fs.mkdirSync(path.join(resourcesRoot, "runtime"), { recursive: true });
    fs.writeFileSync(path.join(resourcesRoot, "runtime", "ade-darwin-arm64"), "leak");
    assert.throws(
      () => assertPackagedRuntimeTargets(resourcesRoot, { appOutDir }, platform, { env }),
      /Unexpected: ade-darwin-arm64/,
    );
  }

  // Linux AppImage stages its host runtime sidecar from sourceDir and passes.
  const { root, resourcesRoot } = makeResources(t);
  const sourceDir = path.join(root, "staged-runtime");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "ade-linux-x64"), "elf-binary");
  fs.writeFileSync(path.join(sourceDir, "ade-linux-x64.native.tar.gz"), "tarball");
  assert.doesNotThrow(() => assertPackagedRuntimeTargets(
    resourcesRoot,
    { appOutDir: "/out/linux-unpacked" },
    "linux",
    { env: { ADE_LINUX_APPIMAGE_BUILD: "1" }, sourceDir },
  ));
  assert.equal(fs.readFileSync(path.join(resourcesRoot, "runtime", "ade-linux-x64"), "utf8"), "elf-binary");
  assert.equal(fs.readFileSync(path.join(resourcesRoot, "runtime", "ade-linux-x64.native.tar.gz"), "utf8"), "tarball");
});

test("afterPack Electron tamper fuses match the locked front-door shell contract", async (t) => {
  const config = buildElectronFuseConfig(FuseVersion, FuseV1Options);
  assert.equal(config.version, FuseVersion.V1);
  assert.equal(config.resetAdHocDarwinSignature, false);
  assert.equal(config[FuseV1Options.RunAsNode], true);
  assert.equal(config[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
  assert.equal(config[FuseV1Options.OnlyLoadAppFromAsar], true);
  assert.equal(config[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
  assert.equal(config[FuseV1Options.EnableNodeCliInspectArguments], false);
  assert.equal(config[FuseV1Options.GrantFileProtocolExtraPrivileges], false);

  // Platform target binary resolution (macOS .app, Windows .exe, Linux deb, Linux AppImage .bin)
  assert.equal(
    resolveElectronFuseTargetPath({ appOutDir: "/out/mac-arm64" }, "darwin", "/out/mac-arm64/ADE.app"),
    "/out/mac-arm64/ADE.app",
  );
  assert.equal(
    resolveElectronFuseTargetPath(
      { appOutDir: "/out/win-unpacked", packager: { appInfo: { productFilename: "ADE" } } },
      "win32",
      null,
    ),
    path.join("/out/win-unpacked", "ADE.exe"),
  );
  assert.equal(
    resolveElectronFuseTargetPath(
      { appOutDir: "/out/linux-unpacked", packager: { executableName: "ade-desktop" } },
      "linux",
      null,
    ),
    path.join("/out/linux-unpacked", "ade-desktop"),
  );

  // Round-trip real @electron/fuses sentinel flipping on a synthetic binary
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fuses-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exePath = path.join(root, "ADE.exe");
  const sentinel = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
  const fuseCount = 9;
  const initialWire = Buffer.concat([
    Buffer.from("FAKE_PE_HEADER"),
    sentinel,
    Buffer.from([1, fuseCount]),
    Buffer.alloc(fuseCount, FuseState.ENABLE),
    Buffer.from("FAKE_PE_TRAILER"),
  ]);
  fs.writeFileSync(exePath, initialWire);

  const result = await applyElectronFuses(
    { appOutDir: root, packager: { appInfo: { productFilename: "ADE" } } },
    "win32",
    null,
  );
  assert.equal(result.targetPath, exePath);
  assert.equal(result.sentinelCount, 1);

  const flipped = await getCurrentFuseWire(exePath);
  assert.equal(flipped[FuseV1Options.RunAsNode], FuseState.ENABLE);
  assert.equal(flipped[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], FuseState.ENABLE);
  assert.equal(flipped[FuseV1Options.OnlyLoadAppFromAsar], FuseState.ENABLE);
  assert.equal(flipped[FuseV1Options.EnableNodeOptionsEnvironmentVariable], FuseState.DISABLE);
  assert.equal(flipped[FuseV1Options.EnableNodeCliInspectArguments], FuseState.DISABLE);
  assert.equal(flipped[FuseV1Options.GrantFileProtocolExtraPrivileges], FuseState.DISABLE);

  // Unsigned macOS dir build (`mac.identity=null`) must reset ad-hoc Darwin signature;
  // signed macOS build leaves signing to electron-builder (`resetAdHocDarwinSignature: false`).
  const macAppPath = path.join(root, "ADE.app");
  fs.mkdirSync(macAppPath, { recursive: true });
  const unsignedMac = await applyElectronFuses(
    { appOutDir: root, packager: { platformSpecificBuildOptions: { identity: null } } },
    "darwin",
    macAppPath,
    { flipFuses: async () => 1 },
  );
  assert.equal(unsignedMac.fuseConfig.resetAdHocDarwinSignature, true);
  const signedMac = await applyElectronFuses(
    { appOutDir: root, packager: { platformSpecificBuildOptions: { identity: "Developer ID" } } },
    "darwin",
    macAppPath,
    { flipFuses: async () => 1 },
  );
  assert.equal(signedMac.fuseConfig.resetAdHocDarwinSignature, false);
});
