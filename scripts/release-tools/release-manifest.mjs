#!/usr/bin/env node
// Writes release-manifest.json, the asset every ADE release carries (stable
// and beta). A machine reads it before it installs a build, to learn whether
// that build can open the data it already has and speak its sync protocol.
// The contract is in docs/plans/beta-track.md.
//
//   node scripts/release-tools/release-manifest.mjs --tag v1.2.128-beta.3 \
//     --commit <40-char sha> --out release-manifest.json [--root <repo checkout>] \
//     [--shell-compat release-layers/shell-compat.json]
//
// The numbers are read from the source of the commit being released, not from
// a build: DB_COMPAT_LEVEL in apps/desktop/src/shared/releaseCompat.ts and
// SYNC_PROTOCOL_VERSION / SYNC_PROTOCOL_MIN_SUPPORTED in
// apps/ade-cli/src/services/sync/syncProtocol.ts. Each must be a plain integer
// literal declared exactly once; anything else fails the release, because a
// manifest with a guessed number would let a machine switch to a build that
// cannot read its database (T3 #26288).
//
// Also emits deterministic read-only layer-input hashes (`layers: { desktopJs,
// brainJs, shellNative, schema }`) computed strictly from committed git tree
// inputs (never output bytes, so Sentry debug-ID injection never busts them).
//
// With --shell-compat, also carries `shellCompat`: the shell-compat.json the
// one JS build of this release stamped (scripts/release-tools/layers/shell-compat.mjs),
// so a machine can tell before downloading whether this release's JS layers
// fit its installed shell. Its dbCompat and syncProtocol must equal the ones
// read from source here.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectExecution, trackOfTag } from "../beta/beta-lib.mjs";

const RELEASE_TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

const TEST_OR_GENERATED_FILE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|bundledReleaseNotes\.ts)$/;

/**
 * Git tree input pathspecs for each release layer. Kept strictly on source/input
 * trees (never build outputs) so identical source commits yield identical hashes
 * regardless of packaging timestamps or Sentry debug-ID injection.
 */
export const LAYER_INPUT_PATHS = {
  desktopJs: [
    "apps/desktop/src",
    "apps/desktop/electron.cjs",
    "apps/desktop/tsup.config.ts",
    "apps/desktop/vite.config.ts",
    "apps/desktop/vite.asciiChunks.ts",
    "apps/desktop/vite.bootChunks.ts",
    "apps/desktop/vite.phosphorPrune.ts",
    "apps/desktop/vite.preloadHelper.ts",
    "apps/desktop/vite.sceneThree.ts",
    "apps/desktop/postcss.config.cjs",
    "apps/desktop/tailwind.config.cjs",
    "apps/desktop/tsconfig.json",
    "apps/desktop/package.json",
    "apps/desktop/package-lock.json",
    "packages/chat-ui/src",
    "packages/chat-ui/package.json",
  ],
  brainJs: [
    "apps/ade-cli/src",
    "apps/ade-cli/tsup.config.ts",
    "apps/ade-cli/tsconfig.json",
    "apps/ade-cli/package.json",
    "apps/ade-cli/package-lock.json",
    "apps/desktop/src/shared",
  ],
  shellNative: [
    "apps/desktop/native",
    "apps/desktop/vendor",
    "apps/desktop/build",
    "apps/desktop/package.json",
    "apps/desktop/package-lock.json",
    "apps/ade-cli/build",
  ],
  schema: [
    "apps/desktop/src/main/services/state/kvDb.ts",
    "apps/desktop/src/shared/releaseCompat.ts",
    "apps/ade-cli/src/services/sync/syncProtocol.ts",
    "apps/desktop/src/shared/syncMobileCompatibility.ts",
  ],
};

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument ${arg}`);
    options[arg.slice(2)] = argv[++index];
  }
  return options;
}

/** The integer value of `export const NAME = <n>;`, which must appear exactly once. */
export function readIntegerConstant(source, name, file) {
  const pattern = new RegExp(`^export const ${name}(?:\\s*:\\s*[\\w.<>|\\s]+?)?\\s*=\\s*(\\d+)\\s*;`, "gm");
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(`${file}: expected exactly one "export const ${name} = <integer>;", found ${matches.length}.`);
  }
  const value = Number(matches[0][1]);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${file}: ${name} must be a positive integer.`);
  return value;
}

