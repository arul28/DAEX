/**
 * An ADE Cloud computer tells ADE's server about its own work, so a lane's
 * status menu can say "Sleeps in ~2 min if idle" or "1 agent running" with
 * no wake and no exec (`POST /cloud/instances/:id/activity`,
 * `computerStatus.ts` on the server).
 *
 * It rides the keep-awake's own checks (once a minute while the brain runs):
 * no timer and no idle clock of its own. The keep-awake hands over its idle
 * facts after each check (`onIdleFacts` in `cloudKeepAwake.ts`), so
 * `sleepsAt` is the check that will ask for the sleep, unless work comes
 * first. The busy read (`readCloudBusy` in `cli.ts`) hands over the agents.
 * A report goes out only when what it says changes (working or idle, since
 * when, how many agents), and once again after a wake, since the server drops
 * a report older than the stretch awake. While it names full-price work it
 * goes again every `WORK_REPORT_REFRESH_MS`: the server keeps nothing while
 * Pricing v3 is off, so work already running when it turns on is priced
 * within that time. On a DAEX Cloud Mac each report carries the drive's use
 * (`readDrive`, a statfs at the check), and a move of a whole percent of the
 * drive since the last mark is a change too: its fixed drive's fill shows in
 * the lane's menu, while small writes send nothing. One report is in flight at a time;
 * a failed one is sent again with a later check: the next one at first, then
 * spaced out (up to every 8th check) while it keeps failing, as against an
 * older server with no activity route. A failing streak logs once, and again
 * only when its error changes.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import type {
  CloudComputerActivityReport,
  CloudComputerResourcesReport,
  CloudFullPriceWork,
  CloudMacDriveReport,
} from "../../../../account-directory/src/cloud/contract";
import {
  AGENT_CLI_PROCESS_NAMES,
  CLOUD_UNTOUCHED_IDLE_MS,
  cloudChatWorks,
  type CloudBusyFacts,
  type CloudIdleFacts,
} from "../power/cloudKeepAwake";

/**
 * Agents working now: chats at work (`cloudChatWorks`), and agent
 * CLIs (ADE's own, or one started in a shell) whose screen still moves. An
 * hour with no output and no touch is idle, as in the keep-awake.
 */
export function cloudRunningAgents(facts: Pick<CloudBusyFacts, "chats" | "terminals">, now: number): number {
  const chats = facts.chats.filter((chat) => cloudChatWorks(chat, now)).length;
  const clis = facts.terminals.filter((terminal) => {
    if (terminal.authOnly) return false;
    const agent = terminal.kind === "agent_cli" || (terminal.foreground != null && AGENT_CLI_PROCESS_NAMES.has(terminal.foreground));
    return agent && terminal.state === "running" && now - Math.max(terminal.lastOutputAt, terminal.lastInputAt) < CLOUD_UNTOUCHED_IDLE_MS;
  }).length;
  return chats + clis;
}

/**
 * Pricing v3: the full-price work running now, for the account server's price
 * of this computer. Tracked CLI sessions share the chat ad window. Only
 * an agent started manually in a shell, or automation, forces full price.
 */
export function cloudFullPriceWork(facts: Pick<CloudBusyFacts, "chats" | "terminals">): CloudFullPriceWork[] {
  const work: CloudFullPriceWork[] = [];
  if (facts.terminals.some((terminal) => !terminal.authOnly && terminal.kind !== "agent_cli"
    && terminal.foreground != null && AGENT_CLI_PROCESS_NAMES.has(terminal.foreground))) work.push("cli_session");
  if (facts.chats.some((chat) => chat.automation === true)) work.push("automation");
  return work;
}

/** How often a report naming full-price work goes again with nothing changed (`noteIdle`). */
export /** How often a running full-price work report goes again so Pricing v3 sees it within this window. */
const WORK_REPORT_REFRESH_MS = 10 * 60_000;
/** Minimum interval between liveness heartbeats while the brain is awake so steady long agent runs keep `reported_at` fresh for the server's hung-VM backstop. */
const HEARTBEAT_REFRESH_MS = 10 * 60_000;

