import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { ServiceManagerResult, ServiceManagerSpawnSync, ServiceManagerStatusResult } from "./common";
import { ADE_RUNTIME_SERVICE_NAME, isPidAlive } from "./common";
import {
  getLaunchdServiceMainPid,
  getLaunchdServiceStatus,
  getLaunchdServiceStatusAsync,
  installLaunchdService,
  kickstartLaunchdServiceImmediate,
  kickstartLaunchdServiceImmediateAsync,
  readLaunchdServiceHome,
  uninstallLaunchdService,
  type LaunchdKickstartRestartResult,
} from "./installLaunchd";
import { getSystemdServiceStatus, installSystemdService, readSystemdServiceHome, uninstallSystemdService } from "./installSystemd";
import { readDetachedSupervisedBrainPid } from "./detachedSupervisor";
import {
  getWindowsServiceStatus,
  installWindowsService,
  checkWindowsServiceRemovable,
  readWindowsServiceHome,
  readWindowsServicePidRecord,
  uninstallWindowsService,
} from "./installWindows";
import {
  restartWindowsBrainServiceImmediateAsync,
  type WindowsFastRestartDeps,
  type WindowsFastRestartResult,
} from "./windowsFastRestart";
import { pathsEqual } from "../../../desktop/src/main/services/shared/pathCompare";
import { resolveMachineAdeDir } from "../services/projects/machineLayout";
import { BRAND } from "../../../desktop/src/shared/brand";

export type { ServiceManagerResult, ServiceManagerStatusResult } from "./common";
export {
  kickstartLaunchdServiceImmediate,
  kickstartLaunchdServiceImmediateAsync,
  type LaunchdKickstartRestartResult,
  restartWindowsBrainServiceImmediateAsync,
  type WindowsFastRestartDeps,
  type WindowsFastRestartResult,
};

/**
 * Intentionally restarts the installed runtime service immediately:
 * - macOS: graceful Brain stop (bounded), then `launchctl kickstart`
 *   (bypasses `ThrottleInterval`); `-k` only when the old Brain is still there.
 * - Windows (external caller, e.g. Desktop): cooperative Brain shutdown under
 *   the verified Windows supervisor followed by `runtime/info` readiness
 *   verification on the replacement Brain.
 * - Windows (self-caller, e.g. closed-app `brainQuietAutoUpdater`): verifies
 *   the supervisor and returns `ok: true` once cooperative self-shutdown is
 *   acknowledged (replacement readiness is verified asynchronously as the
 *   supervisor starts the new Brain after this process exits).
 * No-op on unsupported platforms.
 */
export async function kickstartRuntimeServiceImmediateAsync(): Promise<LaunchdKickstartRestartResult> {
  if (process.platform === "darwin") {
    return await kickstartLaunchdServiceImmediateAsync();
  }
  if (process.platform === "win32") {
    const result = await restartWindowsBrainServiceImmediateAsync();
    return { ok: result.ok, domain: result.domain, error: result.error };
  }
  return { ok: false, domain: null, error: "unsupported_platform" };
}

/** `systemctl` and `launchctl` answer at once; a hung one must not hold the caller (a brain's start). */
const SERVICE_LOOKUP_TIMEOUT_MS = 2_000;
const boundedSpawnSync: ServiceManagerSpawnSync = (command, args, options) =>
  spawnSync(command, args, { ...options, timeout: SERVICE_LOOKUP_TIMEOUT_MS });

function readInstalledServiceHome(): string | null {
  switch (process.platform) {
    case "darwin":
      return readLaunchdServiceHome();
    case "linux":
      return readSystemdServiceHome();
    case "win32":
      return readWindowsServiceHome();
    default:
      return null;
  }
}

function rerunWithHome(home: string, sub: string): string {
  return process.platform === "win32"
    ? `$env:ADE_HOME='${home.replace(/'/g, "''")}'; daex service ${sub}`
    : `ADE_HOME='${home.replace(/'/g, "'\\''")}' daex service ${sub}`;
}

/**
 * A refusal when this shell's ADE home is not the one the installed service
 * serves, else null. The service is the machine's, not the shell's: a test
 * shell's `ADE_HOME` must not boot out the real brain or replace its unit.
 */
