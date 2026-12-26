import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { backgroundPath, dmgDSStore, verifyDmgDSStore, volumeName } from "./dmg-ds-store.mjs";
import { retryTransient } from "./release-retry.mjs";

const execFileAsync = promisify(execFile);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(scriptDir, "..");
const releaseDir = path.join(appDir, "release");
const defaultAppPath = path.join(releaseDir, "mac-universal", "ADE.app");

function readFlag(name) {
  const prefix = `${name}=`;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length).trim();
    }
  }
  return null;
}

function resolveAbsolute(input) {
  if (!input) return null;
  return path.isAbsolute(input) ? input : path.resolve(appDir, input);
}

async function assertPathExists(targetPath, description) {
  try {
    await fs.access(targetPath);
  } catch {
    throw new Error(`[release:mac] Missing ${description}: ${targetPath}`);
  }
}

async function run(command, args) {
  await execFileAsync(command, args, { maxBuffer: 1024 * 1024 * 20 });
}

async function readPackageVersion() {
  const packageJson = JSON.parse(await fs.readFile(path.join(appDir, "package.json"), "utf8"));
  if (!packageJson.version) {
    throw new Error("[release:mac] package.json is missing version");
  }
  return packageJson.version;
}

async function verifyAppSignature(appPath, description) {
  console.log(`[release:mac] Verifying ${description}: ${appPath}`);
  await run("codesign", ["--verify", "--deep", "--strict", "--verbose=4", appPath]);
  await run("codesign", [
    "--verify",
    "--strict",
    "--verbose=4",
    path.join(appPath, "Contents", "MacOS", "ADE"),
  ]);
}

const version = readFlag("--version") ?? (await readPackageVersion());
const appPath = resolveAbsolute(readFlag("--app")) ?? defaultAppPath;
// --arch names the dmg per-architecture (DAEX-<version>-<arch>.dmg). Falls back to
// the universal name for the legacy universal flow.
const arch = readFlag("--arch");
const dmgPath =
  resolveAbsolute(readFlag("--dmg")) ??
  path.join(releaseDir, `DAEX-${version}-${arch || "universal"}.dmg`);

const busyRetry = { attempts: 5, delayMs: 10_000, isTransient: /Resource busy/i };

async function addFinderLayout(stagingDir) {
  const build = path.join(appDir, "build");
  const background = path.join(stagingDir, backgroundPath);
  await fs.mkdir(path.dirname(background));
  await run("tiffutil", [
    "-cathidpicheck",
    path.join(build, "dmg-background.png"),
    path.join(build, "dmg-background@2x.png"),
    "-out", background,
  ]);
  await fs.copyFile(path.join(build, "icon.icns"), path.join(stagingDir, ".VolumeIcon.icns"));
  await fs.writeFile(path.join(stagingDir, ".DS_Store"), finderStore);
}

// The one Finder layout every DMG gets, checked once the way Finder reads it.
const finderStore = dmgDSStore();
verifyDmgDSStore(finderStore);

/**
 * The volume's `.DS_Store` must still be the one written above after the
 * writable mount: nothing but Finder writes one, and -nobrowse keeps Finder
 * away, but a changed store is exactly the blank DMG window, so it is put
 * back (and checked again) instead of trusted.
 */
async function keepFinderStore(mount) {
  const storePath = path.join(mount, ".DS_Store");
  const onVolume = await fs.readFile(storePath).catch(() => null);
  if (onVolume?.equals(finderStore)) return;
  console.warn("[release:mac] The volume's .DS_Store changed while mounted; writing it again");
  await fs.writeFile(storePath, finderStore);
  verifyDmgDSStore(await fs.readFile(storePath));
}

async function isMounted(mount) {
  const [root, parent] = await Promise.all([
    fs.stat(mount).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    }),
    fs.stat(path.dirname(mount)),
  ]);
  return root !== null && root.dev !== parent.dev;
}

/**
 * An eject that answers "Resource busy" can still finish a moment later. The
 * next try then fails with "No such file or directory", so a failed eject
 * counts only while the volume is still there.
 */
async function detach(mount, ...flags) {
  try {
    await run("hdiutil", ["detach", ...flags, mount]);
  } catch (error) {
    if (await isMounted(mount)) throw error;
  }
}

async function markVolumeIcon(image) {
  // -srcfolder drops the staging directory's custom-icon bit. Set it on the
  // actual volume without showing it to Finder. Never recursively remove a
  // mount point, even when attach/detach fails.
  const mount = await fs.mkdtemp(path.join(os.tmpdir(), "ade-dmg-mount-"));
  try {
    await run("hdiutil", ["attach", image, "-noautoopen", "-nobrowse", "-mountpoint", mount]);
    try {
      await run("SetFile", ["-a", "C", mount]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      console.warn("[release:mac] SetFile unavailable, using the default volume icon");
    }
    await keepFinderStore(mount);
  } finally {
    // An attach can fail after mounting. Only eject our own private path.
    if (await isMounted(mount)) {
      await retryTransient("detach DMG", () => detach(mount), {
        attempts: 4, delayMs: 1_000, isTransient: /busy|in use|couldn't be unmounted/i,
      }).catch(() => detach(mount, "-force"));
    }
    await fs.rmdir(mount).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

await assertPathExists(appPath, "ADE.app bundle");
await fs.mkdir(path.dirname(dmgPath), { recursive: true });
const work = await fs.mkdtemp(path.join(os.tmpdir(), "ade-dmg-stage-"));
const stagingDir = path.join(work, "contents");
const writable = path.join(work, "writable.dmg");

try {
  await fs.mkdir(stagingDir);
  await fs.rm(`${dmgPath}.blockmap`, { force: true });
  const stagedAppPath = path.join(stagingDir, "ADE.app");
  console.log(`[release:mac] Staging DMG app with ditto: ${appPath}`);
  await run("ditto", ["--rsrc", "--extattr", "--acl", appPath, stagedAppPath]);
  await fs.symlink("/Applications", path.join(stagingDir, "Applications"));
  await verifyAppSignature(stagedAppPath, "staged DMG app signature");

  await addFinderLayout(stagingDir);

  console.log(`[release:mac] Creating ${arch || "universal"} DMG with hdiutil: ${dmgPath}`);
  // "Resource busy" can occur just after either a large copy or an eject.
  await retryTransient("hdiutil create", async () => {
    await fs.rm(writable, { force: true });
    await run("hdiutil", [
      "create", "-volname", volumeName, "-fs", "HFS+", "-srcfolder", stagingDir,
      "-ov", "-format", "UDRW", writable,
    ]);
  }, busyRetry);
  await markVolumeIcon(writable);
  await retryTransient("hdiutil convert", async () => {
    await fs.rm(dmgPath, { force: true });
    await run("hdiutil", ["convert", writable, "-format", "UDZO", "-o", dmgPath]);
  }, busyRetry);
  // The staged app (signed via ditto --extattr, verified above) is what hdiutil
  // packs, so the dmg's app signature is intact. We deliberately do NOT re-verify
  // by mounting the dmg: codesign --verify on an app inside a read-only mounted
  // dmg returns a false "not signed at all" for the Electron Framework.
  console.log(`[release:mac] ${arch || "universal"} DMG created with intact signature: ${dmgPath}`);
} finally {
  await fs.rm(work, { recursive: true, force: true });
}
