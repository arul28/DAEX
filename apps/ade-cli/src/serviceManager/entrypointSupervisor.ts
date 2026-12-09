import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ADE_RUNTIME_SERVICE_NAME,
  type AdeServiceCommand,
  isPidAlive,
  isSameServeSocketPath,
  RUNTIME_SERVICE_HANDOVER_TIMEOUT_MS,
  serveSocketArgument,
  terminatePidGracefullyAsync,
  type ServiceManagerResult,
  type ServiceManagerSpawnSync,
} from "./common";
import { hasLiveDetachedSupervisor, uninstallDetachedRuntimeService } from "./detachedSupervisor";
import { refuseSelfServiceMutation } from "./processAncestry";
import {
  awaitServiceHandover,
  defaultResponsivenessProbe,
  type ResponsivenessProbe,
  serviceHandoverSleep,
} from "./serviceHandover";
import { BRAND } from "../../../desktop/src/shared/brand";
import { resolveDefaultAdeHome } from "../../../desktop/src/shared/adeDirNames";
import { canonicalizePosixPath, pathsEqual } from "../../../desktop/src/main/services/shared/pathCompare";

/**
 * A brain whose supervisor is the machine's own entrypoint: ADE's cloud
 * template runs `ade serve` in a loop as the container's main process
 * (`infra/ade-cloud/template/ade-entrypoint.sh`), and that loop is what survives
 * a provider sleep.
 *
 * Such a machine has no systemd, so a restart used to start ADE's own
 * supervisor (detachedSupervisor.ts) beside the loop. The loop's brain kept the
 * socket, every brain the new supervisor started exited with "socket already
 * in use", and the old brain still answered, so the restart read as done: an
 * update on the box said "Restarting on <version>…" and never finished
 * (2026-11-06, D7).
 *
 * Here a restart stops the brain on the socket and waits for the loop to start
 * the next one, which runs the newest `ade` on the machine. A brain started by
 * an older template's loop (which always runs the image's `ade`) is refused
 * plainly: an update there cannot take effect.
 *
 * A DAEX Cloud Mac has the same shape: a NoMac service runs the drive's loop
 * (`infra/ade-cloud-mac/drive/supervise.sh`), and its env carries the mark for
 * every command (`env.sh`). There the process table is read with `ps` (macOS
 * has no /proc), and a restart must never install launchd's service beside it.
 */

/** Set by the template's entrypoint for the brain it runs (and so for every update helper the brain starts). */
export const ENTRYPOINT_SUPERVISOR_ENV = "ADE_BRAIN_SUPERVISOR";

/** The entrypoint every ADE the provider template runs; an older one runs it without the env above. */
const TEMPLATE_ENTRYPOINT = "ade-entrypoint.sh";
/** The DAEX Cloud Mac's loop, on its drive. */
const MAC_SUPERVISOR = "drive/.daex/supervise.sh";

/** How long a brain gets to exit on SIGTERM before it is killed. */
const BRAIN_STOP_GRACE_MS = 10_000;

/**
 * How long a restart waits for the loop to start the next brain. After a
 * brain that ran less than a minute, the loop waits up to 60 s before the
 * next start (ade-entrypoint.sh), so a crash-looping box needs that wait plus
 * the start itself.
 */
const ENTRYPOINT_HANDOVER_TIMEOUT_MS = 90_000;

export type EntrypointSupervisorDeps = {
  command: AdeServiceCommand;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  spawnSync?: ServiceManagerSpawnSync;
  responsivenessProbe?: ResponsivenessProbe;
  handoverTimeoutMs?: number;
  handoverPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The platform whose process table is read; defaults to this host's. */
  platform?: NodeJS.Platform;
  /** Override `/proc` root (Linux tests). */
  procRoot?: string;
  /** Override entrypoint script path (tests). */
  entrypointPath?: string;
};

/** What a restart reads of the machine's processes. */
type ProcessTable = {
  /** Every process with its command line. */
  list(): Array<{ pid: number; line: string }>;
  parentPid(pid: number): number | null;
  commandLine(pid: number): string | null;
  executable(pid: number): string | null;
  /** Whether a process runs with the entrypoint's mark in its environment (unknown: false). */
  hasMark(pid: number): boolean;
};

function readCommandLine(procRoot: string, pid: number): string | null {
  try {
    return fs.readFileSync(path.join(procRoot, String(pid), "cmdline"), "utf8").split("\0").filter(Boolean).join(" ");
  } catch {
    return null;
  }
}

