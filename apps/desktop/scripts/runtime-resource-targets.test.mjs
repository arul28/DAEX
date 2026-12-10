import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import artifactSizeBudget from "./artifact-size-budget.cjs";
import runtimeResourceTargets from "./runtime-resource-targets.cjs";

const {
  LINUX_APPIMAGE_MAX_BYTES,
  LINUX_DEB_MAX_BYTES,
  MAC_UPDATE_ARCHIVE_MAX_BYTES,
  WINDOWS_INSTALLER_MAX_BYTES,
  findArtifactSizeViolations,
} = artifactSizeBudget;
const {
  ALLOW_HOST_ONLY_ENV,
  RUNTIME_TARGET_ENV,
  artifactNamesForTarget,
  diffRuntimeArtifacts,
  hostRuntimeTarget,
  resolveRuntimeTargets,
  runtimeBinaryNameForTarget,
} = runtimeResourceTargets;

const desktopRoot = path.resolve(import.meta.dirname, "..");

async function withRuntimeDir(names, run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ade-runtime-targets-"));
  try {
    for (const name of names) {
      await fs.writeFile(path.join(dir, name), "x");
    }
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("a pinned target resolves to exactly that target and nothing else", () => {
  const resolved = resolveRuntimeTargets({ [RUNTIME_TARGET_ENV]: "darwin-arm64" });
  assert.deepEqual(resolved.targets, ["darwin-arm64"]);
  assert.equal(resolved.mode, "target");
  assert.equal(resolved.exclusive, true);
});

test("a pinned target overrides host-only mode rather than widening it", () => {
  const resolved = resolveRuntimeTargets({
    [RUNTIME_TARGET_ENV]: "win32-x64",
    [ALLOW_HOST_ONLY_ENV]: "1",
  });
  assert.deepEqual(resolved.targets, ["win32-x64"]);
  assert.equal(resolved.exclusive, true);
});

test("local host-only packaging still resolves to just the host target", () => {
  const resolved = resolveRuntimeTargets({ [ALLOW_HOST_ONLY_ENV]: "1" });
  assert.deepEqual(resolved.targets, [hostRuntimeTarget()]);
  assert.equal(resolved.mode, "host-only");
  assert.equal(resolved.exclusive, false);
});

test("an unset target keeps the historical full target set", () => {
  const resolved = resolveRuntimeTargets({});
  assert.equal(resolved.mode, "full");
  assert.equal(resolved.exclusive, false);
  assert.ok(resolved.targets.includes("linux-x64"));
});

test("an unknown pinned target fails loudly instead of silently shipping everything", () => {
  assert.throws(
    () => resolveRuntimeTargets({ [RUNTIME_TARGET_ENV]: "darwin-riscv" }),
    /not a known runtime target/,
  );
});

test("the Windows runtime binary keeps its .exe suffix", () => {
  assert.equal(runtimeBinaryNameForTarget("win32-x64"), "ade-win32-x64.exe");
  assert.deepEqual(artifactNamesForTarget("win32-x64"), [
    "ade-win32-x64.exe",
    "ade-win32-x64.native.tar.gz",
  ]);
  assert.equal(runtimeBinaryNameForTarget("darwin-arm64"), "ade-darwin-arm64");
});

test("a foreign-platform sidecar is reported as unexpected", async () => {
  await withRuntimeDir(
    ["ade-darwin-arm64", "ade-darwin-arm64.native.tar.gz", "ade-win32-x64.exe"],
    (dir) => {
      const diff = diffRuntimeArtifacts(dir, ["darwin-arm64"]);
      assert.deepEqual(diff.missing, []);
      assert.deepEqual(diff.unexpected, ["ade-win32-x64.exe"]);
    },
  );
});

test("a foreign-arch sidecar is reported as unexpected", async () => {
  await withRuntimeDir(
    ["ade-darwin-arm64", "ade-darwin-arm64.native.tar.gz", "ade-darwin-x64.native.tar.gz"],
    (dir) => {
      assert.deepEqual(diffRuntimeArtifacts(dir, ["darwin-arm64"]).unexpected, [
        "ade-darwin-x64.native.tar.gz",
      ]);
    },
  );
});

// The artifact download drops install.ps1 and SHA256SUMS beside the runtime
// files, and materialization leaves .sea/.native staging behind. Neither is a
// runtime sidecar, so neither may trip the gate.
test("non-sidecar files in the runtime directory are ignored", async () => {
  await withRuntimeDir(
    ["ade-win32-x64.exe", "ade-win32-x64.native.tar.gz", "install.ps1", "SHA256SUMS"],
    (dir) => {
      const diff = diffRuntimeArtifacts(dir, ["win32-x64"]);
      assert.deepEqual(diff.missing, []);
      assert.deepEqual(diff.unexpected, []);
    },
  );
});

test("a missing sidecar is reported", async () => {
  await withRuntimeDir(["ade-darwin-x64"], (dir) => {
    assert.deepEqual(diffRuntimeArtifacts(dir, ["darwin-x64"]).missing, [
      "ade-darwin-x64.native.tar.gz",
    ]);
  });
});

test("the macOS zip budget sits below the 1 GiB Squirrel.Mac cliff", () => {
  assert.ok(MAC_UPDATE_ARCHIVE_MAX_BYTES < 1024 * 1024 * 1024);
  // The v1.2.52 arm64 zip that crashed every updating client.
  const violations = findArtifactSizeViolations([
    { name: "ADE-1.2.52-arm64.zip", size: 1054 * 1024 * 1024 },
  ]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].budget.id, "mac-update-archive");
});

// CI's tightened macOS update archive budget (720 MiB after dropping
// `Resources/runtime/`) must stay at or below the runtime Squirrel.Mac guard
// (800 MiB in autoUpdateErrors.ts): if CI's budget ever exceeded the runtime
// guard, a build could pass CI and still be refused on users' machines.
test("the CI macOS archive budget stays at or below the runtime updater guard", async () => {
  const errorsPath = path.join(desktopRoot, "src/main/services/updates/autoUpdateErrors.ts");
  const source = await fs.readFile(errorsPath, "utf8");
  const match = /MAC_UPDATE_ARTIFACT_MAX_BYTES\s*=\s*(\d+)\s*\*\s*MIB/.exec(source);
  assert.ok(match, `could not find MAC_UPDATE_ARTIFACT_MAX_BYTES in ${errorsPath}`);
  const runtimeMaxBytes = Number(match[1]) * 1024 * 1024;
  assert.ok(
    MAC_UPDATE_ARCHIVE_MAX_BYTES <= runtimeMaxBytes,
    `CI macOS archive budget (${MAC_UPDATE_ARCHIVE_MAX_BYTES}) exceeds runtime Squirrel.Mac guard (${runtimeMaxBytes}).`,
  );
  assert.equal(MAC_UPDATE_ARCHIVE_MAX_BYTES, 720 * 1024 * 1024);
  assert.equal(WINDOWS_INSTALLER_MAX_BYTES, 820 * 1024 * 1024);
  assert.equal(LINUX_APPIMAGE_MAX_BYTES, 900 * 1024 * 1024);
  assert.equal(LINUX_DEB_MAX_BYTES, 820 * 1024 * 1024);
});

test("in-budget macOS zip, Windows installer, Linux AppImage, and Linux deb pass", () => {
  assert.deepEqual(
    findArtifactSizeViolations([
      { name: "DAEX-1.2.144-arm64.zip", size: MAC_UPDATE_ARCHIVE_MAX_BYTES },
      { name: "DAEX-1.2.144-win-x64.exe", size: WINDOWS_INSTALLER_MAX_BYTES },
      { name: "DAEX-1.2.144-linux-x64.AppImage", size: LINUX_APPIMAGE_MAX_BYTES },
      { name: "DAEX-1.2.144-linux-x64.deb", size: LINUX_DEB_MAX_BYTES },
    ]),
    [],
  );
});

test("an oversized Linux deb is caught separately from the larger AppImage budget", () => {
  const violations = findArtifactSizeViolations([
    { name: "DAEX-1.2.144-linux-x64.deb", size: LINUX_DEB_MAX_BYTES + 1 },
    { name: "DAEX-1.2.144-linux-x64.AppImage", size: LINUX_DEB_MAX_BYTES + 1 },
  ]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].budget.id, "linux-deb");
});

