import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  isPackageNoticeFile,
  RUNTIME_FETCHED_TOOL_PACKAGES,
  RUNTIME_INLINED_PACKAGES,
  RUNTIME_INLINED_PACKAGE_NOTICE_PATHS,
  shouldCopyPackageEntry,
} from "./native-deps-entry-filter.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeModulesRoot = path.join(packageRoot, "node_modules");
const defaultOutDir = path.join(packageRoot, "dist-static");

function parseArgs(argv) {
  const args = { target: null, outDir: defaultOutDir };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--target") {
      args.target = argv[++i] ?? null;
    } else if (token === "--out-dir") {
      args.outDir = path.resolve(argv[++i] ?? "");
    } else if (token === "--help" || token === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  args.target ??= currentTarget();
  validateTarget(args.target);
  return args;
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/package-native-deps.mjs [--target <target>] [--out-dir dist-static]\n`);
}

function currentTarget() {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : process.platform;
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;
  return `${platform}-${arch}`;
}

// Every published runtime target is a sync peer: install.sh + `ade connect`
// must ship cr-sqlite so desktop, web, and iOS can replicate against it.
const CRSQLITE_REQUIRED_TARGETS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
]);

function validateTarget(target) {
  if (!CRSQLITE_REQUIRED_TARGETS.has(target)) {
    throw new Error(
      `Unsupported runtime target '${target}'. Expected ${[...CRSQLITE_REQUIRED_TARGETS].join(", ")}.`,
    );
  }
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function packagePath(packageName) {
  return path.join(nodeModulesRoot, ...packageName.split("/"));
}

/**
 * The lockfile key of the copy of `packageName` that the package at `issuerKey`
 * ("" for the app itself) loads: the nearest `node_modules` going up, as Node
 * looks. npm nests a package when another version holds the top-level place
 * (`raw-body/node_modules/iconv-lite`), so the lockfile, not the disk, says
 * which copy is right: with the nested one gone, Node would load the other
 * version. Null when the lockfile has none.
 */
function resolveLockKey(packageName, issuerKey, lock) {
  for (let holder = issuerKey; ; holder = holder.slice(0, Math.max(holder.lastIndexOf("/node_modules/"), 0))) {
    const key = `${holder ? `${holder}/` : ""}node_modules/${packageName}`;
    if (lock.packages?.[key]) return key;
    if (!holder) return null;
  }
}

/** npm's `os`/`cpu`/`libc` rule: a list of allowed values, or of `!refused` ones. */
function npmFieldExcludes(list, value) {
  if (!Array.isArray(list) || list.length === 0) return false;
  if (list.includes(`!${value}`)) return true;
  const allowed = list.filter((item) => !item.startsWith("!"));
  return allowed.length > 0 && !allowed.includes(value);
}

/**
 * Optional speed-ups that npm drops when it cannot compile them, on any
 * platform. `ssh2` (desktop only) runs without `cpu-features`.
 */
const OPTIONAL_ACCELERATORS = new Set(["cpu-features"]);

/**
 * The only packages a build may go without:
 * - an agent CLI in `RUNTIME_FETCHED_TOOL_PACKAGES`, which no build carries;
 * - an optional package in `OPTIONAL_ACCELERATORS`;
 * - an optional package that the lockfile limits to another os, cpu or libc
 *   than the target's (the published Linux builds are glibc).
 * Any other package that is not installed would be missing on the machine that
 * runs the build, so it fails.
 */
function mayBeMissing(packageName, lockEntry, target) {
  if (RUNTIME_FETCHED_TOOL_PACKAGES.has(packageName)) return true;
  // npm writes `devOptional` for a package that only dev and optional ones need.
  if (!lockEntry?.optional && !lockEntry?.devOptional) return false;
  if (OPTIONAL_ACCELERATORS.has(packageName)) return true;
  const { platform, arch } = targetParts(target);
  return npmFieldExcludes(lockEntry.os, platform)
    || npmFieldExcludes(lockEntry.cpu, arch)
    || (platform === "linux" && npmFieldExcludes(lockEntry.libc, "glibc"));
}

function isOpenCodePlatformPackage(packageName) {
  return /^@opencode\/cli-(?:darwin|linux|windows)-/.test(packageName);
}

function targetParts(target) {
  const [platform, arch] = target.split("-");
  return { platform, arch };
}

function platformPackageTarget(packageName) {
  const patterns = [
    /^@openai\/codex-(darwin|linux|win32)-(arm64|x64)$/,
    /^@cursor\/sdk-(darwin|linux|win32)-(arm64|x64)$/,
    /^@anthropic-ai\/claude-agent-sdk-(darwin|linux|win32)-(arm64|x64)(?:-musl)?$/,
    /^@opencode\/cli-(darwin|linux|windows)-(arm64|x64)$/,
    /^@esbuild\/(darwin|linux|win32)-(arm64|x64)$/,
    // koffi's native builds, under the Copilot SDK. npm installs the build
    // host's even for another target, so a darwin build leaked into linux.
    /^@koromix\/koffi-(darwin|linux|win32)-(arm64|x64)$/,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(packageName);
    if (match) return { platform: match[1], arch: match[2] };
  }
  return null;
}

function isPackageForOtherTarget(packageName, target) {
  const packageTarget = platformPackageTarget(packageName);
  if (!packageTarget) return false;
  const targetPlatform = packageTarget.platform === "win32" || packageTarget.platform === "windows"
    ? "windows"
    : packageTarget.platform;
  const { platform, arch } = targetParts(target);
  const normalizedTargetPlatform = platform === "win32" ? "windows" : platform;
  return targetPlatform !== normalizedTargetPlatform || packageTarget.arch !== arch;
}

/**
 * A cross-target build (darwin-x64 on an Apple Silicon runner) runs where
 * `npm ci` installed only the host's optional platform packages, so the
 * target's own (`@cursor/sdk-darwin-x64`) is missing. This puts it in
 * node_modules from the exact tarball package-lock.json pins, checked against
 * the lockfile's integrity hash. A package the lockfile does not restrict to
 * the target's os and cpu is never fetched: on the target's own host, npm
 * would have skipped it too. Nor is a package the archive never carries (the
 * agent CLIs fetched into the tools cache): it would be hundreds of megabytes
 * downloaded for nothing.
 */
async function installCrossTargetPackage(packageName, target) {
  const destination = packagePath(packageName);
  if (!shouldCopyPackageEntry(packageName, destination, destination, target)) return false;
  const lock = await readJson(path.join(packageRoot, "package-lock.json"));
  const entry = lock.packages?.[`node_modules/${packageName}`];
  const { platform, arch } = targetParts(target);
  if (!entry?.os?.includes(platform) || !entry?.cpu?.includes(arch)) return false;
  if (!entry.resolved || !entry.integrity) {
    throw new Error(`[package-native-deps] ${packageName} has no resolved URL or integrity in package-lock.json.`);
  }
  const { fetchVerified, unpackLockedTarball } = await import("../../../scripts/release-tools/lockedPackage.mjs");
  await unpackLockedTarball(
    await fetchVerified(entry.resolved, entry.integrity, { attempts: 4 }),
    destination,
    { expect: { name: packageName, version: entry.version } },
  );
  process.stderr.write(`[package-native-deps] Added ${packageName}@${entry.version} for ${target} from package-lock.json.\n`);
  return true;
}

/**
 * The top-level packages the app at `root` ships for `target`: its production
 * dependencies and everything they need. A nested package ships inside the
 * package that holds it, so only its own dependencies are followed. Throws,
 * naming each one, when a package `target` needs is not installed. For a
 * target other than this computer's, ade-cli's missing platform packages are
 * downloaded first; `root` elsewhere (the desktop app) is only checked.
 */
async function collectRuntimePackages(target, root = packageRoot) {
  const rootManifest = await readJson(path.join(root, "package.json"));
  const lock = await readJson(path.join(root, "package-lock.json"));
  const installMissing = root === packageRoot && target !== currentTarget();
  const appName = path.relative(path.join(packageRoot, "..", ".."), root).split(path.sep).join("/");
  const platformCursorPackage = `@cursor/sdk-${target}`;
  const queue = [...Object.keys(rootManifest.dependencies ?? {}), platformCursorPackage]
    .map((packageName) => ({ packageName, issuerKey: "", neededBy: appName }));
  const visited = new Set();
  const packages = [];
  const missing = new Map();

  while (queue.length > 0) {
    const { packageName, issuerKey, neededBy } = queue.shift();
    if (packageName.startsWith("@cursor/sdk-") && packageName !== platformCursorPackage) continue;
    if (isOpenCodePlatformPackage(packageName)) continue;
    if (isPackageForOtherTarget(packageName, target)) continue;
    const key = resolveLockKey(packageName, issuerKey, lock);
    if (key && visited.has(key)) continue;
    const manifestPath = key && path.join(root, ...key.split("/"), "package.json");
    const installed = Boolean(manifestPath) && (
      await exists(manifestPath)
      || (installMissing && await installCrossTargetPackage(packageName, target))
    );
    if (!installed) {
      if (!mayBeMissing(packageName, key && lock.packages[key], target)) missing.set(key ?? packageName, neededBy);
      continue;
    }
    visited.add(key);
    if (key === `node_modules/${packageName}`) packages.push(packageName);

    // Peers are left out: the one that needs a peer at run time also gets it
    // from an ordinary dependency, and the rest are for type declarations. The
    // desktop app does not install them (`legacy-peer-deps`).
    const manifest = await readJson(manifestPath);
    for (const dependencyName of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      queue.push({ packageName: dependencyName, issuerKey: key, neededBy: packageName });
    }
  }

  if (missing.size > 0) {
    throw new Error(
      `${missing.size} package(s) ${appName} needs for ${target} are not installed:\n` +
        [...missing].map(([key, neededBy]) => `  - ${key.replace(/^node_modules\//, "")} (needed by ${neededBy})\n`).join("") +
        `Run \`npm ci\` in ${appName}. A build may only go without a package that package-lock.json marks ` +
        "optional and limits to another os, cpu or libc.",
    );
  }
  return packages.sort((a, b) => a.localeCompare(b));
}

