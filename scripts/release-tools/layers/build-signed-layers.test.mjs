// Contracts of the signed JS layer pipeline: what CI packs and signs must pass
// the shipped shell's own verifier (layerVerifier.ts, bundled here as-is), the
// zstd patches must rebuild the new tar byte for byte, and the schema
// fingerprint must come from the real database boot plus every DDL literal.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSignedLayers, classifyKind, compatibleChain, downloadWithRetry, eligibleReleasesForKind, resolveMinShellVersion } from "./build-signed-layers.mjs";
import { collectSourceDdl, computeSchemaFingerprint } from "./compute-real-schema-hash.mjs";
import {
  layerSeqForVersion,
  packTar,
  repoRoot,
  sha256Hex,
  unpackTar,
  zstdApplyPatch,
  zstdPatch,
  zstdUnarchive,
} from "./layer-lib.mjs";
import { listShellNativeFiles, shellBundleInputs } from "./shell-compat.mjs";
import { verifyLayerAssets } from "./verify-layer-release.mjs";
import { buildLayerOffer } from "../rollout-rings.mjs";

const desktopRequire = createRequire(path.join(repoRoot, "apps", "desktop", "package.json"));

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(root, relPath, contents) {
  const file = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

/** A real shell layers module (layerVerifier.ts, layerApplier.ts), bundled for Node as the shell compiles it. */
async function loadShellModule(scratch, name = "layerVerifier") {
  const outfile = path.join(scratch, `${name}.cjs`);
  await desktopRequire("esbuild").build({
    entryPoints: [path.join(repoRoot, `apps/desktop/src/main/services/shared/layers/${name}.ts`)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  return createRequire(outfile)(outfile);
}

function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

/** A checkout-shaped fixture: built dist, CLI bundles, brain resources and baked test keys. */
function makeFixture(root, { version, active, rendererText = "renderer-v1" }) {
  const extraResources = [
    { from: "../ade-cli/dist/brainStub.cjs", to: "ade-cli/cli.cjs" },
    { from: "../ade-cli/dist/cli.cjs", to: "ade-cli/cli-impl.cjs" },
    { from: "../ade-cli/dist/layerExec.cjs", to: "ade-cli/layer-exec.cjs" },
    { from: "../ade-cli/dist/bootstrap.cjs", to: "ade-cli/bootstrap.cjs" },
    { from: "resources/ade-cli-help.txt", to: "resources/ade-cli-help.txt" },
  ];
  write(root, "apps/desktop/package.json", JSON.stringify({ name: "fixture", version, build: { extraResources } }));
  write(root, "apps/desktop/src/main/services/shared/layers/layerSigningKeys.ts",
    `export const LAYER_SIGNING_KEYS = Object.freeze({\n  active: "${active}",\n  activeKeyId: "active-test",\n  next: "${active}",\n  nextKeyId: "next-test",\n});\n`);
  write(root, "apps/desktop/dist/main/main.cjs", "module.exports = 'main';");
  write(root, "apps/desktop/dist/main/bootShim.cjs", "module.exports = 'shell';");
  write(root, "apps/desktop/dist/preload/preload.cjs", "module.exports = 'preload';");
  write(root, "apps/desktop/dist/renderer/index.html", `<html>${rendererText}</html>`);
  write(root, "apps/desktop/dist/renderer/assets/app.js", `console.log("${rendererText}");`);
  write(root, "apps/desktop/dist/renderer/assets/app.js.map", "{}");
  write(root, "apps/desktop/dist/renderer/assets/hero-abc123.webp", crypto.createHash("sha512").update("hero").digest());
  write(root, "apps/desktop/dist/renderer/scenes/intro.mp4", crypto.createHash("sha512").update("intro").digest());
  for (const name of ["cli", "brainStub", "layerExec", "bootstrap"]) write(root, `apps/ade-cli/dist/${name}.cjs`, `/* ${name} */`);
  write(root, "apps/desktop/resources/ade-cli-help.txt", "help");
  write(root, "apps/desktop/resources/agent-skills/review/SKILL.md", "# review");
  write(root, "apps/desktop/resources/agent-skills/.claude-plugin/plugin.json", "{}");
  write(root, "apps/desktop/resources/agent-skills/.DS_Store", "x");
  write(root, "docs/triage/crash.md", "# crash");
}

const SHELL_COMPAT = {
  schema: 1,
  shellVersion: "1.2.145-beta.1",
  shellNativeHash: "a".repeat(64),
  abiHash: "b".repeat(64),
  schemaFingerprint: "c".repeat(64),
  dbCompat: 1,
  syncProtocol: { version: 1, minSupported: 1 },
  electronVersion: "44.10.1",
  modulesAbi: "149",
};

test("signed desktop code + media and the brain pass the shipped verifier; patches rebuild the tar; seq only grows", async () => {
  const scratch = tempDir("daex-layers-");
  const keys = keyPair();
  const root = path.join(scratch, "repo");
  const previous = path.join(scratch, "previous");
  const verifier = await loadShellModule(scratch);

  // Release 1, then release 2 with only renderer code changed.
  makeFixture(root, { version: "1.2.145-beta.1", active: keys.spki });
  const first = await buildSignedLayers({
    root, tag: "v1.2.145-beta.1", outDir: path.join(previous, "v1.2.145-beta.1"), signingKeyPem: keys.pem,
    requireSigning: true, previousDir: path.join(scratch, "no-history-yet"), shellCompat: { ...SHELL_COMPAT },
    createdAt: "2026-12-11T00:00:00.000Z",
  });
  assert.equal(first.release.seq, 1002145001);
  assert.equal(first.release.kind, "desktop_and_brain");
  assert.equal(first.release.shellCompat.minShellVersion, "1.2.145-beta.1");

  makeFixture(root, { version: "1.2.145-beta.2", active: keys.spki, rendererText: "renderer-v2" });
  const outDir = path.join(scratch, "out");
  const second = await buildSignedLayers({
    root, tag: "v1.2.145-beta.2", outDir, signingKeyPem: keys.pem, requireSigning: true,
    previousDir: previous, shellCompat: { ...SHELL_COMPAT, shellVersion: "1.2.145-beta.2" },
  });
  const { release } = second;
  assert.equal(release.seq, 1002145002);
  assert.equal(release.kind, "renderer_only");
  // Keeps platform: "darwin" for Wave 3 macOS clients alongside multi-platform platforms.
  assert.equal(release.platform, "darwin");
  assert.deepEqual(release.platforms, ["darwin", "win32"]);
  // Same shell inputs as release 1, so release 1's shell may run these layers.
  assert.equal(release.shellCompat.minShellVersion, "1.2.145-beta.1");
  assert.deepEqual(verifyLayerAssets(outDir, { root }).problems, []);

  // Code tar + media tar extracted into one directory: the real verifier, with
  // undeclared files rejected, accepts it on a compatible shell.
  const extract = (archiveName, dir) => {
    for (const entry of unpackTar(zstdUnarchive(fs.readFileSync(path.join(outDir, archiveName))))) write(dir, entry.path, entry.bytes);
  };
  const name = (url) => decodeURIComponent(url.split("/").pop());
  const desktopDir = path.join(scratch, "staged-desktop");
  extract(name(release.desktop.archiveUrl), desktopDir);
  extract(name(release.media.archiveUrl), desktopDir);
  assert.ok(!fs.existsSync(path.join(desktopDir, "dist/main/bootShim.cjs")), "the boot shim is shell, never layer");
  assert.ok(!fs.existsSync(path.join(desktopDir, "dist/renderer/assets/app.js.map")), "source maps never ship");
  const keySet = { active: keys.spki, activeKeyId: "active-test" };
  const runtimeEnv = { shellVersion: "1.2.145-beta.1", shellNativeHash: "a".repeat(64), abiHash: "b".repeat(64) };
  const verify = (dir, env = runtimeEnv, component = "desktop") => verifier.verifyLayerDirectory({
    dir, keySet, runtimeEnv: env, expectedComponent: component, verifyAllFiles: true, rejectUndeclaredFiles: true,
  });
  const desktopResult = verify(desktopDir);
  assert.equal(desktopResult.ok, true, desktopResult.detail);
  assert.equal(desktopResult.manifest.entry, "dist/main/main.cjs");
  assert.ok(desktopResult.manifest.files.some((file) => file.path === "dist/renderer/scenes/intro.mp4"), "media is declared in the signed desktop manifest");
  assert.equal(verify(desktopDir, { ...runtimeEnv, abiHash: "d".repeat(64) }).reason, "abi_hash_mismatch");

  const brainDir = path.join(scratch, "staged-brain");
  extract(name(release.brain.archiveUrl), brainDir);
  const brainResult = verify(brainDir, runtimeEnv, "brain");
  assert.equal(brainResult.ok, true, brainResult.detail);
  assert.deepEqual(
    brainResult.manifest.files.map((file) => file.path).sort(),
    ["ade-cli-help.txt", "agent-skills/.claude-plugin/plugin.json", "agent-skills/review/SKILL.md", "bootstrap.cjs", "cli.cjs", "docs/triage/crash.md"],
  );
  // The permanent Brain stub runs `cli.cjs` from a layer: the CLI, never the stub.
  assert.equal(brainResult.manifest.entry, "cli.cjs");
  assert.equal(brainResult.reader.readFile("cli.cjs").toString(), "/* cli */");

  // Without the media blob the layer is incomplete; with a stray file it is refused.
  fs.writeFileSync(path.join(desktopDir, "dist/renderer/stray.js"), "evil()");
  assert.equal(verify(desktopDir).reason, "undeclared_file_present");
  fs.rmSync(path.join(desktopDir, "dist/renderer/stray.js"));
  fs.rmSync(path.join(desktopDir, "dist/renderer/scenes/intro.mp4"));
  assert.equal(verify(desktopDir).ok, false);

  // The patch from release 1 rebuilds release 2's exact tar.
  const [patch] = release.desktop.patches;
  assert.ok(patch, "a desktop patch from release 1");
  const baseTar = zstdUnarchive(fs.readFileSync(path.join(previous, "v1.2.145-beta.1", name(first.release.desktop.archiveUrl))));
  assert.equal(sha256Hex(baseTar), patch.fromTarSha256);
  const rebuilt = zstdApplyPatch(baseTar, fs.readFileSync(path.join(outDir, name(patch.url))), patch.windowLog);
  assert.equal(sha256Hex(rebuilt), release.desktop.tarSha256);

  // The shipped applier stages it end to end from the Traffic Cop offer the
  // owner CLI builds: offer, signed index, gates, download, media, verify.
  const applier = await loadShellModule(scratch, "layerApplier");
  const serve = async (url) => {
    const file = path.join(outDir, decodeURIComponent(new URL(url).pathname.split("/").pop()));
    return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response("missing", { status: 404 });
  };
  const offer = await buildLayerOffer(
    "arul28/DAEX",
    "1.2.145-beta.2",
    async (_repo, _tag, fileName) => fs.readFileSync(path.join(outDir, fileName), "utf8"),
    { activeKeyId: "active-test", active: keys.spki, nextKeyId: "next-test", next: keys.spki },
    "win32",
  );
  await assert.rejects(
    () => buildLayerOffer(
      "arul28/DAEX",
      "1.2.145-beta.2",
      async (_repo, _tag, fileName) => fs.readFileSync(path.join(outDir, fileName), "utf8"),
      { activeKeyId: "active-test", active: keys.spki, nextKeyId: "next-test", next: keys.spki },
      "linux-x64",
    ),
    /supports \[darwin, win32\], not linux-x64/,
  );
  const builtinCompat = { ...SHELL_COMPAT, shellVersion: "1.2.145-beta.1" };
  for (const targetPlatform of ["darwin", "win32"]) {
    const staged = await applier.stageLayerOffer({
      offer: applier.parseLayerOffer(offer),
      layersRootDir: path.join(scratch, `client-layers-${targetPlatform}`),
      keySet,
      runtimeEnv: { ...runtimeEnv, bakedFloor: 0, requireShellCompatHashes: true },
      builtinCompat,
      effectiveVersion: "1.2.145-beta.1",
      platform: targetPlatform,
      fetchImpl: serve,
    });
    assert.equal(staged.ok, true, staged.ok ? "" : `${staged.stage}/${staged.reason}: ${staged.detail}`);
    assert.equal(staged.staged.kind, "renderer_only");
    assert.equal(staged.staged.desktopLayerId, release.desktop.id);
    assert.equal(staged.staged.brainLayerId, null, "renderer_only carries no brain component");
  }
  const otherShell = await applier.stageLayerOffer({
    offer: applier.parseLayerOffer(offer), layersRootDir: path.join(scratch, "client-other"), keySet,
    runtimeEnv: { ...runtimeEnv, bakedFloor: 0 }, builtinCompat: { ...builtinCompat, schemaFingerprint: "e".repeat(64) },
    effectiveVersion: "1.2.145-beta.1", platform: "darwin", fetchImpl: serve,
  });
  assert.equal(otherShell.ok, false, "a different database schema never applies as a layer");

  // seq follows the version, so a stable published after a later beta is
  // valid; a published release that breaks the rule, or does not verify,
  // stops a signed release, and so does a missing history.
  makeFixture(root, { version: "1.2.144", active: keys.spki });
  const late = await buildSignedLayers({
    root, tag: "v1.2.144", outDir: path.join(scratch, "late-stable"), signingKeyPem: keys.pem, requireSigning: true,
    previousDir: previous, shellCompat: { ...SHELL_COMPAT, shellVersion: "1.2.144" },
  });
  assert.equal(late.release.seq, 1002144999);
  const forged = path.join(scratch, "forged");
  fs.cpSync(previous, forged, { recursive: true });
  const forgedIndex = path.join(forged, "v1.2.145-beta.1", "layer-release.json");
  const forgedRelease = JSON.parse(fs.readFileSync(forgedIndex, "utf8"));
  const forgedBytes = Buffer.from(JSON.stringify({ ...forgedRelease, seq: 1002199000 }));
  fs.writeFileSync(forgedIndex, forgedBytes);
  makeFixture(root, { version: "1.2.146-beta.1", active: keys.spki });
  const signed = { root, tag: "v1.2.146-beta.1", signingKeyPem: keys.pem, requireSigning: true, shellCompat: SHELL_COMPAT };
  await assert.rejects(buildSignedLayers({ ...signed, outDir: path.join(scratch, "f1"), previousDir: forged }), /does not verify against the baked keys/);
  fs.writeFileSync(`${forgedIndex}.sig`, crypto.sign(null, forgedBytes, crypto.createPrivateKey(keys.pem)).toString("base64"));
  await assert.rejects(buildSignedLayers({ ...signed, outDir: path.join(scratch, "f2"), previousDir: forged }), /not 1002145001 for its version/);
  await assert.rejects(buildSignedLayers({ ...signed, outDir: path.join(scratch, "f3") }), /needs its layer history/);
  await assert.rejects(
    buildSignedLayers({ root, tag: "v1.2.146-beta.1", outDir: path.join(scratch, "x"), requireSigning: true, shellCompat: SHELL_COMPAT }),
    /DAEX_LAYER_SIGNING_PRIVATE_KEY_ACTIVE is required/,
  );
  await assert.rejects(
    buildSignedLayers({ root, tag: "v1.2.146-beta.1", outDir: path.join(scratch, "y"), signingKeyPem: keyPair().pem, shellCompat: SHELL_COMPAT }),
    /does not match the baked public key/,
  );
  fs.rmSync(scratch, { recursive: true, force: true });
});

test("concurrent GitHub history keeps signed bytes and distinguishes optional patch bases from required signatures", async (t) => {
  const scratch = tempDir("daex-release-history-");
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const keys = keyPair();
  const root = path.join(scratch, "repo");
  const previousDir = path.join(scratch, "previous");
  const build = (version, outDir, history) => {
    makeFixture(root, { version, active: keys.spki, rendererText: version });
    return buildSignedLayers({
      root, tag: `v${version}`, outDir, signingKeyPem: keys.pem, requireSigning: true,
      shellCompat: { ...SHELL_COMPAT, shellVersion: version }, createdAt: "2026-12-17T00:00:00.000Z", ...history,
    });
  };
  // Build a known-good serial reference with more than one batch of signed
  // manifests. Only the newest three betas and the stable become patch bases.
  const serial = t.mock.method(process, "availableMemory", () => 0);
  const releases = [];
  for (const version of ["1.2.144", "1.2.145-beta.4", "1.2.145-beta.2", "1.2.145-beta.3", "1.2.145-beta.1"]) {
    const tag = `v${version}`;
    const { outputs } = await build(version, path.join(previousDir, tag), { previousDir: path.join(scratch, "empty") });
    const assets = outputs.map((name) => ({ name, browser_download_url: `https://cdn.test/${tag}/${name}` }));
    releases.push({ tag_name: tag, prerelease: version.includes("-"), assets });
  }
  const referenceDir = path.join(scratch, "serial");
  const reference = await build("1.2.145-beta.5", referenceDir, { previousDir });
  serial.mock.mockImplementation(() => 16 * 2 ** 30);
  let missing = null;
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "api.github.com") return Response.json(releases);
    assert.ok(!headers.authorization, "release downloads use public assets");
    const [name, tag] = pathname.split("/").reverse();
    if (missing === `${tag}/${name}`) return new Response(null, { status: 404 });
    peak = Math.max(peak, ++active);
    // Let signatures complete before their indexes.
    await Promise.resolve();
    if (name === "layer-release.json") await Promise.resolve();
    active--;
    return new Response(fs.readFileSync(path.join(previousDir, tag, name)));
  });
  const out = path.join(scratch, "github");
  const remote = () => build("1.2.145-beta.5", out, { previousFromGithub: true });
  const actual = await remote();
  assert.ok(peak > 1 && peak <= 8);
  assert.deepEqual(actual.outputs, reference.outputs);
  for (const name of reference.outputs) {
    assert.deepEqual(fs.readFileSync(path.join(out, name)), fs.readFileSync(path.join(referenceDir, name)), name);
  }
  // A failed desktop base download leaves the brain patches untouched.
  const newest = releases.find(({ tag_name }) => tag_name === "v1.2.145-beta.4");
  missing = `${newest.tag_name}/${newest.assets.find(({ name }) => name.startsWith("layer-desktop-")).name}`;
  const partial = await remote();
  assert.equal(partial.release.desktop.patches.length, reference.release.desktop.patches.length - 1);
  assert.deepEqual(partial.release.brain.patches, reference.release.brain.patches);
  // A failed signature download outside the patch set must still fail.
  missing = "v1.2.145-beta.1/layer-release.json.sig";
  await assert.rejects(remote(), /Layer history check failed: .*answered HTTP 404/);
});

test("tar packing is deterministic and unpacking refuses traversal and links; zstd patches round-trip multi-MB tars", () => {
  const files = [
    { path: "dist/renderer/b.js", bytes: Buffer.from("b") },
    { path: `dist/${"deep/".repeat(60)}long-name.js`, bytes: Buffer.from("long") },
    { path: "dist/main/a.cjs", bytes: Buffer.from("a") },
  ];
  const tar = packTar(files);
  assert.ok(tar.equals(packTar([...files].reverse())), "entry order never changes the bytes");
  assert.deepEqual(unpackTar(tar).map((entry) => entry.path), [...files].map((file) => file.path).sort());

  const forged = (name, type) => {
    const out = packTar([{ path: "x", bytes: Buffer.from("x") }]);
    out.fill(0, 0, 100);
    out.write(name, 0, "utf8");
    out[156] = type.charCodeAt(0);
    out.fill(0x20, 148, 156);
    let sum = 0;
    for (let index = 0; index < 512; index += 1) sum += out[index];
    out.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return out;
  };
  assert.throws(() => unpackTar(forged("../escape.js", "0")), /unsafe tar path/);
  assert.throws(() => unpackTar(forged("link.js", "2")), /Refusing tar entry type/);

  // A 48 MiB base and a new tar with 1 MiB inserted in the middle.
  const block = crypto.createHash("sha512");
  const base = Buffer.alloc(48 * 1024 * 1024);
  for (let offset = 0; offset < base.length; offset += 64) block.copy().update(String(offset)).digest().copy(base, offset);
  const next = Buffer.concat([base.subarray(0, 24 << 20), crypto.randomBytes(1 << 20), base.subarray(24 << 20)]);
  const patch = zstdPatch(base, next);
  assert.equal(patch.windowLog, 27);
  assert.ok(patch.bytes.length < 1.3 * (1 << 20), `patch is ${patch.bytes.length} bytes`);
  assert.ok(zstdApplyPatch(base, patch.bytes, patch.windowLog).equals(next));
  assert.throws(() => zstdApplyPatch(base, patch.bytes, 20), "a decoder limited below the recorded windowLog refuses the patch");
});

test("schemaFingerprint boots the real database and reads every DDL literal; seq follows release order", async () => {
  const first = await computeSchemaFingerprint();
  const again = await computeSchemaFingerprint();
  assert.equal(first.schemaFingerprint, again.schemaFingerprint, "the same source boots the same schema");
  assert.ok(first.counts.crrTables > 0 && first.counts.kvDbObjects > first.counts.crrTables);
  // Runtime DDL the boot never runs is still covered.
  for (const file of [
    "apps/desktop/src/main/services/automations/automationService.ts",
    "apps/ade-cli/src/services/sync/syncHostService.ts",
    "apps/desktop/src/main/services/cto/ctoMemoryArchive.ts",
  ]) assert.ok(first.sourceDdlFiles.includes(file), `${file} DDL is fingerprinted`);

  const root = tempDir("daex-ddl-");
  const source = (column) => [
    "// create table ignored_comment (x text);",
    `const T = "lane_rights";`,
    `db.run(\`create table if not exists \${T} (id text primary key, ${column} text)\`);`,
    "const label = 'not sql';",
  ].join("\n");
  write(root, "apps/desktop/src/main/store.ts", source("note"));
  const before = collectSourceDdl(root);
  assert.deepEqual(before, [{ file: "apps/desktop/src/main/store.ts", statements: ["create table if not exists ${T} (id text primary key, note text)"] }]);
  write(root, "apps/desktop/src/main/store.ts", source("detail"));
  assert.notDeepEqual(collectSourceDdl(root), before, "a changed column changes the fingerprint input");
  const nested = (type) => `db.run(\`create table \${\`p_\${suffix}\`} (id ${type})\`);\n`;
  write(root, "apps/desktop/src/main/store.ts", nested("integer"));
  const nestedBefore = collectSourceDdl(root);
  write(root, "apps/desktop/src/main/store.ts", nested("text"));
  assert.notDeepEqual(collectSourceDdl(root), nestedBefore, "a nested template never hides the outer DDL");
  write(root, "apps/desktop/src/main/store.ts", "db.run(\"alter table t add column c text default 'a b'\");\n");
  const quoted = collectSourceDdl(root);
  write(root, "apps/desktop/src/main/store.ts", "db.run(\"alter table t add column c text default 'a  b'\");\n");
  assert.notDeepEqual(collectSourceDdl(root), quoted, "a quoted default keeps every space");
  fs.rmSync(root, { recursive: true, force: true });

  const versions = ["1.2.144-beta.5", "1.2.144", "1.2.145-beta.0.preview.9", "1.2.145-beta.1", "1.2.145-beta.12", "1.2.145", "1.3.0-beta.1"];
  const seqs = versions.map(layerSeqForVersion);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs);
  assert.equal(new Set(seqs).size, seqs.length);
  assert.throws(() => layerSeqForVersion("1.2.145-rc.1"));
});

