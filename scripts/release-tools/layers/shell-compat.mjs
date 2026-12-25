#!/usr/bin/env node
// shell-compat.json: what a JS layer needs from the installed shell. The build
// stamps it into apps/desktop/dist/shell-compat.json (so the shell knows its
// own hashes) and copies it into release-manifest.json and layer-release.json.
// A layer applies only on a shell whose shellNativeHash, abiHash and
// schemaFingerprint are equal to the layer's; any difference is a full update.
//
//   node scripts/release-tools/layers/shell-compat.mjs --out apps/desktop/dist/shell-compat.json
//
// - shellNativeHash: everything bound to the installed shell and not to JS app
//   code. Electron version and ABI; the package.json fields electron-builder
//   and the native modules read (build config, runtime dependencies,
//   overrides, Electron and native tooling devDependencies; never the version);
//   every tracked file under apps/desktop/{native,vendor,build,scripts},
//   apps/desktop/resources (not agent-skills or the CLI help, which ship in the
//   brain layer), apps/ade-cli/build, apps/desktop/electron.cjs, both
//   tsup.config.ts files and scripts/build (the bundle plugins); and the
//   source inputs of the three shell bundles that never come from a layer
//   (dist/main/bootShim.cjs, Resources/ade-cli/cli.cjs, layer-exec.cjs).
//   Inputs are hashed from disk after the release stamps (version, beta icon).
// - abiHash: Electron version + NODE_MODULE_VERSION + the exact resolved
//   version and integrity of every package the JS loads at run time: the whole
//   production tree of apps/desktop/package-lock.json (app.asar/node_modules)
//   and each external the brain bundles import (metafile-cjs.json).
// - schemaFingerprint: compute-real-schema-hash.mjs.
// - dbCompat / syncProtocol: the integers release-manifest.json carries.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { isDirectExecution } from "../../beta/beta-lib.mjs";
import { readIntegerConstant } from "../release-manifest.mjs";
import { computeSchemaFingerprint } from "./compute-real-schema-hash.mjs";
import { repoRoot, sha256Hex } from "./layer-lib.mjs";

export const SHELL_COMPAT_SCHEMA = 1;