async function copyPackage(packageName, destinationRoot, target) {
  const source = packagePath(packageName);
  const destination = path.join(destinationRoot, "node_modules", ...packageName.split("/"));
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.rm(destination, { recursive: true, force: true });
  await fs.cp(source, destination, {
    recursive: true,
    filter: (entry) => {
      const normalized = entry.split(path.sep).join("/");
      return !normalized.endsWith(".map")
        && shouldCopyPackageEntry(packageName, source, entry, target);
    },
  });
}

async function copyInlinedPackageNotices(bundleRoot, packageName) {
  const sourceRoot = packagePath(packageName);
  const destinationRoot = path.join(bundleRoot, "third-party-notices", ...packageName.split("/"));
  const expectedNoticePath = RUNTIME_INLINED_PACKAGE_NOTICE_PATHS.get(packageName);
  let copied = 0;

  async function visit(current) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const source = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(source);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(sourceRoot, source).split(path.sep).join("/");
      if (!isPackageNoticeFile(relative)) continue;
      const destination = path.join(destinationRoot, ...relative.split("/"));
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(source, destination);
      copied += 1;
    }
  }

  await visit(sourceRoot);
  const expectedNoticeMissing = expectedNoticePath
    ? !(await exists(path.join(bundleRoot, ...expectedNoticePath.split("/"))))
    : false;
  if (copied === 0 || expectedNoticeMissing) {
    throw new Error(
      `[package-native-deps] inlined package ${packageName} has no required license notice at ` +
        `${expectedNoticePath ?? "a license/notice file"}. Refusing to publish bundled code without its notice.`,
    );
  }
  return copied;
}