// Every source file the three shell bundles (bootShim.cjs, the brain stub
// cli.cjs, layer-exec.cjs) parse is part of shellNativeHash, and a hash change
// forces a full update. v1.2.144-beta.8 lost its fast layers because the boot
// shim reached apps/account-directory through updatePolicyFile -> globalState.
test("the shell bundles parse no app, cloud, renderer or layer-only module", async () => {
  const inputs = await shellBundleInputs(repoRoot);
  for (const entry of ["apps/desktop/src/main/bootShimEntry.ts", "apps/ade-cli/src/brainStubEntry.ts", "apps/ade-cli/src/layerExecEntry.ts"]) {
    assert.ok(inputs.includes(entry), `${entry} is a shell bundle input`);
  }
  const forbidden = [
    /^apps\/account-directory\//,
    /^apps\/desktop\/src\/renderer\//,
    /\/shared\/adeCloud\//,
    /\/shared\/cloudSavedChats\.ts$/,
    /\/shared\/types\/core\.ts$/,
    /\/state\/globalState\.ts$/,
    /\/startupRecovery\/updatePolicyFile\.ts$/,
    /\/native\/nativeHelperPaths\.ts$/,
    /^apps\/ade-cli\/src\/serviceManager\//,
    /\/services\/shared\/utils\.ts$/,
    /\/shared\/layers\/(?:index|layerApplier|zstdPatch|workerFork)\.ts$/,
  ];
  const leaks = inputs.filter((input) => forbidden.some((pattern) => pattern.test(input)));
  assert.deepEqual(leaks, [], "a shell entry imports past the shell boundary; import the small module directly");

  const shellFiles = listShellNativeFiles(repoRoot);
  for (const devOnly of ["bundled-agent-skills.mjs", "bench-webclient.mjs", "demo/cdp.mjs", "lint-ratchet.mjs", "phosphor-types.mjs"]) {
    assert.ok(
      !shellFiles.includes(`apps/desktop/scripts/${devOnly}`),
      `${devOnly} never ships in the shell and must not bump shellNativeHash`,
    );
  }
  for (const shipped of ["after-pack-runtime-fixes.cjs", "build-capture-helper-win.mjs", "sentry-before-pack.cjs", "windows-authenticode.mjs"]) {
    assert.ok(shellFiles.includes(`apps/desktop/scripts/${shipped}`), `${shipped} is packaging and stays in shellNativeHash`);
  }
  assert.ok(
    shellFiles.some((file) => file.startsWith("apps/desktop/scripts/")),
    "real shell build/packaging scripts remain hashed into shellNativeHash",
  );
});

