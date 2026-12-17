import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { getPathEnvValue, setPathEnvValue } from "../ai/cliExecutableResolver";
import { killWindowsProcessTree, terminateProcessTreeAsync } from "../shared/processExecution";
import { resolveExpoNodeRuntime, type ExpoNodeRuntime } from "./expoNodeRuntime";

/**
 * Runs a project's Metro dev server (`expo start`) headless, one per key (a
 * lane, a project), and reports what Expo says a phone should open.
 *
 * Three rules from how the Expo CLI behaves:
 *   - No `CI` in the child's environment. `CI=1` turns off Metro's file
 *     watching, so Fast Refresh stops. Non-interactive comes from stdin being
 *     closed instead (`--non-interactive` is not a `start` flag).
 *   - No `--tunnel` (it now needs `expo login`). A caller with its own tunnel
 *     passes `packagerProxyUrl`, which becomes `EXPO_PACKAGER_PROXY_URL`; Expo
 *     then advertises that host and port in its URLs.
 *   - What to open comes from `GET /_expo/open?platform=ios`, never from
 *     scraping the CLI's output. Its `availableRuntimes` says whether Expo Go
 *     can run the app (`expo`) or it needs its own dev build (`custom`).
 */

export type ExpoOpenPlatform = "ios" | "android";

/** The answer of `GET /_expo/open?platform=…`. */
export type ExpoOpenInfo = {
  runtime: string | null;
  url: string | null;
  scheme: string | null;
  availableRuntimes: string[];
  appId: string | null;
  /** `availableRuntimes` includes `expo`: Expo Go can run this app. */
  supportsExpoGo: boolean;
};

export type StartExpoMetroInput = {
  projectDir: string;
  /** One server per key; starting the same key again reuses or replaces it. Default: the project folder. */
  key?: string;
  /** A free port is chosen when absent. */
  port?: number;
  /** Public URL of a tunnel to this server (`EXPO_PACKAGER_PROXY_URL`). */
  packagerProxyUrl?: string | null;
  /** Extra environment for the CLI. `CI` is always removed. */
  env?: Record<string, string>;
  /** Platform asked of `/_expo/open`. Default `ios`. */
  platform?: ExpoOpenPlatform;
  /** How long to wait for the server to answer. Default 120 s. */
  readyTimeoutMs?: number;
  /** Cancel this start without leaving its child process running. */
  signal?: AbortSignal;
  onLog?: (line: string, stream: "stdout" | "stderr") => void;
};

export type ExpoMetroServer = {
  key: string;
  projectDir: string;
  port: number;
  pid: number;
  /** `http://127.0.0.1:<port>` */
  localUrl: string;
  packagerProxyUrl: string | null;
  node: ExpoNodeRuntime;
  open: ExpoOpenInfo;
  startedAt: string;
  /** The last lines the CLI wrote, for an error report. */
  recentLogs: () => string[];
  /** Resolves when the CLI process has exited, by any cause. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

export type ExpoMetroErrorCode = "not_expo" | "deps_missing" | "node_unavailable" | "exited" | "timeout" | "bad_port";

export class ExpoMetroError extends Error {
  constructor(
    message: string,
    readonly code: ExpoMetroErrorCode,
    readonly logTail: string[] = [],
  ) {
    super(message);
    this.name = "ExpoMetroError";
  }
}

const DEFAULT_READY_TIMEOUT_MS = 120_000;
const READY_POLL_INITIAL_MS = 100;
const READY_POLL_STEP_MS = 50;
const READY_POLL_MS = 300;
const OPEN_REQUEST_TIMEOUT_MS = 3_000;
const STOP_GRACE_MS = 5_000;
const LOG_LINES_KEPT = 200;
const MAX_PARENT_LOOKUPS = 6;
/** Environment the Electron parent may carry that a plain Node child must not inherit. */
const STRIPPED_ENV = ["CI", "ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ATTACH_CONSOLE", "EXPO_PACKAGER_PROXY_URL"];

/** A port free on loopback right now. Metro binds it moments later. */
export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("No free port."))));
    });
  });
}

