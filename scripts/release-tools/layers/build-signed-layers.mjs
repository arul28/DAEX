#!/usr/bin/env node
// Packs and signs the JS layers of one release from the JS the release built
// once (release-core.yml `build-js-layers`), and writes the assets the GitHub
// release carries. Wire contract: docs/features/onboarding-and-settings/desktop-auto-update.md.
//
//   node scripts/release-tools/layers/build-signed-layers.mjs --tag v1.2.145-beta.1 \
//     --out release-layers [--repo arul28/DAEX] [--require-signing] \
//     [--previous-from-github] [--previous-dir <dir>] [--prebuilt-manifest apps/prebuilt-js-manifest.json]
//
// Writes to --out:
//   layer-desktop-<id>.tar.zst   dist/main (not bootShim.cjs), dist/preload and the
//                                code of dist/renderer, plus layer.json + layer.json.sig.
//                                layer.json lists EVERY desktop file, the media too,
//                                so the code tar plus the media tar extracted into one
//                                directory pass verifyLayerDirectory with no undeclared file.
//   layer-media-<sha12>.tar.zst  dist/renderer media (images, video, models, fonts,
//                                scenes/), content-addressed; uploaded to every release.
//   layer-brain-<id>.tar.zst     the brain as Resources/ade-cli/ lays it out (bootstrap.cjs,
//                                adeRpcServer.cjs, the workers), the CLI as cli.cjs (the
//                                entry the permanent Brain stub runs; cli-impl.cjs when
//                                packaged), plus agent-skills/, ade-cli-help.txt and
//                                docs/triage/.
//   layer-<c>-<id>.patch-from-<baseId>.zst   zstd dictionary patches from the last
//                                three betas and the current stable, when their tars
//                                download (best effort).
//   layer-release.json (+ .sig)  the signed index of all of the above: the
//                                locked contract fields, plus appId, platform
//                                and `components` in the shape the shipped
//                                applier (layerApplier.ts parseLayerRelease) reads.
//
// A signed release reads every earlier signed layer release first (GitHub,
// or --previous-dir in tests) and stops if one does not verify or breaks the
// seq rule (assertSeqHistory).
//   shell-compat.json            also stamped into apps/desktop/dist/shell-compat.json.
//
// The key is DAEX_LAYER_SIGNING_PRIVATE_KEY_ACTIVE (PKCS8 PEM). Without it the
// layers are packed unsigned and nothing may publish them; --require-signing
// (every real release) makes a missing key an error.
import packagedResources from "../../../apps/desktop/scripts/packaged-ade-cli-resources.cjs";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { isDirectExecution } from "../../beta/beta-lib.mjs";
import {
  compressLayer,
  layerSeqForVersion,
  loadSigningKey,
  packTar,
  publicKeyForKeyId,
  readBakedSigningKeys,
  repoRoot,
  sha256Hex,
  signBytes,
  verifySignature,
  zstdApplyPatch,
  zstdArchive,
  zstdUnarchive,
} from "./layer-lib.mjs";
import { computeShellCompat, shellCompatMatches } from "./shell-compat.mjs";

export const DESKTOP_ENTRY = "dist/main/main.cjs";
/**
 * The brain layer's entry. The permanent Brain stub (brainStubEntry.ts) and
 * activeLayers.ts run `cli.cjs` from a layer, whatever layer.json names, so
 * the packaged `ade-cli/cli-impl.cjs` is stored under that name.
 */
export const BRAIN_ENTRY = "cli.cjs";
const BRAIN_PACKAGED_ENTRY = "ade-cli/cli-impl.cjs";
const DESKTOP_DIRS = ["dist/main", "dist/preload", "dist/renderer"];
/** Shell files under dist/ that a layer never replaces. */
const DESKTOP_SHELL_FILES = new Set(["dist/main/bootShim.cjs"]);
/** Packaged Resources/ade-cli files that are the permanent shell, never a layer. */
const BRAIN_SHELL_TARGETS = new Set(["ade-cli/cli.cjs", "ade-cli/layer-exec.cjs"]);
const MEDIA_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".bmp",
  ".mp4", ".webm", ".mov", ".m4v", ".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac",
  ".glb", ".gltf", ".usdz", ".hdr", ".ktx2",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
]);
const MEDIA_DIR_PREFIXES = [
  "dist/renderer/scenes/",
  "dist/renderer/announcements/pages/assets/",
  "dist/renderer/apple-device-models/",
  "dist/renderer/app-icons/",
];
const PATCH_BETA_BASES = 3;
// Each public release has two small files. Keep at most eight CDN requests
// in flight, even when checking two full pages of release history.
const HISTORY_BATCH_SIZE = 4;
const PREVIEW_TAG = /-beta\.0\.preview\.\d+$/;
/**
 * Kept as `"darwin"` so already-shipped Wave 3 macOS clients (which check
 * `platform === "darwin"`) keep accepting Wave 4+ layer indexes. Wave 4+
 * clients read `platforms` (falling back to `[platform]`).
 */
