import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sharedPath = fileURLToPath(import.meta.url);

export const repoRoot = path.resolve(path.dirname(sharedPath), "..");

function shortHash(value, length) {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

/** Keeps one Windows account's dev pipes apart from another's. */
function windowsUserHash(env) {
  const userIdentity = [
    env.USERDOMAIN?.trim(),
    env.USERNAME?.trim() || os.userInfo().username.trim(),
  ].filter(Boolean).join("\\").toLowerCase();
  return shortHash(userIdentity || "unknown-user", 12);
}

/** Where a dev launch listens without `--socket`: `/tmp/ade-runtime-<name>.sock`, and on Windows this account's pipe of that name. */
function standardSocketPath(name, platform, env) {
  if (platform !== "win32") return `/tmp/ade-runtime-${name}.sock`;
  return `\\\\.\\pipe\\ade-runtime-${name}-${windowsUserHash(env)}`;
}

export function resolveDefaultDevSocketPath(platform = process.platform, env = process.env) {
  return standardSocketPath("dev", platform, env);
}

/** The default dev socket's `--first-run` twin. */
export function resolveDefaultFirstRunSocketPath(platform = process.platform, env = process.env) {
  return standardSocketPath("first-run", platform, env);
}

const validDefaultRoles = new Set(["cto", "orchestrator", "agent", "external", "evaluator"]);

export function resolveDevRuntimeStartupTimeoutMs(
  platform = process.platform,
) {
  // A freshly rebuilt CLI can spend more than ten seconds in Windows Defender
  // inspection before Node reaches server.listen(). Do not kill a healthy
  // runtime during that first-start window.
  return platform === "win32" ? 30_000 : 10_000;
}

function normalizeDefaultRole(value, fallback = null) {
  const candidate = typeof value === "string" ? value.trim() : "";
  return validDefaultRoles.has(candidate) ? candidate : fallback;
}

/**
 * The install folder Git Bash puts in front of an argument that starts with
 * one `/`: `/pipe/x` reaches Node as `C:/Program Files/Git/pipe/x`. Matched by
 * name wherever Git, MSYS2 or Cygwin is installed (Scoop adds a version or
 * `current` folder), and only in front of a folder of theirs, so a checkout
 * kept under `C:/git` is not mistaken for one.
 */
const MSYS_FOLDER = String.raw`/(?=(?:usr/)?(?:[.?]/)?(?:pipe|tmp|var|run|home|opt)/)`;
const MSYS_ROOT = new RegExp(String.raw`^[a-z]:/(?:.*/)?(?:(?:portable|min)?git|msys(?:2|32|64)?|cygwin(?:64)?)(?:-[^/]+)?(?:/current|/v?\d[^/]*)?${MSYS_FOLDER}`, "i");
const STARTS_IN_MSYS_FOLDER = new RegExp(`^${MSYS_FOLDER}`, "i");
/**
 * What is left of `\\\\.\\pipe\\x` once a shell has eaten or swapped its slashes and
 * the install folder is off: `usr/` counts only at the start, so a checkout with
 * a `usr/pipe` folder deeper down keeps its path.
 */
const MANGLED_PIPE = /^(?:[a-z]:\/|\/+)(?:usr\/)?(?:([.?])\/+)?pipe\/+([^/].*)$/i;
/** A folder of an install, under its root: what the shell's own variables name. */
const MSYS_SUBFOLDER = /\/(?:(?:usr\/)?(?:bin|cmd)|usr|(?:mingw|ucrt|clang|clangarm)(?:32|64))$/i;

/** The install folders the shell itself names. Its other variables hold Unix paths (`/mingw64`), which say nothing here. */
function msysRoots(env) {
  const slashed = (dir) => dir?.trim().replace(/\\/g, "/").replace(/\/+$/, "") ?? "";
  return [
    // Git's `bash.exe`, `msys2_shell.cmd`, and MSYS2's own setup.
    env.EXEPATH, env.WD, env.MSYS2_ROOT, env.MSYSTEM_PREFIX,
    ...(env.PATH ?? env.Path ?? "").split(";").filter((dir) => /\/usr\/bin$/i.test(slashed(dir))),
  ].map((dir) => slashed(dir).replace(MSYS_SUBFOLDER, "")).filter((root) => /^[a-z]:\/./i.test(root));
}

/** `value` without the install folder in front: the one the shell itself names, or one that goes by a known name. */
function withoutMsysRoot(value, env) {
  for (const root of msysRoots(env)) {
    if (!value.toLowerCase().startsWith(`${root.toLowerCase()}/`)) continue;
    const rest = value.slice(root.length);
    if (STARTS_IN_MSYS_FOLDER.test(rest)) return rest;
  }
  return value.replace(MSYS_ROOT, "/");
}

/** `value` as the `/tmp/…` path it was typed as, when it is in a folder Git Bash or Node maps `/tmp` to. */
function withUnixTempFolder(value, env) {
  const temps = [env.TEMP, env.TMP].filter((dir) => dir?.trim())
    .map((dir) => `${dir.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}/`);
  const known = temps.find((dir) => value.startsWith(dir))
    ?? /^[a-z]:\/(?:tmp|users\/[^/]+\/appdata\/local\/temp)\//.exec(value)?.[0];
  return known ? `/tmp/${value.slice(known.length)}` : value;
}

/** Twin: apps/desktop/src/shared/namedPipePath.ts, which says what this repairs. The dev scripts load no TypeScript. */
function restoreNamedPipePath(value, platform) {
  const lost = /^\\([.?])(?:[\\/]pipe[\\/]|pipe[\\/]?)([^\\/].*)$/i.exec(value)
    ?? (platform === "win32" ? /^\/([.?])\/pipe\/([^\\/].*)$/i.exec(value) : null);
  return lost ? `\\\\${lost[1]}\\pipe\\${lost[2]}` : value;
}

/** One spelling for each pipe: Windows takes either slash in a name, and drops one at its end. */
function namedPipe(host, name) {
  return `\\\\${host}\\pipe\\${name.replace(/\//g, "\\").replace(/\\+$/, "")}`;
}

/**
 * The named pipe a Windows dev launch listens on. Windows cannot listen on a
 * file path (`EACCES`), so a Unix-style one, like the documented
 * `/tmp/ade-runtime-<lane>.sock`, becomes a pipe named after it: the same one
 * for every dev command and every shell, whatever that shell did to the path.
 * A standard socket spelled out is the one a launch without `--socket` uses.
 */
function resolveWindowsDevPipe(candidate, env) {
  const typed = withoutMsysRoot(candidate.replace(/\\/g, "/"), env);
  const pipe = MANGLED_PIPE.exec(typed);
  if (pipe) return namedPipe(pipe[1] ?? ".", pipe[2]);
  const absolute = typed.startsWith("/") ? typed : path.win32.resolve(typed).replace(/\\/g, "/");
  const socketFile = withUnixTempFolder(path.posix.normalize(absolute).toLowerCase(), env);
  const standard = /^\/tmp\/ade-runtime-(dev|first-run)\.sock$/.exec(socketFile)?.[1];
  if (standard) return standardSocketPath(standard, "win32", env);
  const slug = path.posix.basename(socketFile, ".sock")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^ade-runtime-/, "")
    .slice(0, 80) || "socket";
  return `\\\\.\\pipe\\ade-runtime-${windowsUserHash(env)}-${slug}-${shortHash(socketFile, 8)}`;
}