function readParentPid(procRoot: string, pid: number): number | null {
  try {
    // The command name (field 2) is in parentheses and may hold spaces; ppid follows it.
    const stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

function readExecutable(procRoot: string, pid: number): string | null {
  try {
    return fs.realpathSync(path.join(procRoot, String(pid), "exe"));
  } catch {
    return null;
  }
}

/** Read one environment variable from Linux `/proc/<pid>/environ`, or null when unreadable. */
function readProcessEnvVar(procRoot: string, pid: number, name: string): string | null {
  try {
    const prefix = `${name}=`;
    const match = fs.readFileSync(path.join(procRoot, String(pid), "environ"), "utf8")
      .split("\0")
      .find((entry) => entry.startsWith(prefix));
    return match ? match.slice(prefix.length).trim() || null : null;
  } catch {
    return null;
  }
}

/** Whether a process runs with the entrypoint's mark in its environment. */
function hasSupervisorMark(procRoot: string, pid: number): boolean {
  return readProcessEnvVar(procRoot, pid, ENTRYPOINT_SUPERVISOR_ENV) === "entrypoint";
}

function isSameAdeHomePath(a: string, b: string): boolean {
  return pathsEqual(canonicalizePosixPath(a), canonicalizePosixPath(b));
}

function resolveSupervisorAdeHome(args: {
  platform: NodeJS.Platform;
  procRoot: string;
  supervisorPid: number | null;
  homeDir: string;
}): string {
  if (args.platform === "linux" && args.supervisorPid != null) {
    const explicit = readProcessEnvVar(args.procRoot, args.supervisorPid, "ADE_HOME");
    if (explicit) return explicit;
    const supervisorHome = readProcessEnvVar(args.procRoot, args.supervisorPid, "HOME");
    if (supervisorHome) return resolveDefaultAdeHome(null, supervisorHome);
  }
  return resolveDefaultAdeHome(null, args.homeDir);
}

/** Reads one variable from a Linux process's `/proc/<pid>/environ`, or null. */
function readProcEnvVar(procRoot: string, pid: number, name: string): string | null {
  try {
    const prefix = `${name}=`;
    for (const entry of fs.readFileSync(path.join(procRoot, String(pid), "environ"), "utf8").split("\0")) {
      if (entry.startsWith(prefix)) return entry.slice(prefix.length).trim() || null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * True when an entrypoint supervisor loop (`ade-entrypoint.sh` on Linux,
 * `supervise.sh` on a DAEX Cloud Mac) is actively supervising `socketPath`.
 *
 * Used by CLI auto-spawn so a command racing the entrypoint's own boot or
 * restart delay waits for the entrypoint's brain instead of spawning a
 * detached rival that fights for the socket.
 */
export function isEntrypointSupervisorRunningForSocket(
  socketPath: string,
  options: {
    platform?: NodeJS.Platform;
    procRoot?: string;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    spawnSync?: ServiceManagerSpawnSync;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    const procRoot = options.procRoot ?? "/proc";
    const homeDir = options.homeDir ?? os.homedir();
    let entries: string[];
    try {
      entries = fs.readdirSync(procRoot);
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      const line = readCommandLine(procRoot, pid);
      // The supervisor itself, never a reader or editor of its script (`tail -f …`).
      if (!line || !isEntrypointSupervisorCommandLine(line, "linux")) continue;
      const procAdeHome = readProcEnvVar(procRoot, pid, "ADE_HOME")
        ?? resolveDefaultAdeHome(null, readProcEnvVar(procRoot, pid, "HOME") ?? homeDir);
      const expectedSocket = path.join(procAdeHome, "sock", "ade.sock");
      if (isSameServeSocketPath(expectedSocket, socketPath)) return true;
    }
    return false;
  }
  if (platform === "darwin") {
    const env = options.env ?? process.env;
    if (env[ENTRYPOINT_SUPERVISOR_ENV]?.trim() !== "entrypoint") return false;
    const homeDir = options.homeDir ?? os.homedir();
    // The supervisor serves the machine's default home. A command that inherited
    // its marker but points ADE_HOME elsewhere (an isolated home) is not served
    // by it, so its own start must spawn.
    const supervisedAdeHome = resolveDefaultAdeHome(null, homeDir);
    const ownAdeHome = env.ADE_HOME?.trim();
    if (ownAdeHome && !isSameServeSocketPath(path.join(ownAdeHome, "sock", "ade.sock"), path.join(supervisedAdeHome, "sock", "ade.sock"))) return false;
    if (!isSameServeSocketPath(path.join(supervisedAdeHome, "sock", "ade.sock"), socketPath)) return false;
    const table = psTable(options.spawnSync ?? spawnSync);
    return table.list().some((row) => row.pid !== process.pid && isEntrypointSupervisorCommandLine(row.line, "darwin"));
  }
  return false;
}

/** Linux: /proc. */
function procTable(procRoot: string): ProcessTable {
  return {
    list() {
      let entries: string[];
      try {
        entries = fs.readdirSync(procRoot);
      } catch {
        return [];
      }
      return entries.filter((entry) => /^\d+$/.test(entry)).map((entry) => ({ pid: Number(entry), line: readCommandLine(procRoot, Number(entry)) ?? "" }));
    },
    parentPid: (pid) => readParentPid(procRoot, pid),
    commandLine: (pid) => readCommandLine(procRoot, pid),
    executable: (pid) => readExecutable(procRoot, pid),
    hasMark: (pid) => hasSupervisorMark(procRoot, pid),
  };
}

/**
 * macOS: one `ps` read per question. Another process's environment isn't
 * readable here, so the mark comes from this process's own env (`env.sh`
 * exports it for every command on the Mac). The executable is the command
 * line's first word, which the loop starts by its full path.
 */
function psTable(run: ServiceManagerSpawnSync): ProcessTable {
  const read = (): Array<{ pid: number; ppid: number; line: string }> => {
    const out = run("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
    if (out.status !== 0) return [];
    return String(out.stdout ?? "").split("\n").flatMap((row) => {
      const match = row.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), line: match[3] }] : [];
    });
  };
  const find = (pid: number) => read().find((row) => row.pid === pid) ?? null;
  return {
    list: () => read().map(({ pid, line }) => ({ pid, line })),
    parentPid: (pid) => find(pid)?.ppid ?? null,
    commandLine: (pid) => find(pid)?.line ?? null,
    executable(pid) {
      const first = find(pid)?.line.split(/\s+/)[0];
      if (!first) return null;
      try { return fs.realpathSync(first); } catch { return first; }
    },
    hasMark: () => false,
  };
}

/** Every `ade … serve --socket <socketPath>` on the machine, whatever binary runs it. */
function servePidsOnSocket(table: ProcessTable, socketPath: string, exclude: ReadonlySet<number>): number[] {
  const pids: number[] = [];
  for (const { pid, line } of table.list()) {
    if (exclude.has(pid)) continue;
    if (!line || !/(?:^|\s)serve(?:\s|$)/.test(line)) continue;
    const socket = serveSocketArgument(line);
    if (socket && isSameServeSocketPath(socket, socketPath)) pids.push(pid);
  }
  return pids;
}

/**
 * Whether a process command line is actually running the entrypoint supervisor
 * script (not an unrelated `grep`/`cat` mentioning the script name, and not
 * `ade-entrypoint.sh --root-setup`).
 */
function isEntrypointSupervisorCommandLine(line: string, platform: NodeJS.Platform): boolean {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.includes("--root-setup")) return false;
  const isScript = (token: string): boolean => (
    platform === "darwin"
      ? token.endsWith(`/${MAC_SUPERVISOR}`) || token === MAC_SUPERVISOR
      : token === `/usr/local/bin/${TEMPLATE_ENTRYPOINT}` || token.endsWith(`/${TEMPLATE_ENTRYPOINT}`)
  );
  if (isScript(tokens[0])) return true;
  // Invoked via shell (`sh`, `bash`, `dash`).
  const exe = path.posix.basename(tokens[0]);
  if (exe === "sh" || exe === "bash" || exe === "dash") {
    if (tokens.includes("-c")) return false;
    return tokens.slice(1).some(isScript);
  }
  return false;
}

/** Live supervisor loop processes (`ade-entrypoint.sh` on Linux, `drive/.daex/supervise.sh` on Cloud Mac). */
function findEntrypointSupervisorPids(
  table: ProcessTable,
  platform: NodeJS.Platform,
  exclude: ReadonlySet<number>,
): number[] {
  const pids: number[] = [];
  for (const { pid, line } of table.list()) {
    if (exclude.has(pid)) continue;
    if (line && isEntrypointSupervisorCommandLine(line, platform)) pids.push(pid);
  }
  return pids;
}

function entrypointScriptHasSupervisorMark(entrypointPath: string): boolean {
  try {
    return fs.readFileSync(entrypointPath, "utf8").includes(`${ENTRYPOINT_SUPERVISOR_ENV}=entrypoint`);
  } catch {
    return false;
  }
}

/**
 * Whether this machine's brain for the requested `ADE_HOME` / socket is
 * supervised by a cloud entrypoint loop (`ade-entrypoint.sh` on Linux or
 * `~/drive/.daex/supervise.sh` on Cloud Mac).
 *
 * Checked before `ade` CLI auto-spawns a detached `ade serve`: when the
 * supervised brain crashes or restarts and enters its backoff sleep, a CLI
 * command run outside the entrypoint (for example via provider exec without
 * `ADE_CLOUD_INSTANCE_ID`) must NEVER spawn a rogue detached brain that steals
 * `ade.sock`, puts the entrypoint into a 60s CPU-burning crash loop, and runs
 * without cloud env vars. Isolated `ADE_HOME` runs targeting a different home
 * still return false so tests and scratch runtimes spawn normally.
 */
export function isEntrypointSupervisedMachine(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  procRoot?: string;
  entrypointPath?: string;
  adeHome?: string;
  socketPath?: string;
} = {}): boolean {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const procRoot = options.procRoot ?? "/proc";
  const requestedAdeHome = options.adeHome?.trim()
    || (options.socketPath?.trim() ? path.dirname(path.dirname(path.resolve(options.socketPath))) : "")
    || env.ADE_HOME?.trim()
    || resolveDefaultAdeHome(null, homeDir);
  if (platform === "linux") {
    const entrypoint = options.entrypointPath ?? `/usr/local/bin/${TEMPLATE_ENTRYPOINT}`;
    if (!fs.existsSync(entrypoint)) return false;
    const table = procTable(procRoot);
    const supervisorPids = findEntrypointSupervisorPids(table, platform, new Set([process.pid]));
    if (supervisorPids.length > 0) {
      return supervisorPids.some((pid) => isSameAdeHomePath(
        requestedAdeHome,
        resolveSupervisorAdeHome({ platform, procRoot, supervisorPid: pid, homeDir }),
      ));
    }
    return env[ENTRYPOINT_SUPERVISOR_ENV]?.trim() === "entrypoint"
      && isSameAdeHomePath(requestedAdeHome, resolveDefaultAdeHome(null, homeDir));
  }
  if (platform === "darwin") {
    const supervisor = options.entrypointPath ?? path.join(homeDir, MAC_SUPERVISOR);
    if (!fs.existsSync(supervisor)) return false;
    if (!isSameAdeHomePath(requestedAdeHome, resolveDefaultAdeHome(null, homeDir))) return false;
    if (env[ENTRYPOINT_SUPERVISOR_ENV]?.trim() === "entrypoint") return true;
    try {
      const pidText = fs.readFileSync(path.join(homeDir, ".daex-boot", "supervise.pid"), "utf8").trim();
      const pid = Number.parseInt(pidText, 10);
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) return true;
    } catch {
      // Fall through to non-running check; env.sh exports ADE_BRAIN_SUPERVISOR=entrypoint
      // for every command on a live Cloud Mac.
    }
    return false;
  }
  return false;
}

