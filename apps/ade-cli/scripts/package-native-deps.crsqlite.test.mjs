import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readRuntimeSentinel } from "./build-static.mjs";
import {
  CRSQLITE_REQUIRED_TARGETS,
  collectRuntimePackages,
  copyCrsqliteExtension,
  crsqliteExtensionFileName,
  currentTarget,
} from "./package-native-deps.mjs";

const vendorRoot = path.resolve(import.meta.dirname, "..", "..", "desktop", "vendor", "crsqlite");
const publishedTargets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];

test("every published runtime target is a required cr-sqlite sync peer", () => {
  for (const target of publishedTargets) {
    assert.equal(CRSQLITE_REQUIRED_TARGETS.has(target), true, target);
  }
});

test("maps each runtime target to the vendored cr-sqlite filename", () => {
  assert.equal(crsqliteExtensionFileName("darwin-arm64"), "crsqlite.dylib");
  assert.equal(crsqliteExtensionFileName("linux-x64"), "crsqlite.so");
  assert.equal(crsqliteExtensionFileName("linux-arm64"), "crsqlite.so");
  assert.equal(crsqliteExtensionFileName("win32-x64"), "crsqlite.dll");
});

test("vendors a cr-sqlite extension for every published runtime target", () => {
  for (const target of publishedTargets) {
    const fileName = crsqliteExtensionFileName(target);
    const source = path.join(vendorRoot, target, fileName);
    assert.equal(fs.existsSync(source), true, source);
    assert.ok(fs.statSync(source).size > 0, source);
  }
});

test("copyCrsqliteExtension fails closed when the vendor payload is missing", async (t) => {
  const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-native-crsqlite-missing-"));
  t.after(() => fs.rmSync(bundleRoot, { recursive: true, force: true }));
  await assert.rejects(
    () => copyCrsqliteExtension(bundleRoot, "win32-arm64"),
    /no cr-sqlite extension vendored for required target win32-arm64/,
  );
});

test("copyCrsqliteExtension stages linux and windows payloads into the native bundle", async (t) => {
  const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-native-crsqlite-"));
  t.after(() => fs.rmSync(bundleRoot, { recursive: true, force: true }));

  for (const target of ["linux-x64", "linux-arm64", "win32-x64"]) {
    assert.equal(await copyCrsqliteExtension(bundleRoot, target), true, target);
    const destination = path.join(bundleRoot, "vendor", "crsqlite", target, crsqliteExtensionFileName(target));
    assert.equal(fs.existsSync(destination), true, destination);
    assert.equal(
      fs.statSync(destination).size,
      fs.statSync(path.join(vendorRoot, target, crsqliteExtensionFileName(target))).size,
      destination,
    );
  }
});

test("a package the runtime needs but npm did not install fails the build", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-native-missing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = currentTarget();
  const [platform, arch] = target.split("-");
  const cursor = `@cursor/sdk-${target}`;
  const install = (at, manifest) => {
    fs.mkdirSync(path.join(root, at), { recursive: true });
    fs.writeFileSync(path.join(root, at, "package.json"), JSON.stringify(manifest));
  };
  const nested = "node_modules/parent/node_modules/nested";
  const lockWith = (packages) => fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
    packages: { [`node_modules/${cursor}`]: {}, "node_modules/parent": {}, "node_modules/nested": { dev: true }, [nested]: {}, "node_modules/leaf": {}, ...packages },
  }));

  install("", { dependencies: { parent: "1" } });
  install(`node_modules/${cursor}`, {});
  install("node_modules/parent", { dependencies: { nested: "1" }, optionalDependencies: { addon: "1" } });
  // npm nests a package whose top-level place another version holds.
  install("node_modules/nested", { version: "0.1.0" });
  install(nested, { dependencies: { leaf: "1" } });
  install("node_modules/leaf", {});

  const otherOs = { optional: true, os: [platform === "linux" ? "darwin" : "linux"], cpu: [arch] };
  lockWith({ "node_modules/addon": otherOs });
  assert.deepEqual(await collectRuntimePackages(target, root), [cursor, "leaf", "parent"].sort((a, b) => a.localeCompare(b)));

  // This target's own build of an optional package, and one with no limits.
  for (const entry of [{ optional: true, os: [platform], cpu: [arch] }, { optional: true }, { ...otherOs, optional: false }]) {
    lockWith({ "node_modules/addon": entry });
    await assert.rejects(collectRuntimePackages(target, root), /addon \(needed by parent\)/, JSON.stringify(entry));
  }

  lockWith({ "node_modules/addon": otherOs });
  fs.rmSync(path.join(root, "node_modules", "leaf"), { recursive: true });
  await assert.rejects(collectRuntimePackages(target, root), /leaf \(needed by nested\)/);

  // Node would load the other version at the top level instead.
  install("node_modules/leaf", {});
  fs.rmSync(path.join(root, nested), { recursive: true });
  await assert.rejects(collectRuntimePackages(target, root), /parent\/node_modules\/nested \(needed by parent\)/);
});

test("a lockfile without the runtime's SDK version fails the static build", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sentinel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, "package-lock.json");
  await assert.rejects(readRuntimeSentinel(lockPath), /Cannot read .*package-lock\.json/);
  fs.writeFileSync(lockPath, "{ not json");
  await assert.rejects(readRuntimeSentinel(lockPath), /Cannot read .*package-lock\.json/);
  fs.writeFileSync(lockPath, JSON.stringify({ packages: {} }));
  await assert.rejects(readRuntimeSentinel(lockPath), /has no version for @anthropic-ai\/claude-agent-sdk/);
});