export const LAYER_PLATFORM = "darwin";
/** Platforms that can apply these OS-independent signed JS layers. */
export const LAYER_PLATFORMS = ["darwin", "win32"];
export const LAYER_RELEASE_FILE = "layer-release.json";
export const LAYER_RELEASE_SIGNATURE_FILE = "layer-release.json.sig";

export function isMediaPath(relPath) {
  if (!relPath.startsWith("dist/renderer/")) return false;
  if (MEDIA_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return true;
  return MEDIA_EXTENSIONS.has(path.posix.extname(relPath).toLowerCase());
}

function walk(absDir, relDir, out, accept) {
  if (!fs.existsSync(absDir)) return;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, entry.name);
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in layer input: ${rel}`);
    if (entry.isDirectory()) walk(abs, rel, out, accept);
    else if (entry.isFile() && accept(rel, entry.name)) out.push({ path: rel, abs });
  }
}

/** electron-builder's default filter drops dotfiles; agent-skills opts .claude-plugin back in. */
function visibleFile(rel, allowDotDirs = []) {
  return rel.split("/").every((part) => !part.startsWith(".") || allowDotDirs.includes(part));
}

/** Desktop layer files (`dist/...`) split into code and media, read from apps/desktop. */
export function collectDesktopFiles(root = repoRoot) {
  const desktopDir = path.join(root, "apps", "desktop");
  const files = [];
  for (const dir of DESKTOP_DIRS) {
    walk(path.join(desktopDir, dir), dir, files, (rel, name) =>
      !name.endsWith(".map") && name !== ".DS_Store" && !DESKTOP_SHELL_FILES.has(rel));
  }
  if (!files.some((file) => file.path === DESKTOP_ENTRY)) {
    throw new Error(`apps/desktop/${DESKTOP_ENTRY} is missing; build the desktop app first.`);
  }
  const withBytes = files.map((file) => ({ path: file.path, bytes: fs.readFileSync(file.abs) }));
  return {
    code: withBytes.filter((file) => !isMediaPath(file.path)),
    media: withBytes.filter((file) => isMediaPath(file.path)),
  };
}

/**
 * Brain layer files, laid out as packaged Resources/ lays them out: every
 * `../ade-cli/dist/*.cjs` extraResources entry except the permanent stubs (at
 * its packaged name without `ade-cli/`), `ade-cli-help.txt`, `agent-skills/`
 * and `docs/triage/`. `packaged` is the path under Resources/.
 */
export function collectBrainFiles(root = repoRoot) {
  const desktopDir = path.join(root, "apps", "desktop");
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8"));
  const files = [];
  const { packagedAdeCliBuildResources } = packagedResources;
  for (const entry of packagedAdeCliBuildResources({ desktopRoot: desktopDir, packageJson: pkg })) {
    if (BRAIN_SHELL_TARGETS.has(entry.to)) continue;
    if (!entry.to.startsWith("ade-cli/") || entry.to.split("/").length !== 2) {
      throw new Error(`Unexpected brain extraResources target ${entry.to}.`);
    }
    const abs = path.join(desktopDir, entry.from);
    if (!fs.existsSync(abs)) throw new Error(`${entry.from} is missing; build the CLI first.`);
    const layerPath = entry.to === BRAIN_PACKAGED_ENTRY ? BRAIN_ENTRY : entry.to.slice("ade-cli/".length);
    files.push({ path: layerPath, packaged: entry.to, bytes: fs.readFileSync(abs) });
  }
  if (!files.some((file) => file.packaged === BRAIN_PACKAGED_ENTRY)) throw new Error("No extraResources entry packages cli-impl.cjs.");
  const help = path.join(desktopDir, "resources", "ade-cli-help.txt");
  files.push({ path: "ade-cli-help.txt", packaged: "resources/ade-cli-help.txt", bytes: fs.readFileSync(help) });
  const trees = [
    { from: path.join(desktopDir, "resources", "agent-skills"), prefix: "agent-skills", allowDotDirs: [".claude-plugin"] },
    { from: path.join(root, "docs", "triage"), prefix: "docs/triage", allowDotDirs: [] },
  ];
  for (const tree of trees) {
    const found = [];
    walk(tree.from, "", found, (rel) => visibleFile(rel, tree.allowDotDirs));
    for (const file of found) {
      const rel = `${tree.prefix}/${file.path}`;
      files.push({ path: rel, packaged: rel, bytes: fs.readFileSync(file.abs) });
    }
  }
  return files;
}

/** Where a brain layer path lives under packaged Resources/. */
export function brainPackagedPath(relPath) {
  if (relPath === BRAIN_ENTRY) return BRAIN_PACKAGED_ENTRY;
  if (relPath === "ade-cli-help.txt") return "resources/ade-cli-help.txt";
  if (relPath.startsWith("agent-skills/") || relPath.startsWith("docs/triage/")) return relPath;
  return `ade-cli/${relPath}`;
}

function contentDigest(files) {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => `${file.path}\0${sha256Hex(file.bytes)}\n`);
  return sha256Hex(Buffer.from(lines.join("")));
}

