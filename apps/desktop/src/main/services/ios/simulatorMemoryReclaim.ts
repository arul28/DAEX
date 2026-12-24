/**
 * Idle iOS simulators give their memory back when the computer runs short.
 *
 * A booted simulator holds several gigabytes. On a Mac that is short of memory
 * the swap grows, and the machine (and ADE's background service with it) can
 * freeze. The machine brain's resource-pressure monitor samples memory every
 * five minutes; on those samples only, and only while an episode about memory
 * or swap is open, this decides:
 *
 * 1. `warn`: the simulators hold a meaningful share of memory. Each lane with
 *    a booted simulator learns it with its next simulator command, and its
 *    open terminals show one line. Nothing is shut down.
 * 2. `reclaim`: still short a while later (or critically short on a later
 *    sample). ADE shuts down the simulators that nothing uses, with
 *    `simctl shutdown`. It never erases or deletes a device, never touches
 *    build products, and never kills a process.
 *
 * Everything here is pure: the caller reads the facts (the pressure sample,
 * `simctl list`, `ps`, the device folders) and acts on the answer.
 */

import { formatGb } from "../../../shared/formatting";
import { BRAND } from "../../../shared/brand";

/** The simulators matter when they hold at least this much memory... */
export const SIMULATOR_RECLAIM_MIN_MB = 3 * 1024;
/** ...and at least this share of RAM. */
export const SIMULATOR_RECLAIM_MIN_SHARE = 0.10;
/**
 * Once a warning went out in an episode, the simulators still matter down to
 * these lower marks, so a share that wavers around the line does not stop
 * the next step (hysteresis).
 */
export const SIMULATOR_RECLAIM_KEEP_MB = 2 * 1024;
export const SIMULATOR_RECLAIM_KEEP_SHARE = 0.07;
/** A warning comes this long before the first shutdown, so agents can act first. */
export const SIMULATOR_RECLAIM_AFTER_WARN_MS = 10 * 60_000;
/** After a shutdown pass that shut at least one device down, the next one waits this long. */
export const SIMULATOR_RECLAIM_COOLDOWN_MS = 60 * 60_000;
/** Under critical pressure, a second shutdown pass waits this long instead. */
export const SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS = 15 * 60_000;
/** ADE used the device (input, build, install, launch, screenshot, record, proof) this recently: in use. */
export const SIMULATOR_RECLAIM_RECENT_USE_MS = 15 * 60_000;
/** Under critical pressure, an ADE-owned device is idle after this long without use. */
export const SIMULATOR_RECLAIM_CRITICAL_RECENT_USE_MS = 5 * 60_000;
/**
 * A device ADE did not boot must have been booted at least this long before
 * ADE shuts it down. With Simulator.app open, every device must also have
 * gone this long without ADE use, an install change or a boot.
 */
export const SIMULATOR_RECLAIM_FOREIGN_MIN_BOOTED_MS = 2 * 60 * 60_000;
/**
 * While the simulators hold less than the mark in an open episode, their
 * memory is read again at most this often (a process listing each time).
 */
export const SIMULATOR_RECLAIM_BELOW_MARK_RECHECK_MS = 30 * 60_000;
/** `ADE_APPLE_MEMORY_POWER_OFF=0` keeps the warnings and turns the automatic shutdown off. */
export const SIMULATOR_RECLAIM_ENV = "ADE_APPLE_MEMORY_POWER_OFF";

/** Whether this machine reclaims at all: macOS only. */
export function simulatorMemoryReclaimSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

/** Whether the automatic shutdown is on (the warnings always are). */
export function simulatorMemoryPowerOffEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[SIMULATOR_RECLAIM_ENV]?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

export type SimulatorReclaimState = {
  /** The pressure episode the steps below belong to. */
  episodeId: string | null;
  warnedAtMs: number | null;
  /**
   * The last shutdown pass that shut a device down, across episodes (the
   * cooldown). A pass that shut nothing down leaves it, so the next sample
   * tries again.
   */
  reclaimedAtMs: number | null;
  /** In this episode, the last sample that found the simulators below the mark. */
  belowMarkAtMs: number | null;
};

export const INITIAL_SIMULATOR_RECLAIM_STATE: SimulatorReclaimState = {
  episodeId: null,
  warnedAtMs: null,
  reclaimedAtMs: null,
  belowMarkAtMs: null,
};