function hashLayerFromGitTree(root, commit, paths) {
  // Verify the commit object exists in this checkout before reading its tree.
  const raw = execFileSync("git", ["ls-tree", "-r", "-z", commit, "--", ...paths], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const entries = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab);
    const relPath = record.slice(tab + 1);
    if (TEST_OR_GENERATED_FILE.test(relPath)) continue;
    const parts = meta.split(" ");
    const mode = parts[0] ?? "";
    const oid = parts[2] ?? "";
    entries.push(`${mode} ${oid} ${relPath}`);
  }
  entries.sort();
  const hash = crypto.createHash("sha256");
  for (const entry of entries) {
    hash.update(entry);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function walkFiles(root, relPath, out) {
  const abs = path.join(root, relPath);
  if (!fs.existsSync(abs)) return;
  const stat = fs.lstatSync(abs);
  if (stat.isSymbolicLink()) return;
  if (stat.isFile()) {
    const normalized = relPath.split(path.sep).join("/");
    if (!TEST_OR_GENERATED_FILE.test(normalized)) out.push(normalized);
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    walkFiles(root, path.join(relPath, entry.name), out);
  }
}

function hashLayerFromDisk(root, paths) {
  const files = [];
  for (const relPath of paths) walkFiles(root, relPath, files);
  const unique = [...new Set(files)].sort();
  const hash = crypto.createHash("sha256");
  for (const relPath of unique) {
    const fileHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, relPath))).digest("hex");
    hash.update(`${relPath}:${fileHash}\n`);
  }
  return hash.digest("hex");
}

function hasGitCommit(root, commit) {
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], {
      cwd: root,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Computes deterministic SHA-256 input hashes for each release layer
 * (`desktopJs`, `brainJs`, `shellNative`, `schema`). Uses the git tree of
 * `commit` when available, falling back to on-disk source files for non-git
 * fixture directories.
 */
export function computeLayerInputHashes({ root, commit }) {
  const useGitTree = Boolean(commit) && hasGitCommit(root, commit);
  const layers = {};
  for (const [layer, paths] of Object.entries(LAYER_INPUT_PATHS)) {
    layers[layer] = useGitTree
      ? hashLayerFromGitTree(root, commit, paths)
      : hashLayerFromDisk(root, paths);
  }
  return layers;
}

export function buildReleaseManifest({ root, tag, commit, publishedAt = new Date().toISOString(), shellCompat = null }) {
  const tagMatch = RELEASE_TAG.exec(tag ?? "");
  if (!tagMatch) throw new Error(`Release tag must look like v1.2.3 or v1.2.3-beta.4, got ${tag}.`);
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error(`Commit must be a 40-character lowercase sha, got ${commit}.`);
  const read = (relative) => {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) throw new Error(`${relative} is missing; cannot fill release-manifest.json.`);
    return [fs.readFileSync(file, "utf8"), relative];
  };
  const [compatSource, compatFile] = read("apps/desktop/src/shared/releaseCompat.ts");
  const [syncSource, syncFile] = read("apps/ade-cli/src/services/sync/syncProtocol.ts");
  const syncVersion = readIntegerConstant(syncSource, "SYNC_PROTOCOL_VERSION", syncFile);
  const minSupported = readIntegerConstant(syncSource, "SYNC_PROTOCOL_MIN_SUPPORTED", syncFile);
  if (minSupported > syncVersion) {
    throw new Error(`${syncFile}: SYNC_PROTOCOL_MIN_SUPPORTED (${minSupported}) is above SYNC_PROTOCOL_VERSION (${syncVersion}).`);
  }
  const version = tagMatch[1];
  const dbCompat = readIntegerConstant(compatSource, "DB_COMPAT_LEVEL", compatFile);
  if (shellCompat) {
    if (shellCompat.shellVersion !== version) {
      throw new Error(`shell-compat.json describes ${shellCompat.shellVersion}, not ${version}.`);
    }
    if (shellCompat.dbCompat !== dbCompat
      || shellCompat.syncProtocol?.version !== syncVersion
      || shellCompat.syncProtocol?.minSupported !== minSupported) {
      throw new Error("shell-compat.json dbCompat/syncProtocol differ from the released source.");
    }
  }
  return {
    schema: 1,
    version,
    tag,
    track: trackOfTag(version),
    commit,
    publishedAt,
    dbCompat,
    syncProtocol: { version: syncVersion, minSupported },
    layers: computeLayerInputHashes({ root, commit }),
    ...(shellCompat ? { shellCompat } : {}),
  };
}

if (isDirectExecution(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (!options.out) throw new Error("--out is required.");
  const root = path.resolve(options.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const manifest = buildReleaseManifest({
    root,
    tag: options.tag,
    commit: String(options.commit ?? "").toLowerCase(),
    publishedAt: options["published-at"] || undefined,
    shellCompat: options["shell-compat"] ? JSON.parse(fs.readFileSync(options["shell-compat"], "utf8")) : null,
  });
  fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
  fs.writeFileSync(options.out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest));
}