test("an oversized Windows installer is a violation", () => {
  const violations = findArtifactSizeViolations([
    { name: "ADE-1.2.52-win-x64.exe", size: 1716 * 1024 * 1024 },
  ]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].budget.id, "windows-installer");
});

test("the macOS DMG is not size-budgeted; only the updater zip is", () => {
  assert.deepEqual(
    findArtifactSizeViolations([{ name: "ADE-1.2.52-arm64.dmg", size: 2048 * 1024 * 1024 }]),
    [],
  );
});

test("package.json never bundles resources/runtime (only Linux AppImage stages it in afterPack)", async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(desktopRoot, "package.json"), "utf8"));
  const runtimeEntries = [
    ...(pkg.build.extraResources ?? []),
    ...(pkg.build.mac.extraResources ?? []),
    ...(pkg.build.win.extraResources ?? []),
    ...(pkg.build.linux.extraResources ?? []),
  ].filter((entry) => entry?.from === "resources/runtime" || entry?.to === "runtime");

  assert.deepEqual(runtimeEntries, []);
  // Only dist:linux still materializes and validates host runtime resources (for AppImage).
  assert.match(pkg.scripts["dist:linux"], /materialize:runtime-resources/);
  assert.match(pkg.scripts["dist:linux"], /validate:runtime-resources/);
  for (const scriptName of [
    "dist:win",
    "dist:win:signed",
    "dist:mac",
    "dist:mac:dir",
    "dist:mac:signed",
    "dist:mac:arm64:signed",
    "dist:mac:x64:signed",
  ]) {
    assert.doesNotMatch(pkg.scripts[scriptName], /materialize:runtime-resources|validate:runtime-resources|sign:mac:runtime-archives/, scriptName);
  }
});