export type SimulatorReclaimTick = {
  nowMs: number;
  /** The open pressure episode, or null. */
  episodeId: string | null;
  /** What this sample breaks; null when it is healthy. */
  breach: { kinds: readonly string[]; severity: "warn" | "critical" } | null;
};

function memoryBreach(tick: SimulatorReclaimTick): boolean {
  return Boolean(tick.episodeId && tick.breach?.kinds.some((kind) => kind === "memory" || kind === "swap"));
}

/**
 * Whether a step could be due on this sample, before the caller spends a
 * process listing on the simulators' memory. Pure.
 */
export function simulatorReclaimStepPossible(state: SimulatorReclaimState, tick: SimulatorReclaimTick): boolean {
  if (!memoryBreach(tick)) return false;
  const sameEpisode = state.episodeId === tick.episodeId;
  if (!sameEpisode) return true;
  if (state.belowMarkAtMs !== null && tick.nowMs - state.belowMarkAtMs < SIMULATOR_RECLAIM_BELOW_MARK_RECHECK_MS) {
    return false;
  }
  if (state.warnedAtMs === null) return true;
  return reclaimDue(state, tick);
}

function reclaimDue(state: SimulatorReclaimState, tick: SimulatorReclaimTick): boolean {
  if (state.warnedAtMs === null || tick.nowMs <= state.warnedAtMs) return false;
  const critical = tick.breach?.severity === "critical";
  const cooldownMs = critical ? SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS : SIMULATOR_RECLAIM_COOLDOWN_MS;
  if (state.reclaimedAtMs !== null && tick.nowMs - state.reclaimedAtMs < cooldownMs) return false;
  // Critical on a later sample than the warning, or still short after the delay.
  return critical || tick.nowMs - state.warnedAtMs >= SIMULATOR_RECLAIM_AFTER_WARN_MS;
}

/** The simulators hold a meaningful share of memory. `keep`: the lower marks of a step already taken. */
export function simulatorsHoldMeaningfulMemory(
  simulatorMb: number | null,
  totalMb: number | null,
  keep = false,
): boolean {
  if (simulatorMb === null || !Number.isFinite(simulatorMb) || simulatorMb <= 0) return false;
  const minMb = keep ? SIMULATOR_RECLAIM_KEEP_MB : SIMULATOR_RECLAIM_MIN_MB;
  const minShare = keep ? SIMULATOR_RECLAIM_KEEP_SHARE : SIMULATOR_RECLAIM_MIN_SHARE;
  const shareMb = totalMb && totalMb > 0 ? totalMb * minShare : 0;
  return simulatorMb >= Math.max(minMb, shareMb);
}

export type SimulatorReclaimStep = "none" | "warn" | "reclaim";

/**
 * One sample's step and the state after it. A new episode starts with a
 * warning again; the cooldown between shutdown passes holds across episodes.
 * Pure.
 */
export function nextSimulatorReclaimStep(
  state: SimulatorReclaimState,
  tick: SimulatorReclaimTick & { simulatorMb: number | null; totalMb: number | null },
): { step: SimulatorReclaimStep; state: SimulatorReclaimState } {
  if (!memoryBreach(tick)) return { step: "none", state };
  let current: SimulatorReclaimState = state.episodeId === tick.episodeId
    ? state
    : { episodeId: tick.episodeId, warnedAtMs: null, reclaimedAtMs: state.reclaimedAtMs, belowMarkAtMs: null };
  const warned = current.warnedAtMs !== null;
  if (!simulatorsHoldMeaningfulMemory(tick.simulatorMb, tick.totalMb, warned)) {
    return { step: "none", state: { ...current, belowMarkAtMs: tick.nowMs } };
  }
  if (current.belowMarkAtMs !== null) current = { ...current, belowMarkAtMs: null };
  // The caller keeps `warnedAtMs` only once the warning went out.
  if (!warned) return { step: "warn", state: { ...current, warnedAtMs: tick.nowMs } };
  if (!reclaimDue(current, tick)) return { step: "none", state: current };
  // The cooldown starts only once the pass shut something down (`afterSimulatorReclaimPass`).
  return { step: "reclaim", state: current };
}

/**
 * The state after a shutdown pass. The cooldown starts only when the pass shut
 * at least one device down (or the shutdown is turned off, so the pass is not
 * repeated on every sample). An empty or failed pass leaves it, and the next
 * sample tries again. Pure.
 */