async function writeManifest(bundleRoot, target, packages, inlinedPackages) {
  const manifest = {
    target,
    createdAt: new Date().toISOString(),
    packages,
    inlinedPackages,
  };
  await fs.writeFile(path.join(bundleRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function crsqliteExtensionFileName(target) {
  const { platform } = targetParts(target);
  if (platform === "darwin") return "crsqlite.dylib";
  if (platform === "linux") return "crsqlite.so";
  if (platform === "win32") return "crsqlite.dll";
  throw new Error(`No cr-sqlite extension filename mapping for platform '${platform}' (target ${target}).`);
}

async function copyCrsqliteExtension(bundleRoot, target) {
  // The brain (this runtime) is the default sync host and needs cr-sqlite to
  // run CRDT replication to paired peers. The desktop app bundle ships it, but
  // the static/headless install only gets this native tarball — so without
  // copying it here the installed brain has no CRR engine and every write to a
  // CRR table crashes on crsql_internal_sync_bit. Mirror the desktop vendor
  // layout (vendor/crsqlite/<target>/) so crsqliteExtension.ts resolves it from
  // <ADE_HOME>/runtime/<target>/.
  const fileName = crsqliteExtensionFileName(target);
  const source = path.join(packageRoot, "..", "desktop", "vendor", "crsqlite", target, fileName);
  if (!(await exists(source))) {
    throw new Error(
      `[package-native-deps] no cr-sqlite extension vendored for required target ${target} (${source}); ` +
        `the installed brain would crash on every CRR write. Add crsqlite for this target under ` +
        `apps/desktop/vendor/crsqlite/${target}/.`,
    );
  }
  const destination = path.join(bundleRoot, "vendor", "crsqlite", target, fileName);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
  return true;
}

/**
 * The Linux lane-screen helper, built by apps/desktop/scripts/
 * build-linux-desktop-driver.mjs. A Linux machine runs the headless brain only,
 * so this archive is how the helper reaches it (`<runtime>/native/
 * ade-desktop-driver`, which resolveLinuxDesktopDriverBinary looks for). The
 * release build sets ADE_REQUIRE_LINUX_DESKTOP_DRIVER=1 so a missing helper
 * fails the job; a local package without Rust skips it with a warning.
 */
async function copyLinuxDesktopDriver(bundleRoot, target) {
  if (!target.startsWith("linux-")) return false;
  const source = path.join(packageRoot, "..", "desktop", "resources", "native", target, "ade-desktop-driver");
  if (!(await exists(source))) {
    const message = `no Linux desktop driver built for ${target} (${source}); run node apps/desktop/scripts/build-linux-desktop-driver.mjs --target ${target}`;
    if (process.env.ADE_REQUIRE_LINUX_DESKTOP_DRIVER === "1") throw new Error(message);
    process.stderr.write(`[package-native-deps] warning: ${message}. Lane screens will be unavailable on this runtime.\n`);
    return false;
  }
  const destination = path.join(bundleRoot, "native", "ade-desktop-driver");
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
  await fs.chmod(destination, 0o755);
  return true;
}

/**
 * The Windows helpers a standalone brain runs itself, built with MSVC into
 * apps/desktop/resources/native:
 * - `ade-desktop-driver.exe` (build-windows-desktop-driver.mjs): the lane
 *   screen (nativeHelperPaths.resolveWindowsDesktopDriverBinary).
 * - `ade-cli-launcher.exe` (build-cli-launcher-win.mjs): the native launcher
 *   behind `gh` and git's credential helper in agent shells
 *   (windowsCliLauncher.resolveWindowsCliLauncherSource). A brain running as
 *   the SEA `ade.exe` itself keeps that shim off (it cannot run the shim's
 *   script); a Node or Electron brain beside this runtime uses it.
 * A Windows brain with no DAEX app installed finds them in
 * <ADE_RUNTIME_ROOT>/native; before this copy such a machine had neither.
 * The release sets ADE_REQUIRE_WINDOWS_DESKTOP_DRIVER=1.
 */
const WINDOWS_RUNTIME_NATIVE_HELPERS = {
  "ade-capture-helper.exe": "node apps/desktop/scripts/build-capture-helper-win.mjs",
  "ade-desktop-driver.exe": "node apps/desktop/scripts/build-windows-desktop-driver.mjs",
  "ade-cli-launcher.exe": "node apps/desktop/scripts/build-cli-launcher-win.mjs",
};

async function copyWindowsNativeHelpers(bundleRoot, target) {
  if (target !== "win32-x64") return [];
  const copied = [];
  for (const [name, buildCommand] of Object.entries(WINDOWS_RUNTIME_NATIVE_HELPERS)) {
    const source = path.join(packageRoot, "..", "desktop", "resources", "native", name);
    if (!(await exists(source))) {
      const message = `no ${name} built (${source}); run ${buildCommand} on Windows`;
      if (process.env.ADE_REQUIRE_WINDOWS_DESKTOP_DRIVER === "1") throw new Error(message);
      process.stderr.write(`[package-native-deps] warning: ${message}. A standalone Windows brain will use the installed ADE app's copy.\n`);
      continue;
    }
    const destination = path.join(bundleRoot, "native", name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
    copied.push(name);
  }
  return copied;
}

/**
 * The macOS helpers a standalone brain spawns itself: the simulator helper
 * (iOS simulators, the phone viewer), the demo engine and the lane-screen
 * driver. Built by apps/desktop/scripts/build-sim-helper.mjs,
 * build-ade-media.mjs and build-mac-desktop-driver.mjs into
 * apps/desktop/resources/native. `ade brain update` installs this archive at
 * <ADE_RUNTIME_ROOT>, and the brain looks in <ADE_RUNTIME_ROOT>/native first
 * (nativeHelperPaths.standaloneNativeHelperCandidates), so it runs a helper
 * of its own build even when ADE.app is older or missing. The driver is what
 * gives a DAEX Cloud Mac (no app there) its `daex screen`; on a person's Mac
 * the app's signed copy is used first, so the grants a person gave the app
 * still apply.
 *
 * The release build sets ADE_REQUIRE_DARWIN_NATIVE_HELPERS=1 so a missing
 * helper fails the job; a local package without Swift skips with a warning.
 */
const DARWIN_RUNTIME_NATIVE_HELPERS = {
  "ade-capture-helper": "node apps/desktop/scripts/build-capture-helper.mjs",
  "ade-sim-helper": "npm --prefix apps/desktop run build:sim-helper",
  "ade-media": "npm --prefix apps/desktop run build:ade-media",
  "ade-desktop-driver": "node apps/desktop/scripts/build-mac-desktop-driver.mjs",
};

async function copyDarwinNativeHelpers(bundleRoot, target) {
  if (!target.startsWith("darwin-")) return [];
  const copied = [];
  for (const [name, buildCommand] of Object.entries(DARWIN_RUNTIME_NATIVE_HELPERS)) {
    const source = path.join(packageRoot, "..", "desktop", "resources", "native", name);
    if (!(await exists(source))) {
      const message = `no ${name} built for ${target} (${source}); run ${buildCommand}`;
      if (process.env.ADE_REQUIRE_DARWIN_NATIVE_HELPERS === "1") throw new Error(message);
      process.stderr.write(`[package-native-deps] warning: ${message}. A standalone brain will use the installed ADE app's copy.\n`);
      continue;
    }
    const destination = path.join(bundleRoot, "native", name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
    await fs.chmod(destination, 0o755);
    copied.push(name);
  }
  return copied;
}

/**
 * The DAEX Cloud Mac's drive scripts (infra/ade-cloud-mac/drive), at
 * <ADE_RUNTIME_ROOT>/cloud-mac. A cloud Mac's drive keeps the scripts its
 * template was built with; a brain that starts there brings them to its own
 * build's (cloudMacDriveScripts.ts), so a drive gets new boot, update and
 * screen steps with the release, without a new template.
 */
async function copyCloudMacDriveScripts(bundleRoot, target) {
  if (!target.startsWith("darwin-")) return;
  const source = path.join(packageRoot, "..", "..", "infra", "ade-cloud-mac", "drive");
  if (!(await exists(source))) throw new Error(`Missing the DAEX Cloud Mac drive scripts at ${source}.`);
  const destination = path.join(bundleRoot, "cloud-mac");
  await fs.rm(destination, { recursive: true, force: true });
  await fs.cp(source, destination, { recursive: true, verbatimSymlinks: true });
}

/**
 * The agent skills ADE hands its chats (ADE_AGENT_SKILLS_DIRS), the same tree
 * the desktop app ships as <Resources>/agent-skills. A standalone brain has no
 * app resources, so without this copy its chats got no ADE skills at all; it
 * reads <ADE_RUNTIME_ROOT>/agent-skills first (bootstrap.ts
 * inferAgentSkillsRootForCliEntry), which matches the brain's own version.
 */
async function copyAgentSkills(bundleRoot) {
  const source = path.join(packageRoot, "..", "desktop", "resources", "agent-skills");
  if (!(await exists(source))) {
    throw new Error(`Missing ADE agent skills at ${source}; the standalone brain's chats would get no ADE skills.`);
  }
  const destination = path.join(bundleRoot, "agent-skills");
  await fs.rm(destination, { recursive: true, force: true });
  await fs.cp(source, destination, { recursive: true });
}

/**
 * The scrcpy server the brain pushes to an Android emulator to stream it,
 * with its Apache-2.0 licence, on every target: a standalone brain (a
 * headless Linux VM, a Windows or macOS box with no ADE app) has no app
 * resources to read it from. The brain looks for
 * <ADE_RUNTIME_ROOT>/android/scrcpy-server first (bootstrap.ts,
 * resolveScrcpyServerJarPath) and checks its SHA-256 before each use.
 */
const ANDROID_SCRCPY_FILES = ["scrcpy-server", "scrcpy-LICENSE"];

async function copyAndroidScrcpyServer(bundleRoot) {
  for (const name of ANDROID_SCRCPY_FILES) {
    const source = path.join(packageRoot, "..", "desktop", "resources", "android", name);
    if (!(await exists(source))) {
      throw new Error(`Missing ${source}; a standalone brain could not stream Android emulators without it.`);
    }
    const destination = path.join(bundleRoot, "android", name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
  }
}

async function chmodRuntimeExecutables(bundleRoot, target) {
  // Provider CLIs are fetched into the pinned tools cache, not launched from
  // this archive. node-pty's macOS helper is the only copied executable here.
  const executablePaths = [];
  if (target.startsWith("darwin-")) {
    executablePaths.push(path.join(bundleRoot, "node_modules", "node-pty", "prebuilds", target, "spawn-helper"));
  }
  for (const executablePath of executablePaths) {
    if (!(await exists(executablePath))) continue;
    const stat = await fs.stat(executablePath);
    await fs.chmod(executablePath, stat.mode | 0o111);
  }
}

async function makeTarGz(sourceDir, outputPath) {
  await fs.rm(outputPath, { force: true });
  // Normalize ownership on Linux GNU tar so older container brains without
  // CAP_CHOWN never fail trying to restore runner uid/gid 1001:1001 (ADE-BRAIN-C9).
  const tarArgs = process.platform === "linux"
    ? ["--owner=0", "--group=0", "-cf", "-", "-C", sourceDir, "."]
    : ["-cf", "-", "-C", sourceDir, "."];
  const tar = spawn("tar", tarArgs, {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let spawnError = null;
  // Listen before piping: tar can exit and emit "close" while the pipeline is
  // still draining, and a listener attached afterwards never fires, which left
  // the script exiting without its summary.
  const tarClosed = new Promise((resolve) => {
    tar.once("close", (code) => resolve(code));
    tar.once("error", () => resolve(null));
  });
  tar.once("error", (error) => {
    spawnError = error;
    tar.stdout.destroy(error);
  });
  const out = createWriteStream(outputPath, { mode: 0o644 });
  try {
    await pipeline(tar.stdout, createGzip({ level: 9 }), out);
    const exitCode = await tarClosed;
    if (exitCode !== 0) {
      if (spawnError) throw spawnError;
      throw new Error(`tar exited with status ${exitCode}`);
    }
  } catch (error) {
    if (spawnError?.code === "ENOENT") {
      throw new Error("The 'tar' command is required to package native runtime dependencies.");
    }
    throw error;
  }
}

/**
 * The brain loads these plain JavaScript packages from the archive on first
 * use (`lazyPackages.ts`), so the build loads each one from the staged copy.
 * A filter that drops a file they need then fails here, not on a computer:
 * yaml's `dist/doc/` went missing this way and every ADE Cloud image from
 * ade@54 to ade@58 failed its check.
 */
const LAZY_LOADED_PACKAGES = ["yaml", "node-cron", "mp4-muxer"];

function assertLazyPackagesLoad(bundleRoot, copied) {
  const requireFromBundle = createRequire(path.join(bundleRoot, "node_modules", "_"));
  for (const packageName of LAZY_LOADED_PACKAGES) {
    if (!copied.includes(packageName)) continue;
    try {
      requireFromBundle(packageName);
    } catch (error) {
      throw new Error(`The runtime archive's ${packageName} does not load: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const bundleRoot = path.join(args.outDir, `ade-${args.target}.native`);
  await fs.rm(bundleRoot, { recursive: true, force: true });
  await fs.mkdir(bundleRoot, { recursive: true });

  const packageNames = await collectRuntimePackages(args.target);
  const copied = [];
  const inlined = [];
  for (const packageName of packageNames) {
    if (RUNTIME_INLINED_PACKAGES.has(packageName)) {
      await copyInlinedPackageNotices(bundleRoot, packageName);
      inlined.push(packageName);
      continue;
    }
    await copyPackage(packageName, bundleRoot, args.target);
    copied.push(packageName);
  }
  await copyAgentSkills(bundleRoot);
  await copyCrsqliteExtension(bundleRoot, args.target);
  await copyLinuxDesktopDriver(bundleRoot, args.target);
  await copyWindowsNativeHelpers(bundleRoot, args.target);
  await copyDarwinNativeHelpers(bundleRoot, args.target);
  await copyCloudMacDriveScripts(bundleRoot, args.target);
  await copyAndroidScrcpyServer(bundleRoot);
  await chmodRuntimeExecutables(bundleRoot, args.target);
  await writeManifest(bundleRoot, args.target, copied, inlined);
  assertLazyPackagesLoad(bundleRoot, copied);

  const archivePath = path.join(args.outDir, `ade-${args.target}.native.tar.gz`);
  await makeTarGz(bundleRoot, archivePath);
  if (process.env.ADE_KEEP_NATIVE_RUNTIME_STAGING !== "1") {
    await fs.rm(bundleRoot, { recursive: true, force: true });
  }
  process.stdout.write(`${JSON.stringify({
    target: args.target,
    archivePath,
    bundleRoot: process.env.ADE_KEEP_NATIVE_RUNTIME_STAGING === "1" ? bundleRoot : null,
    packages: copied,
  }, null, 2)}\n`);
}

export {
  DARWIN_RUNTIME_NATIVE_HELPERS,
  CRSQLITE_REQUIRED_TARGETS,
  collectRuntimePackages,
  copyCrsqliteExtension,
  crsqliteExtensionFileName,
  currentTarget,
  validateTarget,
};

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href) {
  main().catch((error) => {
    process.stderr.write(`[package-native-deps] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
