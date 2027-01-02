import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runSentryCli, sourceMapsRequested, warn } from "../../../scripts/sentry/sentry-cli.mjs";
import {
  prepareDarwinX64MachOForPostject,
  verifyDarwinX64MachONoRelocation,
} from "./darwin-x64-macho-sea.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const desktopPackageJsonPath = path.join(repoRoot, "apps", "desktop", "package.json");
const cliPackageJsonPath = path.join(packageRoot, "package.json");
const defaultOutDir = path.join(packageRoot, "dist-static");
const fuse = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

function parseArgs(argv) {
  const args = {
    target: currentTarget(),
    outDir: defaultOutDir,
    skipBuild: false,
    skipNativeDeps: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      continue;
    } else if (token === "--target") {
      args.target = argv[++i] ?? "";
    } else if (token === "--out-dir") {
      args.outDir = path.resolve(argv[++i] ?? "");
    } else if (token === "--skip-build") {
      args.skipBuild = true;
    } else if (token === "--skip-native-deps") {
      args.skipNativeDeps = true;
    } else if (token === "--help" || token === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  validateTarget(args.target);
  return args;
}

function printHelp() {
  process.stdout.write([
    "Usage: node scripts/build-static.mjs [--target darwin-arm64] [--out-dir dist-static]",
    "",
    "Builds an ADE runtime executable with Node SEA. Cross-target builds require",
    "ADE_STATIC_NODE_BINARY to point at a matching Node executable. darwin-x64 builds",
    "on Apple Silicon also need Rosetta 2, which runs that Node to write the SEA blob.",
    "",
  ].join("\n"));
}

function currentTarget() {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : process.platform;
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;
  return `${platform}-${arch}`;
}

function validateTarget(target) {
  if (!/^(?:(?:darwin|linux)-(?:arm64|x64)|win32-x64)$/.test(target)) {
    throw new Error(`Unsupported runtime target '${target}'. Expected darwin-arm64, darwin-x64, linux-arm64, linux-x64, or win32-x64.`);
  }
}

let rosettaAvailable = null;

/**
 * True when this machine can run a binary built for `target`: its own target,
 * or darwin-x64 on Apple Silicon with Rosetta 2 installed. The release builds
 * the darwin-x64 runtime on an Apple Silicon runner this way, so the version
 * checks below still run the binary they check.
 */
function canExecuteTarget(target) {
  if (target === currentTarget()) return true;
  if (process.platform !== "darwin" || process.arch !== "arm64" || target !== "darwin-x64") return false;
  if (rosettaAvailable === null) {
    rosettaAvailable = spawnSync("/usr/bin/arch", ["-x86_64", "/usr/bin/true"]).status === 0;
  }
  return rosettaAvailable;
}

async function assertHostOrExplicitBinary(target) {
  if (target === currentTarget() || process.env.ADE_STATIC_NODE_BINARY) return;
  throw new Error(`Cannot build ${target} from ${currentTarget()} without ADE_STATIC_NODE_BINARY.`);
}

async function run(command, args, options = {}) {
  let stdout = "";
  let stderr = "";
  try {
    const result = await execFileAsync(command, args, {
      cwd: packageRoot,
      env: process.env,
      maxBuffer: 50 * 1024 * 1024,
      windowsHide: process.platform === "win32",
      ...options,
    });
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    stdout = typeof error?.stdout === "string" ? error.stdout : "";
    stderr = typeof error?.stderr === "string" ? error.stderr : "";
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    throw error;
  }
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
}

async function readPackageVersion(packageJsonPath) {
  try {
    const raw = await fs.readFile(packageJsonPath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed.version === "string" ? parsed.version.trim() : "";
  } catch {
    return "";
  }
}

async function resolveRuntimeVersion() {
  const explicit = process.env.ADE_CLI_VERSION?.trim();
  if (explicit) return explicit;

  const cliVersion = await readPackageVersion(cliPackageJsonPath);
  if (cliVersion && cliVersion !== "0.0.0") return cliVersion;

  const desktopVersion = await readPackageVersion(desktopPackageJsonPath);
  return desktopVersion || cliVersion || "0.0.0";
}

async function assertSeaCapableNodeBinary(binaryPath) {
  const contents = await fs.readFile(binaryPath);
  if (contents.includes(Buffer.from(fuse))) return;
  throw new Error([
    `Node binary '${binaryPath}' is not SEA-capable; it does not contain ${fuse}.`,
    "Use an official Node.js release binary for this target, or set ADE_STATIC_NODE_BINARY to one before running build:static.",
  ].join(" "));
}

/**
 * The oldest Node the runtime may embed. The headless runtime runs Pi's SDK
 * worker on its own Node, and Pi refuses anything older (`PI_SDK_MIN_NODE` in
 * apps/desktop/src/main/services/chat/piSdkProtocol.ts). Keep the two equal.
 */
const MIN_EMBEDDED_NODE = "22.19.0";

/** The first Node with `http.setGlobalProxyFromEnv`: an older runtime ignores HTTPS_PROXY. */
const PROXY_CAPABLE_NODE = "24.14.0";

function compareNodeVersions(left, right) {
  const a = left.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = right.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

/**
 * Refuse to embed a Node older than {@link MIN_EMBEDDED_NODE}. A binary built
 * for another target cannot run on this machine, so its version is not checked.
 */
async function assertEmbeddedNodeVersion(binaryPath, target) {
  let version = null;
  if (binaryPath === process.execPath) {
    version = process.version;
  } else if (canExecuteTarget(target)) {
    version = (await execFileAsync(binaryPath, ["--version"], { cwd: packageRoot })).stdout.trim();
  }
  if (version === null) {
    process.stdout.write(`Not checking the Node version of ${binaryPath}: it is built for ${target}, not this machine.\n`);
    return;
  }
  if (compareNodeVersions(version, MIN_EMBEDDED_NODE) >= 0) {
    if (compareNodeVersions(version, PROXY_CAPABLE_NODE) < 0) {
      process.stdout.write(`Warning: embedding Node ${version}; a runtime older than ${PROXY_CAPABLE_NODE} ignores HTTPS_PROXY. Release builds use Node 24 (.nvmrc).\n`);
    }
    return;
  }
  throw new Error([
    `The headless runtime needs Node ${MIN_EMBEDDED_NODE} or newer, and ${binaryPath} is ${version}.`,
    "Run build:static with a newer Node, or set ADE_STATIC_NODE_BINARY to one.",
  ].join(" "));
}

/**
 * Locate signtool.exe. It ships with the Windows SDK and is normally absent
 * from PATH, so fall back to scanning the SDK's versioned bin directories and
 * take the newest. Returns null when no SDK is installed.
 */
async function resolveSignTool() {
  try {
    await run("signtool", ["/?"]);
    return "signtool";
  } catch {
    // Not on PATH; fall through to the SDK layout.
  }
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
    .filter(Boolean)
    .map((base) => path.join(base, "Windows Kits", "10", "bin"));
  for (const root of roots) {
    let versions = [];
    try {
      versions = (await fs.readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch {
      continue;
    }
    for (const version of versions) {
      for (const arch of ["x64", "x86"]) {
        const candidate = path.join(root, version, arch, "signtool.exe");
        try {
          await fs.access(candidate);
          return candidate;
        } catch {
          // Try the next SDK layout.
        }
      }
    }
  }
  return null;
}

/**
 * Strip the vendor signature before postject injects the SEA blob.
 *
 * Official Node.js releases are signed on BOTH macOS and Windows. postject
 * rewrites the executable, so a signature left in place ends up covering bytes
 * that no longer exist -- and the platform's signing tool then refuses to
 * re-sign the result. On Windows that surfaces as
 *
 *   SignTool Error: SignedCode::Sign returned error: 0x800700C1
 *
 * which is ERROR_BAD_EXE_FORMAT, i.e. "this is not a valid PE". Node's SEA
 * documentation requires removing the signature first on both platforms; only
 * the darwin half was ever implemented here, so every signed Windows runtime
 * build failed at the signing step.
 */
async function removeSignatureIfNeeded(binaryPath) {
  if (process.platform === "darwin") {
    try {
      await run("codesign", ["--remove-signature", binaryPath]);
    } catch {
      // Some Node builds are unsigned. postject can proceed in that case.
    }
    return;
  }

  if (process.platform === "win32") {
    const signTool = await resolveSignTool();
    if (!signTool) {
      // Only a signed release needs this; an unsigned local build is fine
      // without it, and failing here would break `build:static` on a dev box
      // that has no Windows SDK.
      console.warn(
        "[build-static] signtool.exe not found; skipping signature removal. "
        + "A signed release build requires the Windows SDK, or signing will "
        + "fail with 0x800700C1.",
      );
      return;
    }
    try {
      await run(signTool, ["remove", "/s", binaryPath]);
    } catch {
      // `remove /s` exits non-zero when the binary carries no signature, which
      // is the desired end state, so treat that as success.
    }
  }
}

async function adHocSignIfNeeded(binaryPath, identifier) {
  if (process.platform !== "darwin") return;
  const args = ["--sign", "-"];
  if (identifier) args.push("--identifier", identifier);
  args.push(binaryPath);
  await run("codesign", args);
}

async function assertStaticRuntimeVersion(binaryPath, expectedVersion, target, runtimeRoot) {
  if (!canExecuteTarget(target)) return;
  // Run it as a person does: a V8 flag in NODE_OPTIONS decides if the code cache fits.
  const env = { ...process.env, NODE_OPTIONS: "" };
  const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
    cwd: packageRoot,
    env: {
      ...env, ADE_CLI_VERSION: "",
      ...(runtimeRoot && target.startsWith("linux-") ? { ADE_RUNTIME_ROOT: runtimeRoot, ADE_VERIFY_RUNTIME_DEPS: "1" } : {}),
    },
  });
  const actual = stdout.trim().replace(/^(?:daex|ade)\s+/i, "");
  if (actual !== expectedVersion) {
    throw new Error(`Static ADE runtime version mismatch: expected ${expectedVersion}, got ${actual || "<empty>"}.`);
  }
  // Node says so when the blob's code cache does not fit this binary; every
  // command would then start slowly and print the warning.
  if (/code cache data rejected/i.test(stderr)) {
    throw new Error(`Static ADE runtime for ${target} rejected its own code cache.`);
  }
  // The agent SDKs load through `import()`, which Node's docs say does not work
  // next to the code cache. It does in the Node 24 we build with (tried on 24.22
  // and 24.24). This hidden probe resolves the bundled Claude Agent SDK inside
  // the runtime root (staged native deps when packaged, else packageRoot), loads
  // it via real ESM `import()` directly from the SEA entry (no `require()`
  // fallback, no network call), and checks a real export.
  const probe = await execFileAsync(binaryPath, ["__ade-sea-import-probe"], {
    cwd: packageRoot,
    env: {
      ...env,
      ADE_RUNTIME_ROOT: runtimeRoot || packageRoot,
      ADE_SENTRY_DISABLED: "1",
    },
  }).catch((error) => error);
  const answer = `${probe.stdout}${probe.stderr}`;
  if (probe instanceof Error || !answer.includes(`sea-import-ok:${RUNTIME_SENTINEL_PACKAGE}`)) {
    throw new Error(`Static ADE runtime for ${target} cannot load ${RUNTIME_SENTINEL_PACKAGE} with import(): ${answer}`);
  }
}

/**
 * The external package whose version marks a runtime folder as this build's,
 * and that version from the lockfile. The home folder `~/.ade/runtime/<target>`
 * is a last-resort runtime root: an old install can leave one there (with an
 * older Claude, Droid or Codex SDK), and a root wins every bare
 * `require`, so a stale one would shadow the SDKs this build was made with.
 * A lockfile that cannot be read or does not name it fails the build: the
 * runtime would otherwise ship without the check.
 */
const RUNTIME_SENTINEL_PACKAGE = "@anthropic-ai/claude-agent-sdk";

export async function readRuntimeSentinel(lockPath = path.join(packageRoot, "package-lock.json")) {
  let lock;
  try {
    lock = JSON.parse(await fs.readFile(lockPath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read ${lockPath} for the runtime's stale-SDK check: ${error instanceof Error ? error.message : String(error)}`);
  }
  const version = lock?.packages?.[`node_modules/${RUNTIME_SENTINEL_PACKAGE}`]?.version;
  if (typeof version !== "string" || !version) {
    throw new Error(`${lockPath} has no version for ${RUNTIME_SENTINEL_PACKAGE}, which the runtime's stale-SDK check needs.`);
  }
  return { name: RUNTIME_SENTINEL_PACKAGE, version };
}

async function writeSeaEntry(workDir, sentryDir) {
  const originalCli = path.join(packageRoot, "dist", "cli.cjs");
  let cliPath = originalCli;
  const seaEntryPath = path.join(workDir, "cli-sea.cjs");
  let cliSource = await fs.readFile(cliPath, "utf8");
  // --skip-build can receive the ordinary, split desktop distribution.
  // Resolve only its local chunks at build time, leaving native deps external.
  if (cliSource.includes("./lazy-")) {
    const { build } = await import("esbuild");
    const outfile = path.join(workDir, "cli.cjs");
    await build({
      entryPoints: [cliPath], outfile, bundle: true, packages: "external",
      platform: "node", target: "node22", format: "cjs", minify: true,
      sourcemap: sourceMapsRequested(),
    });
    cliPath = outfile;
  }
  // Stamp the final bundle, so a split --skip-build input gets a map for
  // the whole SEA instead of the small desktop entry alone.
  if (sourceMapsRequested()) stampBundleDebugId(cliPath);
  if (sourceMapsRequested() || cliPath !== originalCli) cliSource = await fs.readFile(cliPath, "utf8");
  const sentinel = await readRuntimeSentinel();
  const banner = `\
var __adeSeaOriginalRequire = require;
var __adeSeaRuntimeSentinel = ${JSON.stringify(sentinel)};
var __adeSeaModule = __adeSeaOriginalRequire("module");
var __adeSeaPath = __adeSeaOriginalRequire("path");
var __adeSeaOs = __adeSeaOriginalRequire("os");
var __adeSeaFs = __adeSeaOriginalRequire("fs");
function __adeSeaTargetLabel() {
  var platform = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : process.platform;
  var arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;
  return platform + "-" + arch;
}
function __adeSeaRuntimeRootFromNodeModules(value) {
  if (!value) return null;
  return __adeSeaPath.basename(value) === "node_modules" ? __adeSeaPath.dirname(value) : value;
}
function __adeSeaDirectoryExists(value) {
  try {
    return __adeSeaFs.statSync(value).isDirectory();
  } catch {
    return false;
  }
}
function __adeSeaCandidateRuntimeRoots() {
  var target = __adeSeaTargetLabel();
  var roots = [];
  var explicitRoot = process.env.ADE_RUNTIME_ROOT;
  var explicitNodeModules = process.env.ADE_RUNTIME_NODE_MODULES;
  if (explicitRoot) roots.push(explicitRoot);
  if (explicitNodeModules) roots.push(__adeSeaRuntimeRootFromNodeModules(explicitNodeModules));
  roots.push(__adeSeaPath.join(__adeSeaPath.dirname(process.execPath), "ade-" + target + ".native"));
  roots.push(__adeSeaPath.join(__adeSeaPath.dirname(process.execPath), "..", "runtime", target));
  if (process.env.NODE_PATH) {
    process.env.NODE_PATH.split(__adeSeaPath.delimiter).forEach(function (entry) {
      roots.push(__adeSeaRuntimeRootFromNodeModules(entry));
    });
  }
  return roots.filter(function (entry, index) {
    return Boolean(entry) && roots.indexOf(entry) === index;
  });
}
// The last-resort root: only when it was installed with this build's SDKs.
function __adeSeaHomeRuntimeRoot() {
  var root = __adeSeaPath.join(__adeSeaOs.homedir(), ".ade", "runtime", __adeSeaTargetLabel());
  if (!__adeSeaDirectoryExists(__adeSeaPath.join(root, "node_modules"))) return null;
  try {
    var manifest = JSON.parse(__adeSeaFs.readFileSync(
      __adeSeaPath.join(root, "node_modules", __adeSeaRuntimeSentinel.name, "package.json"),
      "utf8"
    ));
    return manifest && manifest.version === __adeSeaRuntimeSentinel.version ? root : null;
  } catch {
    return null;
  }
}
function __adeSeaResolveRuntimeRoot() {
  var roots = __adeSeaCandidateRuntimeRoots();
  for (var index = 0; index < roots.length; index += 1) {
    var root = roots[index];
    if (__adeSeaDirectoryExists(__adeSeaPath.join(root, "node_modules"))) return root;
  }
  return __adeSeaHomeRuntimeRoot();
}
var __adeSeaRuntimeRoot = __adeSeaResolveRuntimeRoot();
if (__adeSeaRuntimeRoot) {
  process.env.ADE_RESOLVED_RUNTIME_ROOT = __adeSeaRuntimeRoot;
  if (!process.env.ADE_RUNTIME_ROOT) process.env.ADE_RUNTIME_ROOT = __adeSeaRuntimeRoot;
  var __adeSeaRuntimeNodeModules = __adeSeaPath.join(__adeSeaRuntimeRoot, "node_modules");
  var __adeSeaNodePath = process.env.NODE_PATH || "";
  var __adeSeaNodePathParts = __adeSeaNodePath.split(__adeSeaPath.delimiter).filter(Boolean);
  if (!__adeSeaNodePathParts.includes(__adeSeaRuntimeNodeModules)) {
    process.env.NODE_PATH = [__adeSeaRuntimeNodeModules].concat(__adeSeaNodePathParts).join(__adeSeaPath.delimiter);
    if (typeof __adeSeaModule._initPaths === "function") __adeSeaModule._initPaths();
  }
}
var __adeSeaFilesystemRequire = __adeSeaModule.createRequire(
  __adeSeaRuntimeRoot ? __adeSeaPath.join(__adeSeaRuntimeRoot, ".ade-runtime.cjs") : process.execPath
);
// A plain --version skips the modules serve needs. Installers opt in on
// Linux so older binaries still answer the same command. Resolve inside
// this exact tree: NODE_PATH or a parent checkout could hide a missing file.
if (process.platform === "linux" && process.env.ADE_VERIFY_RUNTIME_DEPS === "1"
    && process.argv[2] === "--version") {
  for (const name of ["zod", "ws"]) {
    try {
      const expected = __adeSeaFs.realpathSync(__adeSeaPath.join(process.env.ADE_RUNTIME_ROOT, "node_modules", name));
      const resolved = __adeSeaFilesystemRequire.resolve(name);
      if (!resolved.startsWith(expected + __adeSeaPath.sep)) throw new Error("Wrong runtime");
      __adeSeaFilesystemRequire(resolved);
    } catch {
      process.stderr.write("DAEX runtime could not load " + name + " from its dependencies.\\n");
      process.exit(78); // EX_CONFIG: remote bootstrap may repair this tree.
    }
  }
}
var __adeSeaBuiltinModules = new Set(__adeSeaModule.builtinModules || []);
function __adeSeaIsBuiltinModuleId(id) {
  var bare = id.indexOf("node:") === 0 ? id.slice(5) : id;
  return __adeSeaBuiltinModules.has(id) || __adeSeaBuiltinModules.has(bare);
}
function __adeSeaIsBareModuleId(id) {
  return typeof id === "string"
    && id.length > 0
    && id.charAt(0) !== "."
    && !__adeSeaPath.isAbsolute(id)
    && !/^[A-Za-z]:[\\/]/.test(id);
}
function __adeSeaShouldUseFilesystemRequireFirst(id) {
  return Boolean(__adeSeaRuntimeRoot)
    && __adeSeaIsBareModuleId(id)
    && !__adeSeaIsBuiltinModuleId(id);
}
function __adeSeaCanFallbackAfterResolveError(error, id) {
  if (!error) return false;
  if (error.code === "ERR_UNKNOWN_BUILTIN_MODULE") return true;
  if (error.code !== "MODULE_NOT_FOUND") return false;
  var message = typeof error.message === "string" ? error.message : "";
  return message.indexOf("Cannot find module '" + id + "'") !== -1
    || message.indexOf("Cannot find module \\"" + id + "\\"") !== -1;
}
function __adeSeaRequire(id) {
  if (__adeSeaShouldUseFilesystemRequireFirst(id)) {
    try {
      return __adeSeaFilesystemRequire(id);
    } catch (error) {
      if (!__adeSeaCanFallbackAfterResolveError(error, id)) {
        throw error;
      }
    }
  }
  try {
    return __adeSeaOriginalRequire(id);
  } catch (error) {
    if (__adeSeaCanFallbackAfterResolveError(error, id)) {
      return __adeSeaFilesystemRequire(id);
    }
    throw error;
  }
}
Object.assign(__adeSeaRequire, __adeSeaOriginalRequire);
__adeSeaRequire.resolve = function __adeSeaRequireResolve(id, options) {
  if (__adeSeaShouldUseFilesystemRequireFirst(id)) {
    try {
      return __adeSeaFilesystemRequire.resolve(id, options);
    } catch (error) {
      if (!__adeSeaCanFallbackAfterResolveError(error, id)) {
        throw error;
      }
    }
  }
  try {
    return __adeSeaOriginalRequire.resolve(id, options);
  } catch (error) {
    if (__adeSeaCanFallbackAfterResolveError(error, id)) {
      return __adeSeaFilesystemRequire.resolve(id, options);
    }
    throw error;
  }
};
require = __adeSeaRequire;
var __adeSeaArgv1 = process.argv[1] || "";
// argv[1] is the name the runtime was started by: its own path, \`ade\`, or
// the \`daex\` link install.sh and the cloud image put beside it. Any other
// name that resolves to this executable counts too.
function __adeSeaIsOwnName(value) {
  if (value === process.execPath || /(^|[/\\\\])(?:ade|daex)(?:[-.]|$)/.test(value)) return true;
  var self;
  try {
    self = __adeSeaFs.realpathSync(process.execPath);
  } catch (_error) {
    return false;
  }
  // A bare name (\`d\`, found through PATH) is looked up the way the shell did.
  var candidates = /[/\\\\]/.test(value)
    ? [value]
    : (process.env.PATH || "").split(__adeSeaPath.delimiter).filter(Boolean).map(function (dir) { return __adeSeaPath.join(dir, value); });
  for (var i = 0; i < candidates.length; i += 1) {
    try {
      if (__adeSeaFs.realpathSync(candidates[i]) === self) return true;
    } catch (_error) {
      // Not this one.
    }
  }
  return false;
}
if (!/(^|[/\\\\])cli\\.(?:ts|js|cjs)$/.test(__adeSeaArgv1)) {
  if (__adeSeaIsOwnName(__adeSeaArgv1)) {
    process.argv[1] = "cli.cjs";
  } else {
    process.argv.splice(1, 0, "cli.cjs");
  }
}
`;
  const droppedShebang = cliSource.startsWith("#!");
  const source = droppedShebang
    ? cliSource.replace(/^#!.*\n/u, "")
    : cliSource;
  const shim = await fs.readFile(path.join(packageRoot, "dist/mcp-stdio-shim.cjs"), "utf8");
  const prefix = `${banner}
if (process.argv[2] === "--daex-mcp-stdio-shim") {
${shim}
} else if (process.argv[2] === "__ade-sea-import-probe") {
  Promise.resolve().then(function () {
    var pkg = ${JSON.stringify(RUNTIME_SENTINEL_PACKAGE)};
    var entry = __adeSeaFilesystemRequire.resolve(pkg);
    if (__adeSeaRuntimeRoot) {
      var expectedRoot = __adeSeaFs.realpathSync(__adeSeaPath.join(__adeSeaRuntimeRoot, "node_modules"));
      var resolvedEntry = __adeSeaFs.realpathSync(entry);
      if (resolvedEntry !== expectedRoot && !resolvedEntry.startsWith(expectedRoot + __adeSeaPath.sep)) {
        throw new Error("Resolved " + pkg + " outside runtime root: " + resolvedEntry);
      }
    }
    return import(__adeSeaOriginalRequire("node:url").pathToFileURL(entry).href);
  }).then(function (mod) {
    if (typeof mod.query !== "function") {
      throw new Error("Missing query export from " + ${JSON.stringify(RUNTIME_SENTINEL_PACKAGE)});
    }
    process.stdout.write("sea-import-ok:" + ${JSON.stringify(RUNTIME_SENTINEL_PACKAGE)} + "\\n");
  }).catch(function (error) {
    process.stderr.write((error && error.stack) ? error.stack : String(error));
    process.exit(1);
  });
} else {
`;
  await fs.writeFile(seaEntryPath, `${prefix}${source}\n}\n`, "utf8");
  if (sourceMapsRequested()) await writeSeaSourceMap(sentryDir, seaEntryPath, cliPath, prefix, droppedShebang);
  return seaEntryPath;
}

/**
 * Release builds (ADE_BUILD_SOURCEMAPS=1): stamps the bundle with a Sentry
 * debug ID before it is wrapped, so the runtime's events name the map to use.
 * Never fails the build: a runtime without readable stack traces still ships.
 */
function stampBundleDebugId(cliPath) {
  const result = runSentryCli(["sourcemaps", "inject", cliPath, `${cliPath}.map`], { capture: true });
  if (!result.ok) warn(`sentry-cli sourcemaps inject failed for the runtime bundle (exit ${result.status}): ${result.stderr.trim()}`);
}

/**
 * The source map for the SEA entry. The entry is the bundle behind the require
 * shim, so every line sits lower by the shim's line count (less the dropped
 * shebang); the map moves the bundle's by the same amount and keeps its debug
 * ID, which the stamped code still reports. Written with a copy of the entry
 * to `<out-dir>/.sentry/<target>/`, outside the SEA work folder the build
 * removes, as the pair `sentry-release.mjs upload --dir` sends. Never fails
 * the build.
 */
async function writeSeaSourceMap(outDir, seaEntryPath, cliPath, prefix, droppedShebang) {
  try {
    const map = JSON.parse(await fs.readFile(`${cliPath}.map`, "utf8"));
    if (!map.debugId && !map.debug_id) throw new Error("the bundle's map has no debug ID");
    const lines = map.mappings.split(";");
    // A shebang line carries no code; if it carried mappings, dropping it
    // would break the relative fields of the segments after it.
    if (droppedShebang && lines[0]) throw new Error("the bundle's map has mappings on its shebang line");
    map.mappings = ";".repeat(prefix.split("\n").length - 1) + lines.slice(droppedShebang ? 1 : 0).join(";");
    map.file = "cli-sea.cjs";
    await fs.mkdir(outDir, { recursive: true });
    const entry = await fs.readFile(seaEntryPath, "utf8");
    await fs.writeFile(
      path.join(outDir, "cli-sea.cjs"),
      entry.replace(/\/\/# sourceMappingURL=cli\.cjs\.map/u, "//# sourceMappingURL=cli-sea.cjs.map"),
      "utf8",
    );
    await fs.writeFile(path.join(outDir, "cli-sea.cjs.map"), JSON.stringify(map), "utf8");
  } catch (error) {
    warn(`No Sentry source map for the runtime: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Stages and atomically publishes the `darwin-x64` runtime binary in `outDir`.
 *
 * Clearing any prior final binary before staging and publishing via same-directory
 * `fs.rename` only after injection, repair, signing, native packaging, and
 * `--version` ensures neither a thrown error nor a hard kill (`SIGKILL`) can
 * leave an unrepaired executable at the final path or pair a prior binary with
 * a newly written native archive. Non-Intel targets run in place unchanged.
 */
export async function runStaticBinaryStaging({
  target,
  outDir,
  binaryName,
  build,
}) {
  const isDarwinX64 = target === "darwin-x64";
  const binaryPath = path.join(outDir, binaryName);
  if (!isDarwinX64) {
    await build(binaryPath);
    return { binaryPath, stagedBinaryPath: binaryPath };
  }

  const stagedBinaryPath = path.join(outDir, `.${binaryName}.staging`);
  let published = false;
  await fs.rm(binaryPath, { force: true });
  await fs.rm(stagedBinaryPath, { force: true });
  try {
    await build(stagedBinaryPath);
    await fs.rename(stagedBinaryPath, binaryPath);
    published = true;
    return { binaryPath, stagedBinaryPath };
  } finally {
    if (!published) {
      try {
        await fs.rm(stagedBinaryPath, { force: true });
      } catch (cleanupError) {
        process.stderr.write(
          `[build-static] Failed to remove staged ${stagedBinaryPath}: `
          + `${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`,
        );
      }
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await assertHostOrExplicitBinary(args.target);
  // Before the bundle build, so a too-old Node fails in seconds, not minutes.
  await assertEmbeddedNodeVersion(process.env.ADE_STATIC_NODE_BINARY || process.execPath, args.target);
  await fs.mkdir(args.outDir, { recursive: true });
  const runtimeVersion = await resolveRuntimeVersion();
  process.env.ADE_CLI_VERSION = runtimeVersion;

  if (!args.skipBuild) {
    process.env.ADE_SEA_BUILD = "1";
    if (process.platform === "win32") {
      const npmCli = process.env.npm_execpath
        || path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
      await run(process.execPath, [npmCli, "run", "build"]);
    } else {
      await run("npm", ["run", "build"]);
    }
  }

  const workDir = path.join(args.outDir, ".sea", args.target);
  const sentryDir = path.join(args.outDir, ".sentry", args.target);
  await fs.rm(workDir, { recursive: true, force: true });
  await fs.rm(sentryDir, { recursive: true, force: true });
  await fs.mkdir(workDir, { recursive: true });
  const seaEntryPath = await writeSeaEntry(workDir, sentryDir);
  const sourceNodeBinary = process.env.ADE_STATIC_NODE_BINARY || process.execPath;
  await assertSeaCapableNodeBinary(sourceNodeBinary);
  // The SEA Node writes its own blob below, so this step has to run that Node
  // here. The code cache in it only fits the V8 build that wrote it.
  if (sourceNodeBinary !== process.execPath && !canExecuteTarget(args.target)) {
    throw new Error(
      `Cannot run the ${args.target} Node (${sourceNodeBinary}) on ${currentTarget()} to write the SEA blob.`
        + (args.target === "darwin-x64" ? " Install Rosetta 2: softwareupdate --install-rosetta --agree-to-license." : ""),
    );
  }

  const seaConfigPath = path.join(workDir, "sea-config.json");
  const blobPath = path.join(workDir, "ade.blob");
  const seaConfig = {
    main: seaEntryPath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    // The compiled code of the CLI, saved in the blob: a command starts in
    // about a quarter of the time, with nothing written on the person's disk.
    // Node checks it at start and compiles as before when it does not fit.
    // Off for darwin-x64, which is built on Apple Silicon through Rosetta.
    useCodeCache: args.target !== "darwin-x64",
    useSnapshot: false,
    // Node 24's V8 sizes the young generation by the machine's memory, which
    // left an idle brain ~55 MB larger than on Node 22. 16 MB is Node 22's
    // cap; collection cost is unchanged from the Node 22 runtime. An older
    // Node ignores the field.
    execArgv: ["--max-semi-space-size=16"],
    // Worker bundles the runtime starts from its own bytes, since no file sits
    // beside the executable: `sea.getAsset(<name>)` reads them on demand
    // (`providerInlineImageWorkerPool.ts`, `lib/sdkWorkerLoader.ts`), keeping
    // them out of `cli-sea.cjs` parse/heap overhead on normal CLI/brain starts.
    assets: {
      "providerInlineImageWorker.cjs": path.join(packageRoot, "dist", "providerInlineImageWorker.cjs"),
      "copilotSdkWorker.cjs": path.join(packageRoot, "dist", "copilotSdkWorker.cjs"),
      "droidSdkWorker.cjs": path.join(packageRoot, "dist", "droidSdkWorker.cjs"),
      "piSdkWorker.cjs": path.join(packageRoot, "dist", "piSdkWorker.cjs"),
    },
  };
  await fs.writeFile(seaConfigPath, `${JSON.stringify(seaConfig, null, 2)}\n`, "utf8");
  // A V8 flag in NODE_OPTIONS here would make a code cache that no person's `daex` accepts.
  await run(sourceNodeBinary, ["--experimental-sea-config", seaConfigPath], { env: { ...process.env, NODE_OPTIONS: "" } });

  const binaryName = `ade-${args.target}${args.target.startsWith("win32-") ? ".exe" : ""}`;
  let nativeArchivePath = null;
  const nativeStagingRoot = path.join(args.outDir, `ade-${args.target}.native`);
  const shouldRemoveNativeStaging = !args.skipNativeDeps && process.env.ADE_KEEP_NATIVE_RUNTIME_STAGING !== "1";

  let binaryPath;
  try {
    ({ binaryPath } = await runStaticBinaryStaging({
      target: args.target,
      outDir: args.outDir,
      binaryName,
      build: async (targetBinaryPath) => {
        await fs.copyFile(sourceNodeBinary, targetBinaryPath);
        await fs.chmod(targetBinaryPath, 0o755);
        await removeSignatureIfNeeded(targetBinaryPath);

        // Official darwin-x64 Node 24.24+ leaves only 128 B of Mach-O load-command
        // slack, causing postject (152 B) to shift __TEXT/__DATA and break TLS and
        // chained fixups. Reclaim 40 B of empty optional metadata before postject
        // when slack < 168 B (152 B NODE_SEA + 16 B LC_CODE_SIGNATURE); no-op when
        // sufficient slack already exists.
        if (args.target === "darwin-x64") {
          const preflight = await prepareDarwinX64MachOForPostject(targetBinaryPath);
          if (preflight.compacted) {
            process.stdout.write(
              `[build-static] Freed ${preflight.bytesFreed} B darwin-x64 Mach-O header slack `
              + `(${preflight.slackBefore} B -> ${preflight.slackAfter} B): `
              + `${preflight.changes.join(", ")}.\n`,
            );
          }
        }

        const postjectArgs = [
          targetBinaryPath,
          "NODE_SEA_BLOB",
          blobPath,
          "--sentinel-fuse",
          fuse,
        ];
        if (args.target.startsWith("darwin-")) {
          postjectArgs.push("--macho-segment-name", "NODE_SEA");
        }
        if (process.platform === "win32") {
          await run(process.execPath, [path.join(packageRoot, "node_modules", "postject", "dist", "cli.js"), ...postjectArgs]);
        } else {
          await run(path.join(packageRoot, "node_modules", ".bin", "postject"), postjectArgs);
        }
        if (args.target === "darwin-x64") {
          const verified = await verifyDarwinX64MachONoRelocation(sourceNodeBinary, targetBinaryPath);
          process.stdout.write(
            `[build-static] Verified darwin-x64 Mach-O layout unchanged across `
            + `${verified.verifiedSectionCount} original sections `
            + `(${verified.remainingSlack} B slack remaining for codesign).\n`,
          );
        }
        await adHocSignIfNeeded(targetBinaryPath, args.target === "darwin-x64" ? binaryName : undefined);

        if (!args.skipNativeDeps) {
          await run(process.execPath, [
            path.join(packageRoot, "scripts", "package-native-deps.mjs"),
            "--target",
            args.target,
            "--out-dir",
            args.outDir,
          ], {
            env: {
              ...process.env,
              ADE_KEEP_NATIVE_RUNTIME_STAGING: "1",
            },
          });
          nativeArchivePath = path.join(args.outDir, `ade-${args.target}.native.tar.gz`);
        }

        await assertStaticRuntimeVersion(targetBinaryPath, runtimeVersion, args.target, args.skipNativeDeps ? null : nativeStagingRoot);
      },
    }));
  } finally {
    if (shouldRemoveNativeStaging) {
      await fs.rm(nativeStagingRoot, { recursive: true, force: true });
    }
    if (process.env.ADE_KEEP_STATIC_RUNTIME_STAGING !== "1") {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }

  process.stdout.write(`${JSON.stringify({
    target: args.target,
    binaryPath,
    nativeArchivePath,
  }, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[build-static] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