export function afterSimulatorReclaimPass(
  state: SimulatorReclaimState,
  pass: { nowMs: number; shutDown: number; powerOffDisabled?: boolean },
): SimulatorReclaimState {
  return pass.shutDown > 0 || pass.powerOffDisabled ? { ...state, reclaimedAtMs: pass.nowMs } : state;
}

/** One simulator `simctl list` shows as booted. */
export type BootedSimulator = {
  udid: string;
  name: string;
  /** `simctl list` state. */
  state: string;
  /** CoreSimulator's last boot time, or null when it cannot be read. */
  lastBootedAtMs: number | null;
};

/**
 * A lane device of one open project, with what only that project's simulator
 * service knows about it (`memoryReclaimLaneDevices`).
 */
export type SimulatorReclaimLaneDevice = {
  udid: string;
  name: string;
  laneId: string;
  /** ADE made the device for the lane (not an attached device). */
  adeOwned: boolean;
  /** The service streams, records, tests or launches on it, or a viewer watches it. */
  busyHere: boolean;
  /** The chat whose agent booted the device, while it stays on. */
  bootedByChat: string | null;
};

/** What the caller knows about one booted simulator. */
export type SimulatorReclaimDevice = BootedSimulator & {
  /** ADE made the device for a lane (not an attached or outside device). */
  adeOwned: boolean;
  /** This brain streams, records, tests or launches on it, or a viewer watches it. */
  busyHere: boolean;
  /** ADE's last use of it (`ade-last-activity`); 0 when there is none. */
  lastAdeActivityMs: number;
  /** The last app install or removal on it; 0 when unreadable. */
  lastInstallChangeMs: number;
};

export type SimulatorReclaimContext = {
  nowMs: number;
  /** `ps -axo pid=,ppid=,command=` (or legacy `ps -axo command=`); null when it could not be read. */
  psOutput: string | null;
  /**
   * The device Simulator.app last showed (its `CurrentDeviceUDID` setting),
   * read only while Simulator.app runs; null when unknown. A hint: a person
   * may be looking at that one.
   */
  simulatorAppDeviceUdid?: string | null;
  /** Pressure severity for this pass; defaults to `"warn"`. */
  severity?: "warn" | "critical";
};

export type SimulatorReclaimVerdict =
  | { idle: true }
  | {
    idle: false;
    reason:
      | "not_booted"
      | "no_process_list"
      | "simulator_app_device"
      | "simulator_app_recent_use"
      | "test_run_unknown_device"
      | "tool_uses_booted_device"
      | "tool_uses_device"
      | "busy_here"
      | "recent_use"
      | "boot_time_unknown"
      | "booted_recently";
  };

/** Simulator.app (Xcode <=26) or DeviceHub.app (Xcode 27+) is running: a person may be driving a device in its window. */
export function simulatorAppRunning(psOutput: string): boolean {
  return psOutput.split("\n").some((line) =>
    /(?:Simulator\.app\/Contents\/MacOS\/Simulator|DeviceHub\.app\/Contents\/MacOS\/DeviceHub)(\s|$)/u.test(line),
  );
}

/**
 * The executable path at the start of a `ps -axo command=` line. It can hold
 * spaces ("iOS 18.0.simruntime"), so it ends where the first argument starts
 * (a word that starts with `-` or `/`).
 */
function executablePath(line: string): string {
  const trimmed = line.trim();
  const end = trimmed.search(/\s[-/]/u);
  return end === -1 ? trimmed : trimmed.slice(0, end);
}

/**
 * The simulator's own processes: CoreSimulator's services, a device's
 * `launchd_sim` and everything under its runtime, and the apps installed on a
 * device (they run from the device's own folder). Their command lines name
 * the device while it is booted, so they never make it look in use.
 */
const SIMULATOR_OWN_EXECUTABLE =
  /(?:^|\/)launchd_sim$|\.simruntime\/|\/CoreSimulator\/(?:Devices|Volumes|Profiles)\/|\/CoreSimulator\.framework\//iu;

type ParsedPsProcess = {
  pid: number | null;
  ppid: number | null;
  command: string;
};

/**
 * Parse `ps -axo pid=,ppid=,command=` lines while remaining backwards-compatible
 * with command-only `ps -axo command=` input. Pure.
 */
function parsePsProcesses(psOutput: string): ParsedPsProcess[] {
  const processes: ParsedPsProcess[] = [];
  for (const rawLine of psOutput.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/u.exec(trimmed);
    if (match) {
      processes.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]!.trim() });
    } else {
      processes.push({ pid: null, ppid: null, command: trimmed });
    }
  }
  return processes;
}

