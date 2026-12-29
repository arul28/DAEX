#!/usr/bin/env node
/**
 * Publishes Expo's official Expo Go (the iOS Simulator app of one SDK) to
 * DAEX's own R2 bucket, for cloud iPhones (`src/cloud/phoneExpoGo.ts`).
 *
 *   node scripts/publish-expo-go.mjs --sdk 58 --bucket ade-expo-go-production
 *   node scripts/publish-expo-go.mjs --sync-latest 5 --bucket ade-expo-go-production --if-missing
 *   node scripts/publish-expo-go.mjs --sdk 58 --dry-run
 *
 * Expo's archive is a `.tar.gz` with the app's files at its top. A phone takes
 * a `.zip` with one `<Name>.app` folder, so the archive is packed again: the
 * executable bits and the links inside the app stay, and anything that points
 * outside it is refused. The same app always makes the same `.zip`.
 *
 * An object is never overwritten: its name holds the SHA-256 of its content.
 * The manifest is written last, after the object is read back and compared, so
 * the server never offers a file that isn't there. Run one publish of an SDK at
 * a time: R2's command line can't refuse a manifest that changed meanwhile.
 * Needs a Mac or Linux (Windows keeps no executable bits), `tar`, `zip` and a
 * signed-in wrangler (or `CLOUDFLARE_API_TOKEN`).
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const VERSIONS_URL = "https://api.expo.dev/v2/versions/latest";
const BUNDLE_ID = "host.exp.Exponent";
const VERSION = /^\d{1,4}(?:\.\d{1,6}){1,3}$/;
/** Past this an archive is not Expo Go. */
const MAX_BYTES = 1024 ** 3;
/** Files macOS adds to an archive, never part of an app. */
const JUNK = (name) => name.startsWith("._") || name === ".DS_Store" || name === "__MACOSX";
/** Zip keeps a time per file. One fixed time keeps the file's SHA-256 the same for the same app. */
const FIXED_TIME = new Date("2020-01-01T00:00:00Z");