/**
 * A drive's use now (a statfs: no spawn, no walk), or null when it can't be
 * read. Used is all but the space free to use, as the storage guard counts
 * free space, so the menu's share matches the guard's 5% line.
 */
export function readDriveSpace(target: string): CloudMacDriveReport | null {
  try {
    const stats = fs.statfsSync(target);
    if (!(stats.blocks > 0)) return null;
    const totalBytes = stats.blocks * stats.bsize;
    return { usedBytes: Math.max(0, totalBytes - stats.bavail * stats.bsize), totalBytes };
  } catch {
    return null;
  }
}

/** The drive's use moves the report only by this share of the drive (1%): small writes send nothing. */
const DRIVE_REPORT_STEP = 0.01;
/** Coarse quantization for Mac resource-change triggers (10% CPU, 5% RAM) so idle jitter sends nothing. */
const RESOURCE_CPU_STEP = 10;
const RESOURCE_MEM_STEP = 5;
/** At most one resource-only activity refresh every 2 minutes when nothing else changed (Mac). */
const RESOURCE_REPORT_MIN_MS = 2 * 60_000;

type CpuTotals = { idle: number; total: number };

function sumCpuTimes(cpus: readonly os.CpuInfo[]): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/**
 * Read macOS available memory percentage from `kern.memorystatus_level`
 * (matching `hostMemorySignals.ts`, including reclaimable page cache so a
 * healthy Mac does not read 95% full). Returns 0..100 or null on failure.
 */
function readDarwinMemoryLevelPercent(): number | null {
  const raw = execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"], {
    encoding: "utf8",
    timeout: 500,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const level = Number(raw);
  return Number.isFinite(level) && level >= 0 && level <= 100 ? level : null;
}

/**
 * Available memory in bytes:
 * - Linux: `/proc/meminfo` `MemAvailable` (zero spawn, includes reclaimable cache).
 * - macOS: `kern.memorystatus_level` percent of `totalBytes` (matches `hostMemorySignals.ts`,
 *   avoiding `os.freemem()`'s exclusion of inactive/purgeable cache), falling back to `os.freemem()`.
 * - Windows / fallback: `os.freemem()` (zero spawn).
 */
function readAvailableMemoryBytes(
  totalBytes: number,
  deps: {
    platform: NodeJS.Platform;
    readDarwinLevel: () => number | null;
    onFallbackError: (source: string, error: unknown) => void;
  },
): number {
  if (deps.platform === "linux") {
    try {
      const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
      const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
      if (match) {
        const bytes = Number(match[1]) * 1024;
        if (Number.isFinite(bytes) && bytes >= 0) return Math.min(totalBytes, bytes);
      }
    } catch (error) {
      deps.onFallbackError("proc_meminfo", error);
    }
  } else if (deps.platform === "darwin") {
    try {
      const level = deps.readDarwinLevel();
      if (level != null) return Math.min(totalBytes, Math.max(0, Math.round((level / 100) * totalBytes)));
    } catch (error) {
      deps.onFallbackError("darwin_memorystatus", error);
    }
  }
  return Math.min(totalBytes, Math.max(0, os.freemem()));
}

/**
 * Lightweight, cross-platform CPU and memory snapshot reader (`os.cpus()` delta
 * between checks + OS-accurate available memory). Safe on every 1-minute
 * keep-awake tick; logs unexpected read errors once per distinct failure.
 */