function fileEntries(files) {
  return [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => ({ path: file.path, sha256: sha256Hex(file.bytes), size: file.bytes.length }));
}

function manifestBytes(manifest) {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function releaseAssetUrl(repo, tag, name) {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

/* ------------------------------ downloads ------------------------------ */

const DOWNLOAD_USER_AGENT = "daex-release-layers";
const RETRYABLE_HTTP_STATUS = (status) => status === 408 || status === 429 || status >= 500;

/** An error's message with its `cause` chain (undici's `fetch failed` keeps the socket error there). */
export function describeFetchError(error) {
  const parts = [];
  const seen = new Set();
  for (let current = error; current != null && !seen.has(current) && parts.length < 4; current = current.cause) {
    seen.add(current);
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    const code = typeof current.code === "string" ? current.code : null;
    parts.push(code && !current.message.includes(code) ? `${code}: ${current.message}` : current.message);
  }
  return parts.join(" <- ");
}

class DownloadHttpError extends Error {
  constructor(url, status) {
    super(`GET ${url} answered HTTP ${status}`);
    this.status = status;
  }
}

/**
 * GET `url` into a Buffer, with up to `attempts` tries: a network error, a
 * timeout, a body cut off mid-read, or HTTP 408/429/5xx retries after
 * `backoffMs(attempt)`; any other HTTP status fails at once. The last error
 * names every attempt and its `cause`, so a GitHub CDN blip shows as one and
 * never drops a patch base without saying why.
 */
export async function downloadWithRetry(url, {
  headers = {},
  timeoutMs = 180_000,
  attempts = 3,
  fetchImpl = fetch,
  backoffMs = (attempt) => 2_000 * attempt,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (line) => console.warn(line),
} = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        headers: { "user-agent": DOWNLOAD_USER_AGENT, ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        // Release the refused response's connection before the next try.
        await response.body?.cancel().catch(() => {});
        throw new DownloadHttpError(url, response.status);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (error instanceof DownloadHttpError && !RETRYABLE_HTTP_STATUS(error.status)) throw error;
      if (attempt < attempts) {
        log(`[layers] GET ${url} attempt ${attempt}/${attempts} failed (${describeFetchError(error)}); retrying.`);
        await sleep(backoffMs(attempt));
      }
    }
  }
  throw new Error(`GET ${url} failed after ${attempts} attempts: ${describeFetchError(lastError)}`, { cause: lastError });
}

/* ---------------------------- previous releases ---------------------------- */

/**
 * Earlier signed layer releases, newest seq first: `{ tag, prerelease, release,
 * readAsset(url) }`. Only releases whose layer-release.json signature checks
 * against a baked key count. Previews never count: they share a seq per
 * version, never reach a feed, and prune.mjs deletes them.
 */
async function loadPreviousReleases({ repo, fromGithub, dir, currentTag, keys }) {
  const candidates = [];
  if (dir) {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
      const releaseDir = path.join(dir, name);
      const file = path.join(releaseDir, LAYER_RELEASE_FILE);
      if (!fs.existsSync(file)) continue;
      candidates.push({
        label: name,
        bytes: fs.readFileSync(file),
        signature: fs.readFileSync(path.join(releaseDir, LAYER_RELEASE_SIGNATURE_FILE), "utf8"),
        prerelease: name.includes("-"),
        readAsset: async (url) => fs.readFileSync(path.join(releaseDir, decodeURIComponent(url.split("/").pop()))),
      });
    }
  }
  if (fromGithub) {
    const headers = { accept: "application/vnd.github+json" };
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (token) headers.authorization = `Bearer ${token}`;
    // Release assets are public: no token goes to the CDN they redirect to.
    const download = (url) => downloadWithRetry(url);
    for (let page = 1; page <= 2; page += 1) {
      const listUrl = `https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`;
      const releases = JSON.parse((await downloadWithRetry(listUrl, { headers, timeoutMs: 30_000 })).toString("utf8"));
      const pairs = [];
      for (const release of releases) {
        if (release.draft || release.tag_name === currentTag) continue;
        const asset = (name) => release.assets?.find((entry) => entry.name === name);
        const index = asset(LAYER_RELEASE_FILE);
        const signature = asset(LAYER_RELEASE_SIGNATURE_FILE);
        if (!index || !signature) continue;
        pairs.push({ release, index, signature });
      }
      for (let start = 0; start < pairs.length; start += HISTORY_BATCH_SIZE) {
        const batch = pairs.slice(start, start + HISTORY_BATCH_SIZE);
        // Keep each signature paired with its index and preserve listing
        // order regardless of download order. A failed GET fails history.
        candidates.push(...await Promise.all(batch.map(async ({ release, index, signature }) => {
          const [bytes, sig] = await Promise.all([
            download(index.browser_download_url),
            download(signature.browser_download_url),
          ]);
          return {
            label: release.tag_name,
            bytes,
            signature: sig.toString("utf8"),
            prerelease: Boolean(release.prerelease),
            readAsset: download,
          };
        })));
      }
      if (releases.length < 100) break;
    }
  }
  const verified = [];
  const unverifiable = [];
  for (const candidate of candidates) {
    let release = null;
    try {
      release = JSON.parse(candidate.bytes.toString("utf8"));
    } catch {
      release = null;
    }
    const publicKey = release ? publicKeyForKeyId(keys, release.keyId) : null;
    if (!release || !publicKey || !verifySignature(candidate.bytes, candidate.signature, publicKey)) {
      unverifiable.push(candidate.label);
      continue;
    }
    if (release.tag === currentTag || PREVIEW_TAG.test(String(release.tag))) continue;
    verified.push({ ...candidate, release });
  }
  return { previous: verified.sort((a, b) => b.release.seq - a.release.seq), unverifiable };
}