function run(command, args, { cwd, input, capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, COPYFILE_DISABLE: "1", TZ: "UTC" },
      stdio: [input === undefined ? "ignore" : "pipe", capture ? "pipe" : "ignore", "pipe"],
    });
    const out = [];
    let error = "";
    child.stdout?.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => { error = `${error}${chunk}`.slice(-2000); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${command} failed (${code}): ${error.trim()}`))));
    if (input !== undefined) child.stdin.end(input);
  });
}

async function sha256Of(file) {
  const hash = createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

export const objectKey = (sdkMajor, clientVersion, sha256) => `expo-go/ios/${sdkMajor}/${clientVersion}/${sha256}.app.zip`;
const manifestKey = (sdkMajor) => `expo-go/ios/${sdkMajor}/manifest.json`;

/** The official release of one SDK, from Expo's versions answer. */
export function releaseOf(body, sdkMajor) {
  const release = body?.data?.sdkVersions?.[`${sdkMajor}.0.0`];
  const url = typeof release?.iosClientUrl === "string" ? release.iosClientUrl : "";
  const version = typeof release?.iosClientVersion === "string" ? release.iosClientVersion : "";
  if (!url.startsWith("https://") || !VERSION.test(version)) throw new Error(`Expo names no iOS Simulator client for SDK ${sdkMajor}.`);
  return { sdkMajor, clientVersion: version, url };
}

/** The newest `count` Expo SDK major versions that publish an iOS Simulator client, newest first. */
export function latestSdkMajors(body, count = 5) {
  const versions = body?.data?.sdkVersions;
  if (!versions || typeof versions !== "object") return [];
  const majors = [];
  for (const [key, release] of Object.entries(versions)) {
    const match = /^(\d+)\.0\.0$/.exec(key);
    if (!match) continue;
    const sdkMajor = Number(match[1]);
    if (!Number.isInteger(sdkMajor) || sdkMajor < 40) continue;
    const url = typeof release?.iosClientUrl === "string" ? release.iosClientUrl : "";
    const version = typeof release?.iosClientVersion === "string" ? release.iosClientVersion : "";
    if (!url.startsWith("https://") || !VERSION.test(version)) continue;
    majors.push(sdkMajor);
  }
  return majors.sort((a, b) => b - a).slice(0, Math.max(0, count));
}

/** True when the manifest already serves `release.clientVersion` as its latest published build with valid hex SHA-256 and positive size. */
export function isAlreadyPublished(manifest, release) {
  const entry = manifest?.versions?.[release.clientVersion];
  return Boolean(
    manifest
    && manifest.latest === release.clientVersion
    && typeof entry?.sha256 === "string"
    && /^[0-9a-f]{64}$/i.test(entry.sha256)
    && typeof entry?.size === "number"
    && Number.isInteger(entry.size)
    && entry.size > 0,
  );
}

/** Every file, folder and link under `root`, sorted, as paths from it. Refuses what an app never has. */
function appEntries(root) {
  const entries = [];
  const real = fs.realpathSync(root);
  const walk = (folder) => {
    for (const name of fs.readdirSync(path.join(root, folder)).sort()) {
      const relative = folder ? `${folder}/${name}` : name;
      const full = path.join(root, relative);
      const stat = fs.lstatSync(full);
      if (JUNK(name)) {
        fs.rmSync(full, { recursive: true, force: true });
        continue;
      }
      if (/[\u0000-\u001f\\]/.test(name)) throw new Error("The archive has a file name no app has.");
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        const lands = path.resolve(path.dirname(full), target);
        if (path.isAbsolute(target) || !`${lands}${path.sep}`.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error(`${relative} links outside the app.`);
        // Through other links too: where it really ends must be inside.
        if (!fs.existsSync(full) || !`${fs.realpathSync(full)}${path.sep}`.startsWith(`${real}${path.sep}`)) throw new Error(`${relative} links outside the app.`);
        entries.push(relative);
      } else if (stat.isDirectory()) {
        entries.push(`${relative}/`);
        walk(relative);
      } else if (stat.isFile() && stat.nlink === 1) {
        entries.push(relative);
      } else {
        throw new Error(`${relative} is not a plain file, folder or link.`);
      }
    }
  };
  walk("");
  return entries;
}

/** Mach-O, thin or fat, either byte order. */
const isMachO = (file) => {
  const head = Buffer.alloc(4);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, head, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  return ["cffaedfe", "cefaedfe", "cafebabe", "bebafeca", "feedfacf", "feedface"].includes(head.toString("hex"));
};

/**
 * Expo's `.tar.gz` as a `.zip` with one `<Name>.app` at its top, in `workDir`
 * (a folder of the caller's own, empty). An archive that already has its one
 * `.app` folder keeps its name.
 */
export async function normalizeExpoGoArchive({ archive, workDir }) {
  const unpacked = path.join(workDir, "unpacked");
  const stage = path.join(workDir, "stage");
  fs.mkdirSync(unpacked, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });
  // `tar` refuses a path that climbs out or is absolute; what it wrote is checked again below.
  await run("tar", ["-xzf", path.resolve(archive), "-C", unpacked]);
  const top = fs.readdirSync(unpacked).filter((name) => !JUNK(name));
  const wrapped = top.length === 1 && top[0].endsWith(".app") && fs.lstatSync(path.join(unpacked, top[0])).isDirectory() ? top[0] : null;
  const app = wrapped ?? "Expo Go.app";
  fs.renameSync(wrapped ? path.join(unpacked, wrapped) : unpacked, path.join(stage, app));
  const root = path.join(stage, app);
  const entries = appEntries(root);
  const info = path.join(root, "Info.plist");
  // The bundle id is plain text in both kinds of plist.
  if (!entries.includes("Info.plist") || !fs.readFileSync(info).includes(BUNDLE_ID)) throw new Error("The archive is not Expo Go.");
  const runs = entries.some((entry) => !entry.includes("/") && fs.lstatSync(path.join(root, entry)).isFile() && (fs.statSync(path.join(root, entry)).mode & 0o111) !== 0 && isMachO(path.join(root, entry)));
  if (!runs) throw new Error("The app has no executable.");
  for (const entry of entries) {
    const full = path.join(root, entry);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      fs.lutimesSync(full, FIXED_TIME, FIXED_TIME);
      continue;
    }
    fs.chmodSync(full, stat.isDirectory() || (stat.mode & 0o111) !== 0 ? 0o755 : 0o644);
    fs.utimesSync(full, FIXED_TIME, FIXED_TIME);
  }
  fs.chmodSync(root, 0o755);
  fs.utimesSync(root, FIXED_TIME, FIXED_TIME);
  const file = path.join(workDir, "expo-go.app.zip");
  // `-y` keeps links as links, `-X` leaves out owners and extra times, `-@` takes the sorted list.
  await run("zip", ["-q", "-X", "-y", file, "-@"], { cwd: stage, input: `${[`${app}/`, ...entries.map((entry) => `${app}/${entry}`)].join("\n")}\n` });
  return { file, sha256: await sha256Of(file), size: fs.statSync(file).size, app };
}

/** The manifest with one version added, as its newest. A version on record with another content is refused: an object never changes. */
export function withVersion(manifest, release, file, publishedAt) {
  const versions = { ...(manifest?.versions ?? {}) };
  const known = versions[release.clientVersion];
  if (known && known.sha256 !== file.sha256) throw new Error(`Expo Go ${release.clientVersion} is published with other content already.`);
  versions[release.clientVersion] = known ?? { sha256: file.sha256, size: file.size, publishedAt };
  return { sdkMajor: release.sdkMajor, latest: release.clientVersion, versions };
}

async function download(url, file) {
  const answer = await fetch(url, { signal: AbortSignal.timeout(20 * 60_000) });
  if (!answer.ok || !answer.body || !answer.url.startsWith("https://")) throw new Error(`The download answered ${answer.status}.`);
  if (Number(answer.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error("The archive is too large for Expo Go.");
  await pipeline(Readable.fromWeb(answer.body), fs.createWriteStream(file, { flags: "wx" }));
  if (fs.statSync(file).size > MAX_BYTES) throw new Error("The archive is too large for Expo Go.");
}

const workerDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const r2 = (args, options) => run("npx", ["wrangler", "r2", "object", ...args, "--remote"], { cwd: workerDir, ...options });

async function readManifest(bucket, sdkMajor) {
  try {
    return JSON.parse((await r2(["get", `${bucket}/${manifestKey(sdkMajor)}`, "--pipe"], { capture: true })).toString("utf8"));
  } catch (error) {
    // Only "no such object" means a first publish. Anything else would drop the versions on record.
    if (/does not exist|not found|NoSuchKey/i.test(String(error))) return null;
    throw error;
  }
}

/**
 * Checks whether `key` exists in R2 with `expectedSize` without downloading it,
 * via Cloudflare's R2 objects list API (`GET /objects?prefix=...`).
 * Throws on missing credentials, non-200 responses, or network failures so
 * `--if-missing` neither skips a broken manifest nor republishes on transient errors.
 */
async function r2ObjectExists(bucket, key, expectedSize) {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!token || !accountId) {
    throw new Error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required for --if-missing object verification (omit --if-missing to force publish with a signed-in wrangler session).");
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects?prefix=${encodeURIComponent(key)}&per_page=10`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`R2 object existence check failed (${res.status}).`);
  const body = await res.json();
  if (!body || body.success !== true || !Array.isArray(body.result)) {
    throw new Error("R2 object existence check returned an unexpected response.");
  }
  return body.result.some((entry) => entry && entry.key === key && Number(entry.size) === expectedSize);
}