/** `platform` and `env` are parameters so any host can test the Windows rules. */
export function resolveDevSocketPath(rawSocketPath = null, platform = process.platform, env = process.env) {
  const candidate = restoreNamedPipePath(rawSocketPath?.trim()
    || env.ADE_DEV_RUNTIME_SOCKET_PATH?.trim()
    || resolveDefaultDevSocketPath(platform, env), platform);
  // The CLI and the app look for `tcp://` in lower case.
  if (isTcpSocketPath(candidate)) return candidate.replace(/^tcp/i, "tcp");
  const pipe = /^\\\\([.?])\\pipe\\+([^\\/].*)$/i.exec(candidate);
  if (pipe) return namedPipe(pipe[1], pipe[2]);
  return platform === "win32" ? resolveWindowsDevPipe(candidate, env) : path.posix.resolve(candidate);
}

export function resolvePrimaryProjectRoot(candidateRoot = repoRoot) {
  const resolved = path.resolve(candidateRoot);
  const parts = resolved.split(path.sep);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i] !== ".ade" || parts[i + 1] !== "worktrees" || !parts[i + 2]) continue;
    const rootParts = parts.slice(0, i);
    const projectRoot = rootParts.length === 0 ? path.sep : rootParts.join(path.sep);
    return path.resolve(projectRoot);
  }
  return resolved;
}

export function resolveProjectRoot(rawProjectRoot = null) {
  const explicit = rawProjectRoot?.trim() || process.env.ADE_PROJECT_ROOT?.trim();
  if (explicit) return path.resolve(explicit);
  return resolvePrimaryProjectRoot(repoRoot);
}

export function resolveWorkspaceRoot(rawWorkspaceRoot = null) {
  return path.resolve(rawWorkspaceRoot?.trim() || process.env.ADE_WORKSPACE_ROOT?.trim() || repoRoot);
}

export function cliPath() {
  return path.join(repoRoot, "apps", "ade-cli", "dist", "cli.cjs");
}

function newestMtimeMs(rootPath) {
  let newest = 0;
  const stack = [rootPath];
  while (stack.length) {
    const current = stack.pop();
    if (!current) continue;
    let stat;
    try {
      stat = fs.statSync(current);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      const name = path.basename(current);
      if (name === "node_modules" || name === "dist" || name === ".git") continue;
      for (const child of fs.readdirSync(current)) {
        stack.push(path.join(current, child));
      }
      continue;
    }
    if (stat.isFile()) newest = Math.max(newest, stat.mtimeMs);
  }
  return newest;
}

function oldestMtimeMs(paths) {
  let oldest = Number.POSITIVE_INFINITY;
  for (const candidate of paths) {
    try {
      oldest = Math.min(oldest, fs.statSync(candidate).mtimeMs);
    } catch {
      return 0;
    }
  }
  return Number.isFinite(oldest) ? oldest : 0;
}

export function isRuntimeCliBuildFresh() {
  const packageRoot = path.join(repoRoot, "apps", "ade-cli");
  const desktopRoot = path.join(repoRoot, "apps", "desktop");
  const distMtime = oldestMtimeMs([
    cliPath(),
    path.join(packageRoot, "dist", "bootstrap.cjs"),
    path.join(packageRoot, "dist", "adeRpcServer.cjs"),
  ]);
  if (distMtime <= 0) return false;
  const sourceMtime = Math.max(
    newestMtimeMs(path.join(packageRoot, "src")),
    newestMtimeMs(path.join(packageRoot, "scripts")),
    newestMtimeMs(path.join(desktopRoot, "src", "main")),
    newestMtimeMs(path.join(desktopRoot, "src", "shared")),
    ...[
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "tsup.config.ts",
    ].map((file) => newestMtimeMs(path.join(packageRoot, file))),
    ...[
      "package.json",
      "package-lock.json",
      "tsconfig.json",
    ].map((file) => newestMtimeMs(path.join(desktopRoot, file))),
  );
  return distMtime >= sourceMtime;
}

export function resolveDevAppVersion() {
  const override = process.env.ADE_CLI_VERSION?.trim();
  if (override) return override;
  try {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "apps", "desktop", "package.json"), "utf8"),
    );
    const version = typeof packageJson.version === "string" ? packageJson.version.trim() : "";
    if (version) return version;
  } catch {
    // Fall through to the placeholder used by source-only CLI builds.
  }
  return "0.0.0";
}

export function computeRuntimeBuildHash() {
  try {
    return createHash("sha256").update(fs.readFileSync(cliPath())).digest("hex");
  } catch {
    return null;
  }
}

function runtimeBuildEnv() {
  const buildHash = computeRuntimeBuildHash();
  return buildHash ? { ADE_RUNTIME_BUILD_HASH: buildHash } : {};
}

function quoteWindowsCmdArg(value) {
  let quoted = "\"";
  let backslashes = 0;
  for (const char of String(value).replace(/%/g, "%%")) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === "\"") {
      quoted += "\\".repeat(backslashes * 2);
      quoted += "\"\"";
    } else {
      quoted += "\\".repeat(backslashes);
      quoted += char;
    }
    backslashes = 0;
  }
  quoted += "\\".repeat(backslashes * 2);
  quoted += "\"";
  return quoted;
}

export function resolveDevSpawnInvocation(
  command,
  args,
  env = process.env,
  platform = process.platform,
) {
  const extension = platform === "win32"
    ? path.win32.extname(command).toLowerCase()
    : "";
  if (platform !== "win32" || (extension !== ".cmd" && extension !== ".bat")) {
    return { command, args, windowsVerbatimArguments: false };
  }
  return {
    command: env.ComSpec?.trim() || "cmd.exe",
    args: [
      "/d",
      "/s",
      "/c",
      `"${[command, ...args].map(quoteWindowsCmdArg).join(" ")}"`,
    ],
    windowsVerbatimArguments: true,
  };
}

/**
 * The spawn for a detached dev command: `dev-detached.mjs` on macOS and Linux,
 * `dev-console-host.mjs` inside its hidden console on Windows. On Windows a
 * bare `npm` is `npm.cmd`, which `spawn` cannot find without a shell, so `npm`
 * goes through `resolveNpmInvocation` and any other `.cmd`/`.bat` through
 * `resolveDevSpawnInvocation`.
 */