export function serviceHomeMismatch(sub: "start" | "stop" | "restart"): ServiceManagerResult | null {
  const installedHome = readInstalledServiceHome();
  if (!installedHome) return null;
  const shellHome = resolveMachineAdeDir(process.env);
  if (pathsEqual(installedHome, shellHome)) return null;
  return {
    ok: false,
    serviceName: ADE_RUNTIME_SERVICE_NAME,
    action: sub === "stop" ? "uninstall" : "install",
    path: null,
    message: `This shell uses ${BRAND.NAME} home ${shellHome}, but the installed ${BRAND.NAME} service serves ${installedHome}. Nothing was changed. To manage that service, run: ${rerunWithHome(installedHome, sub)}`,
  };
}

// Main pid of the channel's installed runtime service, or null when the
// platform/service does not expose one, or its manager did not answer in time. Used by the brain to decide whether
// it is the service-owned process with authority to take over the mobile
// sync singleton from a stale same-channel sibling.
export function getRuntimeServiceMainPid(): number | null {
  switch (process.platform) {
    case "darwin":
      return getLaunchdServiceMainPid(boundedSpawnSync);
    case "linux": {
      const result = spawnSync(
        "systemctl",
        ["--user", "show", ADE_RUNTIME_SERVICE_NAME, "-p", "MainPID", "--value"],
        { encoding: "utf8", timeout: SERVICE_LOOKUP_TIMEOUT_MS },
      );
      const pid = result.status === 0 ? Number(String(result.stdout ?? "").trim()) : 0;
      if (Number.isFinite(pid) && pid > 0) return Math.floor(pid);
      // No systemd unit running: the brain ADE supervises itself on a machine
      // without a usable systemd, if there is one.
      return readDetachedSupervisedBrainPid();
    }
    case "win32":
      return readWindowsServicePidRecord()?.runtimePid ?? null;
    default:
      return null;
  }
}

/**
 * Whether this process was started by the channel's installed service, read
 * without spawning anything: launchd is the parent of a LaunchAgent's process,
 * and the Windows supervisor records its own pid before it starts the brain.
 * `null` where that cannot be told cheaply (systemd's user manager is not pid 1).
 */
export function isStartedByRuntimeService(): boolean | null {
  switch (process.platform) {
    case "darwin":
      return process.ppid === 1;
    case "win32": {
      // No readable record (an older supervisor, a write in progress) is unknown, not "no".
      const record = readWindowsServicePidRecord();
      return record ? record.supervisorPid === process.ppid : null;
    }
    default:
      return null;
  }
}

/** Whether `/proc/self/cgroup` places this process inside the named systemd unit. */
function processInSystemdUnitCgroup(unitName: string): boolean {
  try {
    return fs.readFileSync("/proc/self/cgroup", "utf8")
      .split(/\r?\n/)
      .some((line) => line.split("/").includes(unitName));
  } catch {
    return false;
  }
}

/**
 * Whether this process is the brain the channel's service runs, read once at
 * the brain's start (`brainCleanIdleExit.ts`). Stricter than
 * {@link isStartedByRuntimeService}: launchd adopts every orphan, so pid 1 for
 * a parent proves nothing alone. `null` only when the manager did not answer
 * and nothing else tells; the exit code treats that as supervised, the clean
 * idle exit as not.
 */
export function isRuntimeServiceMainProcess(): boolean | null {
  switch (process.platform) {
    case "darwin": {
      if (process.ppid !== 1) return false;
      const servicePid = getLaunchdServiceMainPid(boundedSpawnSync);
      if (servicePid != null) return servicePid === process.pid;
      // launchd names its job in this variable; a child of the brain inherits
      // it, but such a child does not have pid 1 for a parent.
      return process.env.XPC_SERVICE_NAME === ADE_RUNTIME_SERVICE_NAME ? null : false;
    }
    case "win32":
      // No readable record is a supervisor from before the record (which
      // restarts on every exit) or none at all: either way not this contract.
      return isStartedByRuntimeService() === true;
    case "linux": {
      const servicePid = getRuntimeServiceMainPid();
      if (servicePid != null) return servicePid === process.pid || servicePid === process.ppid;
      // systemd did not answer (or the unit is not running). A process inside
      // this unit's own cgroup is the service's brain or one of its children:
      // unknown, which keeps restarts on. Anything else (a hand-run brain, a CI
      // test's) is not ours. INVOCATION_ID cannot stand in: every child of any
      // unit inherits it.
      return processInSystemdUnitCgroup(`${ADE_RUNTIME_SERVICE_NAME}.service`) ? null : false;
    }
    default:
      return false;
  }
}