export const SHELL_NATIVE_PATHS = [
  "apps/desktop/native",
  "apps/desktop/vendor",
  "apps/desktop/build",
  "apps/desktop/scripts",
  "apps/desktop/resources",
  "apps/ade-cli/build",
  "apps/desktop/electron.cjs",
  // The build settings and plugins that compile the three shell bundles.
  "apps/desktop/tsup.config.ts",
  "apps/ade-cli/tsup.config.ts",
  "scripts/build",
];
const SHELL_NATIVE_EXCLUDED = [
  /^apps\/desktop\/resources\/agent-skills\//,
  /^apps\/desktop\/resources\/ade-cli-help\.txt$/,
  // Bundled agent skills ship inside the Brain layer (`agent-skills/`), not the immutable shell.
  /^apps\/desktop\/scripts\/bundled-agent-skills\.mjs$/,
  // Dev, bench, demo, mock, lint, typecheck, audit, fuzz and iOS-codegen scripts: never run by
  // packaging and never shipped, so a change there must not force a full update.
  // Every build-*, packaging, signing, validate-*, windows-*/linux-*/mac-* and runtime script stays hashed.
  /^apps\/desktop\/scripts\/demo\//,
  /^apps\/desktop\/scripts\/(?:bench-skill-discovery|bench-webclient|audit-chat-model-runtime|browserMockGithubActivity|export-browser-mock-ade-snapshot|copilot-native-fuzz|fake-jira-server|generate-ios-message-actions|generate-ios-scene-shell|generate-ios-settings-catalog|lint-ratchet|phosphor-types|dev-vite-live)\.mjs$/,
  /^apps\/desktop\/scripts\/dev\.cjs$/,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
];
const SHELL_DEV_DEPENDENCY = /^(?:electron|electron-builder|@electron\/.+|node-gyp|node-addon-api)$/;
// The three shell bundles: dist/main/bootShim.cjs, Resources/ade-cli/cli.cjs
// (brainStub) and Resources/ade-cli/layer-exec.cjs.
const SHELL_BUNDLE_ENTRIES = [
  { pkg: "apps/desktop", entry: "src/main/bootShimEntry.ts" },
  { pkg: "apps/ade-cli", entry: "src/brainStubEntry.ts" },
  { pkg: "apps/ade-cli", entry: "src/layerExecEntry.ts" },
];

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hashObject(value) {
  return sha256Hex(Buffer.from(canonicalJson(value)));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function gitLsFiles(root, paths) {
  const raw = execFileSync("git", ["ls-files", "-z", "--", ...paths], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return raw.split("\0").filter(Boolean);
}

function fileDigests(root, relPaths) {
  const out = {};
  for (const relPath of [...new Set(relPaths)].sort()) {
    const abs = path.join(root, relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    out[relPath] = sha256Hex(fs.readFileSync(abs));
  }
  return out;
}

/** `{ electronVersion, modulesAbi }` from the installed Electron, run as Node. */
export function readElectronAbi(root = repoRoot) {
  const desktopDir = path.join(root, "apps", "desktop");
  const lock = readJson(path.join(desktopDir, "package-lock.json"));
  const electronVersion = lock.packages?.["node_modules/electron"]?.version;
  if (!electronVersion) throw new Error("apps/desktop/package-lock.json does not pin electron.");
  const desktopRequire = createRequire(path.join(desktopDir, "package.json"));
  let modulesAbi = null;
  try {
    const electronBinary = desktopRequire("electron");
    const probe = spawnSync(electronBinary, ["-p", "JSON.stringify(process.versions)"], {
      encoding: "utf8",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: 60_000,
      windowsHide: true,
    });
    if (probe.status === 0) {
      const versions = JSON.parse(String(probe.stdout).trim());
      if (versions.electron !== electronVersion) {
        throw new Error(`Installed Electron is ${versions.electron}, the lockfile pins ${electronVersion}.`);
      }
      modulesAbi = String(versions.modules);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Installed Electron")) throw error;
  }
  if (!modulesAbi) {
    try {
      modulesAbi = String(desktopRequire("node-abi").getAbi(electronVersion, "electron"));
    } catch {
      modulesAbi = null;
    }
  }
  if (!modulesAbi || !/^\d+$/.test(modulesAbi)) {
    throw new Error(`Cannot read NODE_MODULE_VERSION for Electron ${electronVersion}; run npm ci in apps/desktop first.`);
  }
  return { electronVersion, modulesAbi };
}

/**
 * Repo-relative source files the three shell bundles pull in (no
 * node_modules), sorted. Each entry is bundled the way its tsup config does
 * (packages external; the CLI's `electron` alias), and every file esbuild
 * parses counts, even one tree-shaking drops: an import is enough to put a
 * file in `shellNativeHash`. Needs only installed dependencies, not a build.
 */
export async function shellBundleInputs(root = repoRoot) {
  const inputs = new Set();
  const desktopRequire = createRequire(path.join(root, "apps", "desktop", "package.json"));
  const esbuild = desktopRequire("esbuild");
  for (const { pkg, entry } of SHELL_BUNDLE_ENTRIES) {
    const pkgDir = path.join(root, ...pkg.split("/"));
    const isCli = pkg === "apps/ade-cli";
    const result = await esbuild.build({
      entryPoints: [path.join(pkgDir, entry)],
      bundle: true,
      write: false,
      metafile: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      ...(isCli
        ? { alias: { electron: path.join(pkgDir, "src", "electronUnavailableStub.cjs") } }
        : { external: ["electron"] }),
      logLevel: "silent",
      absWorkingDir: pkgDir,
      outdir: "out",
    });
    for (const input of Object.keys(result.metafile.inputs)) {
      if (input.includes(":") || input.includes("node_modules")) continue;
      inputs.add(path.posix.normalize(`${pkg}/${input.replaceAll("\\", "/")}`));
    }
  }
  return [...inputs].sort();
}

/** Tracked repo-relative files hashed into `shellNativeHash`. */
export function listShellNativeFiles(root = repoRoot) {
  return gitLsFiles(root, SHELL_NATIVE_PATHS).filter((file) => !SHELL_NATIVE_EXCLUDED.some((re) => re.test(file)));
}

export async function computeShellNativeHash(root = repoRoot, abi = readElectronAbi(root)) {
  const pkg = readJson(path.join(root, "apps", "desktop", "package.json"));
  const devDependencies = Object.fromEntries(
    Object.entries(pkg.devDependencies ?? {}).filter(([name]) => SHELL_DEV_DEPENDENCY.test(name)),
  );
  // Only decides whether packaging fails; it changes nothing in the shell.
  const { allowMissingDependencies: _checkOnly, ...shellBuild } = pkg.build ?? {};
  const tracked = listShellNativeFiles(root);
  const bundleInputs = await shellBundleInputs(root);
  return hashObject({
    schema: SHELL_COMPAT_SCHEMA,
    electronVersion: abi.electronVersion,
    modulesAbi: abi.modulesAbi,
    packageJson: {
      main: pkg.main ?? null,
      build: pkg.build ? shellBuild : null,
      dependencies: pkg.dependencies ?? {},
      optionalDependencies: pkg.optionalDependencies ?? {},
      overrides: pkg.overrides ?? {},
      devDependencies,
    },
    files: fileDigests(root, tracked),
    shellBundles: fileDigests(root, bundleInputs),
  });
}

function packageNameOf(specifier) {
  if (specifier.startsWith(".") || specifier.startsWith("/") || isBuiltin(specifier)) return null;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

export function computeAbiHash(root = repoRoot, abi = readElectronAbi(root)) {
  const desktopLock = readJson(path.join(root, "apps", "desktop", "package-lock.json"));
  const cliLock = readJson(path.join(root, "apps", "ade-cli", "package-lock.json"));
  const production = {};
  for (const [key, entry] of Object.entries(desktopLock.packages ?? {})) {
    if (!key || entry.dev || entry.link) continue;
    production[key] = `${entry.version ?? ""}#${entry.integrity ?? ""}`;
  }
  const externals = {};
  const cliMetafile = path.join(root, "apps", "ade-cli", "dist", "metafile-cjs.json");
  const metafile = readJson(cliMetafile);
  for (const output of Object.values(metafile.outputs ?? {})) {
    for (const imported of output.imports ?? []) {
      if (!imported.external) continue;
      const name = packageNameOf(imported.path);
      if (!name) continue;
      const resolved = desktopLock.packages?.[`node_modules/${name}`] ?? cliLock.packages?.[`node_modules/${name}`];
      externals[name] = resolved?.version ?? "unresolved";
    }
  }
  const pkg = readJson(path.join(root, "apps", "desktop", "package.json"));
  for (const name of Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) })) {
    externals[name] = desktopLock.packages?.[`node_modules/${name}`]?.version ?? "unresolved";
  }
  return hashObject({
    schema: SHELL_COMPAT_SCHEMA,
    electronVersion: abi.electronVersion,
    modulesAbi: abi.modulesAbi,
    externals,
    production,
  });
}

export function readDbAndSyncCompat(root = repoRoot) {
  const compatFile = "apps/desktop/src/shared/releaseCompat.ts";
  const syncFile = "apps/ade-cli/src/services/sync/syncProtocol.ts";
  const compatSource = fs.readFileSync(path.join(root, compatFile), "utf8");
  const syncSource = fs.readFileSync(path.join(root, syncFile), "utf8");
  return {
    dbCompat: readIntegerConstant(compatSource, "DB_COMPAT_LEVEL", compatFile),
    syncProtocol: {
      version: readIntegerConstant(syncSource, "SYNC_PROTOCOL_VERSION", syncFile),
      minSupported: readIntegerConstant(syncSource, "SYNC_PROTOCOL_MIN_SUPPORTED", syncFile),
    },
  };
}

/** The full shell-compat.json object for the checkout at `root` (built CLI required). */
export async function computeShellCompat(root = repoRoot) {
  const abi = readElectronAbi(root);
  const shellVersion = readJson(path.join(root, "apps", "desktop", "package.json")).version;
  const [shellNativeHash, schema] = await Promise.all([computeShellNativeHash(root, abi), computeSchemaFingerprint(root)]);
  const { dbCompat, syncProtocol } = readDbAndSyncCompat(root);
  return {
    schema: SHELL_COMPAT_SCHEMA,
    shellVersion,
    shellNativeHash,
    abiHash: computeAbiHash(root, abi),
    schemaFingerprint: schema.schemaFingerprint,
    dbCompat,
    syncProtocol,
    electronVersion: abi.electronVersion,
    modulesAbi: abi.modulesAbi,
  };
}

/** The shell-compat fields a layer must match exactly to apply. */
export const SHELL_COMPAT_MATCH_FIELDS = ["shellNativeHash", "abiHash", "schemaFingerprint", "dbCompat", "syncProtocol"];

export function shellCompatMatches(left, right) {
  return SHELL_COMPAT_MATCH_FIELDS.every((field) => canonicalJson(left?.[field] ?? null) === canonicalJson(right?.[field] ?? null));
}

if (isDirectExecution(import.meta.url)) {
  const outIndex = process.argv.indexOf("--out");
  const compat = await computeShellCompat();
  const text = `${JSON.stringify(compat, null, 2)}\n`;
  if (outIndex !== -1 && process.argv[outIndex + 1]) {
    const out = path.resolve(process.argv[outIndex + 1]);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, text);
  }
  process.stdout.write(text);
}