async function publishOne({ versionsBody, sdkMajor, bucket, dryRun, ifMissing }) {
  const release = releaseOf(versionsBody, sdkMajor);
  if (!dryRun && ifMissing) {
    const current = await readManifest(bucket, sdkMajor);
    if (isAlreadyPublished(current, release)) {
      const entry = current.versions[release.clientVersion];
      const key = objectKey(sdkMajor, release.clientVersion, entry.sha256);
      if (await r2ObjectExists(bucket, key, entry.size)) {
        console.log(`Expo Go ${release.clientVersion} for SDK ${sdkMajor} is already published in ${bucket}; skipping.`);
        return;
      }
      console.log(`Manifest for SDK ${sdkMajor} (${release.clientVersion}) points to a missing R2 object; re-publishing.`);
    }
  }
  const workDir = fs.mkdtempSync(path.join(process.env.EXPO_GO_WORK_DIR ?? os.tmpdir(), "ade-expo-go-"));
  try {
    const archive = path.join(workDir, "expo-go.tar.gz");
    console.log(`Downloading Expo Go ${release.clientVersion} for SDK ${sdkMajor}.`);
    await download(release.url, archive);
    const file = await normalizeExpoGoArchive({ archive, workDir });
    console.log(`Packed ${file.app}: ${file.size} bytes, sha256 ${file.sha256}.`);
    if (dryRun) return;
    const target = `${bucket}/${objectKey(sdkMajor, release.clientVersion, file.sha256)}`;
    await r2(["put", target, "--file", file.file, "--content-type", "application/zip"]);
    const back = path.join(workDir, "read-back.zip");
    await r2(["get", target, "--file", back]);
    if (await sha256Of(back) !== file.sha256) throw new Error("The stored file is not the one that was sent. The manifest was not changed.");
    // Read last, so that a version published during the upload stays.
    const manifest = withVersion(await readManifest(bucket, sdkMajor), release, file, new Date().toISOString());
    const manifestFile = path.join(workDir, "manifest.json");
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    await r2(["put", `${bucket}/${manifestKey(sdkMajor)}`, "--file", manifestFile, "--content-type", "application/json"]);
    console.log(`Published ${target}.`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main(argv) {
  if (process.platform === "win32") throw new Error("Run this on a Mac or Linux: Windows does not keep the app's executable bits.");
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const rawSdk = value("--sdk");
  const rawSyncLatest = value("--sync-latest");
  const sdkMajor = rawSdk !== undefined ? Number(rawSdk) : NaN;
  const syncLatest = rawSyncLatest !== undefined ? Number(rawSyncLatest) : NaN;
  const bucket = value("--bucket");
  const dryRun = argv.includes("--dry-run");
  const ifMissing = argv.includes("--if-missing");
  const hasSdk = Number.isInteger(sdkMajor) && sdkMajor >= 40;
  const hasSync = Number.isInteger(syncLatest) && syncLatest >= 1 && syncLatest <= 20;
  if (hasSdk === hasSync || (!dryRun && !/^[a-z0-9-]{3,63}$/.test(bucket ?? ""))) {
    throw new Error("Usage: node scripts/publish-expo-go.mjs (--sdk <major> | --sync-latest <count>) (--bucket <name> | --dry-run) [--if-missing]");
  }
  const versions = await fetch(VERSIONS_URL, { signal: AbortSignal.timeout(30_000) });
  if (!versions.ok) throw new Error(`Expo's versions answered ${versions.status}.`);
  const versionsBody = await versions.json();
  const sdks = hasSdk ? [sdkMajor] : latestSdkMajors(versionsBody, syncLatest);
  if (sdks.length === 0) throw new Error("Expo's versions response listed no iOS Simulator clients.");
  const failures = [];
  for (const sdk of sdks) {
    try {
      await publishOne({ versionsBody, sdkMajor: sdk, bucket, dryRun, ifMissing });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to publish Expo Go for SDK ${sdk}: ${message}`);
      failures.push({ sdk, message });
    }
  }
  if (failures.length > 0) {
    throw new Error(`Failed to publish ${failures.length} of ${sdks.length} Expo Go SDK(s): ${failures.map((f) => `SDK ${f.sdk}`).join(", ")}.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