export function resolveDetachedDevInvocation(command, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const resolved = command === "npm"
    ? { windowsVerbatimArguments: false, ...resolveNpmInvocation(args, { ...options, platform, env }) }
    : resolveDevSpawnInvocation(command, args, env, platform);
  return { ...resolved, windowsHide: true };
}

/**
 * Windows: start a long-lived dev process detached, but inside a hidden console
 * (see `dev-console-host.mjs`), with its output appended to `logPath` (or
 * dropped when it is null). A plain `detached: true` spawn leaves the process
 * with no console, and every console program under it then opens a visible
 * Windows Terminal window. The returned child is the host: its pid roots the
 * command's tree and it exits with the command's exit code. With `reportPid` it
 * also sends one message, `{ pid }`, naming the command itself.
 */
export function spawnWithHiddenConsole(command, args, { logPath = null, cwd = undefined, env = process.env, reportPid = false } = {}) {
  return spawn(process.execPath, [path.join(repoRoot, "scripts", "dev-console-host.mjs"), logPath ?? "-", command, ...args], {
    cwd,
    env,
    detached: true,
    stdio: reportPid ? ["ignore", "ignore", "ignore", "ipc"] : "ignore",
    windowsHide: true,
  });
}

/** An error for work a launcher was told to stop, which is not a failure to report. */
function interruptedError(what) {
  return Object.assign(new Error(`${what} was stopped.`), { code: "ADE_DEV_INTERRUPTED" });
}

export function isInterrupted(error) {
  return error?.code === "ADE_DEV_INTERRUPTED";
}

/** What this process started and still waits for: the commands in `run`, and a brain that has not answered yet. */
const waitedFor = new Set();

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
/** One Ctrl+C can arrive twice: the terminal tells every process, and npm passes its own on. */
const SAME_PRESS_MS = 500;

/**
 * Runs `work(signal)` until it ends or somebody stops this process. App Control
 * stops an app with SIGINT, then SIGTERM, then closes its terminal (SIGHUP), so
 * each counts. The first aborts `signal`: the work ends what it started, in
 * order, and cleans up. A second means now: what is still waited for is killed,
 * `leaveNow` does the cleanup that cannot be skipped, and the process exits.
 */
export async function runUntilInterrupted(work, { leaveNow, events = process, exit = process.exit } = {}) {
  const controller = new AbortController();
  let last = null;
  const stop = (name) => {
    const at = performance.now();
    if (last?.name === name && at - last.at < SAME_PRESS_MS) return;
    last = { name, at };
    if (!controller.signal.aborted) {
      controller.abort();
      return;
    }
    try {
      for (const child of waitedFor) killSpawnedTree(child);
      leaveNow?.();
    } finally {
      exit(130);
    }
  };
  const listeners = STOP_SIGNALS.map((name) => [name, () => stop(name)]);
  for (const [name, listener] of listeners) events.on(name, listener);
  try {
    return await work(controller.signal);
  } catch (error) {
    // Whatever a stop broke on the way is part of the stop.
    if (!controller.signal.aborted || isInterrupted(error)) throw error;
    throw Object.assign(interruptedError("The launch"), { cause: error });
  } finally {
    for (const [name, listener] of listeners) events.off(name, listener);
  }
}

/** How long a command gets to end by itself (Electron closes its windows) before it is killed. */
const COMMAND_STOP_GRACE_MS = 5_000;

/** How much later than a command it runs this process can hear of the same Ctrl+C. */
const SIGNAL_LAG_MS = 250;

/** Resolves when `signal` aborts, or once it would have for a Ctrl+C that has already happened. */
function abortOrLag(signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, SIGNAL_LAG_MS);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/** `signal` ends the command and everything under it; the promise rejects once they are gone. */
export function run(command, args, extraEnv = {}, { signal = null, graceMs = COMMAND_STOP_GRACE_MS } = {}) {
  const label = `${command} ${args.join(" ")}`;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) throw interruptedError(label);
    // Every dev child — the brain AND the desktop — starts from the sanitized
    // parent env. An ADE chat that launches this script carries
    // ADE_CHAT_SESSION_ID / ADE_DEFAULT_ROLE=agent; a desktop that inherits
    // them connects to the brain as a session-bound agent, and every user-only
    // action ("limited to user clients", "requires elevated role") fails.
    const env = { ...sanitizeParentEnvForDevRuntime(process.env), ...extraEnv };
    const invocation = resolveDevSpawnInvocation(command, args, env);
    const child = spawn(invocation.command, invocation.args, {
      cwd: repoRoot,
      env,
      stdio: "inherit",
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    let stopping = null;
    const stop = () => {
      stopping = terminateSpawnedTree(child, { graceMs });
    };
    const ended = () => {
      waitedFor.delete(child);
      signal?.removeEventListener("abort", stop);
    };
    waitedFor.add(child);
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", (error) => {
      ended();
      reject(error);
    });
    child.once("exit", async (code, exitSignal) => {
      const wasStopped = signal !== null && STOP_SIGNALS.includes(exitSignal);
      // A Ctrl+C reaches the command as well, and it can be gone before this process is told.
      if (signal && !stopping && !wasStopped && code !== 0) await abortOrLag(signal);
      // What is under the command can outlast it.
      await stopping?.catch(() => {});
      ended();
      if (stopping || wasStopped) {
        reject(interruptedError(label));
        return;
      }
      if (exitSignal) {
        reject(new Error(`${label} exited with signal ${exitSignal}.`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`${label} exited with code ${code}.`));
        return;
      }
      resolve();
    });
  });
}