/**
 * The seq rule every published layer release must keep: its seq is the one
 * `layerSeqForVersion` gives its version, and no two releases share a seq.
 * seq therefore orders exactly like the versions, whichever is published
 * first (a stable can go public after a later beta), and a client's
 * anti-downgrade floor never accepts an older version after a newer one.
 */
export function assertSeqHistory(tag, seq, previous) {
  for (const entry of previous) {
    const expected = layerSeqForVersion(entry.release.version);
    if (entry.release.seq !== expected) {
      throw new Error(`Published layer release ${entry.release.tag} has seq ${entry.release.seq}, not ${expected} for its version.`);
    }
    if (entry.release.seq === seq) {
      throw new Error(`Layer seq ${seq} for ${tag} is already used by published ${entry.release.tag}.`);
    }
  }
}

/** The last three betas and the newest stable, newest first. */
export function patchBases(previous) {
  const betas = previous.filter((entry) => entry.prerelease).slice(0, PATCH_BETA_BASES);
  const stable = previous.find((entry) => !entry.prerelease);
  return [...betas, ...(stable ? [stable] : [])].sort((a, b) => b.release.seq - a.release.seq);
}

/** The oldest shell this layer runs on: walks back through same-track releases whose shell is identical. */
export function resolveMinShellVersion(version, shellCompat, previous) {
  const chain = compatibleChain(shellCompat, previous, version);
  const oldest = chain[chain.length - 1];
  return oldest ? (oldest.release.shellCompat?.minShellVersion ?? oldest.release.version) : version;
}

async function readBaseTar(entry, component) {
  const info = entry.release[component];
  if (!info?.archiveUrl || !info.tarSha256) return null;
  const archive = await entry.readAsset(info.archiveUrl);
  if (sha256Hex(archive) !== info.archiveSha256) throw new Error(`${info.archiveUrl} does not match its archiveSha256.`);
  const tar = zstdUnarchive(archive);
  if (sha256Hex(tar) !== info.tarSha256) throw new Error(`${info.archiveUrl} does not unpack to its tarSha256.`);
  return { id: info.id, tar };
}

/**
 * Digests of the code a kind decision compares: the desktop main and preload
 * code, the renderer, and the brain. Every layer-release.json carries them.
 */