export function createSystemResourceReader(options: {
  now?: () => number;
  logger?: { warn(event: string, data?: unknown): void };
  platform?: NodeJS.Platform;
  readDarwinLevel?: () => number | null;
} = {}): () => CloudComputerResourcesReport | null {
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const readDarwinLevel = options.readDarwinLevel ?? readDarwinMemoryLevelPercent;
  let previous: CpuTotals | null = null;
  let loggedError: string | null = null;
  const warnOnce = (source: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    const key = `${source}:${message}`;
    if (key !== loggedError) {
      loggedError = key;
      options.logger?.warn("cloud.resource_read_failed", { source, error: message });
    }
  };
  return () => {
    try {
      const cpus = os.cpus();
      const totalBytes = Math.round(os.totalmem());
      if (!(totalBytes > 0) || cpus.length === 0) return null;
      const current = sumCpuTimes(cpus);
      let cpuPercent: number;
      if (previous && current.total > previous.total) {
        const dTotal = current.total - previous.total;
        const dIdle = Math.max(0, current.idle - previous.idle);
        cpuPercent = ((dTotal - dIdle) / dTotal) * 100;
      } else {
        // First tick before we have a delta: use 1-minute load average normalized by cores (0 on Windows).
        const load1m = os.loadavg()[0] ?? 0;
        cpuPercent = (load1m / cpus.length) * 100;
      }
      previous = current;
      const availBytes = readAvailableMemoryBytes(totalBytes, {
        platform,
        readDarwinLevel,
        onFallbackError: warnOnce,
      });
      const usedBytes = Math.max(0, Math.min(totalBytes, Math.round(totalBytes - availBytes)));
      return {
        cpuPercent: Math.round(Math.max(0, Math.min(100, cpuPercent)) * 10) / 10,
        memoryUsedBytes: usedBytes,
        memoryTotalBytes: totalBytes,
        at: now(),
      };
    } catch (error) {
      warnOnce("system_resources", error);
      return null;
    }
  };
}

export type CloudActivityReporter = {
  /** One busy read's facts: the agents working now. Sends nothing; the next check's idle facts carry it. Never throws. */
  noteAgents(facts: Pick<CloudBusyFacts, "chats" | "terminals">): void;
  /** The keep-awake's idle facts after a check: sends a report when it changed. Never throws. */
  noteIdle(idle: CloudIdleFacts): void;
};