export function resolveNpmInvocation(
  args,
  options = {},
) {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const pathExists = options.pathExists ?? fs.existsSync;
  if (platform !== "win32") {
    return { command: "npm", args };
  }

  // `path.win32`, not the host's `path`: this branch describes Windows layout,
  // and on a POSIX host the generic module resolves `C:\\...\\node.exe` to the
  // directory "." — so the candidates it built could never match a real
  // Windows install, and the injected-platform test that is supposed to guard
  // this failed everywhere except Windows itself.
  const winPath = path.win32;
  const candidates = [
    env.npm_execpath?.trim(),
    winPath.join(winPath.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    winPath.join(winPath.dirname(execPath), "node_modules", "corepack", "dist", "npm.js"),
  ].filter(Boolean);
  const npmCliPath = candidates.find((candidate) => pathExists(candidate));
  if (!npmCliPath) {
    throw new Error(
      `Unable to resolve npm's JavaScript entry point beside ${execPath}. Reinstall Node.js/npm or set npm_execpath.`,
    );
  }
  return {
    command: execPath,
    args: [npmCliPath, ...args],
  };
}

export function runNpm(args, extraEnv = {}, options = {}) {
  const invocation = resolveNpmInvocation(args, {
    env: { ...process.env, ...extraEnv },
  });
  return run(invocation.command, invocation.args, extraEnv, options);
}

export async function buildRuntimeCli(skipRuntimeBuild = false, options = {}) {
  if (skipRuntimeBuild) return;
  process.stdout.write("[ade] building runtime CLI\n");
  await runNpm(["--prefix", "apps/ade-cli", "run", "build"], {
    ADE_CLI_VERSION: resolveDevAppVersion(),
    // Keeps this bundle's Sentry client off, wherever it is copied to (`apps/ade-cli/tsup.config.ts`).
    ADE_CLI_DEV_BUILD: "1",
  }, options);
}

export async function buildRuntimeCliForDevClient(skipRuntimeBuild, socketPath, options = {}) {
  if (skipRuntimeBuild) return;
  if (isRuntimeCliBuildFresh() && await canConnectToSocket(socketPath)) {
    process.stdout.write("[ade] dev runtime is already listening and CLI build is fresh; skipping runtime CLI rebuild\n");
    return;
  }
  await buildRuntimeCli(false, options);
}

export async function assertRuntimeFresh(socketPath, projectRoot = null) {
  const info = await getRuntimeInfo(socketPath);
  const mismatch = runtimeMismatchReason(info, { projectRoot });
  if (!mismatch) return;
  throw new Error(
    `The dev runtime at ${socketPath} is stale (${mismatch}). Restart it with npm run dev:runtime or use auto mode so ADE can restart it.`,
  );
}

function createSocket(socketPath) {
  if (isTcpSocketPath(socketPath)) {
    const parsed = new URL(socketPath);
    return net.createConnection({ host: parsed.hostname, port: Number(parsed.port) });
  }
  return net.createConnection(socketPath);
}

function isTcpSocketPath(socketPath) {
  return /^tcp:\/\//i.test(socketPath);
}

export function canAutoStartRuntime(socketPath) {
  if (!isTcpSocketPath(socketPath)) return true;
  try {
    const parsed = new URL(socketPath);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost"
      || host === "127.0.0.1"
      || host === "::1"
      || host === "[::1]"
      || host === "0.0.0.0";
  } catch {
    return false;
  }
}

function readRuntimeInfo(value) {
  const runtimeInfo =
    value && typeof value === "object" && !Array.isArray(value)
      ? value.runtimeInfo
      : null;
  if (!runtimeInfo || typeof runtimeInfo !== "object" || Array.isArray(runtimeInfo)) {
    return { version: null, buildHash: null, pid: null };
  }
  const version = typeof runtimeInfo.version === "string" && runtimeInfo.version.trim()
    ? runtimeInfo.version.trim()
    : null;
  const buildHash = typeof runtimeInfo.buildHash === "string" && runtimeInfo.buildHash.trim()
    ? runtimeInfo.buildHash.trim()
    : null;
  const defaultRole = typeof runtimeInfo.defaultRole === "string" && runtimeInfo.defaultRole.trim()
    ? runtimeInfo.defaultRole.trim()
    : null;
  const projectRoot = typeof runtimeInfo.projectRoot === "string" && runtimeInfo.projectRoot.trim()
    ? path.resolve(runtimeInfo.projectRoot.trim())
    : null;
  const pid = Number.isInteger(runtimeInfo.pid) ? runtimeInfo.pid : null;
  return { version, buildHash, defaultRole, projectRoot, pid };
}

export function jsonRpcRequestSequence(socketPath, requests, options = {}) {
  const timeoutMs = options.timeoutMs ?? 2000;
  const allowCloseBeforeResponse = options.allowCloseBeforeResponse === true;
  return new Promise((resolve, reject) => {
    const socket = createSocket(socketPath);
    let buffer = "";
    let connected = false;
    let settled = false;
    let nextId = 1;
    let requestIndex = 0;
    let activeRequest = null;
    let lastResult = null;
    const timer = setTimeout(() => {
      const label = activeRequest?.method ?? requests[requestIndex]?.method ?? "request";
      finish(new Error(`Timed out waiting for ADE dev runtime ${label} response at ${socketPath}.`));
    }, timeoutMs);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const sendNext = () => {
      const request = requests[requestIndex];
      if (!request) {
        finish(null, lastResult);
        return;
      }
      const id = nextId;
      nextId += 1;
      activeRequest = { id, method: request.method };
      const payload = {
        jsonrpc: "2.0",
        id,
        method: request.method,
        ...(request.params !== undefined ? { params: request.params } : {}),
      };
      socket.write(`${JSON.stringify(payload)}\n`, "utf8", (error) => {
        if (error) finish(error);
      });
    };
    socket.once("connect", () => {
      connected = true;
      sendNext();
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const lineEnd = buffer.indexOf("\n");
        if (lineEnd === -1) return;
        const line = buffer.slice(0, lineEnd).trim();
        buffer = buffer.slice(lineEnd + 1);
        if (!line) continue;
        let response;
        try {
          response = JSON.parse(line);
        } catch {
          finish(new Error(`ADE dev runtime returned invalid JSON-RPC response: ${line}`));
          return;
        }
        if (!response || typeof response !== "object" || response.id !== activeRequest?.id) continue;
        if (response.error) {
          const message =
            response.error && typeof response.error === "object" && typeof response.error.message === "string"
              ? response.error.message
              : `ADE dev runtime rejected ${activeRequest.method}.`;
          finish(new Error(message));
          return;
        }
        try {
          requests[requestIndex].accept?.(response.result);
        } catch (error) {
          finish(error);
          return;
        }
        lastResult = response.result;
        requestIndex += 1;
        activeRequest = null;
        sendNext();
      }
    });
    socket.once("close", () => {
      if (allowCloseBeforeResponse && connected) {
        finish(null, lastResult);
        return;
      }
      const label = activeRequest?.method ?? requests[requestIndex]?.method ?? "request";
      finish(new Error(`ADE dev runtime socket closed before ${label} completed.`));
    });
    socket.once("error", (error) => finish(error));
  });
}

export function jsonRpcRequest(socketPath, method, params, options = {}) {
  return jsonRpcRequestSequence(socketPath, [{ method, params }], options);
}

function launcherInitializeParams(clientName) {
  return {
    protocolVersion: "2025-06-18",
    clientInfo: { name: clientName, version: resolveDevAppVersion() },
    identity: {
      role: "external",
      callerId: `${clientName}:${process.pid}`,
      computerUsePolicy: {
        mode: "auto",
        allowLocalFallback: false,
        retainArtifacts: true,
      },
    },
  };
}

async function getRuntimeInfo(socketPath, options = {}) {
  const result = await jsonRpcRequest(
    socketPath,
    "ade/initialize",
    launcherInitializeParams("ade-dev-launcher"),
    options,
  );
  return readRuntimeInfo(result);
}

/** `pid`, or an error unless the brain on `socketPath` is that process. Only asks: a brain that is not ours keeps running. */
export async function assertRuntimeProcess(socketPath, pid, options = {}) {
  const info = await getRuntimeInfo(socketPath, options);
  if (pid && info.pid === pid) return pid;
  throw new Error(`Another brain (pid ${info.pid ?? "unknown"}) took ${socketPath} first. It was left alone; start again.`);
}