/**
 * The pid of the channel's running service brain when this process is a brain
 * the service did not start (an agent's or a test's `ade serve`), else null.
 * Such a brain leaves phone sync to the service brain: on 2026-11-04 four of
 * them took the machine-wide sync lock in turn, and the phone dropped each
 * time the installed brain took it back. Null when no service brain runs, in
 * the service brain itself, and when the service manager does not answer in
 * time (the service brain makes this call too, and must keep sync).
 */
export function serviceBrainPidBesideHandRunBrain(): number | null {
  // The Windows supervisor records the brain's pid only after the brain has
  // started, but its own pid (the brain's parent) before.
  if (process.platform === "win32" && isStartedByRuntimeService() === true) return null;
  const servicePid = getRuntimeServiceMainPid();
  if (servicePid == null || servicePid === process.pid || !isPidAlive(servicePid)) return null;
  // On Linux the unit can start the brain through a wrapper, whose pid it
  // reports. A macOS parent proves nothing: launchd adopts every orphan, so a
  // hand-run brain whose shell has exited has pid 1 for a parent too.
  if (process.platform === "linux" && servicePid === process.ppid) return null;
  return servicePid;
}

export async function installRuntimeService(): Promise<ServiceManagerResult> {
  switch (process.platform) {
    case "darwin":
      return installLaunchdService();
    case "linux":
      return installSystemdService();
    case "win32":
      return installWindowsService();
    default:
      return {
        ok: false,
        serviceName: ADE_RUNTIME_SERVICE_NAME,
        action: "install",
        path: null,
        message: `${BRAND.NAME} service installation is not supported on ${process.platform}.`,
      };
  }
}

// Async only because of win32: the Windows teardown talks the brain down over
// its JSON-RPC endpoint before forcing anything, and that is a socket round
// trip. The launchd/systemd branches stay synchronous underneath.
export async function uninstallRuntimeService(): Promise<ServiceManagerResult> {
  switch (process.platform) {
    case "darwin":
      return uninstallLaunchdService();
    case "linux":
      return uninstallSystemdService();
    case "win32":
      return uninstallWindowsService();
    default:
      return {
        ok: false,
        serviceName: ADE_RUNTIME_SERVICE_NAME,
        action: "uninstall",
        path: null,
        message: `${BRAND.NAME} service removal is not supported on ${process.platform}.`,
      };
  }
}

/**
 * Whether `uninstallRuntimeService` would go ahead, changing nothing. Only the
 * Windows uninstall identifies what it would stop before it refuses (the
 * process checks, then the self-mutation guard). The launchd and systemd
 * uninstalls refuse only a command running inside the brain, which the
 * desktop app that asks this never is, so they answer yes.
 */
export async function checkRuntimeServiceRemovable(): Promise<{ ok: true } | { ok: false; message: string }> {
  return process.platform === "win32" ? checkWindowsServiceRemovable() : { ok: true };
}

/**
 * `getRuntimeServiceStatus` for a caller that must not block, such as the
 * desktop's main thread. macOS runs the same `launchctl` reads with
 * `execFile`. Linux and Windows answer through the sync read here; the
 * desktop sends Windows to a CLI child process instead.
 */
export async function getRuntimeServiceStatusAsync(): Promise<ServiceManagerStatusResult> {
  if (process.platform === "darwin") return await getLaunchdServiceStatusAsync();
  return getRuntimeServiceStatus();
}

export function getRuntimeServiceStatus(): ServiceManagerStatusResult {
  switch (process.platform) {
    case "darwin":
      return getLaunchdServiceStatus();
    case "linux":
      return getSystemdServiceStatus();
    case "win32":
      return getWindowsServiceStatus();
    default:
      return {
        ok: false,
        serviceName: ADE_RUNTIME_SERVICE_NAME,
        action: "status",
        installed: null,
        running: null,
        path: null,
        unsupported: true,
        message: `${BRAND.NAME} service status is not supported on ${process.platform}.`,
      };
  }
}