test("layer downloads retry network errors and 5xx, fail fast on 404, and report the cause", async () => {
  const waits = [];
  const quiet = { sleep: async (ms) => { waits.push(ms); }, log: () => {}, backoffMs: (attempt) => attempt };
  const socketError = () => new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  const ok = (text) => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(text).buffer });
  const script = (...steps) => {
    const calls = [];
    const signals = new Set();
    const fetchImpl = async (url, init) => {
      calls.push(init.headers["user-agent"]);
      signals.add(init.signal);
      const step = steps[calls.length - 1];
      if (step instanceof Error) throw step;
      return typeof step === "number" ? { ok: false, status: step } : step;
    };
    return { calls, signals, fetchImpl };
  };

  const blip = script(socketError(), 503, ok("tar"));
  assert.equal((await downloadWithRetry("https://cdn.test/a", { ...quiet, fetchImpl: blip.fetchImpl })).toString(), "tar");
  assert.deepEqual(blip.calls, ["daex-release-layers", "daex-release-layers", "daex-release-layers"]);
  assert.deepEqual(waits, [1, 2]);
  assert.equal(blip.signals.size, 3, "each attempt gets its own timeout");

  // The connection drops while the body streams: the read is inside the retry.
  const cutBody = { ok: true, status: 200, arrayBuffer: async () => { throw socketError(); } };
  const interrupted = script(cutBody, ok("tar"));
  assert.equal((await downloadWithRetry("https://cdn.test/d", { ...quiet, fetchImpl: interrupted.fetchImpl })).toString(), "tar");
  assert.equal(interrupted.calls.length, 2);

  const missing = script(404, ok("never"));
  await assert.rejects(downloadWithRetry("https://cdn.test/b", { ...quiet, fetchImpl: missing.fetchImpl }), /answered HTTP 404/);
  assert.equal(missing.calls.length, 1);

  const down = script(socketError(), socketError(), socketError(), ok("never"));
  await assert.rejects(
    downloadWithRetry("https://cdn.test/c", { ...quiet, fetchImpl: down.fetchImpl }),
    /failed after 3 attempts: fetch failed <- UND_ERR_SOCKET: other side closed/,
  );
  assert.equal(down.calls.length, 3);
});

