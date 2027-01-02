import { spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "../logging/logger";
import {
  ADE_OPENCODE_XDG_LAYOUT_VERSION,
  resolveAdeOpenCodeIsolationPaths,
  resolveAdeOpenCodeRuntimeRoot,
} from "../../../shared/opencodeDataHome";
import { execFileOffThread, OffThreadChild, offThreadSpawnEnabled, terminateOffThreadChildTree } from "../shared/offThreadSpawn";
import { killWindowsProcessTreeAsync, windowsPowerShellCommand } from "../shared/processExecution";
import {
  parseProcessRows,
  processIsAlive,
  terminateOrphanProcess as terminateProcessOrphan,
  type OrphanTerminationOutcome,
} from "../shared/processOrphans";
import { signalProcessGroup, terminateChildProcessTree } from "../shared/utils";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";

/**
 * The OS side of ADE's OpenCode servers: finding their processes, stopping
 * them, and reaping the ones a dead ADE left behind.
 *
 * A server carries two identities. The `ADE_OPENCODE_MANAGED` and
 * `ADE_OPENCODE_OWNER_PID` markers in its environment show in `ps -wwE` on
 * macOS and in `/proc/<pid>/environ` on Linux; Windows listings cannot show a
 * child's environment, so an on-disk registry record per server is the
 * platform-neutral identity.
 */

export const ADE_OPENCODE_MANAGED_ENV = "ADE_OPENCODE_MANAGED";
export const ADE_OPENCODE_OWNER_PID_ENV = "ADE_OPENCODE_OWNER_PID";
const ORPHAN_RECOVERY_TERM_GRACE_MS = 250;

export type OpenCodeProcessSnapshot = {
  pid: number;
  ppid: number;
  command: string;
};

type OpenCodeProcessController = {
  listProcesses(): OpenCodeProcessSnapshot[];
  listProcessesAsync(signal?: AbortSignal): Promise<OpenCodeProcessSnapshot[]>;
  listListeningPids(port: number): number[];
  isProcessAlive(pid: number): boolean;
  killProcess(pid: number, signal: NodeJS.Signals): void;
  /** Async on Windows, where the `taskkill` runs off the event loop; settled at once elsewhere. */
  killProcessTree(pid: number): Promise<boolean>;
  waitForMs(ms: number): Promise<void>;
};

export type OpenCodeOrphanRecoveryResult = {
  recoveredPids: number[];
  skippedPids: number[];
};

type ElectronLikeModule = {
  app?: {
    getPath(name: string): string;
  };
};

function commandLooksLikeOpenCodeServe(command: string): boolean {
  return /\bopencode(?:\.cmd|\.bat|\.exe)?\b/i.test(command) && /\bserve\b/i.test(command);
}

function readLinuxProcessEnvironment(pid: number): string[] {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    return raw
      .split("\0")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  } catch {
    return [];
  }
}

function parseOneCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  let inQuotes = false;
  while (i < line.length) {
    const c = line[i]!;
    if (inQuotes) {
      if (c === "\"") {
        if (line[i + 1] === "\"") {
          cur += "\"";
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      cur += c;
      i += 1;
      continue;
    }
    if (c === "\"") {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (c === ",") {
      out.push(cur);
      cur = "";
      i += 1;
      continue;
    }
    cur += c;
    i += 1;
  }
  out.push(cur);
  return out;
}

/** Parses WMIC `process get ... /FORMAT:CSV` stdout into snapshots (exported for unit tests). */
export function parseWindowsWmicProcessCsv(stdout: string): OpenCodeProcessSnapshot[] {
  const rows: OpenCodeProcessSnapshot[] = [];
  const lines = stdout
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return rows;

  const header = parseOneCsvLine(lines[0]!);
  const processIdIdx = header.indexOf("ProcessId");
  const parentProcessIdIdx = header.indexOf("ParentProcessId");
  const commandLineIdx = header.indexOf("CommandLine");
  if (processIdIdx < 0 || parentProcessIdIdx < 0 || commandLineIdx < 0) {
    return rows;
  }

  const maxIdx = Math.max(processIdIdx, parentProcessIdIdx, commandLineIdx);
  for (let li = 1; li < lines.length; li += 1) {
    const cells = parseOneCsvLine(lines[li]!);
    if (cells.length <= maxIdx) continue;
    const pid = Number(cells[processIdIdx]?.trim());
    const ppid = Number(cells[parentProcessIdIdx]?.trim());
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) {
      continue;
    }
    const command = (cells[commandLineIdx] ?? "").trim();
    rows.push({ pid, ppid, command });
  }
  return rows;
}

// Windows process query shared by the sync listing and the off-thread one.
// Uses PowerShell `Get-CimInstance Win32_Process` through the System32 path
// rather than `wmic` (deprecated/removed on Windows 11 24H2+, PATH-relative,
// and prone to empty-CommandLine fallback).
const WINDOWS_POWERSHELL_PROCESS_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-InputFormat",
  "None",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Csv -NoTypeInformation",
];
const WINDOWS_PROCESS_LISTING_MAX_BUFFER = 50 * 1024 * 1024;
/**
 * A busy PC's CIM query can take seconds. A timeout only skips this pass: the
 * registry records stay on disk, and an empty listing kills nothing.
 */
const WINDOWS_PROCESS_LISTING_TIMEOUT_MS = 15_000;

function listWindowsProcessesFromPowerShell(): OpenCodeProcessSnapshot[] {
  const result = spawnSync(
    // The System32 path, so a poisoned PATH cannot answer the listing.
    windowsPowerShellCommand(),
    WINDOWS_POWERSHELL_PROCESS_ARGS,
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: WINDOWS_PROCESS_LISTING_TIMEOUT_MS,
      maxBuffer: WINDOWS_PROCESS_LISTING_MAX_BUFFER,
    },
  );
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    return [];
  }
  return parseWindowsWmicProcessCsv(result.stdout);
}

function listWindowsProcesses(): OpenCodeProcessSnapshot[] {
  return listWindowsProcessesFromPowerShell();
}

/**
 * The same query on a worker thread. `spawnSync` holds the main process
 * for the whole query (~0.5 s on the reference PC).
 */
async function listWindowsProcessesAsync(signal?: AbortSignal): Promise<OpenCodeProcessSnapshot[]> {
  const powerShell = await execFileOffThread(windowsPowerShellCommand(), WINDOWS_POWERSHELL_PROCESS_ARGS, {
    timeoutMs: WINDOWS_PROCESS_LISTING_TIMEOUT_MS,
    maxBuffer: WINDOWS_PROCESS_LISTING_MAX_BUFFER,
    signal,
  });
  return powerShell.error || powerShell.exitCode !== 0 ? [] : parseWindowsWmicProcessCsv(powerShell.stdout);
}