export function runtimeMismatchReason(info, expected = {}) {
  const expectedVersion = resolveDevAppVersion();
  const expectedBuildHash = computeRuntimeBuildHash();
  // Derived from the SANITIZED parent env — the same transform that produces
  // the daemon's own env (`detachedDevRuntimeEnv`). An agent shell exports
  // ADE_DEFAULT_ROLE=agent, which we strip at spawn, so the daemon correctly
  // reports `cto`; comparing against the raw launcher env would call that a
  // mismatch and restart a healthy daemon on every check.
  const expectedDefaultRole = normalizeDefaultRole(
    sanitizeParentEnvForDevRuntime(expected.parentEnv ?? process.env).ADE_DEFAULT_ROLE,
    "cto",
  );
  const expectedProjectRoot = expected.projectRoot ? path.resolve(expected.projectRoot) : null;
  if (info.version && info.version !== expectedVersion) {
    return `version ${info.version} != ${expectedVersion}`;
  }
  if (expectedBuildHash && info.buildHash !== expectedBuildHash) {
    return info.buildHash
      ? "build hash changed"
      : "build hash missing";
  }
  if (info.defaultRole !== expectedDefaultRole) {
    return `default role ${info.defaultRole ?? "missing"} != ${expectedDefaultRole}`;
  }
  if (expectedProjectRoot && info.projectRoot !== expectedProjectRoot) {
    return `project root ${info.projectRoot ?? "missing"} != ${expectedProjectRoot}`;
  }
  return null;
}

export function canConnectToSocket(socketPath, timeoutMs = 300) {
  return new Promise((resolve) => {
    const socket = createSocket(socketPath);
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function waitForSocket(socketPath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    if (await canConnectToSocket(socketPath, 250)) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ADE dev runtime at ${socketPath}.`);
}

async function waitForSocketToClose(socketPath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await canConnectToSocket(socketPath, 150))) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for stale ADE dev runtime at ${socketPath} to stop.`);
}

/**
 * Stops the brain on `socketPath`. With `pid`, only if it is that process: ours
 * may have died and another taken the socket. One connection asks and then
 * stops, so nothing can take the socket in between.
 */
export async function shutdownRuntime(socketPath, { pid = null } = {}) {
  await jsonRpcRequestSequence(
    socketPath,
    [
      {
        method: "ade/initialize",
        params: launcherInitializeParams("ade-dev-launcher-shutdown"),
        accept: (result) => {
          const owner = readRuntimeInfo(result).pid;
          if (pid && owner !== pid) {
            throw new Error(`The brain at ${socketPath} is now pid ${owner ?? "unknown"}, not ${pid}. It was left running.`);
          }
        },
      },
      { method: "shutdown", params: {} },
    ],
    {
      timeoutMs: 3000,
      allowCloseBeforeResponse: true,
    },
  );
  await waitForSocketToClose(socketPath);
}

/** Where the detached dev daemon's stdout/stderr lands: in the home it runs on. Dev-only, append-only. */
export function devRuntimeLogPath() {
  return path.join(resolveDevAdeHome().home, "runtime", "dev-runtime.out.log");
}

/** Appending forever is fine for a dev log; ~20 MB is where it stops being useful. */
const DEV_RUNTIME_LOG_MAX_BYTES = 20 * 1024 * 1024;

/** Where the installed brain keeps its state, and the only root a dev app shares. */
function defaultAdeHome() {
  return path.join(os.homedir(), ".ade");
}

/** A path as this platform compares it: case-folded on Windows and macOS. */
function pathCompareKey(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

/** The state root this launch will actually use, and whether it is the default. */
export function resolveDevAdeHome() {
  const fallback = defaultAdeHome();
  const home = process.env.ADE_HOME?.trim() || fallback;
  return { home, isDefault: pathCompareKey(home) === pathCompareKey(fallback) };
}

/**
 * One glance at what this dev launch touches and what it leaves alone. Printed
 * before the window opens so a reader (or an agent) never has to guess whether
 * the installed brain is at risk.
 *
 * The state-root line used to say "(shared with the installed brain)"
 * unconditionally. On 2026-09-22 a relaunch inherited
 * `ADE_HOME=~/.ade-alpha` from the shell that ran it, and the report said the
 * alpha root was shared with the installed brain — which is the opposite of
 * true. The PROJECT database follows the project root, so the data is the
 * same; what moves is the machine state — account and credentials, the runtime
 * directory, the machine heartbeat, the socket directory. A dev app on the
 * wrong home therefore looks completely normal, which is why the line now
 * states which of the two roots it is rather than asserting a sharing.
 */
export function printDevIsolationReport(socketPath, projectRoot, { ownsRuntime = false } = {}) {
  const { home, isDefault } = resolveDevAdeHome();
  const requested = process.env.ADE_DEV_RUNTIME_SYNC === "1" ? "ON (ADE_DEV_RUNTIME_SYNC=1)" : "off (--no-sync)";
  // Reusing or attaching to a brain does not change the flags it was started
  // with. Saying "sync off" in that case is how a still-syncing process gets
  // reported as isolated.
  const sync = ownsRuntime
    ? requested
    : `${requested} requested; this launch left the process already on the socket alone`;
  const remoteMachines = process.env.ADE_DEV_REMOTE_AUTOCONNECT === "1"
    ? "AUTO-CONNECT (ADE_DEV_REMOTE_AUTOCONNECT=1): this app will take paired machines from the installed ADE"
    : "only on Connect (the installed ADE keeps its machine connections)";
  // With sync on, the account stores come with it (ADE_DEV_ACCOUNT_STORES is
  // only read with sync off; see bootstrap.ts).
  const requestedAccount = process.env.ADE_DEV_RUNTIME_SYNC === "1"
    ? "REAL, with sync (ADE_DEV_RUNTIME_SYNC=1): your account's settings and vault; saves reach all your machines"
    : process.env.ADE_DEV_ACCOUNT_STORES === "1"
      ? "REAL (ADE_DEV_ACCOUNT_STORES=1): your account's settings and vault, in a folder of this brain's own; saves reach all your machines"
      : "none (sync off): anything saved to the account cannot be tested here";
  // Like sync: the process already on the socket keeps the stores it started with.
  const accountStores = ownsRuntime
    ? requestedAccount
    : `${requestedAccount} — requested; the process already on the socket keeps the account stores it started with`;
  const homeNote = isDefault
    ? "(shared with the installed brain)"
    : "(ADE_HOME override — NOT the installed brain's machine state: different account, runtime dir and heartbeat)";
  process.stdout.write([
    "[ade] dev isolation report",
    `[ade]   state root : ${home} ${homeNote}`,
    `[ade]   dev socket : ${socketPath}`,
    `[ade]   sync       : ${sync}`,
    `[ade]   project    : ${projectRoot ?? "(launcher default)"}`,
    `[ade]   machines   : ${remoteMachines}`,
    `[ade]   account    : ${accountStores}`,
    "[ade]   installed brain: untouched (its own socket, its own sync lease, service never repaired by a dev app)",
    "",
  ].join("\n"));
}

/**
 * Open the dev runtime log for appending, truncating it first when it has
 * grown past the size guard. Returns null when the log cannot be opened — a
 * missing log must never stop the runtime from starting.
 */
function openDevRuntimeLogFd(logPath) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      // A log we cannot stat or truncate is still a log we can append to;
      // never let the size guard cost us the daemon's only startup trace.
      const size = fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
      if (size > DEV_RUNTIME_LOG_MAX_BYTES) fs.truncateSync(logPath, 0);
    } catch {
      // best effort
    }
    // The dev log can carry runtime output; keep it owner-only where the mode
    // is honored (ignored on Windows).
    return fs.openSync(logPath, "a", 0o600);
  } catch {
    return null;
  }
}