/** Whether nothing listens on `port` right now (a bind on loopback succeeds). */
function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/** The Expo CLI script the project would run (`node_modules/expo/bin/cli`), its own copy or a workspace's. */
export function resolveExpoCliScript(projectDir: string): string | null {
  let dir = path.resolve(projectDir);
  for (let depth = 0; depth <= MAX_PARENT_LOOKUPS; depth += 1) {
    const pkgFile = path.join(dir, "node_modules", "expo", "package.json");
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as { bin?: string | Record<string, string> };
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.expo;
      const script = path.join(path.dirname(pkgFile), bin ?? "bin/cli");
      if (fs.existsSync(script)) return script;
    } catch {
      // not here; look one folder up (an npm/yarn/pnpm workspace hoists it)
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function parseOpenInfo(value: unknown): ExpoOpenInfo | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const str = (field: unknown) => (typeof field === "string" && field ? field : null);
  const availableRuntimes = Array.isArray(record.availableRuntimes)
    ? record.availableRuntimes.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    runtime: str(record.runtime),
    url: str(record.url),
    scheme: str(record.scheme),
    availableRuntimes,
    appId: str(record.appId),
    supportsExpoGo: availableRuntimes.includes("expo"),
  };
}

/** Read the runtime served by Metro. SDKs with no `/_expo/open` use the older Expo Go redirect. */
export async function readExpoOpenInfo(port: number, platform: ExpoOpenPlatform = "ios", fetchImpl: typeof fetch = fetch): Promise<ExpoOpenInfo | null> {
  try {
    const origin = `http://127.0.0.1:${port}`;
    const signal = AbortSignal.timeout(OPEN_REQUEST_TIMEOUT_MS);
    const response = await fetchImpl(`${origin}/_expo/open?platform=${platform}`, {
      headers: { accept: "application/json" },
      signal,
    });
    if (response.status === 200) return parseOpenInfo(await response.json());
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 404) return null;
    const link = await fetchImpl(`${origin}/_expo/link?choice=expo-go`, {
      headers: { "expo-platform": platform },
      redirect: "manual",
      signal,
    });
    const url = URL.parse(link.headers.get("location") ?? "");
    await link.body?.cancel().catch(() => undefined);
    return link.status === 307 && url?.protocol === "exp:"
      ? parseOpenInfo({ url: url.href, runtime: "expo", availableRuntimes: ["expo"] })
      : null;
  } catch {
    return null;
  }
}

/**
 * The environment of a child that runs on the Expo Node (the CLI, npm, pod,
 * xcodebuild): this process's, without what an Electron parent carries,
 * plus `extra`, with the runtime's folder first on PATH.
 */
export function expoChildEnv(runtime: ExpoNodeRuntime, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of STRIPPED_ENV) delete env[name];
  Object.assign(env, extra);
  setPathEnvValue(env, [runtime.binDir, getPathEnvValue(env)].filter(Boolean).join(path.delimiter));
  return env;
}

function childEnv(runtime: ExpoNodeRuntime, input: StartExpoMetroInput): NodeJS.ProcessEnv {
  const extra = Object.fromEntries(Object.entries(input.env ?? {}).filter(([name]) => !STRIPPED_ENV.includes(name)));
  return expoChildEnv(runtime, input.packagerProxyUrl ? { ...extra, EXPO_PACKAGER_PROXY_URL: input.packagerProxyUrl } : extra);
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Signals the CLI and everything it started (Metro workers, watchers): its process group on POSIX, `taskkill /T` on Windows. */
function signalTree(child: ChildProcess, signal: NodeJS.Signals): Promise<boolean> | undefined {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" || typeof child.pid !== "number") {
    return terminateProcessTreeAsync(child, signal);
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

/** After the CLI itself exited: a Metro worker can still be alive in its process group (POSIX). */
function killGroupLeftovers(child: ChildProcess): void {
  if (process.platform === "win32" || typeof child.pid !== "number") return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // group already empty
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  await signalTree(child, "SIGTERM");
  if (await waitForExit(child, STOP_GRACE_MS)) {
    killGroupLeftovers(child);
    return;
  }
  await signalTree(child, "SIGKILL");
  if (!(await waitForExit(child, STOP_GRACE_MS))) {
    throw new ExpoMetroError("Metro did not stop in time.", "timeout");
  }
}

/** Default idle timeout before stopping an unused Metro server (30 min; 0 disables). */
const DEFAULT_METRO_IDLE_MS = 30 * 60_000;

function expoMetroIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ADE_EXPO_METRO_IDLE_MINUTES?.trim();
  if (!raw) return DEFAULT_METRO_IDLE_MS;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_METRO_IDLE_MS;
  return minutes === 0 ? 0 : Math.round(minutes * 60_000);
}

/** Synchronous best-effort kill for `process.once("exit")`, where async kills cannot run. */
function signalTreeSync(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    if (typeof child.pid === "number") killWindowsProcessTree(child.pid);
    try { child.kill(signal); } catch { /* already gone */ }
    return;
  }
  if (typeof child.pid === "number" && Number.isInteger(child.pid) && child.pid >= 2) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // fall back to direct kill
    }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}