export function codeDigests(desktopFiles, brainFiles) {
  const renderer = (file) => file.path.startsWith("dist/renderer/");
  return {
    mainSha256: contentDigest(desktopFiles.filter((file) => !renderer(file))),
    rendererSha256: contentDigest(desktopFiles.filter(renderer)),
    brainSha256: contentDigest(brainFiles),
  };
}

/**
 * `renderer_only` when no earlier release a client can run (every release in
 * the chain with this exact shell) differs in desktop main/preload or brain
 * code; else `desktop_and_brain`. A client may skip releases, so one
 * difference anywhere in the chain means the brain or main must ship too.
 * `brain_only` is never emitted: the shipped applier refuses a brain-only
 * release that carries the media record every release carries.
 */
export function classifyKind(digests, chain) {
  if (chain.length === 0) return "desktop_and_brain";
  const sameCode = chain.every((entry) =>
    entry.release.desktop?.mainSha256 === digests.mainSha256 && entry.release.brain?.brainSha256 === digests.brainSha256);
  return sameCode ? "renderer_only" : "desktop_and_brain";
}

function isSameReleaseTrack(version, entry) {
  if (!version) return true;
  const targetVersion = String(version);
  const entryVersion = String(entry?.release?.version ?? "");
  const targetPrerelease = targetVersion.includes("-");
  const entryPrerelease = typeof entry?.prerelease === "boolean"
    ? entry.prerelease
    : entryVersion.includes("-");
  if (targetPrerelease !== entryPrerelease) return false;
  if (!targetPrerelease) return true;
  const targetChannel = /-([a-z]+)/i.exec(targetVersion)?.[1]?.toLowerCase() ?? "";
  const entryChannel = /-([a-z]+)/i.exec(entryVersion)?.[1]?.toLowerCase() ?? "";
  return targetChannel === entryChannel;
}

/**
 * All earlier releases across every track that a client could legally run this
 * layer on: identical shell contract and version in `[minShellVersion, version)`.
 * Used by `classifyKind` so a cross-track switch (e.g. stable -> beta) never
 * receives a `renderer_only` layer on top of mismatched main/brain code.
 */
export function eligibleReleasesForKind(shellCompat, previous, minShellVersion, version) {
  const minSeq = layerSeqForVersion(minShellVersion);
  const currentSeq = layerSeqForVersion(version);
  return previous.filter((entry) =>
    shellCompatMatches(entry.release.shellCompat, shellCompat)
    && entry.release.seq >= minSeq
    && entry.release.seq < currentSeq);
}
/**
 * Earlier same-track releases whose shell is identical to this one, newest
 * first (what a client may run). Other-track releases (for example a stable
 * release published with a different shell between two betas) are skipped
 * rather than breaking the chain.
 */
export function compatibleChain(shellCompat, previous, version = shellCompat?.shellVersion ?? null) {
  const chain = [];
  for (const entry of previous) {
    if (!isSameReleaseTrack(version, entry)) continue;
    if (!shellCompatMatches(entry.release.shellCompat, shellCompat)) break;
    chain.push(entry);
  }
  return chain;
}

/* ---------------------------------- build ---------------------------------- */

// Async zstd streams change the frame bytes. Use the same synchronous codec
// in short-lived workers and wait for exit to free each dictionary before
// starting the next pair. Only tar bytes cross this boundary.
function compressInWorker(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./compress-layer-worker.mjs", import.meta.url), {
      workerData, env: {}, execArgv: [],
    });
    let result;
    worker.once("message", (value) => { result = value; });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0 || !result) return reject(new Error(`Layer compressor failed (exit code ${code}).`));
      resolve(result);
    });
  });
}

const MiB = 2 ** 20;
function canRunPair() {
  return availableParallelism() >= 2 && process.availableMemory() >= 8192 * MiB;
}

async function compressComponents(jobs) {
  // Keep large dictionaries (hash + chain tables grow with the window),
  // constrained machines and builds with only one base serial.
  if (jobs.length !== 2 || !canRunPair()
    || jobs.some(({ tar, base }) => tar.length + (base?.length ?? 0) > 256 * MiB)) {
    return jobs.map(compressLayer);
  }
  const results = await Promise.all(jobs.map(compressInWorker));
  // Structured cloning turns Buffer into Uint8Array.
  return results.map((result) => ({ ...result, bytes: Buffer.from(result.bytes) }));
}