test("compatibleChain skips other-track releases so a stable release never resets a beta chain's minShellVersion", () => {
  const betaShell = { ...SHELL_COMPAT, shellVersion: "1.2.149-beta.1", shellNativeHash: "1".repeat(64) };
  const olderStableShell = { ...SHELL_COMPAT, shellVersion: "1.2.148", shellNativeHash: "2".repeat(64) };
  const previous = [
    // Newest seq first: stable 1.2.148 sits between 1.2.148-beta.6 and 1.2.149-beta.1 with a different shell.
    { prerelease: false, release: { version: "1.2.148", seq: layerSeqForVersion("1.2.148"), shellCompat: { ...olderStableShell, minShellVersion: "1.2.148" } } },
    { prerelease: true, release: { version: "1.2.148-beta.6", seq: layerSeqForVersion("1.2.148-beta.6"), shellCompat: { ...betaShell, minShellVersion: "1.2.148-beta.4" } } },
    { prerelease: true, release: { version: "1.2.148-beta.3", seq: layerSeqForVersion("1.2.148-beta.3"), shellCompat: { ...olderStableShell, minShellVersion: "1.2.148-beta.1" } } },
  ];

  const chain = compatibleChain(betaShell, previous, "1.2.149-beta.1");
  assert.deepEqual(chain.map((entry) => entry.release.version), ["1.2.148-beta.6"]);
  assert.equal(resolveMinShellVersion("1.2.149-beta.1", betaShell, previous), "1.2.148-beta.4");

  // Cross-track safety for classifyKind: if stable 1.2.148 shares the same
  // shell as 1.2.149-beta.2 and falls within [minShellVersion, version) with
  // different main/brain code, classifyKind must NOT emit renderer_only.
  const crossTrackPrevious = [
    {
      prerelease: true,
      release: {
        version: "1.2.149-beta.1",
        seq: layerSeqForVersion("1.2.149-beta.1"),
        shellCompat: { ...betaShell, minShellVersion: "1.2.148-beta.4" },
        desktop: { mainSha256: "main-new" },
        brain: { brainSha256: "brain-new" },
      },
    },
    {
      prerelease: false,
      release: {
        version: "1.2.148",
        seq: layerSeqForVersion("1.2.148"),
        shellCompat: { ...betaShell, minShellVersion: "1.2.148" },
        desktop: { mainSha256: "main-stable-old" },
        brain: { brainSha256: "brain-stable-old" },
      },
    },
    {
      prerelease: true,
      release: {
        version: "1.2.148-beta.6",
        seq: layerSeqForVersion("1.2.148-beta.6"),
        shellCompat: { ...betaShell, minShellVersion: "1.2.148-beta.4" },
        desktop: { mainSha256: "main-new" },
        brain: { brainSha256: "brain-new" },
      },
    },
  ];
  const minShell = resolveMinShellVersion("1.2.149-beta.2", betaShell, crossTrackPrevious);
  assert.equal(minShell, "1.2.148-beta.4");
  const eligible = eligibleReleasesForKind(betaShell, crossTrackPrevious, minShell, "1.2.149-beta.2");
  assert.equal(classifyKind({ mainSha256: "main-new", brainSha256: "brain-new" }, eligible), "desktop_and_brain");
});