export function createCloudActivityReporter(deps: {
  instanceId: string;
  send: (instanceId: string, report: CloudComputerActivityReport) => Promise<unknown>;
  logger?: { warn(event: string, data?: unknown): void };
  now?: () => number;
  /** A DAEX Cloud Mac's drive with the session the brain runs in, read at each check; absent on a Linux computer. */
  readDrive?: () => (CloudMacDriveReport & { session: string }) | null;
  /** Lightweight CPU/RAM snapshot reader; always piggybacked onto outgoing reports when present. */
  readResources?: () => CloudComputerResourcesReport | null;
  /**
   * When true (DAEX Cloud Mac, which has no provider metrics API), coarse
   * CPU/RAM step changes also trigger a rate-limited report. False on Linux
   * so Linux generates zero extra activity requests.
   */
  trackResourceChanges?: boolean;
}): CloudActivityReporter {
  const now = deps.now ?? Date.now;
  let runningAgents = 0;
  let fullPriceWork: CloudFullPriceWork[] = [];
  // Every terminal open now, a shell too: a launch's sign-in wait is free only while none is (`signInWait.ts` on the server).
  let openTerminals = 0;
  // The drive's use at its last mark: the key moves only when the use moves a step from it.
  let driveMark: number | null = null;
  // Coarse resource mark (Mac only): moves only on >=10% CPU or >=5% RAM change, throttled by RESOURCE_REPORT_MIN_MS.
  let resourceMark: string | null = null;
  let resourceMarkedAt = 0;
  let sentKey: string | null = null;
  let lastSentAt: number | null = null;
  let inFlight = false;
  let queued: { report: CloudComputerActivityReport; key: string } | null = null;
  // The failing streak: how many in a row, the checks to let pass before the
  // next try, and the error last logged (null once one lands).
  let failures = 0;
  let skipChecks = 0;
  let loggedError: string | null = null;

  // The stretch awake is in the key: after a wake the server needs a report from this stretch, even if nothing else changed.
  // Full-price work adds the refresh period, so it goes again each `WORK_REPORT_REFRESH_MS`.
  const keyOf = (report: CloudComputerActivityReport, awakeSince: number) => {
    const work = report.fullPriceWork ?? [];
    const refresh = work.length ? `|${Math.floor(report.reportedAt / WORK_REPORT_REFRESH_MS)}` : "";
    const res = deps.trackResourceChanges && resourceMark ? `|r:${resourceMark}` : "";
    return `${awakeSince}|${report.busy}|${report.runningAgents}|${report.activeWork ? 1 : 0}|${report.idleSince ?? ""}|${work.join(",")}${refresh}|${report.openTerminals ?? 0}|${driveMark ?? ""}${res}`;
  };

  const flush = (report: CloudComputerActivityReport, key: string): void => {
    if (inFlight) {
      queued = { report, key };
      return;
    }
    inFlight = true;
    let landed = false;
    void deps.send(deps.instanceId, report).then(
      () => {
        landed = true;
        sentKey = key;
        lastSentAt = report.reportedAt;
        failures = 0;
        skipChecks = 0;
        loggedError = null;
      },
      (error: unknown) => {
        // Sent again with a later check: `sentKey` still names the last one that landed.
        failures += 1;
        skipChecks = Math.min(2 ** (failures - 1) - 1, 7);
        const message = error instanceof Error ? error.message : String(error);
        if (message !== loggedError) {
          loggedError = message;
          deps.logger?.warn("cloud.activity_report_failed", { error: message, failures });
        }
      },
    ).finally(() => {
      inFlight = false;
      const next = queued;
      queued = null;
      // After a failure the queued report waits for a later check, which
      // builds a fresh one and keeps to the backoff (`skipChecks`).
      if (landed && next && next.key !== sentKey) flush(next.report, next.key);
    });
  };

  return {
    noteAgents(facts) {
      try {
        runningAgents = cloudRunningAgents(facts, now());
        fullPriceWork = cloudFullPriceWork(facts);
        openTerminals = facts.terminals.filter((terminal) => !terminal.authOnly).length;
      } catch (error) {
        deps.logger?.warn("cloud.activity_report_failed", { error: error instanceof Error ? error.message : String(error) });
      }
    },
    noteIdle(idle) {
      try {
        const at = now();
        const drive = deps.readDrive?.() ?? null;
        if (!drive) driveMark = null;
        else if (driveMark == null || Math.abs(drive.usedBytes - driveMark) >= drive.totalBytes * DRIVE_REPORT_STEP) driveMark = drive.usedBytes;
        const resources = deps.readResources?.() ?? null;
        if (deps.trackResourceChanges) {
          if (!resources) {
            resourceMark = null;
          } else {
            const cpuBucket = Math.round(resources.cpuPercent / RESOURCE_CPU_STEP);
            const memPct = resources.memoryTotalBytes > 0 ? (resources.memoryUsedBytes / resources.memoryTotalBytes) * 100 : 0;
            const memBucket = Math.round(memPct / RESOURCE_MEM_STEP);
            const nextMark = `${cpuBucket}:${memBucket}`;
            if (resourceMark == null || (nextMark !== resourceMark && at - resourceMarkedAt >= RESOURCE_REPORT_MIN_MS)) {
              resourceMark = nextMark;
              resourceMarkedAt = at;
            }
          }
        }
        const activeWork = Boolean(idle.activeWork || runningAgents > 0);
        const report: CloudComputerActivityReport = {
          busy: idle.busy,
          idleSince: idle.busy ? null : idle.idleSince,
          sleepsAt: idle.busy ? null : idle.sleepsAt,
          runningAgents,
          activeWork,
          reportedAt: at,
          fullPriceWork,
          openTerminals,
          ...(drive ? { drive } : {}),
          ...(resources ? { resources } : {}),
        };
        const key = keyOf(report, idle.awakeSince);
        const heartbeatDue = lastSentAt != null && at - lastSentAt >= HEARTBEAT_REFRESH_MS;
        if (key === sentKey && !heartbeatDue) return;
        if (skipChecks > 0 && !inFlight) {
          skipChecks -= 1;
          return;
        }
        flush(report, key);
      } catch (error) {
        deps.logger?.warn("cloud.activity_report_failed", { error: error instanceof Error ? error.message : String(error) });
      }
    },
  };
}