function withDarwinCandidateEnvironments(rows: OpenCodeProcessSnapshot[]): OpenCodeProcessSnapshot[] {
  if (process.platform !== "darwin") return rows;
  const candidatePids = rows
    .filter((proc) => commandLooksLikeOpenCodeServe(proc.command))
    .map((proc) => proc.pid);
  if (candidatePids.length === 0) return rows;

  const result = spawnSync(
    "ps",
    ["-wwE", "-p", candidatePids.join(","), "-o", "pid=,ppid=,command="],
    {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 5 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    return rows;
  }

  const enrichedByPid = new Map(parseProcessRows(result.stdout).map((proc) => [proc.pid, proc]));
  return rows.map((proc) => enrichedByPid.get(proc.pid) ?? proc);
}

/**
 * The process operations recovery and shutdown use. Every platform difference
 * (WMIC/PowerShell listings, `taskkill` trees, `lsof`) lives here.
 */
const openCodeProcesses: OpenCodeProcessController = {
  listProcesses(): OpenCodeProcessSnapshot[] {
    if (process.platform === "win32") {
      return listWindowsProcesses();
    }
    const result = spawnSync("ps", ["-ww", "-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
      return [];
    }
    const rows = parseProcessRows(result.stdout);
    if (process.platform === "linux") {
      return rows.map((proc) => {
        if (!commandLooksLikeOpenCodeServe(proc.command)) return proc;
        return {
          ...proc,
          command: [proc.command, ...readLinuxProcessEnvironment(proc.pid)].join(" "),
        };
      });
    }
    return withDarwinCandidateEnvironments(rows);
  },
  async listProcessesAsync(signal?: AbortSignal): Promise<OpenCodeProcessSnapshot[]> {
    // POSIX keeps its listing exactly as it was.
    if (process.platform !== "win32") return openCodeProcesses.listProcesses();
    // ADE_DISABLE_OFF_THREAD_SPAWN=1 falls back to the direct spawn.
    if (!offThreadSpawnEnabled()) return listWindowsProcesses();
    return await listWindowsProcessesAsync(signal);
  },
  listListeningPids(port: number): number[] {
    if (!Number.isInteger(port) || port <= 0) return [];
    if (process.platform === "win32") return [];
    const result = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
      return [];
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  },
  isProcessAlive(pid: number): boolean {
    return processIsAlive(pid);
  },
  killProcess(pid: number, signal: NodeJS.Signals): void {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
      process.kill(pid, signal);
    } catch {
      // ignore
    }
  },
  async killProcessTree(pid: number): Promise<boolean> {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (process.platform === "win32") {
      // The trusted System32 `taskkill /T /F`, so a poisoned PATH cannot
      // answer the kill. Asynchronous: run synchronously it held the brain
      // for seconds every time a server closed.
      return await killWindowsProcessTreeAsync(pid, (detail) => {
        console.error("opencode.kill_process_tree_taskkill_failed", detail);
      });
    }
    // Unix: signal the whole process group (OpenCode spawns detached) AND direct
    // children via `pkill -P` (catching children that changed their PGID), then
    // escalate to SIGKILL if either the leader or any group member survives.
    const isGroupAlive = (): boolean => {
      if (pid <= 1) return false;
      try {
        signalProcessGroup(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === "EPERM";
      }
    };
    const isTreeAlive = (): boolean => openCodeProcesses.isProcessAlive(pid) || isGroupAlive();
    const signalTree = (sig: NodeJS.Signals): boolean => {
      let signaled = false;
      try {
        signalProcessGroup(pid, sig);
        signaled = true;
      } catch {
        // Not a group leader (or no permission); fall through to child-walk.
      }
      try {
        const res = spawnSync("pkill", [sig === "SIGKILL" ? "-KILL" : "-TERM", "-P", String(pid)], {
          windowsHide: true,
          timeout: 2_000,
        });
        if (res.status === 0) signaled = true;
      } catch {
        // pkill may be unavailable; ignore.
      }
      if (!signaled) {
        try {
          process.kill(pid, sig);
          signaled = true;
        } catch {
          // Already exited.
        }
      }
      return signaled;
    };
    const signaledTerm = signalTree("SIGTERM");
    if (!signaledTerm) return false;
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline && isTreeAlive()) {
      await openCodeProcesses.waitForMs(50);
    }
    if (isTreeAlive()) {
      signalTree("SIGKILL");
    }
    return true;
  },
  waitForMs(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  },
};
let orphanRecoveryPromise: Promise<OpenCodeOrphanRecoveryResult> | null = null;
let lastOrphanRecoveryResult: OpenCodeOrphanRecoveryResult = {
  recoveredPids: [],
  skippedPids: [],
};
let orphanRecoveryCompleted = false;

/**
 * Stop one command an OpenCode server is running (a background shell), with
 * its children. OpenCode starts each shell detached, so on Unix the pid leads
 * its own process group; Windows walks the tree with `taskkill /T`. OpenCode
 * sees the exit and reports the signal to the agent, which a delete of the
 * shell record would not.
 */
export function killOpenCodeShellProcessTree(pid: number): Promise<boolean> {
  return openCodeProcesses.killProcessTree(pid);
}

/**
 * Whether a process still exists. The tree kill's own result cannot say: the
 * group signal can end the root before the final per-pid signal, which then
 * reports failure for a process that is gone.
 */
export function isOpenCodeProcessAlive(pid: number): boolean {
  return openCodeProcesses.isProcessAlive(pid);
}

export function stopChildProcess(proc: ChildProcess | OffThreadChild): void {
  if (proc instanceof OffThreadChild) {
    // Queue the kill against this child even if spawn has not returned its PID yet.
    terminateOffThreadChildTree(proc);
    return;
  }
  if ((proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null) return;
  if (process.platform === "win32" && proc.pid) {
    // The tree kill first; follow with direct kill if still alive after taskkill settles.
    void openCodeProcesses.killProcessTree(proc.pid).finally(() => {
      if ((proc.exitCode ?? null) === null && (proc.signalCode ?? null) === null) {
        try {
          proc.kill();
        } catch {
          // Process exited concurrently.
        }
      }
    });
    return;
  }
  const pgid = typeof proc.pid === "number" && proc.pid > 1 ? proc.pid : null;
  const isGroupAlive = (): boolean => {
    if (pgid === null) return false;
    try {
      signalProcessGroup(pgid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "EPERM";
    }
  };
  const timer = terminateChildProcessTree(proc, null, 1_500);
  // If the leader exits during the SIGTERM grace window while a detached child
  // in its process group ignores SIGTERM, `terminateChildProcessTree`'s
  // `signalChildProcessTree` no-ops on the exited `ChildProcess`. Keep a
  // lightweight group escalation check for surviving members of `pgid` only.
  if (pgid !== null) {
    const groupEscalation = setTimeout(() => {
      if (isGroupAlive()) {
        try {
          signalProcessGroup(pgid, "SIGKILL");
        } catch {
          // Group already exited.
        }
      }
    }, 1_500);
    groupEscalation.unref?.();
    proc.once("exit", () => {
      clearTimeout(timer);
      if (!isGroupAlive()) clearTimeout(groupEscalation);
    });
  }
  timer.unref?.();
}

// `--port` may appear in a recorded command line either bare (`--port=N` or
// `--port N`) or wrapped in cmd.exe-style quotes (`"--port=N"` / `"--port" "N"`)
// because the Windows launch path quotes every token through
// {@link quoteWindowsCmdArg}. Allow leading/trailing `"` as a token boundary
// alongside whitespace so PID discovery still matches managed servers spawned
// via the Windows wrapper.
function commandHasPort(command: string, port: number): boolean {
  const escapedPort = String(port).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:^|[\\s"])--port(?:=|\\s+|"\\s+")${escapedPort}(?:[\\s"]|$)`,
  ).test(command);
}

function parseManagedOpenCodePort(command: string): number | null {
  const match = command.match(/(?:^|[\s"])--port(?:=|\s+|"\s+")(\d+)(?:[\s"]|$)/);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 ? port : null;
}

export function resolveOpenCodeListenerPid(port: number): number | null {
  const listeningPids = openCodeProcesses.listListeningPids(port);
  if (listeningPids.length === 1) return listeningPids[0]!;
  if (listeningPids.length > 1) {
    const managed = openCodeProcesses.listProcesses()
      .filter((proc) => listeningPids.includes(proc.pid))
      .find((proc) => isManagedOpenCodeServeCommand(proc.command, buildManagedConfigMarkers()));
    return managed?.pid ?? listeningPids[0]!;
  }

  return pickOpenCodeListenerPid(openCodeProcesses.listProcesses(), port, buildManagedConfigMarkers());
}

/**
 * {@link resolveOpenCodeListenerPid} for the server start, which runs on the
 * brain's event loop. Windows has no `lsof`, so the answer there always comes
 * from a full WMIC/PowerShell process listing; this one runs it off the event
 * loop (a synchronous listing held the brain 3 s). Elsewhere it is the same
 * call.
 */
export async function resolveOpenCodeListenerPidAsync(
  port: number,
  options?: { signal?: AbortSignal },
): Promise<number | null> {
  if (process.platform !== "win32") return resolveOpenCodeListenerPid(port);
  const configMarkers = buildManagedConfigMarkers();
  return pickOpenCodeListenerPid(await openCodeProcesses.listProcessesAsync(options?.signal), port, configMarkers);
}

function pickOpenCodeListenerPid(
  processes: OpenCodeProcessSnapshot[],
  port: number,
  configMarkers: ReturnType<typeof buildManagedConfigMarkers>,
): number | null {
  const matching = processes.filter((proc) =>
    commandHasPort(proc.command, port)
    && isManagedOpenCodeServeCommand(proc.command, configMarkers)
  );
  if (matching.length === 0) return null;
  const nonNode = matching.find((proc) => !/\bnode(?:\.exe)?\b/i.test(proc.command));
  return (nonNode ?? matching[0]!).pid;
}

export function terminateOpenCodeServerProcesses(proc: ChildProcess | OffThreadChild, listenerPid: number | null): void {
  // Always let `stopChildProcess(proc)` handle `proc` (with full process-group
  // signaling and SIGKILL escalation). Only separately tear down `listenerPid`
  // when a wrapper spawned a distinct listener process and `proc` has not
  // already exited (which guards against killing a recycled Windows PID).
  if (
    (proc.exitCode ?? null) === null
    && (proc.signalCode ?? null) === null
    && listenerPid !== null
    && listenerPid !== proc.pid
    && openCodeProcesses.isProcessAlive(listenerPid)
  ) {
    void openCodeProcesses.killProcessTree(listenerPid);
  }

  stopChildProcess(proc);
}

/**
 * Roots an older ADE could have written before the shared resolver existed.
 *
 * Orphan recovery must still reap a server launched under Electron `userData`;
 * no live code resolves a data home there any more (see
 * `shared/opencodeDataHome.ts` for why that split was a bug).
 */
function resolveLegacyManagedOpenCodeRoots(current: string): string[] {
  const roots: string[] = [];
  try {
    const electron = require("electron") as ElectronLikeModule;
    const userDataPath = electron.app?.getPath?.("userData");
    if (typeof userDataPath === "string" && userDataPath.trim().length > 0) {
      roots.push(path.resolve(userDataPath, "opencode-runtime"));
    }
  } catch {
    // Not running under Electron.
  }
  // A brain launched with ADE_HOME (or the XDG override) elsewhere may still
  // have old servers under the plain home root; Windows cannot see their env,
  // so the registry scan must know the path. This is the only way they get
  // reaped after an upgrade.
  const homeDir = os.homedir().trim();
  if (homeDir.length > 0) roots.push(path.resolve(resolveDefaultAdeHome(null, homeDir), "opencode-runtime"));
  return roots.filter((root) => path.resolve(root) !== path.resolve(current));
}

function resolveKnownAdeManagedOpenCodeRoots(): string[] {
  const current = resolveAdeOpenCodeRuntimeRoot();
  const roots = new Set<string>([current]);
  for (const legacy of resolveLegacyManagedOpenCodeRoots(current)) roots.add(legacy);
  return [...roots];
}

function buildManagedConfigMarkers(): string[] {
  const markers = new Set<string>();
  for (const root of resolveKnownAdeManagedOpenCodeRoots()) {
    const xdgRoot = path.join(root, `xdg-v${ADE_OPENCODE_XDG_LAYOUT_VERSION}`);
    markers.add(`XDG_CONFIG_HOME=${path.join(xdgRoot, "config")}`);
    markers.add(`OPENCODE_CONFIG_DIR=${path.join(xdgRoot, "config", "opencode")}`);
  }
  return [...markers];
}

function isManagedOpenCodeServeCommand(command: string, configMarkers: string[]): boolean {
  // Windows: managed markers are injected into the cmd.exe command line (WMIC/CIM omit child env).
  if (
    /\bcmd(?:\.exe)?\b/i.test(command)
    && command.includes(`${ADE_OPENCODE_MANAGED_ENV}=1`)
    && /\bopencode(?:\.cmd|\.bat|\.exe)?\b/i.test(command)
    && /\bserve\b/i.test(command)
  ) {
    return true;
  }
  if (!/\bopencode(?:\.cmd|\.bat|\.exe)?\b\s+serve\b/i.test(command)) return false;
  if (command.includes(`${ADE_OPENCODE_MANAGED_ENV}=1`)) return true;
  // Keep recognizing older isolated servers that predate the ownership marker.
  return command.includes("OPENCODE_DISABLE_PROJECT_CONFIG=1")
    && configMarkers.some((marker) => command.includes(marker));
}

/**
 * On-disk record of a server process ADE launched. Windows process listings do
 * not expose a child's environment, so the `ADE_OPENCODE_MANAGED` marker that
 * identifies managed servers in `ps -wwE` output on macOS (and `/proc/<pid>/environ`
 * on Linux) has no Windows equivalent. This registry is the platform-neutral
 * identity: it survives an ADE crash, so the next launch can reap the servers the
 * dead process left behind on every platform.
 */
type ManagedOpenCodeServerRecord = {
  pid: number;
  port: number;
  ownerPid: number;
  startedAt: number;
  /** The server's generated config, which holds provider keys; removed with the record. */
  configFile?: string;
};

function managedServerRegistryDirs(): string[] {
  return resolveKnownAdeManagedOpenCodeRoots().map((root) => (
    path.join(root, `xdg-v${ADE_OPENCODE_XDG_LAYOUT_VERSION}`, "runtime", "servers")
  ));
}

function managedServerRecordPath(pid: number): string {
  return path.join(
    resolveAdeOpenCodeIsolationPaths().runtimeDir,
    "servers",
    `${pid}.json`,
  );
}

export function writeManagedServerRecord(record: ManagedOpenCodeServerRecord): void {
  try {
    const filePath = managedServerRecordPath(record.pid);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(record), "utf8");
  } catch {
    // Recovery is best-effort; a registry write failure must not fail a launch.
  }
}

export function removeManagedServerRecord(pid: number, options: { keepConfig?: boolean } = {}): void {
  for (const dir of managedServerRegistryDirs()) {
    const file = path.join(dir, `${pid}.json`);
    try {
      const record = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ManagedOpenCodeServerRecord>;
      if (!options.keepConfig && typeof record.configFile === "string") removeProfileConfig(record.configFile);
    } catch {
      // No record here, or an unreadable one.
    }
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // ignore
    }
  }
}

function readManagedServerRecords(): Array<{ file: string; record: ManagedOpenCodeServerRecord }> {
  const out: Array<{ file: string; record: ManagedOpenCodeServerRecord }> = [];
  const seenPids = new Set<number>();
  for (const dir of managedServerRegistryDirs()) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ManagedOpenCodeServerRecord>;
        const pid = Number(parsed.pid);
        const ownerPid = Number(parsed.ownerPid);
        if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ownerPid) || ownerPid <= 0) {
          fs.rmSync(file, { force: true });
          continue;
        }
        if (seenPids.has(pid)) continue;
        seenPids.add(pid);
        out.push({
          file,
          record: {
            pid,
            ownerPid,
            port: Number.isInteger(Number(parsed.port)) ? Number(parsed.port) : 0,
            startedAt: Number.isFinite(Number(parsed.startedAt)) ? Number(parsed.startedAt) : 0,
            ...(typeof parsed.configFile === "string" ? { configFile: parsed.configFile } : {}),
          },
        });
      } catch {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }
  return out;
}

function parseManagedOwnerPid(command: string): number | null {
  const match = command.match(new RegExp(`${ADE_OPENCODE_OWNER_PID_ENV}=(\\d+)`, "i"));
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Terminate an orphaned managed server, escalating once if it survives the
 * grace period. Windows has no POSIX signals, so it uses a `taskkill /T /F`
 * tree kill on both passes; Unix escalates SIGTERM → SIGKILL.
 */
async function terminateOrphanProcess(
  pid: number,
  confirm?: (pid: number) => boolean,
): Promise<OrphanTerminationOutcome> {
  return await terminateProcessOrphan(pid, {
    platform: process.platform,
    graceMs: ORPHAN_RECOVERY_TERM_GRACE_MS,
    isAlive: (target) => openCodeProcesses.isProcessAlive(target),
    waitMs: (ms) => openCodeProcesses.waitForMs(ms),
    kill: (target, signal) => openCodeProcesses.killProcess(target, signal),
    killTree: (target) => openCodeProcesses.killProcessTree(target),
    ...(confirm ? { confirm } : {}),
  });
}

/**
 * Reap managed servers whose owner is gone: by process listing first, then by
 * the on-disk registry. `activePorts` and `activePids` name this process's live
 * or launching servers, which recovery must never touch (including if Windows
 * recycles a recently-exited orphan PID into a concurrent launch).
 */
export async function recoverManagedOpenCodeOrphans(args: {
  force?: boolean;
  logger?: Logger | null;
  activePorts: () => ReadonlySet<number>;
  activePids?: () => ReadonlySet<number>;
}): Promise<OpenCodeOrphanRecoveryResult> {
  if (orphanRecoveryPromise) {
    const inFlightResult = await orphanRecoveryPromise;
    if (!args.force) {
      return inFlightResult;
    }
  }

  if (!args.force && orphanRecoveryCompleted) {
    return lastOrphanRecoveryResult;
  }

  const recoveryPromise = (async () => {
    const configMarkers = buildManagedConfigMarkers();
    const recoveredPids: number[] = [];
    const skippedPids: number[] = [];
    const handledPids = new Set<number>();
    const snapshot = await openCodeProcesses.listProcessesAsync();
    // Read after the listing, which now waits on a worker: a server this process
    // starts meanwhile registers its launch port before it spawns, so it is covered.
    const activePorts = args.activePorts();
    const commandByPid = new Map(snapshot.map((proc) => [proc.pid, proc.command]));

    const isNotActivePid = (pid: number): boolean => !(args.activePids?.().has(pid) ?? false);

    for (const proc of snapshot) {
      if (proc.pid === process.pid) continue;
      if (!isManagedOpenCodeServeCommand(proc.command, configMarkers)) continue;
      if (!isNotActivePid(proc.pid)) {
        skippedPids.push(proc.pid);
        continue;
      }

      const ownerPid = parseManagedOwnerPid(proc.command);
      if (ownerPid === process.pid) {
        const port = parseManagedOpenCodePort(proc.command);
        if (port != null && activePorts.has(port)) {
          skippedPids.push(proc.pid);
          continue;
        }
      }
      const ownerAlive = ownerPid != null
        && openCodeProcesses.isProcessAlive(ownerPid);
      const isOrphan = ownerPid != null
        ? !ownerAlive || ownerPid === process.pid
        : proc.ppid === 1;

      if (!isOrphan) {
        skippedPids.push(proc.pid);
        continue;
      }

      const outcome = await terminateOrphanProcess(proc.pid, isNotActivePid);
      if (outcome !== "exited") {
        skippedPids.push(proc.pid);
        if (outcome === "survived") {
          args.logger?.warn("opencode.server_orphan_recovery_failed", {
            pid: proc.pid,
            ownerPid,
            ppid: proc.ppid,
          });
        }
        continue;
      }
      handledPids.add(proc.pid);
      recoveredPids.push(proc.pid);
      args.logger?.warn("opencode.server_orphan_recovered", {
        pid: proc.pid,
        ownerPid,
        ppid: proc.ppid,
        port: parseManagedOpenCodePort(proc.command),
      });
      removeManagedServerRecord(proc.pid);
    }

    // Second pass: the on-disk registry. This is the only identity that works on
    // Windows, where a process listing cannot show a child's environment and the
    // managed markers therefore never appear on the server's command line.
    const registryActivePorts = args.activePorts();
    for (const { file, record } of readManagedServerRecords()) {
      if (record.pid === process.pid) continue;
      if (handledPids.has(record.pid)) continue;
      if (!isNotActivePid(record.pid)) {
        skippedPids.push(record.pid);
        continue;
      }
      if (!openCodeProcesses.isProcessAlive(record.pid)) {
        removeManagedServerRecord(record.pid);
        continue;
      }
      // Guard against PID reuse: the live process must still look like the
      // recorded OpenCode server on its recorded port before we kill it.
      const command = commandByPid.get(record.pid);
      if (command === undefined) {
        // The process listing may have failed or missed a newer process. Keep
        // the record for a later pass rather than killing an unidentified PID.
        skippedPids.push(record.pid);
        continue;
      }
      if (!commandLooksLikeOpenCodeServe(command) || (record.port > 0 && !commandHasPort(command, record.port))) {
        const ownerAlive = record.ownerPid === process.pid || openCodeProcesses.isProcessAlive(record.ownerPid);
        if (!ownerAlive && typeof record.configFile === "string") removeProfileConfig(record.configFile);
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // ignore
        }
        continue;
      }
      const livePort = parseManagedOpenCodePort(command);
      if (livePort != null && registryActivePorts.has(livePort)) {
        skippedPids.push(record.pid);
        continue;
      }
      const ownerAlive = record.ownerPid !== process.pid
        && openCodeProcesses.isProcessAlive(record.ownerPid);
      if (ownerAlive) {
        skippedPids.push(record.pid);
        continue;
      }
      if (record.ownerPid === process.pid && record.port > 0 && registryActivePorts.has(record.port)) {
        skippedPids.push(record.pid);
        continue;
      }
      const outcome = await terminateOrphanProcess(record.pid, isNotActivePid);
      if (outcome !== "exited") {
        skippedPids.push(record.pid);
        if (outcome === "survived") {
          args.logger?.warn("opencode.server_orphan_recovery_failed", {
            pid: record.pid,
            ownerPid: record.ownerPid,
            source: "registry",
          });
        }
        continue;
      }
      handledPids.add(record.pid);
      recoveredPids.push(record.pid);
      args.logger?.warn("opencode.server_orphan_recovered", {
        pid: record.pid,
        ownerPid: record.ownerPid,
        port: record.port,
        source: "registry",
      });
      removeManagedServerRecord(record.pid);
    }

    lastOrphanRecoveryResult = { recoveredPids, skippedPids };
    // Keep recovery retryable when a listing failed while registry records were waiting.
    if (snapshot.length > 0 || skippedPids.length === 0) orphanRecoveryCompleted = true;
    return lastOrphanRecoveryResult;
  })().finally(() => {
    orphanRecoveryPromise = null;
  });

  orphanRecoveryPromise = recoveryPromise;
  return await recoveryPromise;
}

function isProfileConfigFile(file: string): boolean {
  const dir = path.resolve(resolveAdeOpenCodeIsolationPaths().root, "config-ade");
  const resolved = path.resolve(file);
  return path.dirname(resolved) === dir && resolved.endsWith(".json");
}

export function removeProfileConfig(file: string): void {
  // A registry record is data on disk: never delete a path it names outside the config directory.
  if (!isProfileConfigFile(file)) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // ignore
  }
}

/** The last recovery pass, for diagnostics. */
export function lastOpenCodeOrphanRecovery(): OpenCodeOrphanRecoveryResult {
  return lastOrphanRecoveryResult;
}