/**
 * Stop a dev launch that inherited somebody else's state root.
 *
 * `ADE_HOME` is almost never set on purpose for a dev app: the point of the
 * dev app is to drive the machine state the installed brain already has. An
 * inherited one — an alpha shell, a packaged-build shell — produces an app on
 * a different account and runtime directory, which is how one dev brain came
 * to publish the machine heartbeat under the wrong pid. It starts cleanly and
 * says nothing, so it is a refusal rather than a warning.
 *
 * `ADE_DEV_ALLOW_ALT_HOME=1` opts in for the case where a different root IS
 * the point.
 */
export function assertDevAdeHome() {
  const { home, isDefault } = resolveDevAdeHome();
  if (isDefault || process.env.ADE_DEV_ALLOW_ALT_HOME === "1") return;
  throw new Error(
    [
      `ADE_HOME is set to ${home}, which is not the installed brain's state root (${defaultAdeHome()}).`,
      "A dev app on a different root starts cleanly and then carries a different account,",
      "runtime directory and machine heartbeat, so this is refused rather than warned about.",
      "",
      "  unset ADE_HOME && npm run dev:desktop -- --socket <path>",
      "",
      "Set ADE_DEV_ALLOW_ALT_HOME=1 if the other root really is what you want.",
    ].join("\n"),
  );
}

/** Whether a process exists. EPERM means it exists but belongs to someone else. */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Whether the brain already on `socketPath` can serve this launch. One that cannot (an older build, another project) is stopped. */
async function reuseRuntime(socketPath, projectRoot) {
  try {
    const info = await getRuntimeInfo(socketPath);
    const mismatch = runtimeMismatchReason(info, { projectRoot });
    if (!mismatch) return true;
    if (!canAutoStartRuntime(socketPath)) {
      throw new Error(`ADE dev runtime at ${socketPath} is stale (${mismatch}), and only local TCP or Unix-socket runtimes can be auto-started.`);
    }
    process.stdout.write(`[ade] restarting stale dev runtime at ${socketPath} (${mismatch})\n`);
    await shutdownRuntime(socketPath);
  } catch (error) {
    if (await canConnectToSocket(socketPath)) {
      throw error;
    }
  }
  return false;
}

/**
 * Start (or reuse) the dev brain on `socketPath`.
 *
 * `exitWithLauncher` ties a brain this call starts to the calling process: the
 * brain exits when it is gone. `dev:desktop` passes it — its launcher lives for
 * the whole session, Electron restarts included — so an app stopped without a
 * clean signal (App Control closing its terminal) no longer leaves a brain on
 * the shared home. `dev:runtime` does not: that brain is meant to outlive it.
 *
 * `exclusive` reuses and stops nothing: a brain already on the socket, or one
 * that takes it while this call starts its own, is an error and keeps running.
 *
 * `signal` gives up, and ends a brain this call started.
 *
 * Returns whether this call started the brain. If it did, `child` is the process
 * to end (`terminateSpawnedTree`) when the brain does not stop by itself, and with
 * `exclusive`, `pid` lets `shutdownRuntime` stop that brain and no other.
 */
export async function ensureRuntime(socketPath, projectRoot = null, { exitWithLauncher = false, exclusive = false, signal = null } = {}) {
  if (exclusive) {
    if (await canConnectToSocket(socketPath)) {
      throw new Error(`Another brain is already listening at ${socketPath}. It was left alone; this launch needs a socket of its own.`);
    }
  } else if (await reuseRuntime(socketPath, projectRoot)) {
    return { started: false, pid: null, child: null };
  }
  if (signal?.aborted) throw interruptedError("Starting the dev runtime");
  if (!canAutoStartRuntime(socketPath)) {
    throw new Error(`Cannot auto-start ADE dev runtime on remote TCP socket ${socketPath}. Start it with npm run dev:runtime, or use a local TCP/Unix socket for auto mode.`);
  }
  const logPath = devRuntimeLogPath();
  const logFd = openDevRuntimeLogFd(logPath);
  process.stdout.write(
    `[ade] starting dev runtime at ${socketPath}${logFd === null ? "" : ` (log: ${logPath})`}\n`,
  );
  // A dev brain shares ~/.ade with the installed brain and must never compete
  // for the machine-wide sync host lease: on 2026-09-21 one did, the installed
  // brain lost its tunnel, and the agents under it died. ADE_DEV_RUNTIME_SYNC=1
  // opts a dev brain in on purpose.
  const syncArgs = process.env.ADE_DEV_RUNTIME_SYNC === "1" ? [] : ["--no-sync"];
  const runtimeArgs = [cliPath(), "serve", "--socket", socketPath, ...syncArgs];
  const runtimeEnv = {
    ...detachedDevRuntimeEnv(socketPath, projectRoot),
    ...(exitWithLauncher ? { ADE_RUNTIME_PARENT_PID: String(process.pid) } : {}),
  };
  const child = process.platform === "win32"
    // The brain starts console programs all day (git, tailscale, provider
    // CLIs); with no console of its own each one flashed a terminal window.
    ? spawnWithHiddenConsole(process.execPath, runtimeArgs, {
      logPath: logFd === null ? null : logPath,
      cwd: repoRoot,
      env: runtimeEnv,
      reportPid: exclusive,
    })
    : spawn(process.execPath, runtimeArgs, {
      cwd: repoRoot,
      env: runtimeEnv,
      detached: true,
      // Detached means nobody is reading this process's output — without a log
      // file a dev daemon that dies at startup leaves no trace at all.
      stdio: logFd === null ? "ignore" : ["ignore", logFd, logFd],
    });
  if (logFd !== null) {
    // The child owns its dup of the fd now (on Windows the host reopens the path).
    try {
      fs.closeSync(logFd);
    } catch {
      // best effort
    }
  }
  const runtimeExitedBeforeReady = new Promise((_, reject) => {
    child.once("error", (error) => {
      reject(new Error(
        `ADE dev runtime failed to start at ${socketPath}: ${error instanceof Error ? error.message : String(error)}`,
      ));
    });
    child.once("exit", (code, signal) => {
      reject(new Error(
        `ADE dev runtime exited before opening ${socketPath} (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
      ));
    });
    signal?.addEventListener("abort", () => reject(interruptedError("Starting the dev runtime")), { once: true });
  });
  // On Windows `child` is the console host, which names the brain under it.
  const brainPid = exclusive && process.platform === "win32"
    ? new Promise((resolve) => {
      child.once("message", (message) => resolve(message?.pid ?? null));
      child.once("disconnect", () => resolve(null));
    })
    : child.pid;
  child.unref();
  waitedFor.add(child);
  try {
    const ready = waitForStartedRuntime(socketPath, {
      brainPid: exclusive ? brainPid : undefined,
      timeoutMs: resolveDevRuntimeStartupTimeoutMs(),
    });
    const pid = await Promise.race([ready, runtimeExitedBeforeReady]);
    return { started: true, pid, child };
  } catch (error) {
    // The child is detached and unref'd, so a launcher that gives up here used
    // to walk away and leave an immortal brain behind — one per failed dev
    // start, each still signed in and still dialing the relay. Reap what we
    // spawned before surfacing the failure.
    await terminateSpawnedTree(child);
    throw error;
  } finally {
    waitedFor.delete(child);
    // The console host lets go once it has sent the pid. One that could not would keep this process open.
    if (child.connected) child.disconnect();
  }
}

/**
 * Waits for a brain that was just started, all of it within `timeoutMs`: until
 * its socket answers and, when a `brainPid` is given (a pid, or a promise of
 * one), until the brain there says it is that process. Returns the pid, or null.
 */
export async function waitForStartedRuntime(socketPath, { brainPid = undefined, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  await waitForSocket(socketPath, timeoutMs);
  if (brainPid === undefined) return null;
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out waiting to learn which process is the ADE dev runtime at ${socketPath}.`)),
      Math.max(0, deadline - Date.now()),
    );
  });
  let pid;
  try {
    pid = await Promise.race([brainPid, late]);
  } finally {
    clearTimeout(timer);
  }
  return await assertRuntimeProcess(socketPath, pid, { timeoutMs: Math.max(1, deadline - Date.now()) });
}

function isSpawnedAlive(child) {
  return Boolean(child?.pid) && child.exitCode === null && child.signalCode === null;
}

/** Every process and when it started, by pid. Empty where `ps` cannot say. */
function processTable() {
  // One `-o` each: in a list, everything after the first `=` is that column's title.
  const { stdout } = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "lstart="], { encoding: "utf8", timeout: 2_000 });
  const table = new Map();
  for (const line of (stdout ?? "").split("\n")) {
    const [, pid, ppid, startedAt] = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    if (pid) table.set(Number(pid), { ppid: Number(ppid), startedAt });
  }
  return table;
}

