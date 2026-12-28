import { execFile, spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "../logging/logger";
import { killWindowsProcessTree, killWindowsProcessTreeAsync, resolveCliSpawnInvocation } from "../shared/processExecution";
import { signalProcessGroup } from "../shared/utils";
import { killOrphansOfDeadWindowsProcesses, readWindowsProcessStartMs } from "../devServers/devServerStop";
import { PROCESS_START_TIME_TOLERANCE_MS } from "../processes/processStartTime";
import { resolveMachineAdeLayout } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { createPrivateKeyStreamFilter, scrubOutputTail } from "../../../shared/sentry/scrub";
import { withClaudePassEnv } from "../claudePass/claudePassLaunch";
import {
  moveClaudeMcpConfigOffArgv,
  pruneStaleClaudeMcpConfigFilesAsync,
  removeClaudeMcpConfigFiles,
} from "./claudeMcpConfigFile";
import { holdToolInstallsWhileRunning } from "../../../../../ade-cli/src/services/tools/inUse";

/**
 * Every process's command line, for the MCP config sweep; null on Windows or
 * when `ps` fails. Skipped when the folder holds nothing to sweep.
 */
async function readLiveCommandLinesAsync(dir: string, platform: NodeJS.Platform): Promise<string | null> {
  if (platform === "win32") return null;
  try {
    const entries = await fs.promises.readdir(dir);
    if (!entries.some((name) => name.endsWith(".json"))) return null;
  } catch {
    return null;
  }
  return await new Promise<string | null>((resolve) => {
    execFile(
      "ps",
      ["-axww", "-o", "args="],
      { encoding: "utf8", timeout: 3_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        resolve(!error && typeof stdout === "string" ? stdout : null);
      },
    );
  });
}

function scheduleStaleClaudeMcpConfigPrune(
  platform: NodeJS.Platform,
  logger: Pick<Logger, "debug" | "warn">,
): void {
  const dir = claudeMcpConfigDir();
  const timer = setImmediate(() => {
    void (async () => {
      const liveCommandLines = await readLiveCommandLinesAsync(dir, platform);
      await pruneStaleClaudeMcpConfigFilesAsync(dir, CLAUDE_MCP_CONFIG_MAX_AGE_MS, liveCommandLines);
    })().catch((error) => {
      logger.warn("agent_chat.claude_mcp_config_prune_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  timer.unref?.();
}

/**
 * Where each Claude process's MCP config file lives while it runs: ADE's own
 * private folder, beside the tracked terminals' (`mcp-launch`), never the
 * shared temp folder another user could create first.
 */
function claudeMcpConfigDir(): string {
  return path.join(resolveMachineAdeLayout().adeDir, "mcp-launch", "chat");
}
/** Where no command line can be read (Windows), a file this old is stale. */
const CLAUDE_MCP_CONFIG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export type ClaudeSubprocessMetadata = {
  sessionId: string;
  sdkSessionId?: string | null;
  laneId: string;
  cwd: string;
};

export type ClaudeSubprocessRecord = ClaudeSubprocessMetadata & {
  pid: number;
  ownerPid: number;
  command: string;
  args: string[];
  createdAt: string;
  /** Windows: when a start first found this process and its owner gone (`WINDOWS_GONE_RECORD_KEEP_MS`). */
  goneSinceMs?: number;
  /** Windows, with `goneSinceMs`: the owner crashed, and was dead by then (`reapWindowsOrphans`). */
  ownerAliveUntilMs?: number;
};

/**
 * Windows: how long the record of a gone Claude waits for the brain that knows
 * how its owner ended. The list is one file for every DAEX channel, and another
 * channel's start can read it first.
 */
const WINDOWS_GONE_RECORD_KEEP_MS = 60 * 60_000;
/**
 * Windows: how long a start waits before it stops a crashed brain's orphans. An
 * installer that a chat runs also ends the brain by force, and would be one of
 * them; it replaces this brain within that time.
 */
const WINDOWS_ORPHAN_REAP_DELAY_MS = 30_000;
/**
 * The chats of each such cleanup that runs now. Shared, because the reaper of
 * one open project takes the records of all, also of one that opens meanwhile.
 */
const windowsOrphanReapsRunning = new Set<ReadonlySet<string>>();

type ClaudeChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

/** Listeners per event on one Claude child (`spawnClaudeCodeProcess` counts its `exit` listeners). */
const CLAUDE_CHILD_MAX_LISTENERS = 20;

/** Characters of a chat's Claude stderr kept for failure reports, and how many chats keep one. */
const STDERR_TAIL_MAX_CHARS = 4_000;
const STDERR_TAIL_MAX_SESSIONS = 32;
const STDERR_TAIL_REPORT_LINES = 20;
const STDERR_TAIL_REPORT_CHARS = 2_000;
const STDERR_TAIL_LINE_CHARS = 300;

/**
 * The last `maxChars` of `text`, minus the first line when the cut lands inside
 * it: a line whose start was cut off could hold the end of a secret without
 * the prefix the scrubber recognizes it by.
 */
function keepTrailingWholeLines(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const kept = text.slice(-maxChars);
  if (text[text.length - maxChars - 1] === "\n") return kept;
  const newline = kept.indexOf("\n");
  return newline === -1 ? "" : kept.slice(newline + 1);
}

/**
 * Image names a registered Claude subprocess can legitimately be running under
 * on Windows: the resolved executable itself, or the interpreter that a shim
 * hands off to (`claude.cmd` runs under cmd.exe, `claude.ps1` under PowerShell,
 * an npm-linked entry under node.exe).
 */
function windowsExpectedImageNames(command: string): string[] {
  const base = path.win32.basename(command).toLowerCase();
  const stem = base.replace(/\.(cmd|bat|ps1|exe|com)$/u, "");
  return [base, `${stem}.exe`, "cmd.exe", "powershell.exe", "pwsh.exe", "node.exe", "conhost.exe"];
}

type WindowsPidProbeResult =
  | { status: "running"; image: string }
  | { status: "not_running" }
  | { status: "probe_failed" };

async function windowsPidImageNameAsync(pid: number): Promise<WindowsPidProbeResult> {
  return await new Promise<WindowsPidProbeResult>((resolve) => {
    try {
      execFile(
        "tasklist.exe",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { encoding: "utf8", windowsHide: true, timeout: 5_000 },
        (error, stdout) => {
          if (error) {
            resolve({ status: "probe_failed" });
            return;
          }
          // CSV row: "image.exe","1234","Console","1","12,345 K"
          // When no matching PID exists, tasklist exits 0 with a non-CSV INFO line.
          const name = String(stdout ?? "").trim().match(/^"([^"]+)"/u)?.[1];
          resolve(name ? { status: "running", image: name.toLowerCase() } : { status: "not_running" });
        },
      );
    } catch {
      resolve({ status: "probe_failed" });
    }
  });
}

async function classifyWindowsPidForRecordAsync(
  record: ClaudeSubprocessRecord,
): Promise<"matches" | "reused" | "not_running" | "probe_failed"> {
  const probe = await windowsPidImageNameAsync(record.pid);
  if (probe.status !== "running") return probe.status;
  if (!windowsExpectedImageNames(record.command).includes(probe.image)) return "reused";
  // `node.exe` or `cmd.exe` can be anyone's. A process younger than the record got the pid later.
  const startedMs = await readWindowsProcessStartMs(record.pid);
  if (startedMs == null) return "probe_failed";
  return startedMs - Date.parse(record.createdAt) > PROCESS_START_TIME_TOLERANCE_MS ? "reused" : "matches";
}

/** What POSIX `ps` can tell us about a bare pid: is it ours, and does it lead a group? */
export type PosixProcessInfo = {
  pgid: number;
  /** Seconds since the process started, from `ps -o etime=`. */
  elapsedSeconds: number;
  command: string;
};

/**
 * Commands that identify nothing. The SDK spawns `node <cli.js>` whenever the
 * resolved Claude CLI is not directly spawnable, so `record.command` is often
 * the interpreter — and a packaged desktop build's interpreter is ADE itself.
 * Accepting on those stems means "any node process on this machine looks like
 * us", which, now that a bad accept force-kills a whole process GROUP, is how
 * ADE could kill its own freshly restarted brain after a pid reuse. The
 * recorded argv path has to carry the match instead.
 */
const GENERIC_INTERPRETER_STEMS: ReadonlySet<string> = new Set([
  "node", "bun", "deno", "sh", "bash", "zsh", "python", "python3", "electron", "ade",
]);

/** `[[dd-]hh:]mm:ss` — the one `etime` format macOS and Linux `ps` agree on. */
export function parseEtimeSeconds(raw: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(raw.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86_400
    + Number(hours ?? 0) * 3_600
    + Number(minutes ?? 0) * 60
    + Number(seconds ?? 0)
  );
}

/**
 * The POSIX counterpart to `windowsPidLooksLikeRecord`, and deliberately just
 * as permissive: only refuse when the live process positively cannot be the one
 * we recorded.
 *
 * Two independent checks, because a bad accept here now force-kills a whole
 * process GROUP rather than a single pid:
 *
 *  1. Start time. A pid that has been alive for less time than the record has
 *     existed cannot be the process the record describes — it was handed out
 *     after we wrote the record down. `windows-quirks.md` states the rule
 *     directly: a recorded PID alone is not identity.
 *  2. The command line. `ps` reports the full argv, so the command's own
 *     basename or a recorded PATH-shaped argument is enough — an interpreter
 *     shim (`node …/cli.js`) legitimately shares nothing with `options.command`
 *     but everything with its args. Bare flag tokens deliberately do NOT count:
 *     matching on `--model` or `stream-json` would accept an unrelated node
 *     process, and there is no blanket "contains claude" shortcut for the same
 *     reason — the user's own `claude` CLI is the single most likely collider
 *     on an ADE machine.
 */
function posixPidLooksLikeRecord(record: ClaudeSubprocessRecord, info: PosixProcessInfo): boolean {
  const recordedAtMs = Date.parse(record.createdAt);
  if (Number.isFinite(recordedAtMs) && info.elapsedSeconds >= 0) {
    const processStartedAtMs = Date.now() - info.elapsedSeconds * 1_000;
    // `etime` is whole seconds and clocks drift, so allow a minute of slack
    // before calling a process younger than its record an impostor.
    if (processStartedAtMs - recordedAtMs > 60_000) return false;
  }
  const haystack = info.command.trim().toLowerCase();
  if (!haystack) return true;
  const stem = path.posix.basename(record.command).toLowerCase().replace(/\.(js|cjs|mjs|sh)$/u, "");
  if (stem.length >= 3 && !GENERIC_INTERPRETER_STEMS.has(stem) && haystack.includes(stem)) return true;
  return record.args.some((arg) => {
    const value = String(arg);
    if (!value.includes("/")) return false;
    const base = path.posix.basename(value).toLowerCase();
    return base.length >= 3 && haystack.includes(base);
  });
}

/**
 * The POSIX counterpart to `windowsPidImageName`. One `ps` read answers both
 * questions the stale-registry path has about a pid it has no handle for:
 * whether it still looks like the process we recorded (PID reuse), and whether
 * it leads its own process group (so the whole tree can be signalled at once).
 */
function readPosixProcessInfoSync(pid: number): PosixProcessInfo | null {
  try {
    // Bare `ps` off PATH, matching `ptyService.ts`: it lives in /bin on macOS
    // and /usr/bin on several Linux distributions, so an absolute path is the
    // portability bug.
    // `etime` rather than `lstart`: it is whole tokens on both macOS and Linux,
    // where `lstart` is a five-word date this would have to reassemble.
    const result = spawnSync("ps", ["-o", "pgid=,etime=,command=", "-p", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 2_000,
    });
    if (result.error || result.status !== 0) return null;
    const line = String(result.stdout ?? "").trim().split("\n")[0]?.trim();
    if (!line) return null;
    const match = /^(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!match) return null;
    const pgid = Number.parseInt(match[1] as string, 10);
    if (!Number.isInteger(pgid) || pgid <= 0) return null;
    const elapsedSeconds = parseEtimeSeconds(match[2] as string);
    if (elapsedSeconds == null) return null;
    return { pgid, elapsedSeconds, command: (match[3] ?? "").trim() };
  } catch {
    return null;
  }
}

type LiveClaudeSubprocess = {
  record: ClaudeSubprocessRecord;
  process: SpawnedProcess;
  killTimer: ReturnType<typeof setTimeout> | null;
  /**
   * True when ADE spawned this child `detached`, which on POSIX makes it a
   * process-group leader — the precondition for signalling `-pid` and taking
   * its MCP servers and other grandchildren down with it.
   */
  groupLeader: boolean;
};

export type ClaudeSubprocessReaper = ReturnType<typeof createClaudeSubprocessReaper>;

export function createClaudeSubprocessReaper(args: {
  logger: Pick<Logger, "debug" | "warn">;
  killGraceMs?: number;
  spawnProcess?: typeof spawn;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  registryPath?: string | null;
  processKill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
  /** Overridable so the POSIX and Windows kill paths can each be exercised. */
  platform?: NodeJS.Platform;
  /** POSIX identity/process-group probe; overridable for the same reason. */
  readProcessInfo?: (pid: number) => PosixProcessInfo | null;
  /**
   * The brain whose crash this one started after, and the longest time it can
   * have lived when that is known (`crashedBrain`). Null after any orderly stop.
   */
  crashedOwner?: () => { pid: number; lived?: { fromMs: number; untilMs: number } } | null;
}) {
  const logger = args.logger;
  const platform = args.platform ?? process.platform;
  const isWindows = platform === "win32";
  const killGraceMs = args.killGraceMs ?? 5_000;
  scheduleStaleClaudeMcpConfigPrune(platform, logger);
  const spawnProcess = args.spawnProcess ?? spawn;
  const setTimer = args.setTimer ?? setTimeout;
  const clearTimer = args.clearTimer ?? clearTimeout;
  const registryPath = args.registryPath === null
    ? null
    : args.registryPath ?? path.join(os.tmpdir(), "ade-claude-subprocesses.json");
  const processKill = args.processKill ?? ((pid: number, signal?: NodeJS.Signals | 0) => process.kill(pid, signal as NodeJS.Signals | undefined));
  const readProcessInfo = args.readProcessInfo ?? readPosixProcessInfoSync;
  const live = new Map<number, LiveClaudeSubprocess>();
  const windowsReapInFlight = new Set<number>();
  const crashedOwner = isWindows ? args.crashedOwner?.() ?? null : null;
  /**
   * When ADE last signalled one of a chat's processes. A Claude process that
   * dies of SIGTERM/SIGKILL with no ADE stop behind it was stopped from
   * outside, and the failure card says so instead of the bare exit code.
   */
  const adeTerminatedAt = new Map<string, number>();
  /**
   * The end of what each chat's Claude process wrote to stderr, newest chats
   * last. A process that exits with only a code is explained by its last
   * lines, and nothing else keeps them.
   */
  const stderrTailBySession = new Map<string, string>();
  /** Chats whose kept tail was cut inside a line that has not ended yet. */
  const stderrMidLineCut = new Set<string>();
  const captureStderrTail = (child: { stderr?: Readable | null }, sessionId: string): void => {
    const stream = child.stderr;
    if (!stream) return;
    // Keys come out as the text arrives, before the tail is cut: a cut that
    // dropped a key's BEGIN line would leave its body unrecognizable, and a key
    // longer than the tail would never show its END. One filter per stream.
    const keyFilter = createPrivateKeyStreamFilter();
    // Always drained: a full pipe would stall the CLI.
    stream.on("data", (chunk: Buffer | string) => {
      const text = keyFilter.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      if (!text) return;
      // A cut that left nothing ended inside a line; that line's rest arrives
      // here without the start the scrubber recognizes it by, so drop it.
      let incoming = text;
      if (stderrMidLineCut.has(sessionId)) {
        const newline = incoming.indexOf("\n");
        if (newline === -1) return;
        incoming = incoming.slice(newline + 1);
        stderrMidLineCut.delete(sessionId);
      }
      const combined = `${stderrTailBySession.get(sessionId) ?? ""}${incoming}`;
      const next = keepTrailingWholeLines(combined, STDERR_TAIL_MAX_CHARS);
      if (!next && combined.length > STDERR_TAIL_MAX_CHARS && !combined.endsWith("\n")) {
        stderrMidLineCut.add(sessionId);
      }
      stderrTailBySession.delete(sessionId);
      stderrTailBySession.set(sessionId, next);
      if (stderrTailBySession.size > STDERR_TAIL_MAX_SESSIONS) {
        const oldest = stderrTailBySession.keys().next();
        if (!oldest.done) {
          stderrTailBySession.delete(oldest.value);
          stderrMidLineCut.delete(oldest.value);
        }
      }
    });
    stream.on("error", () => {
      // The process is going away; its tail so far is what there is.
    });
  };

  /**
   * The POSIX half of "kill the tree, not the leaf" — the counterpart to the
   * `taskkill /T /F` the Windows branches already run.
   *
   * A Claude SDK process owns 2-4 MCP servers plus their own children, so
   * signalling the single recorded pid leaves that whole fan-out orphaned and
   * holding its memory; a SIGKILL escalation makes it permanent. ADE spawns the
   * child `detached` (see `spawnClaudeCodeProcess`), which on POSIX makes it a
   * process-group leader, so `kill(-pid)` reaches every descendant that did not
   * deliberately leave the group.
   *
   * The ladder mirrors `signalChildProcessTree` in `../shared/utils.ts`, but the
   * contract is genuinely different, which is why this is not a call into it.
   * That helper signals `-pid` UNCONDITIONALLY — correct for its callers, which
   * all spawn `detached`. This one refuses to signal a group without proof of
   * leadership, and it also has to serve the stale-registry path, where there is
   * no child handle at all. Adding those two shapes to the shared helper would
   * push reaper-specific optionality into code used across the codebase.
   *
   * `groupLeader` is never assumed: signalling a negative pid that is NOT our
   * group leader would either fail harmlessly (no such group) or, after pid
   * reuse, hit somebody else's group. Callers pass proof — construction for a
   * live child we spawned, a `ps` read for a bare registry record.
   *
   * The shared helper's PID-reuse guard (refuse once `exitCode`/`signalCode` is
   * set) is not repeated inside here: on the live path `terminateLiveEntry`'s
   * `exited()` gate already applies it before both the signal and the
   * escalation, and the registry path has no handle to read it from and uses
   * the `ps` identity check instead.
   */
  const signalPosixTree = (
    pid: number,
    signal: NodeJS.Signals,
    child: Pick<ClaudeChildProcess, "kill"> | null,
    groupLeader: boolean,
  ): boolean => {
    if (groupLeader) {
      try {
        signalProcessGroup(pid, signal, processKill);
        return true;
      } catch {
        // The group is already gone, or this pid never led one. Fall through
        // to the single-process paths rather than giving up on the leader.
      }
    }
    if (child) {
      try {
        if (child.kill(signal)) return true;
      } catch {
        // fall through to signalling the pid directly
      }
    }
    try {
      processKill(pid, signal);
      return true;
    } catch {
      return false;
    }
  };

  const readRegistry = (): ClaudeSubprocessRecord[] => {
    if (!registryPath || !fs.existsSync(registryPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((entry): entry is ClaudeSubprocessRecord => {
        const record = entry && typeof entry === "object" ? entry as Partial<ClaudeSubprocessRecord> : null;
        return Boolean(
          record
          && Number.isInteger(record.pid)
          && (record.pid ?? 0) > 0
          && Number.isInteger(record.ownerPid)
          && (record.ownerPid ?? 0) > 0
          && typeof record.sessionId === "string"
          && typeof record.laneId === "string"
          && typeof record.cwd === "string"
          && typeof record.command === "string"
          && Array.isArray(record.args)
          && typeof record.createdAt === "string",
        );
      });
    } catch (error) {
      logger.warn("agent_chat.claude_subprocess_registry_read_failed", {
        registryPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };

  const writeRegistry = (records: ClaudeSubprocessRecord[]): void => {
    if (!registryPath) return;
    try {
      fs.mkdirSync(path.dirname(registryPath), { recursive: true });
      const tmpPath = `${registryPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(records, null, 2)}\n`, "utf8");
      fs.renameSync(tmpPath, registryPath);
    } catch (error) {
      logger.warn("agent_chat.claude_subprocess_registry_write_failed", {
        registryPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const isPidAlive = (pid: number): boolean => {
    try {
      processKill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // Windows: a new Claude can get the pid of a dead one, whose record must stay
  // for the orphan cleanup (`keptGoneRecord`).
  const withoutPid = (records: ClaudeSubprocessRecord[], pid: number): ClaudeSubprocessRecord[] =>
    records.filter((record) => record.pid !== pid || (isWindows && record.ownerPid !== process.pid));

  const removeRegistryPid = (pid: number): void => {
    if (!registryPath) return;
    writeRegistry(withoutPid(readRegistry(), pid));
  };

  const isSameRecord = (a: ClaudeSubprocessRecord, b: ClaudeSubprocessRecord): boolean =>
    a.pid === b.pid && a.ownerPid === b.ownerPid && a.createdAt === b.createdAt;

  const removeMatchingRegistryRecord = (target: ClaudeSubprocessRecord): void => {
    if (!registryPath) return;
    writeRegistry(readRegistry().filter((entry) => !isSameRecord(entry, target)));
  };

  const upsertRegistryRecord = (record: ClaudeSubprocessRecord): void => {
    if (!registryPath) return;
    // This Claude has the pid now, so an older one with it is gone: nothing may
    // stop this one from that record, also not another DAEX on this computer.
    const others = withoutPid(readRegistry(), record.pid).map((entry) =>
      entry.pid === record.pid ? { ...entry, goneSinceMs: entry.goneSinceMs ?? Date.now() } : entry);
    writeRegistry([...others, record]);
  };

  /** Windows: by when this Claude's owner was dead, if it is the brain that crashed; else undefined. */
  const ownerAliveUntil = (record: ClaudeSubprocessRecord): number | undefined => {
    if (record.ownerAliveUntilMs != null) return record.ownerAliveUntilMs;
    const lived = record.ownerPid === crashedOwner?.pid ? crashedOwner.lived : undefined;
    // An earlier brain can have had the same pid.
    return lived && Date.parse(record.createdAt) >= lived.fromMs ? lived.untilMs : undefined;
  };

  /**
   * Windows: the record of a Claude that is gone, as it stays on the list: until
   * its orphans are stopped (`reapWindowsOrphans`), or for an hour. Null: drop it.
   */
  const keptGoneRecord = (record: ClaudeSubprocessRecord): ClaudeSubprocessRecord | null => {
    const goneSinceMs = record.goneSinceMs ?? Date.now();
    const ownerAliveUntilMs = ownerAliveUntil(record);
    if (Date.now() - goneSinceMs >= WINDOWS_GONE_RECORD_KEEP_MS) return null;
    if (ownerAliveUntilMs == null && record.pid === process.pid) return null;
    if (record.goneSinceMs === goneSinceMs && record.ownerAliveUntilMs === ownerAliveUntilMs) return record;
    return { ...record, goneSinceMs, ...(ownerAliveUntilMs != null ? { ownerAliveUntilMs } : {}) };
  };

  /**
   * Windows: stop what a crashed brain's Claude left running. Node puts each
   * child in a job object that ends it with the brain, but the child's own
   * children leave that job at once. So a crash ends Claude and leaves its MCP
   * servers and background commands with no owner, and no live pid to walk
   * the tree from. DAEX makes no job for the whole tree: an update, an
   * installer or a brain started from a chat must outlive this process.
   *
   * Only in a brain that started after a crash, for the same reason: an update
   * that stops the brain on purpose may run in one of these trees.
   */
  const reapWindowsOrphans = (): void => {
    const records = readRegistry();
    const due = records.filter((record) => record.ownerAliveUntilMs != null);
    if (due.length === 0) return;
    // Off the list first: each open project has a reaper, and one cleanup is enough.
    writeRegistry(records.filter((record) => record.ownerAliveUntilMs == null));
    const leaders = due.map(({ pid }) => pid);
    const chats = new Set(due.map(({ sessionId }) => sessionId));
    windowsOrphanReapsRunning.add(chats);
    void killOrphansOfDeadWindowsProcesses(due.map((record) => ({
      pid: record.pid,
      aliveFromMs: Date.parse(record.createdAt),
      aliveUntilMs: record.ownerAliveUntilMs ?? 0,
    })), { logger }).then((pids) => {
      logger[pids.length > 0 ? "warn" : "debug"]("agent_chat.claude_subprocess_orphans_reaped", { leaders, pids });
    }, (error: unknown) => {
      logger.warn("agent_chat.claude_subprocess_orphan_reap_failed", {
        leaders,
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      windowsOrphanReapsRunning.delete(chats);
    });
  };

  const terminatePid = (record: ClaudeSubprocessRecord, reason: string): void => {
    // `reapStaleRegistry` skips records whose OWNER is us, never records whose
    // subject pid is. After a crash-and-fast-restart the OS can hand our own
    // new pid to a record written seconds earlier, and we spawn detached — so
    // we would look like a group leader that matches, and force-kill our own
    // process group.
    if (record.pid === process.pid) {
      removeRegistryPid(record.pid);
      return;
    }
    if (!isPidAlive(record.pid)) {
      removeRegistryPid(record.pid);
      return;
    }
    if (isWindows) {
      if (windowsReapInFlight.has(record.pid)) return;
      windowsReapInFlight.add(record.pid);
      // Keep the registry record on disk until the async `tasklist.exe` check
      // finishes so a Brain exit mid-probe cannot lose track of an orphan, and
      // re-check both live children and PID liveness before killing so a newly
      // spawned process that reused this PID is never terminated.
      void classifyWindowsPidForRecordAsync(record)
        .then((verdict) => {
          // Windows ends Claude with its brain, so a pid that runs is most
          // likely another program's: no clear answer leaves it alone.
          if (verdict !== "matches" || live.has(record.pid) || !isPidAlive(record.pid)) {
            if (verdict === "reused" || verdict === "probe_failed") {
              logger.warn(`agent_chat.claude_subprocess_pid_${verdict}`, {
                pid: record.pid,
                sessionId: record.sessionId,
                reason,
              });
            }
            // Each open project has a reaper: another one can have marked this
            // record for the orphan cleanup, or taken it, since the probe began.
            writeRegistry(readRegistry().flatMap((entry) =>
              isSameRecord(entry, record) ? keptGoneRecord(entry) ?? [] : entry));
            return;
          }
          logger.warn("agent_chat.claude_subprocess_terminate", {
            pid: record.pid,
            sessionId: record.sessionId,
            reason,
          });
          // `process.kill(pid, "SIGTERM")` on Windows is an immediate, ungraceful
          // TerminateProcess of that one PID — it leaves the Claude binary's own
          // children (ripgrep, MCP servers, node) orphaned. There is no graceful
          // stage to escalate from, so kill the whole tree in one step.
          void killWindowsProcessTreeAsync(record.pid, (detail) => {
            logger.warn("agent_chat.claude_subprocess_taskkill_failed", { ...detail, sessionId: record.sessionId });
          });
          removeMatchingRegistryRecord(record);
        })
        .finally(() => {
          windowsReapInFlight.delete(record.pid);
        });
      return;
    }
    // POSIX has no live handle here, so one `ps` read has to answer everything:
    // does this pid still look like the process we recorded (pid reuse), is it
    // older than the record that describes it, and does it lead its own group
    // (so the tree can be taken in one signal). An unreadable answer still gets
    // reaped as a single pid — leaking a Claude subprocess is the worse failure.
    const info = readProcessInfo(record.pid);
    if (info && !posixPidLooksLikeRecord(record, info)) {
      logger.warn("agent_chat.claude_subprocess_pid_reused", {
        pid: record.pid,
        sessionId: record.sessionId,
        reason,
      });
      removeRegistryPid(record.pid);
      return;
    }
    const groupLeader = info?.pgid === record.pid;
    logger.warn("agent_chat.claude_subprocess_terminate", {
      pid: record.pid,
      sessionId: record.sessionId,
      reason,
      groupLeader,
    });
    if (!signalPosixTree(record.pid, "SIGTERM", null, groupLeader)) {
      removeRegistryPid(record.pid);
      return;
    }
    const killTimer = setTimer(() => {
      if (!isPidAlive(record.pid)) {
        removeRegistryPid(record.pid);
        return;
      }
      // Re-probe rather than reusing the decision made `killGraceMs` ago. If
      // the SIGTERM worked and the pid was recycled inside the grace window —
      // the exact hazard the identity check exists for — a stale `groupLeader`
      // would aim a forced group kill at the new owner.
      const escalationInfo = readProcessInfo(record.pid);
      if (escalationInfo && !posixPidLooksLikeRecord(record, escalationInfo)) {
        logger.warn("agent_chat.claude_subprocess_pid_reused", {
          pid: record.pid,
          sessionId: record.sessionId,
          reason,
        });
        removeRegistryPid(record.pid);
        return;
      }
      logger.warn("agent_chat.claude_subprocess_kill", {
        pid: record.pid,
        sessionId: record.sessionId,
        reason,
      });
      // Note this deliberately does NOT fall back to the `groupLeader` computed
      // before the grace window. No re-probe answer means no proof, and reusing
      // a stale belief is exactly what the re-probe exists to stop — so an
      // unreadable `ps` downgrades the forced kill to a single pid.
      signalPosixTree(record.pid, "SIGKILL", null, escalationInfo?.pgid === record.pid);
      removeRegistryPid(record.pid);
    }, killGraceMs);
    killTimer.unref?.();
  };

  const reapStaleRegistry = (reason: string): void => {
    if (!registryPath) return;
    const records = readRegistry();
    const survivors: ClaudeSubprocessRecord[] = [];
    for (const record of records) {
      if (record.ownerPid === process.pid) {
        survivors.push(record);
        continue;
      }
      if (isPidAlive(record.ownerPid)) {
        survivors.push(record);
        continue;
      }
      // Once seen gone, a process that has the pid now is another one: never
      // stopped from this record. Our own pid is such a reused one too.
      if (isWindows && (record.goneSinceMs != null || record.pid === process.pid || !isPidAlive(record.pid))) {
        const kept = keptGoneRecord(record);
        if (kept) survivors.push(kept);
        continue;
      }
      // On the list until the async check in `terminatePid` answers.
      if (isWindows) survivors.push(record);
      terminatePid(record, reason);
    }
    // Every project opens a reaper on the same registry. Avoid replacing
    // another process's file on a clean startup. A new Windows gone marker
    // replaces its record even when the number of records stays the same.
    const next = survivors.filter((record) => !live.has(record.pid));
    if (next.length !== records.length || next.some((record, i) => record !== records[i])) {
      writeRegistry(next);
    }
  };

  reapStaleRegistry("startup");
  /** The chats whose crashed Claude may have left programs that `reapWindowsOrphans` stops. */
  const chatsWithLeftovers = new Set(
    crashedOwner
      ? readRegistry()
        .filter((record) => ownerAliveUntil(record) != null)
        .map((record) => record.sessionId)
      : [],
  );
  let orphanReapDue = crashedOwner != null;
  if (crashedOwner) {
    setTimer(() => {
      reapWindowsOrphans();
      orphanReapDue = false;
    }, WINDOWS_ORPHAN_REAP_DELAY_MS).unref?.();
  }

  const unregister = (pid: number, reason: string): void => {
    const entry = live.get(pid);
    if (!entry) return;
    if (entry.killTimer) {
      clearTimer(entry.killTimer);
    }
    live.delete(pid);
    removeRegistryPid(pid);
    logger.debug("agent_chat.claude_subprocess_unregistered", {
      pid,
      sessionId: entry.record.sessionId,
      reason,
    });
  };

  const register = (
    child: SpawnedProcess & { pid?: number },
    metadata: ClaudeSubprocessMetadata,
    command: string,
    procArgs: string[],
    options?: { groupLeader?: boolean },
  ): void => {
    const pid = child.pid;
    if (!pid) return;
    const record: ClaudeSubprocessRecord = {
      ...metadata,
      pid,
      ownerPid: process.pid,
      command,
      args: procArgs,
      createdAt: new Date().toISOString(),
    };
    live.set(pid, {
      record,
      process: child,
      killTimer: null,
      groupLeader: options?.groupLeader === true,
    });
    upsertRegistryRecord(record);
    child.once("exit", () => unregister(pid, "exit"));
    child.once("error", () => unregister(pid, "error"));
    logger.debug("agent_chat.claude_subprocess_registered", {
      pid,
      sessionId: metadata.sessionId,
      sdkSessionId: metadata.sdkSessionId ?? null,
      laneId: metadata.laneId,
    });
  };

  const spawnClaudeCodeProcess = (
    options: SpawnOptions,
    metadata: ClaudeSubprocessMetadata,
  ): SpawnedProcess => {
    // A `.cmd`/`.bat` shim — what `npm i -g @anthropic-ai/claude-code` puts on
    // PATH — cannot be handed to `spawn` directly: since the CVE-2024-27980 fix
    // Node refuses it with EINVAL unless it goes through a command interpreter.
    // `resolveCliSpawnInvocation` produces the correctly quoted cmd.exe (or
    // PowerShell, for `.ps1`) invocation and is a no-op for a plain `.exe`.
    // The SDK's inline MCP JSON carries secrets; the command line and the
    // registry below get a private file's path instead.
    const mcpConfig = moveClaudeMcpConfigOffArgv(options.args, claudeMcpConfigDir());
    // A Claude pass account gets its token here, at the spawn, and nowhere earlier.
    const env = withClaudePassEnv(options.env, platform);
    const invocation = resolveCliSpawnInvocation(options.command, mcpConfig.args, env, platform);
    let child: ClaudeChildProcess;
    try {
      child = spawnProcess(invocation.command, invocation.args, {
        cwd: options.cwd,
        env,
        signal: options.signal,
        stdio: ["pipe", "pipe", "pipe"],
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        windowsHide: true,
        // POSIX only: put the Claude binary in its own process group so a
        // teardown can signal `-pid` and take its MCP servers (2-4 per SDK
        // process, each with children of its own) down with it. Without this the
        // reaper kills one pid and orphans several hundred MB of node processes
        // per session — the exact leak this reaper exists to prevent, one level
        // deeper. `detached` on Windows means "own console window", which is
        // both wrong and unnecessary there: `taskkill /T /F` walks the tree by
        // parent link while Claude runs, and `reapWindowsOrphans` finds what a
        // brain crash left below a dead one.
        detached: !isWindows,
      }) as ClaudeChildProcess;
    } catch (error) {
      removeClaudeMcpConfigFiles(mcpConfig.files);
      throw error;
    }
    // One Claude process collects about a dozen `exit` listeners over its life,
    // none of them per turn: Node's own for the abort signal, Sentry's child
    // process watch, ADE's three below, and the SDK's seven (its transport, its
    // close, and two waits of two each while it shuts down). Node's default of
    // 10 printed "MaxListenersExceededWarning: 11 exit listeners added to
    // [ChildProcess]" at every Claude shutdown, which reads as a leak. The
    // headroom covers that count, so a real per-call leak still warns.
    child.setMaxListeners(CLAUDE_CHILD_MAX_LISTENERS);
    if (mcpConfig.files.length) {
      // Kept for the whole life of the process: Claude reads the file at
      // start, and a reconnect may read it again.
      const cleanup = (): void => removeClaudeMcpConfigFiles(mcpConfig.files);
      child.once("exit", cleanup);
      child.once("error", cleanup);
    }
    // A chat's Claude can outlive any record of use: its copy stays while it runs.
    holdToolInstallsWhileRunning([options.command, options.args[0]], child);
    captureStderrTail(child, metadata.sessionId);
    register(child, metadata, options.command, mcpConfig.args, { groupLeader: !isWindows });
    return child;
  };

  /**
   * Windows tree kill for a live child, off the event loop.
   *
   * `terminateProcessTree` runs `taskkill /T /F` through `spawnSync` with no
   * timeout, and this runs on the turn path (a query reset, an interrupt, a
   * failed turn): a Claude tree with its MCP servers can take seconds to walk,
   * and every one of them was a brain that answered nothing. The order is
   * kept — the tree first, then the leader — because once the leader is gone
   * `taskkill /T` can no longer find its children. The exit guard is checked
   * again before the leader is killed (PID reuse).
   */
  const killWindowsTreeThenLeader = (
    child: ClaudeChildProcess | SpawnedProcess,
    signal: NodeJS.Signals,
    sessionId: string,
  ): void => {
    const exited = (): boolean => (child as { exitCode?: number | null }).exitCode != null
      || (child as { signalCode?: string | null }).signalCode != null;
    const killLeader = (): void => {
      if (exited()) return;
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    };
    const pid = (child as { pid?: number }).pid;
    if (typeof pid !== "number" || exited()) {
      killLeader();
      return;
    }
    void killWindowsProcessTreeAsync(pid, (detail) => {
      logger.warn("agent_chat.claude_subprocess_taskkill_failed", { ...detail, sessionId });
    }).then(killLeader, killLeader);
  };

  const terminateLiveEntry = (
    pid: number,
    entry: LiveClaudeSubprocess,
    reason: string,
    options?: { immediate?: boolean },
  ): void => {
    const immediate = options?.immediate === true;
    const child = entry.process;
    // `child.killed` only means "a signal was sent", not "the process exited" —
    // gate on exit/signal codes so a hung child still gets the SIGKILL escalation.
    const exited = () => child.exitCode !== null || (child as { signalCode?: string | null }).signalCode != null;
    if (exited()) {
      live.delete(pid);
      removeRegistryPid(pid);
      return;
    }
    if (entry.killTimer) {
      if (!immediate) return;
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
    adeTerminatedAt.set(entry.record.sessionId, Date.now());
    if (immediate) {
      logger.warn("agent_chat.claude_subprocess_kill", {
        pid,
        sessionId: entry.record.sessionId,
        reason,
        immediate: true,
      });
      try {
        if (isWindows) {
          killWindowsProcessTree(pid);
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        } else {
          signalPosixTree(pid, "SIGKILL", child, entry.groupLeader);
        }
      } catch {
        // Best effort during forced shutdown.
      }
      removeRegistryPid(pid);
      return;
    }
    logger.warn("agent_chat.claude_subprocess_terminate", {
      pid,
      sessionId: entry.record.sessionId,
      reason,
    });
    try {
      if (isWindows) {
        // taskkill /T /F is the only way to take the Claude binary's own
        // children (ripgrep, MCP servers, and the cmd.exe that fronts a `.cmd`
        // shim) down with it — `child.kill("SIGTERM")` on Windows terminates
        // this one PID and orphans the rest.
        killWindowsTreeThenLeader(child, "SIGTERM", entry.record.sessionId);
      } else {
        // Same reasoning as the Windows branch, one platform over: a bare
        // `child.kill` signals the leader and leaves its MCP servers running.
        signalPosixTree(pid, "SIGTERM", child, entry.groupLeader);
      }
    } catch {
      // Best effort; the process may already be gone.
    }
    entry.killTimer = setTimer(() => {
      if (!exited()) {
        logger.warn("agent_chat.claude_subprocess_kill", {
          pid,
          sessionId: entry.record.sessionId,
          reason,
        });
        try {
          if (isWindows) {
            // The escalation has to walk the tree too. `child.kill("SIGKILL")`
            // here is a `TerminateProcess` on the leader alone, which is what
            // turns a surviving tree into a permanently orphaned one.
            killWindowsTreeThenLeader(child, "SIGKILL", entry.record.sessionId);
          } else {
            signalPosixTree(pid, "SIGKILL", child, entry.groupLeader);
          }
        } catch {
          // Best effort; the process may already be gone.
        }
      }
      removeRegistryPid(pid);
    }, killGraceMs);
    entry.killTimer.unref?.();
  };

  const reapForSession = (sessionId: string, reason: string): void => {
    for (const [pid, entry] of live) {
      if (entry.record.sessionId !== sessionId) continue;
      terminateLiveEntry(pid, entry, reason);
    }
  };

  const reapAll = (reason: string, options?: { immediate?: boolean }): void => {
    for (const [pid, entry] of live) {
      terminateLiveEntry(pid, entry, reason, options);
    }
  };

  return {
    register,
    spawnClaudeCodeProcess,
    reapForSession,
    reapAll,
    reapStaleRegistry,
    /** Windows, soon after a crash: what this chat's dead Claude left can still run, and is about to be stopped. */
    stopsLeftoversOf: (sessionId: string): boolean =>
      (orphanReapDue && chatsWithLeftovers.has(sessionId))
      || [...windowsOrphanReapsRunning].some((chats) => chats.has(sessionId)),
    /** Whether ADE itself signalled one of this chat's processes at or after `sinceMs`. */
    terminatedByAdeSince: (sessionId: string, sinceMs: number): boolean =>
      (adeTerminatedAt.get(sessionId) ?? Number.NEGATIVE_INFINITY) >= sinceMs,
    /**
     * The last lines this chat's Claude process wrote to stderr, scrubbed and
     * bounded, for a runtime-failed report. Null when it wrote nothing.
     */
    stderrTail: (sessionId: string): string | null => {
      // Scrubbed whole before it is split or cut (`scrubOutputTail`): a
      // private key spans lines. A home path or an email never reaches a report.
      const lines = scrubOutputTail(stderrTailBySession.get(sessionId) ?? "", {
        maxLines: STDERR_TAIL_REPORT_LINES,
        lineChars: STDERR_TAIL_LINE_CHARS,
      });
      if (!lines.length) return null;
      return lines.join("\n").slice(-STDERR_TAIL_REPORT_CHARS);
    },
    /** Counts the bytes this chat's Claude process writes from now on. Returns what ends the count. */
    watchOutput: (sessionId: string, onBytes: (bytes: number) => void): (() => void) => {
      const onData = (chunk: Buffer | string): void => onBytes(chunk.length);
      const streams = [...live.values()]
        .filter((entry) => entry.record.sessionId === sessionId)
        .map((entry) => entry.process.stdout);
      for (const stream of streams) stream?.on("data", onData);
      return () => {
        for (const stream of streams) stream?.off("data", onData);
      };
    },
    liveRecords: (): ClaudeSubprocessRecord[] => [...live.values()].map((entry) => ({ ...entry.record })),
    /**
     * Live SDK processes owned by one chat, for the surfaces that report what a
     * session is actually holding open. Scoped rather than served from
     * `liveRecords()` because session summaries are built in bulk and copying
     * the whole registry per row is the wrong shape.
     */
    recordsForSession: (sessionId: string): ClaudeSubprocessRecord[] => {
      const matches: ClaudeSubprocessRecord[] = [];
      for (const entry of live.values()) {
        if (entry.record.sessionId === sessionId) matches.push({ ...entry.record });
      }
      return matches;
    },
  };
}