const UDID_PATTERN = /\b[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/iu;
const SIMULATOR_XCTEST = /(?:iPhone|iPad|AppleTV|Watch|XR)Simulator\.platform|\/CoreSimulator\//iu;
const MACOS_HOST_XCTEST = /MacOSX\.platform/iu;

/**
 * When `ps` includes PIDs/PPIDs, walk a process's parent chain to see whether
 * an ancestor (such as a simulator's `launchd_sim`, `simctl`, or targeted
 * `xcodebuild`) names a specific simulator UDID. Pure.
 */
function ancestorSimulatorUdid(proc: ParsedPsProcess, byPid: Map<number, ParsedPsProcess>): string | null {
  let parentPid = proc.ppid;
  const visited = new Set<number>();
  if (proc.pid !== null) visited.add(proc.pid);
  for (let depth = 0; depth < 32 && parentPid !== null && parentPid > 1; depth += 1) {
    if (visited.has(parentPid)) break;
    visited.add(parentPid);
    const parent = byPid.get(parentPid);
    if (!parent) break;
    const match = UDID_PATTERN.exec(parent.command);
    if (match) return match[0].toUpperCase();
    parentPid = parent.ppid;
  }
  return null;
}

/**
 * A process outside the simulator names the device: any command line with
 * its udid (compared without case), an `xcodebuild`, `simctl` or `xctest`
 * line that names it (`name=<device name>`), or a simulator `xctest` process
 * whose parent chain belongs to this simulator's `launchd_sim` / `xcodebuild`.
 * Pure.
 */
export function externalToolUsesDevice(psOutput: string, device: { udid: string; name: string }): boolean {
  const udid = device.udid.trim().toUpperCase();
  const name = device.name.trim();
  const processes = parsePsProcesses(psOutput);
  const byPid = new Map<number, ParsedPsProcess>();
  for (const proc of processes) {
    if (proc.pid !== null) byPid.set(proc.pid, proc);
  }
  for (const proc of processes) {
    const line = proc.command;
    if (SIMULATOR_OWN_EXECUTABLE.test(executablePath(line))) continue;
    if (udid && line.toUpperCase().includes(udid)) return true;
    if (name && /\b(xcodebuild|simctl|xctest)\b/u.test(line) && line.includes(`name=${name}`)) return true;
    if (
      udid
      && /\bxctest\b/u.test(line)
      && !/\bxcodebuild\b/u.test(line)
      && !MACOS_HOST_XCTEST.test(line)
      && SIMULATOR_XCTEST.test(line)
      && ancestorSimulatorUdid(proc, byPid) === udid
    ) {
      return true;
    }
  }
  return false;
}

/**
 * An `xcodebuild` test run (or a simulator `xctest` runner) whose target device
 * cannot be identified from the process list: it may run on any simulator, so
 * every device counts as in use. Simulator-internal processes, macOS host
 * tests, and simulator `xctest` runners whose parent chain names a specific
 * simulator UDID (protected individually by `externalToolUsesDevice`) do not
 * trigger this. Pure.
 */
export function testRunWithUnknownDevice(psOutput: string): boolean {
  const processes = parsePsProcesses(psOutput);
  const byPid = new Map<number, ParsedPsProcess>();
  for (const proc of processes) {
    if (proc.pid !== null) byPid.set(proc.pid, proc);
  }
  for (const proc of processes) {
    const line = proc.command;
    if (SIMULATOR_OWN_EXECUTABLE.test(executablePath(line))) continue;
    const isXcodebuildTest = /\bxcodebuild\b/u.test(line) && /\s(test|test-without-building)(\s|$)/u.test(line);
    if (isXcodebuildTest) {
      if (UDID_PATTERN.test(line) || /name=/u.test(line)) continue;
      return true;
    }
    const isXctest = /\bxctest\b/u.test(line) && !/\bxcodebuild\b/u.test(line);
    if (!isXctest) continue;
    if (UDID_PATTERN.test(line) || /name=/u.test(line)) continue;
    if (MACOS_HOST_XCTEST.test(line) || !SIMULATOR_XCTEST.test(line)) continue;
    if (ancestorSimulatorUdid(proc, byPid) !== null) continue;
    return true;
  }
  return false;
}

/** A `simctl` command for the `booted` device: it uses every booted simulator. Pure. */
function simctlUsesBootedDevices(psOutput: string): boolean {
  return psOutput.split("\n").some((line) => /\bsimctl\b/u.test(line) && /\sbooted(\s|$)/u.test(line));
}

/**
 * Whether ADE may shut this simulator down to free memory. Conservative:
 * any doubt keeps it on. Pure.
 *
 * In use: not booted; no process list; a test run whose device is unknown; a
 * `simctl` command for the `booted` device; a process outside the simulator
 * that names the device (`externalToolUsesDevice`); ADE streaming,
 * recording, testing or launching on it; ADE used it, booted it or installed
 * on it in the last {@link SIMULATOR_RECLAIM_RECENT_USE_MS}; its boot time
 * cannot be read. A device ADE did not make is idle only after it has been
 * booted at least {@link SIMULATOR_RECLAIM_FOREIGN_MIN_BOOTED_MS}.
 *
 * Simulator.app open raises the bar for every device, ADE's or not: a person
 * may drive one in its window, which leaves no trace. The device it last
 * showed stays on, and any other device is idle only after
 * {@link SIMULATOR_RECLAIM_FOREIGN_MIN_BOOTED_MS} without ADE use, an install
 * change or a boot.
 */
export function classifySimulatorForMemoryReclaim(
  device: SimulatorReclaimDevice,
  context: SimulatorReclaimContext,
): SimulatorReclaimVerdict {
  if (device.state !== "Booted") return { idle: false, reason: "not_booted" };
  const ps = context.psOutput;
  if (ps === null) return { idle: false, reason: "no_process_list" };
  if (testRunWithUnknownDevice(ps)) return { idle: false, reason: "test_run_unknown_device" };
  if (simctlUsesBootedDevices(ps)) return { idle: false, reason: "tool_uses_booted_device" };
  if (externalToolUsesDevice(ps, device)) return { idle: false, reason: "tool_uses_device" };
  if (device.busyHere) return { idle: false, reason: "busy_here" };
  const lastUse = Math.max(device.lastAdeActivityMs, device.lastInstallChangeMs, device.lastBootedAtMs ?? 0);
  const recentUseMs = context.severity === "critical" && device.adeOwned
    ? SIMULATOR_RECLAIM_CRITICAL_RECENT_USE_MS
    : SIMULATOR_RECLAIM_RECENT_USE_MS;
  if (context.nowMs - lastUse < recentUseMs) return { idle: false, reason: "recent_use" };
  // Without a boot time, a boot a moment ago cannot be ruled out.
  if (device.lastBootedAtMs === null) return { idle: false, reason: "boot_time_unknown" };
  if (simulatorAppRunning(ps)) {
    if (context.simulatorAppDeviceUdid && context.simulatorAppDeviceUdid.toUpperCase() === device.udid.toUpperCase()) {
      return { idle: false, reason: "simulator_app_device" };
    }
    if (context.nowMs - lastUse < SIMULATOR_RECLAIM_FOREIGN_MIN_BOOTED_MS) {
      return { idle: false, reason: "simulator_app_recent_use" };
    }
  }
  if (!device.adeOwned && context.nowMs - device.lastBootedAtMs < SIMULATOR_RECLAIM_FOREIGN_MIN_BOOTED_MS) {
    return { idle: false, reason: "booted_recently" };
  }
  return { idle: true };
}

/** The memory facts a shutdown names; a fact not read is null. */
export type SimulatorReclaimFacts = {
  swapUsedMb: number | null;
  simulatorMb: number | null;
};

/** "13 GB swap used, simulators used 20 GB", or null with no facts. */
export function simulatorReclaimFactsPhrase(facts: SimulatorReclaimFacts | null | undefined): string | null {
  if (!facts) return null;
  const parts: string[] = [];
  if (facts.swapUsedMb !== null && facts.swapUsedMb > 0) parts.push(`${formatGb(facts.swapUsedMb)} GB swap used`);
  if (facts.simulatorMb !== null && facts.simulatorMb > 0) parts.push(`simulators used ${formatGb(facts.simulatorMb)} GB`);
  return parts.length > 0 ? parts.join(", ") : null;
}

/** The warning each lane with a booted simulator gets. */
export function simulatorMemoryWarningText(args: { machineName: string; deviceName: string }): string {
  const machine = args.machineName.trim() || "this computer";
  const device = args.deviceName.trim() || "a simulator";
  return `Memory on ${machine} is low. Your lane has simulator ${device} booted. Shut it down if you do not need it now. `
    + `${BRAND.NAME} shuts down idle simulators to keep the computer running.`;
}