/** `rootPid` and every process under it, as pid and start time. */
function treeUnder(rootPid, table) {
  const pids = [rootPid];
  for (const parent of pids) {
    for (const [pid, { ppid }] of table) if (ppid === parent) pids.push(pid);
  }
  return pids.map((pid) => [pid, table.get(pid)?.startedAt]);
}

/** What each child had under it when it was asked to end. A shell or npm can go first and leave the app behind. */
const treesAskedToEnd = new WeakMap();

/** Kills `child`, a process this one spawned, and everything under it, without asking or waiting. */
export function killSpawnedTree(child) {
  if (process.platform === "win32") {
    // By pid, so only while it runs: the system can give the pid of one that ended to somebody else's process.
    if (!isSpawnedAlive(child)) return;
    // For a brain the pid is the console host (`spawnWithHiddenConsole`); /T takes the brain under it.
    const killed = spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (killed.status !== 0) child.kill();
    return;
  }
  const askedToEnd = treesAskedToEnd.get(child) ?? [];
  if (!isSpawnedAlive(child) && askedToEnd.length === 0) return;
  const table = processTable();
  const targets = new Map([...askedToEnd, ...(isSpawnedAlive(child) ? treeUnder(child.pid, table) : [])]);
  for (const [pid, startedAt] of targets) {
    // The same pid with another start time is somebody else's process.
    if (!startedAt || table.get(pid)?.startedAt !== startedAt) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  if (isSpawnedAlive(child)) child.kill("SIGKILL");
}

/** Ends `child`, a process this one spawned, and everything under it. Off Windows it is asked first (SIGTERM). */
export async function terminateSpawnedTree(child, { graceMs = 2_000 } = {}) {
  if (process.platform !== "win32" && isSpawnedAlive(child)) {
    const tree = treeUnder(child.pid, processTable());
    treesAskedToEnd.set(child, tree);
    child.kill("SIGTERM");
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && (isSpawnedAlive(child) || tree.some(([pid]) => pid !== child.pid && isPidAlive(pid)))) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  killSpawnedTree(child);
  treesAskedToEnd.delete(child);
}

/**
 * The built-in-browser bridge socket that pairs with a dev runtime socket.
 *
 * A dev brain and a dev desktop share the machine's ADE home with the live
 * pair, so without this override both resolve the bridge to
 * `<adeHome>/sock/desktop-bridge.sock` — the LIVE desktop's. The bridge server
 * used to unlink that path before listening, which handed the live brain's
 * browser calls to whichever dev desktop started last. Keep every dev bridge
 * next to its own runtime socket instead; the brain reads the same variable
 * (`apps/ade-cli/src/bootstrap.ts`), so the two stay paired.
 *
 * The bridge listens on a local socket or pipe only, so a TCP runtime gets one
 * named after its address.
 */
export function devDesktopBridgeSocketPath(socketPath, platform = process.platform, env = process.env) {
  if (isTcpSocketPath(socketPath)) {
    let endpoint = socketPath.toLowerCase();
    try {
      const { host } = new URL(endpoint);
      if (host) endpoint = host;
    } catch {
      // Not an address Node can dial; its own text still names it.
    }
    // The hash tells apart what the readable part cannot (`a-b` and `a--b`). macOS allows a socket path 103 bytes.
    const address = endpoint.replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return resolveDevSocketPath(`/tmp/ade-runtime-tcp-${address}-${shortHash(endpoint, 8)}-bridge.sock`, platform, env);
  }
  const pipe = /^[\\/]{2}([.?])[\\/]pipe[\\/]+([^\\/].*)$/i.exec(restoreNamedPipePath(socketPath, platform));
  if (pipe) return `${namedPipe(pipe[1], pipe[2])}-bridge`;
  return `${socketPath.replace(/\.sock$/u, "")}-bridge.sock`;
}

export function devRuntimeEnv(socketPath, projectRoot, parentEnv = process.env) {
  return {
    ADE_CLI_VERSION: resolveDevAppVersion(),
    // A dev brain is development to Sentry, PostHog and automatic reports,
    // whatever bundle it runs (`apps/ade-cli/src/sentry/brainBuild.ts`).
    ADE_DEV_BRAIN: "1",
    // Read the role from the SANITIZED parent env: an agent shell exports
    // ADE_DEFAULT_ROLE=agent, and that must never become the dev brain's role.
    ADE_DEFAULT_ROLE: normalizeDefaultRole(
      sanitizeParentEnvForDevRuntime(parentEnv).ADE_DEFAULT_ROLE,
      "cto",
    ),
    ADE_DEV_RUNTIME_SOCKET_PATH: socketPath,
    ADE_RUNTIME_SOCKET_PATH: socketPath,
    ADE_RPC_SOCKET_PATH: socketPath,
    ADE_DESKTOP_BRIDGE_SOCKET_PATH: devDesktopBridgeSocketPath(socketPath),
    ...(projectRoot ? { ADE_PROJECT_ROOT: projectRoot } : {}),
    ...runtimeBuildEnv(),
  };
}

/**
 * Strip the launching agent shell's identity out of an environment before it is
 * handed to the shared dev daemon.
 *
 * The shared dev brain is the desktop/operator runtime, not the agent shell
 * that happened to launch it. If an ADE chat launches this script, carrying
 * its session identity into the daemon makes every desktop RPC connection
 * session-bound and clamps the requested CTO role back to an agent
 * (apps/ade-cli/src/runtimeRoles.ts:78 — any caller context with a
 * chatSessionId downgrades a `cto` default), and an inherited
 * ADE_DEFAULT_ROLE=agent (set for every tracked agent CLI terminal in
 * apps/desktop/src/main/services/pty/ptyService.ts:5758) clamps it outright.
 * That breaks project-wide desktop actions such as importing external
 * sessions. Strip by explicit name — the daemon still needs the rest of the
 * shell env (PATH, HOME, ADE_PERF_RUN_ID, …).
 *
 * Exported because freshness checks must derive what they *expect* the daemon
 * to report from the very same sanitization that produced the daemon's env.
 * Reading `process.env.ADE_DEFAULT_ROLE` directly makes an agent shell expect
 * `agent`, see the (correct) `cto` the daemon reports, and restart a healthy
 * daemon on every `ensureRuntime()` call.
 */
export function sanitizeParentEnvForDevRuntime(parentEnv = process.env) {
  const inherited = { ...parentEnv };
  // A shared dev runtime outlives the terminal or Electron process that
  // launched it. ADE-hosted shells can carry these lifecycle controls from a
  // different runtime; inheriting them makes this detached server disappear
  // as soon as that unrelated parent exits or its idle timer fires.
  delete inherited.ADE_RUNTIME_PARENT_PID;
  delete inherited.ADE_RUNTIME_IDLE_EXIT_MS;
  for (const key of [
    // Identity/role of the launching agent shell.
    "ADE_DEFAULT_ROLE", // ptyService stamps "agent"; the daemon must default to cto
    "ADE_CHAT_SESSION_ID", // session-bound caller context → cto clamped to agent
    "ADE_PARENT_CHAT_SESSION_ID", // spawn lineage of the launching CLI, not the daemon's
    "ADE_SPAWN_KIND", // ditto — would make daemon-launched work look spawned
    "ADE_BROWSER_ACTOR_TOKEN", // browser capability minted for that chat session
    // Orchestration run identity (worker-like callers).
    "ADE_RUN_ID",
    "ADE_STEP_ID",
    "ADE_ATTEMPT_ID",
    "ADE_OWNER_ID",
    // Location binding: the agent shell runs inside a lane worktree; the shared
    // daemon must resolve its project/workspace from its own arguments instead.
    "ADE_LANE_ID",
    "ADE_PROJECT_ROOT",
    "ADE_WORKSPACE_ROOT",
  ]) {
    delete inherited[key];
  }
  for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
    const value = inherited[key]?.trim();
    if (value && isAdeProviderHomePath(value, inherited.ADE_HOME)) delete inherited[key];
  }
  for (const key of PARENT_CLAUDE_SESSION_ENV_KEYS) delete inherited[key];
  return inherited;
}