type Running = { server: ExpoMetroServer; child: ChildProcess; idleTimer: NodeJS.Timeout | null };

export function createExpoMetroService(deps: { logger?: Logger; resolveNode?: () => Promise<ExpoNodeRuntime>; fetchImpl?: typeof fetch; idleMs?: number } = {}) {
  const running = new Map<string, Running>();
  /** The last start/stop queued per key. */
  const queues = new Map<string, Promise<void>>();
  const resolveNode = deps.resolveNode ?? (() => resolveExpoNodeRuntime());
  const fetchImpl = deps.fetchImpl ?? fetch;
  const idleMs = deps.idleMs ?? expoMetroIdleMs();

  /** Every CLI process from spawn until it exits, including ones still starting. */
  const children = new Set<ChildProcess>();

  // A DAEX process that exits must not leave Metro holding its port.
  // Synchronous on purpose: async callbacks never run inside Node's `exit` hook.
  const killAllOnExit = () => {
    for (const child of children) signalTreeSync(child, "SIGKILL");
  };
  process.once("exit", killAllOnExit);

  function armIdleTimer(key: string, entry: Running): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (idleMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      if (running.get(key) !== entry) return;
      deps.logger?.info("expo.metro_idle_stop", { key, port: entry.server.port, pid: entry.server.pid, idleMs });
      void stop(key).catch(() => undefined);
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  async function launch(key: string, input: StartExpoMetroInput): Promise<ExpoMetroServer> {
    const projectDir = path.resolve(input.projectDir);
    if (!fs.existsSync(path.join(projectDir, "package.json"))) {
      throw new ExpoMetroError(`${projectDir} has no package.json; it is not an Expo app.`, "not_expo");
    }
    const cliScript = resolveExpoCliScript(projectDir);
    if (!cliScript) {
      throw new ExpoMetroError("The project's dependencies are not installed yet (no node_modules/expo). Run npm install first.", "deps_missing");
    }
    let node: ExpoNodeRuntime;
    try {
      node = await resolveNode();
    } catch (error) {
      throw new ExpoMetroError(error instanceof Error ? error.message : String(error), "node_unavailable");
    }
    const port = input.port ?? (await getFreePort());
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new ExpoMetroError(`${port} is not a usable port.`, "bad_port");
    // Another server on the port would answer /_expo/open for its own project before ours fails to bind.
    if (input.port !== undefined && !(await portIsFree(port))) {
      throw new ExpoMetroError(`Port ${port} is already in use (or not allowed here).`, "bad_port");
    }
    const platform = input.platform ?? "ios";
    const packagerProxyUrl = input.packagerProxyUrl?.trim() || null;
    input.signal?.throwIfAborted();

    const child = spawn(node.nodePath, [cliScript, "start", "--port", String(port)], {
      cwd: projectDir,
      env: childEnv(node, { ...input, packagerProxyUrl }),
      // stdin closed: the CLI runs non-interactive without CI mode.
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group on POSIX, so stop reaches Metro's workers too.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    children.add(child);
    const logs: string[] = [];
    const take = (stream: "stdout" | "stderr") => {
      let partial = "";
      return (chunk: Buffer) => {
        // Any Metro output (bundle requests, HMR reloads, client connections)
        // means the server is actively in use; push out the idle shutdown timer.
        const current = running.get(key);
        if (current?.child === child) armIdleTimer(key, current);
        const lines = `${partial}${chunk.toString("utf8")}`.split(/\r?\n/);
        partial = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          logs.push(line);
          if (logs.length > LOG_LINES_KEPT) logs.shift();
          input.onLog?.(line, stream);
        }
      };
    };
    child.stdout?.on("data", take("stdout"));
    child.stderr?.on("data", take("stderr"));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      // `on`, not `once`: a second 'error' with no listener would throw in the DAEX process.
      child.on("error", (error) => {
        logs.push(`process error: ${error.message}`);
        resolve({ code: null, signal: null });
      });
    });
    const state: { exit: { code: number | null; signal: NodeJS.Signals | null } | null } = { exit: null };
    void exited.then((result) => {
      state.exit = result;
      children.delete(child);
      const current = running.get(key);
      if (current?.child === child) running.delete(key);
      deps.logger?.info("expo.metro_exited", { key, port, pid: child.pid ?? null, code: result.code, signal: result.signal });
    });

    const deadline = Date.now() + (input.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    let open: ExpoOpenInfo | null = null;
    let pollDelayMs = READY_POLL_INITIAL_MS;
    while (!open && !input.signal?.aborted) {
      if (state.exit) {
        killGroupLeftovers(child);
        const { code, signal } = state.exit;
        throw new ExpoMetroError(
          `Metro stopped before it was ready (${signal ? `signal ${signal}` : `exit code ${code}`})${logs.length ? `: ${logs.slice(-3).join(" | ")}` : "."}`,
          "exited",
          logs.slice(-40),
        );
      }
      if (Date.now() > deadline) {
        await stopChild(child);
        throw new ExpoMetroError(`Metro did not answer on port ${port} in time.`, "timeout", logs.slice(-40));
      }
      open = await readExpoOpenInfo(port, platform, fetchImpl);
      if (!open) {
        await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
        pollDelayMs = Math.min(READY_POLL_MS, pollDelayMs + READY_POLL_STEP_MS);
      }
    }
    if (!open || input.signal?.aborted) {
      await stopChild(child);
      throw input.signal?.reason;
    }

    const server: ExpoMetroServer = {
      key,
      projectDir,
      port,
      pid: child.pid ?? -1,
      localUrl: `http://127.0.0.1:${port}`,
      packagerProxyUrl,
      node,
      open,
      startedAt: new Date().toISOString(),
      recentLogs: () => [...logs],
      exited,
    };
    // The child can exit while the last readiness request was in flight: never record a dead server.
    if (state.exit || child.exitCode !== null || child.signalCode !== null) {
      killGroupLeftovers(child);
      throw new ExpoMetroError("Metro stopped right after it answered.", "exited", logs.slice(-40));
    }
    const entry: Running = { server, child, idleTimer: null };
    running.set(key, entry);
    armIdleTimer(key, entry);
    child.once("exit", () => {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
    });
    deps.logger?.info("expo.metro_ready", {
      key,
      port,
      pid: server.pid,
      nodeSource: node.source,
      nodeVersion: node.version,
      runtime: open.runtime,
      availableRuntimes: open.availableRuntimes,
      proxied: Boolean(packagerProxyUrl),
    });
    return server;
  }

  /** Runs `work` after every earlier start/stop of the same key, so one key never holds two servers. */
  function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    const settled = next.then(() => undefined, () => undefined);
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return next;
  }

  async function stopNow(key: string): Promise<void> {
    const entry = running.get(key);
    if (!entry) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    await stopChild(entry.child);
    if (running.get(key) === entry) running.delete(key);
  }

  function stop(key: string): Promise<void> {
    return serialized(key, () => stopNow(key));
  }

  /**
   * Starts Metro for a project, or returns the one already running under the
   * same key for the same folder and tunnel. A different folder or tunnel
   * replaces it.
   */
  function start(input: StartExpoMetroInput): Promise<ExpoMetroServer & { reused: boolean }> {
    const key = input.key ?? path.resolve(input.projectDir);
    return serialized(key, async () => {
      input.signal?.throwIfAborted();
      const existing = running.get(key);
      if (existing) {
        const sameTarget =
          existing.server.projectDir === path.resolve(input.projectDir) &&
          existing.server.packagerProxyUrl === (input.packagerProxyUrl?.trim() || null) &&
          (input.port === undefined || input.port === existing.server.port);
        if (sameTarget && existing.child.exitCode === null && existing.child.signalCode === null) {
          const open = await readExpoOpenInfo(existing.server.port, input.platform ?? "ios", fetchImpl);
          input.signal?.throwIfAborted();
          if (open) {
            armIdleTimer(key, existing);
            return { ...existing.server, open, reused: true };
          }
        }
        await stopNow(key);
      }
      return { ...(await launch(key, input)), reused: false };
    });
  }

  async function stopAll(): Promise<void> {
    await Promise.all([...new Set([...running.keys(), ...queues.keys()])].map((key) => stop(key)));
  }

  return {
    start,
    stop,
    stopAll,
    get: (key: string): ExpoMetroServer | null => running.get(key)?.server ?? null,
    list: (): ExpoMetroServer[] => [...running.values()].map((entry) => entry.server),
    readOpenInfo: (port: number, platform: ExpoOpenPlatform = "ios") => readExpoOpenInfo(port, platform, fetchImpl),
    dispose: async (): Promise<void> => {
      // The exit-time kill stays until every stop is done: a quit meanwhile still ends Metro.
      await stopAll();
      process.removeListener("exit", killAllOnExit);
    },
  };
}

export type ExpoMetroService = ReturnType<typeof createExpoMetroService>;