function result(ok: boolean, scriptPath: string | null, message: string, extra: Partial<ServiceManagerResult> = {}): ServiceManagerResult {
  return { ok, serviceName: ADE_RUNTIME_SERVICE_NAME, action: "install", path: scriptPath, message, ...extra };
}

/**
 * The restart for a brain the machine's entrypoint supervises, or null when
 * the entrypoint does not supervise the brain here (the caller then supervises
 * it itself).
 */
export async function restartEntrypointSupervisedBrain(deps: EntrypointSupervisorDeps): Promise<ServiceManagerResult | null> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const mac = platform === "darwin";
  const procRoot = deps.procRoot ?? "/proc";
  const table = mac ? psTable(deps.spawnSync ?? spawnSync) : procTable(procRoot);
  const homeDir = deps.homeDir ?? os.homedir();
  const adeHome = deps.command.env?.ADE_HOME?.trim() || env.ADE_HOME?.trim() || resolveDefaultAdeHome(null, homeDir);
  const socketPath = path.join(adeHome, "sock", "ade.sock");
  const self = new Set([process.pid]);
  const running = servePidsOnSocket(table, socketPath, self);
  const loop = mac ? MAC_SUPERVISOR : TEMPLATE_ENTRYPOINT;
  const entrypoint = deps.entrypointPath ?? (mac ? path.join(homeDir, MAC_SUPERVISOR) : `/usr/local/bin/${TEMPLATE_ENTRYPOINT}`);
  const supervisorPids = fs.existsSync(entrypoint)
    ? findEntrypointSupervisorPids(table, platform, self).filter((pid) => isSameAdeHomePath(
      adeHome,
      resolveSupervisorAdeHome({ platform, procRoot, supervisorPid: pid, homeDir }),
    ))
    : [];
  // Only trust inherited ADE_BRAIN_SUPERVISOR when this request actually targets
  // the supervisor's own ADE_HOME (or its running brain on this socket); an
  // isolated ADE_HOME on a cloud machine must still reach the detached fallback.
  const targetsDefaultHome = isSameAdeHomePath(adeHome, resolveDefaultAdeHome(null, homeDir));
  // The brain's helpers inherit the mark; a command run another way (the provider
  // exec) reads it from the brain the loop started — or, while the loop is in
  // its backoff sleep between restarts (`running` is empty), from the live
  // supervisor script itself.
  const marked = (env[ENTRYPOINT_SUPERVISOR_ENV]?.trim() === "entrypoint" && (running.length > 0 || supervisorPids.length > 0 || targetsDefaultHome))
    || running.some((pid) => table.hasMark(pid))
    || (supervisorPids.length > 0 && entrypointScriptHasSupervisorMark(entrypoint));
  const underTemplateLoop = supervisorPids.length > 0 || running.some((pid) => {
    const parent = table.parentPid(pid);
    return parent != null && (table.commandLine(parent) ?? "").includes(loop);
  });
  if (!marked && !underTemplateLoop) return null;
  const processPlatform = mac ? "darwin" : "linux";
  if (!marked) {
    // An older template's loop starts the image's `ade` every time, so a
    // restart here would only bring the old version back, and a second
    // supervisor would fight the loop for the socket.
    return result(
      false,
      entrypoint,
      `This machine was made from an older ${BRAND.NAME} machine template, whose start script always runs the ${BRAND.NAME} it was built with, `
        + `so an update can't take effect on it. A new lane on ${BRAND.CLOUD_NAME} gets a computer with the current version `
        + `(daex lanes create --machine cloud --existing-branch <branch> --name <name>); the person can also make one in Settings › ${BRAND.CLOUD_NAME}. A copy keeps the old template.`,
      { failureStep: "entrypoint_too_old" },
    );
  }

  const selfBlock = refuseSelfServiceMutation({
    action: "install",
    path: entrypoint,
    pids: running,
    env,
    run: deps.spawnSync,
    platform: processPlatform,
  });
  if (selfBlock) return selfBlock;

  // A supervisor an earlier, broken restart started beside the loop would
  // fight it for the socket.
  if (hasLiveDetachedSupervisor({ env, homeDir })) {
    await uninstallDetachedRuntimeService({ env: { ...env, ADE_ALLOW_RUNTIME_SERVICE_SELF_MUTATION: "1" }, homeDir });
  }
  for (const pid of running) {
    await terminatePidGracefullyAsync(pid, { platform: processPlatform, graceTimeoutMs: BRAIN_STOP_GRACE_MS });
  }

  const gone = new Set([...self, ...running]);
  const timeoutMs = Math.max(0, deps.handoverTimeoutMs ?? Math.max(RUNTIME_SERVICE_HANDOVER_TIMEOUT_MS, ENTRYPOINT_HANDOVER_TIMEOUT_MS));
  const handover = await awaitServiceHandover({
    readSupervisedPid: () => servePidsOnSocket(table, socketPath, gone)[0] ?? null,
    isAlive: isPidAlive,
    probeResponsiveness: deps.responsivenessProbe ?? defaultResponsivenessProbe,
    socketPath,
    command: deps.command,
    sleep: deps.sleep ?? serviceHandoverSleep,
    pollMs: Math.max(10, deps.handoverPollMs ?? 100),
  }, running[0] ?? null, timeoutMs);
  const pid = handover.replacementPid;
  if (pid == null) {
    return result(false, entrypoint, `${BRAND.NAME} brain stopped, but the machine's start script did not start it again within ${Math.round(timeoutMs / 1000)}s.`, {
      failureStep: "replacement_pid",
    });
  }
  // The loop runs the newest `ade` on the machine. Anything else means this
  // update is not the one that came back.
  const want = (() => {
    try { return fs.realpathSync(deps.command.command); } catch { return deps.command.command; }
  })();
  const exe = table.executable(pid);
  if (exe && exe !== want) {
    return result(false, entrypoint, `${BRAND.NAME} brain restarted, but the machine's start script ran ${exe} rather than ${want}.`, {
      failureStep: "replacement_pid",
    });
  }
  if (!handover.replacementResponsive) {
    return result(true, entrypoint, `${BRAND.NAME} brain is starting (pid ${pid}); it had not answered on ${socketPath} after ${timeoutMs}ms.`, {
      starting: true,
      restarted: true,
    });
  }
  return result(true, entrypoint, `${BRAND.NAME} brain restarted (pid ${pid}) by the machine's start script.`, { restarted: true });
}