function isAdeProviderHomePath(dir, adeHome, platform = process.platform) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const comparePath = (value) => caseInsensitive ? value.toLowerCase() : value;
  const resolved = pathApi.resolve(dir);
  if (adeHome?.trim()) {
    const root = pathApi.resolve(adeHome.trim(), "provider-homes");
    const relative = pathApi.relative(comparePath(root), comparePath(resolved));
    if (
      relative
      && relative !== ".."
      && !relative.startsWith(`..${pathApi.sep}`)
      && !pathApi.isAbsolute(relative)
    ) return true;
  }
  const parts = resolved.split(/[\\/]+/u).map(comparePath);
  return parts.some((part, index) => (
    part === "provider-homes"
    && index < parts.length - 1
  ));
}

// Twin: PARENT_CLAUDE_SESSION_ENV_KEYS in apps/desktop/src/shared/parentAgentEnv.ts.
const PARENT_CLAUDE_SESSION_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH",
  "CLAUDE_CODE_STARTUP_FAILURE_RESULTS",
];

/**
 * How long a detached dev brain may sit with no client before it exits.
 *
 * This brain is spawned `detached` on purpose, so it survives the Electron
 * restarts a dev loop is made of. What it must NOT survive is the dev app
 * going away for good: on 2026-09-22 one outlived its window by five hours,
 * still attached to the shared `~/.ade` database, with no owner and nothing
 * anywhere saying it was there. `--no-sync` does not help — that guards the
 * sync lease, not a second writer on the database.
 *
 * Twenty minutes is far longer than any restart and far shorter than a night.
 * The brain already knows how to do this: `ADE_RUNTIME_IDLE_EXIT_MS` drives
 * `monitorRuntimeIdleExit`, which watches live connections and is what a
 * throwaway ephemeral brain uses. Only the launcher path never set it.
 */
const DEV_RUNTIME_IDLE_EXIT_MS = 20 * 60 * 1000;

export function detachedDevRuntimeEnv(
  socketPath,
  projectRoot,
  parentEnv = process.env,
) {
  const inherited = sanitizeParentEnvForDevRuntime(parentEnv);
  return {
    ...inherited,
    // Computed from the sanitized env: the role must not be read back out of
    // the agent shell we just stripped.
    ...devRuntimeEnv(socketPath, projectRoot, inherited),
    // An explicit value wins: a developer debugging a quiet brain can raise or
    // disable the budget (`0`) without editing this file. It is read from its
    // own name, because `ADE_RUNTIME_IDLE_EXIT_MS` is stripped above (an ADE
    // shell can carry another runtime's timer), so reading it from the
    // sanitized env could never see the developer's value.
    ADE_RUNTIME_IDLE_EXIT_MS:
      parentEnv.ADE_DEV_RUNTIME_IDLE_EXIT_MS?.trim()
      || String(DEV_RUNTIME_IDLE_EXIT_MS),
  };
}