function parseArgs(argv) {
  const options = { flags: new Set() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument ${arg}`);
    const name = arg.slice(2);
    if (["require-signing", "previous-from-github"].includes(name)) options.flags.add(name);
    else options[name] = argv[++index];
  }
  return options;
}

/**
 * Builds every layer asset. `signingKeyPem` null packs unsigned layers.
 * Returns `{ signed, release, outputs }`.
 */
export async function buildSignedLayers({
  root = repoRoot,
  tag,
  outDir,
  repo = "arul28/DAEX",
  signingKeyPem = null,
  requireSigning = false,
  previousFromGithub = false,
  previousDir = null,
  prebuiltManifest = null,
  shellCompat = null,
  createdAt = new Date().toISOString(),
}) {
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(root, "apps", "desktop", "package.json"), "utf8"));
  const version = desktopPkg.version;
  if (tag !== `v${version}`) throw new Error(`Tag ${tag} does not match the stamped desktop version ${version}.`);
  const keys = readBakedSigningKeys(root);
  if (requireSigning && !signingKeyPem) {
    throw new Error("DAEX_LAYER_SIGNING_PRIVATE_KEY_ACTIVE is required to sign the layers of a release.");
  }
  const privateKey = signingKeyPem ? loadSigningKey(signingKeyPem, keys.active) : null;
  const seq = layerSeqForVersion(version);

  const compat = shellCompat ?? await computeShellCompat(root);
  fs.writeFileSync(path.join(root, "apps", "desktop", "dist", "shell-compat.json"), `${JSON.stringify(compat, null, 2)}\n`);

  // A real release must check its seq against the whole published history;
  // without a readable history it stops instead of signing blind.
  const strictHistory = requireSigning && !PREVIEW_TAG.test(tag);
  if (strictHistory && !previousFromGithub && !previousDir) {
    throw new Error("A signed release needs its layer history: pass --previous-from-github (or --previous-dir).");
  }
  let previous = [];
  try {
    const history = await loadPreviousReleases({ repo, fromGithub: previousFromGithub, dir: previousDir, currentTag: tag, keys });
    if (history.unverifiable.length > 0) {
      throw new Error(`layer-release.json of ${history.unverifiable.join(", ")} does not verify against the baked keys`);
    }
    previous = history.previous;
    assertSeqHistory(tag, seq, previous);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (strictHistory) throw new Error(`Layer history check failed: ${reason}`);
    console.warn(`[layers] Layer history check failed (${reason}); a preview or unsigned build continues without it.`);
  }
  const minShellVersion = resolveMinShellVersion(version, compat, previous);

  const desktop = collectDesktopFiles(root);
  const brainFiles = collectBrainFiles(root);
  const allDesktop = [...desktop.code, ...desktop.media];
  const desktopId = `${seq}-${contentDigest(allDesktop).slice(0, 12)}`;
  const brainId = `${seq}-${contentDigest(brainFiles).slice(0, 12)}`;
  const mediaId = contentDigest(desktop.media).slice(0, 12);
  const layerShellCompat = { minShellVersion, shellNativeHash: compat.shellNativeHash, abiHash: compat.abiHash };

  // Field order is the LayerManifest order; the signature covers these exact bytes.
  const layerManifest = (component, id, entry, files) => ({
    schema: 1,
    component,
    id,
    version,
    seq,
    minSeq: 0,
    keyId: keys.activeKeyId,
    entry,
    createdAt,
    shellCompat: layerShellCompat,
    files: fileEntries(files),
  });

  fs.mkdirSync(outDir, { recursive: true });
  const outputs = [];
  const write = (name, bytes) => {
    fs.writeFileSync(path.join(outDir, name), bytes);
    outputs.push(name);
  };

  const components = {};
  for (const [component, manifest, files] of [
    ["desktop", layerManifest("desktop", desktopId, DESKTOP_ENTRY, allDesktop), desktop.code],
    ["brain", layerManifest("brain", brainId, BRAIN_ENTRY, brainFiles), brainFiles],
  ]) {
    const layerJson = manifestBytes(manifest);
    const entries = files.map((file) => ({ path: file.path, bytes: file.bytes }));
    entries.push({ path: "layer.json", bytes: layerJson });
    if (privateKey) entries.push({ path: "layer.json.sig", bytes: Buffer.from(signBytes(layerJson, privateKey)) });
    const tar = packTar(entries);
    components[component] = { manifest, layerJson, tar };
  }
  const componentNames = Object.keys(components);
  const archives = await compressComponents(componentNames.map((name) => ({ tar: components[name].tar })));
  for (const [index, component] of componentNames.entries()) {
    const { manifest } = components[component];
    const archive = archives[index].bytes;
    const archiveName = `layer-${component}-${manifest.id}.tar.zst`;
    write(archiveName, archive);
    Object.assign(components[component], { archive, archiveName });
  }
  const mediaTar = packTar(desktop.media.map((file) => ({ path: file.path, bytes: file.bytes })));
  const mediaArchive = zstdArchive(mediaTar);
  const mediaName = `layer-media-${mediaId}.tar.zst`;
  write(mediaName, mediaArchive);

  const patches = { desktop: [], brain: [] };
  async function buildPatches(entry, names) {
    const bases = await Promise.all(names.map(async (component) => {
      try {
        const base = await readBaseTar(entry, component);
        return base && { component, base };
      } catch (error) {
        console.warn(`[layers] No ${component} patch from ${entry.release.tag}: ${describeFetchError(error)}`);
        return null;
      }
    }));
    const available = bases.filter(Boolean);
    const compressed = await compressComponents(available.map(({ component, base }) => ({
      base: base.tar, tar: components[component].tar,
    })));
    for (const [index, { component, base }] of available.entries()) {
      const current = components[component];
      const patch = compressed[index];
      if (!zstdApplyPatch(base.tar, patch.bytes, patch.windowLog).equals(current.tar)) {
        throw new Error(`The ${component} patch from ${base.id} does not rebuild the new tar.`);
      }
      if (patch.bytes.length >= current.archive.length) continue;
      const name = `layer-${component}-${current.manifest.id}.patch-from-${base.id}.zst`;
      write(name, patch.bytes);
      patches[component].push({
        fromId: base.id,
        fromTarSha256: sha256Hex(base.tar),
        url: releaseAssetUrl(repo, tag, name),
        sha256: sha256Hex(patch.bytes),
        bytes: patch.bytes.length,
        windowLog: patch.windowLog,
      });
    }
  }

  for (const entry of patchBases(previous)) {
    // On constrained hosts, release one uncompressed base before reading the next.
    if (canRunPair()) await buildPatches(entry, componentNames);
    else for (const name of componentNames) await buildPatches(entry, [name]);
  }

  const digests = codeDigests(allDesktop, brainFiles);
  const kind = classifyKind(digests, eligibleReleasesForKind(compat, previous, minShellVersion, version));
  const componentInfo = (component) => {
    const current = components[component];
    return {
      id: current.manifest.id,
      archiveUrl: releaseAssetUrl(repo, tag, current.archiveName),
      archiveSha256: sha256Hex(current.archive),
      archiveBytes: current.archive.length,
      tarSha256: sha256Hex(current.tar),
      tarBytes: current.tar.length,
      manifestSha256: sha256Hex(current.layerJson),
      ...(component === "desktop"
        ? { mainSha256: digests.mainSha256, rendererSha256: digests.rendererSha256 }
        : { brainSha256: digests.brainSha256 }),
      patches: patches[component],
    };
  };
  // The applier's view of the same component (`components.*`): what a
  // `kind` carries, with `full` and `patches` as { url, sha256, size }.
  const appliedComponent = (info) => ({
    layerId: info.id,
    tarSha256: info.tarSha256,
    tarSize: info.tarBytes,
    full: { url: info.archiveUrl, sha256: info.archiveSha256, size: info.archiveBytes },
    patches: info.patches.map((patch) => ({ url: patch.url, sha256: patch.sha256, size: patch.bytes, fromTarSha256: patch.fromTarSha256 })),
  });
  const desktopInfo = componentInfo("desktop");
  const brainInfo = componentInfo("brain");
  const mediaInfo = {
    id: mediaId,
    archiveUrl: releaseAssetUrl(repo, tag, mediaName),
    archiveSha256: sha256Hex(mediaArchive),
    archiveBytes: mediaArchive.length,
    tarSha256: sha256Hex(mediaTar),
  };
  const release = {
    schema: 1,
    appId: "daex",
    platform: LAYER_PLATFORM,
    platforms: [...LAYER_PLATFORMS],
    version,
    tag,
    seq,
    minSeq: 0,
    keyId: keys.activeKeyId,
    createdAt,
    shellCompat: {
      minShellVersion,
      shellNativeHash: compat.shellNativeHash,
      abiHash: compat.abiHash,
      schemaFingerprint: compat.schemaFingerprint,
      dbCompat: compat.dbCompat,
      syncProtocol: compat.syncProtocol,
    },
    kind,
    desktop: desktopInfo,
    brain: brainInfo,
    media: {
      ...mediaInfo,
      url: mediaInfo.archiveUrl,
      sha256: mediaInfo.archiveSha256,
      size: mediaInfo.archiveBytes,
      tarSize: mediaTar.length,
    },
    components: {
      desktop: appliedComponent(desktopInfo),
      ...(kind === "renderer_only" ? {} : { brain: appliedComponent(brainInfo) }),
    },
  };
  const releaseBytes = manifestBytes(release);
  write(LAYER_RELEASE_FILE, releaseBytes);
  if (privateKey) write(LAYER_RELEASE_SIGNATURE_FILE, Buffer.from(signBytes(releaseBytes, privateKey)));
  write("shell-compat.json", Buffer.from(`${JSON.stringify(compat, null, 2)}\n`));

  if (prebuiltManifest) {
    fs.writeFileSync(prebuiltManifest, `${JSON.stringify(prebuiltJsManifest(root, version), null, 2)}\n`);
  }
  return { signed: Boolean(privateKey), release, outputs };
}

/**
 * The text resources the brain layer carries, as repo paths. The packaging
 * jobs take these from the one build too: a Windows checkout turns them into
 * CRLF, and the packaged bytes must be the layer's.
 */
export const BRAIN_RESOURCE_TREES = [
  { repoPath: "apps/desktop/resources/agent-skills", allowDotDirs: [".claude-plugin"] },
  { repoPath: "docs/triage", allowDotDirs: [] },
];
export const BRAIN_RESOURCE_FILES = ["apps/desktop/resources/ade-cli-help.txt"];

/**
 * Every file the packaging jobs take from the one JS build, with its SHA-256,
 * by repo path: apps/desktop/dist (no source maps), the built CLI bundles and
 * the brain's text resources. The packaging jobs check their download against
 * it before electron-builder runs (apps/desktop/scripts/prebuilt-js.mjs).
 */
export function prebuiltJsManifest(root, version) {
  const files = {};
  const add = (absDir, relPrefix, accept) => {
    const found = [];
    walk(absDir, "", found, accept);
    for (const file of found) files[`${relPrefix}/${file.path}`] = sha256Hex(fs.readFileSync(file.abs));
  };
  add(path.join(root, "apps", "desktop", "dist"), "apps/desktop/dist", (rel, name) => !name.endsWith(".map") && name !== ".DS_Store");
  add(path.join(root, "apps", "ade-cli", "dist"), "apps/ade-cli/dist", (rel, name) => name.endsWith(".cjs") && !rel.includes("/"));
  for (const tree of BRAIN_RESOURCE_TREES) {
    add(path.join(root, ...tree.repoPath.split("/")), tree.repoPath, (rel) => visibleFile(rel, tree.allowDotDirs));
  }
  for (const file of BRAIN_RESOURCE_FILES) files[file] = sha256Hex(fs.readFileSync(path.join(root, ...file.split("/"))));
  return { schema: 1, version, files: Object.fromEntries(Object.entries(files).sort()) };
}

if (isDirectExecution(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (!options.tag || !options.out) throw new Error("--tag and --out are required.");
  const pem = process.env.DAEX_LAYER_SIGNING_PRIVATE_KEY_ACTIVE?.trim() || null;
  const result = await buildSignedLayers({
    tag: options.tag,
    outDir: path.resolve(options.out),
    repo: options.repo ?? process.env.GITHUB_REPOSITORY ?? "arul28/DAEX",
    signingKeyPem: pem,
    requireSigning: options.flags.has("require-signing"),
    previousFromGithub: options.flags.has("previous-from-github"),
    previousDir: options["previous-dir"] ? path.resolve(options["previous-dir"]) : null,
    prebuiltManifest: options["prebuilt-manifest"] ? path.resolve(options["prebuilt-manifest"]) : null,
    createdAt: options["created-at"] || undefined,
  });
  const { release } = result;
  console.log(`[layers] ${release.tag} seq=${release.seq} kind=${release.kind} signed=${result.signed}`);
  console.log(`[layers] desktop ${release.desktop.id}: ${release.desktop.archiveBytes} bytes (tar ${release.desktop.tarBytes}), ${release.desktop.patches.length} patch(es)`);
  console.log(`[layers] brain ${release.brain.id}: ${release.brain.archiveBytes} bytes (tar ${release.brain.tarBytes}), ${release.brain.patches.length} patch(es)`);
  console.log(`[layers] media ${release.media.id}: ${release.media.archiveBytes} bytes`);
  if (!result.signed) console.log("::warning::The JS layers are unsigned (no DAEX_LAYER_SIGNING_PRIVATE_KEY_ACTIVE); this run publishes no layer assets.");
}