test("only build-linux-release stages resources/runtime; macOS and Windows gate artifact sizes and smoke probes standalone darwin-x64", async () => {
  const workflow = (await fs.readFile(
    path.resolve(desktopRoot, "../../.github/workflows/release-core.yml"),
    "utf8",
  )).replace(/\r\n/g, "\n");

  assert.match(workflow, /ADE_RUNTIME_TARGET: linux-\$\{\{ matrix\.arch \}\}/);
  assert.doesNotMatch(workflow, /ADE_RUNTIME_TARGET: darwin-/);
  assert.doesNotMatch(workflow, /ADE_RUNTIME_TARGET: win32-x64/);

  // Only Linux downloads its own runtime artifact into resources/runtime (for AppImage).
  assert.match(workflow, /name: ade-runtime-linux-\$\{\{ matrix\.arch \}\}\n\s+path: apps\/desktop\/resources\/runtime/);
  assert.doesNotMatch(workflow, /name: ade-runtime-darwin-\$\{\{ matrix\.arch \}\}\n\s+path: apps\/desktop\/resources\/runtime/);
  assert.doesNotMatch(workflow, /name: ade-runtime-win32-x64\n\s+path: apps\/desktop\/resources\/runtime/);
  assert.doesNotMatch(workflow, /pattern: ade-runtime-\*\n\s+path: apps\/desktop\/resources\/runtime/);

  // smoke-mac-x64 probes the standalone darwin-x64 runtime artifact, not Contents/Resources/runtime/.
  assert.match(workflow, /name: ade-runtime-darwin-x64\n\s+path: \$\{\{ runner\.temp \}\}\/ade-runtime-darwin-x64/);
  assert.doesNotMatch(workflow, /Contents\/Resources\/runtime\/ade-darwin-x64/);

  for (const gate of [
    /Gate runtime resources to linux-\$\{\{ matrix\.arch \}\}[\s\S]*?npm run assert:runtime-target/,
    /Enforce macOS update artifact size budget[\s\S]*?npm run assert:artifact-size/,
    /Enforce Windows installer size budget[\s\S]*?npm run assert:artifact-size/,
  ]) {
    assert.match(workflow, gate);
  }

  // Both size gates must precede their job's upload step.
  for (const [gate, upload] of [
    ["Enforce macOS update artifact size budget", "Upload ${{ matrix.arch }} artifacts"],
    ["Enforce Windows installer size budget", "Upload validated Windows release artifacts"],
  ]) {
    assert.ok(workflow.indexOf(gate) > 0 && workflow.indexOf(gate) < workflow.indexOf(upload));
  }
});

test("the standalone runtime proof bundle still stages all five targets, outside the desktop bundle", async () => {
  const workflow = (await fs.readFile(
    path.resolve(desktopRoot, "../../.github/workflows/release-core.yml"),
    "utf8",
  )).replace(/\r\n/g, "\n");
  assert.match(workflow, /pattern: ade-runtime-\*\n\s+path: \$\{\{ runner\.temp \}\}\/ade-runtime-all/);
  assert.match(workflow, /ADE_RUNTIME_PROOF_DIR: \$\{\{ runner\.temp \}\}\/ade-runtime-all/);
  for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]) {
    assert.ok(workflow.includes(`"ade-${target}`));
  }
});
