import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppleDeviceCleanupResult, AppleLaneDevice } from "../../../shared/types/iosSimulator";
import { APPLE_DEVICE_CLEANUP_INTERVAL_MS, isAdeOwnedLaneDevice } from "../../../shared/types/iosSimulator";
import { isRemoteWorkLaneId } from "../../../shared/types/remoteWork";
import { appleDeviceDataRoot, parseSimctlDevices } from "./appleSimulatorCatalog";
import {
  appleMarkerIsProject,
  appleMarkerMovedToProject,
  listAppleDeviceMarkersAsync,
} from "./appleDeviceMarker";
import type { LaneDeviceRegistry } from "./laneDeviceRegistry";
import { createPerKeyThrottle, deviceIdleMsFromEnv, startDeviceMaintenanceTimers } from "../device/deviceMaintenance";
import {
  externalToolUsesDevice,
  simulatorAppRunning,
  simulatorReclaimFactsPhrase,
  testRunWithUnknownDevice,
  type SimulatorReclaimFacts,
} from "./simulatorMemoryReclaim";
import { findRemoteWorkCopyForLane, isRemoteWorkCopyInUse } from "../remoteWork/remoteWorkCopyService";
import { BRAND } from "../../../shared/brand";

/**
 * The two background jobs that keep lane devices from piling up.
 *
 * - The cleanup pass (`reconcile` on the registry): deletes ADE devices no live
 *   lane holds, releases devices of lanes that ended, drops rows whose
 *   simulator is gone. Runs shortly after start, then every 15 minutes.
 * - Idle power-off: an ADE device that is booted and that nothing has touched
 *   for `idleMs` is powered off. A booted simulator holds several gigabytes of
 *   memory, and on a Mac that is short of it, swap grows on the same disk the
 *   devices use. Booting again takes seconds.
 *
 * Only ADE's own devices are powered off. An attached device is the user's,
 * and Xcode or a test run may be using it without ADE seeing any of it. While
 * Simulator.app is running, nothing is powered off: a person may be driving a
 * device in its window, and that leaves no trace ADE can read.
 *
 * "Touched" is recorded in a file in the device's own directory
 * (`ade-last-activity`), not in memory: the desktop and the brain can each run
 * a simulator service for one project, and one of them must not power off a
 * device the other is driving. A process that is streaming, recording, testing
 * or launching on a device touches it on every tick, so that work counts too.
 * Use outside ADE counts as well, as far as the device shows it: a device
 * still booting is never idle, and CoreSimulator's last boot time and the
 * last app install or removal on the device move the idle clock forward.
 */

export const APPLE_DEVICE_ACTIVITY_FILE = "ade-last-activity" as const;
/**
 * When and why ADE last powered the device off, as JSON, beside the activity
 * file. A simulator that was simply found Shutdown said nothing about who shut
 * it; this is what lets the next command (and `status`, `device-list`) say
 * "ADE did, after 30 min idle". Cleared when ADE boots the device again.
 */
export const APPLE_DEVICE_POWER_OFF_FILE = "ade-powered-off" as const;
/**
 * The low-memory warning a lane's agent has not seen yet, as JSON beside the
 * activity file (`simulatorMemoryReclaim.ts`). The next agent command on the
 * device shows it once and removes it; a boot or a shutdown removes it too.
 */
export const APPLE_DEVICE_MEMORY_WARNING_FILE = "ade-memory-warning" as const;
const DEFAULT_IDLE_MS = 30 * 60_000;
const IDLE_TICK_MS = 5 * 60_000;
const CLEANUP_FIRST_MS = 60_000;
const CLEANUP_TICK_MS = APPLE_DEVICE_CLEANUP_INTERVAL_MS;
const TOUCH_THROTTLE_MS = 60_000;

/** Layer 1: auto-delete eligible unused shutdown remote-work simulators idle longer than 48 hours. */
export const REMOTE_WORK_SIM_IDLE_DELETE_MS = 48 * 60 * 60_000;
/** Layer 2: keep the 4 most recently used DAEX-owned shutdown lane simulators before age-evicting older ones. */
export const MAX_IDLE_SHUTDOWN_LANE_SIMS = 4;
/** Layer 2: eligible unused shutdown lane simulators beyond the top 4 are auto-deleted after 7 days idle. */
export const LANE_SIM_IDLE_DELETE_MS = 7 * 24 * 60 * 60_000;
/** Layer 3: personal Mac low-disk backstop threshold on the CoreSimulator volume (20 GiB). */
export const LOW_DISK_FREE_BYTES = 20 * 1024 ** 3;
/** Minimum quiet window before Layer 3 low-disk cleanup may delete a shutdown simulator. */
const LOW_DISK_RECENT_ACTIVITY_GUARD_MS = 5 * 60_000;

export type IdleDiskCleanupResult = {
  deleted: AppleDeviceCleanupResult["deleted"];
  errors: AppleDeviceCleanupResult["errors"];
  skipped?: "simulator-app-open" | "process-list-unavailable" | "test-run-active" | null;
};

type RunCommand = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

/** `ADE_APPLE_IDLE_POWER_OFF_MINUTES`: minutes, `0` turns idle power-off off. */
/** Which chat's agent booted the device, while it stays on. Absent when anyone else did. */
export const APPLE_DEVICE_BOOTED_BY_FILE = "ade-booted-by-chat" as const;

export function appleIdlePowerOffMs(env: NodeJS.ProcessEnv = process.env): number {
  return deviceIdleMsFromEnv(env, "ADE_APPLE_IDLE_POWER_OFF_MINUTES", DEFAULT_IDLE_MS);
}

/** What `APPLE_DEVICE_POWER_OFF_FILE` holds. */
export type AppleDevicePowerOffRecord = {
  /** ISO time of the power-off. */
  at: string;
  /**
   * `idle`: the idle timer. `cleanup`: a Clean up the user or an agent asked
   * for. `memory`: the computer was short of memory (`simulatorMemoryReclaim.ts`).
   */
  reason: "idle" | "cleanup" | "memory";
  /** How long the device had been idle, in whole minutes. */
  idleMinutes: number;
  /** The device's name when it was shut down (memory only). */
  name?: string;
  /** The memory facts at the shutdown (memory only). */
  facts?: SimulatorReclaimFacts;
};

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Parse a power-off record, or null for anything malformed. */
export function parseDevicePowerOffRecord(raw: string): AppleDevicePowerOffRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<AppleDevicePowerOffRecord> | null;
    if (!value || typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at))) return null;
    const reason = value.reason === "cleanup" ? "cleanup" : value.reason === "memory" ? "memory" : "idle";
    const idleMinutes = typeof value.idleMinutes === "number" && Number.isFinite(value.idleMinutes)
      ? Math.max(0, Math.round(value.idleMinutes))
      : 0;
    if (reason !== "memory") return { at: value.at, reason, idleMinutes };
    const facts = value.facts && typeof value.facts === "object"
      ? { swapUsedMb: finiteOrNull(value.facts.swapUsedMb), simulatorMb: finiteOrNull(value.facts.simulatorMb) }
      : null;
    return {
      at: value.at,
      reason,
      idleMinutes,
      ...(typeof value.name === "string" && value.name.trim() ? { name: value.name.trim().slice(0, 120) } : {}),
      ...(facts ? { facts } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * One sentence on why a device is off: "ADE powered iPad Air 11 off after
 * 31 min idle at 10:12; the next --device command boots it again." `next` is
 * what boots it again, which differs for the lane's device and an extra.
 */
export function describeDevicePowerOff(
  record: AppleDevicePowerOffRecord,
  deviceName: string,
  next: string,
  nowMs: number = Date.now(),
): string {
  const at = new Date(record.at);
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  // A device can stay off for days, so "at 10:12" alone would read as today.
  const when = at.toDateString() === new Date(nowMs).toDateString()
    ? `at ${clock}`
    : `on ${at.getMonth() + 1}/${at.getDate()} at ${clock}`;
  if (record.reason === "memory") {
    const facts = simulatorReclaimFactsPhrase(record.facts);
    const name = deviceName || record.name || "";
    return `${BRAND.NAME} shut down this simulator${name ? ` (${name})` : ""} ${when} because the computer was short of memory`
      + `${facts ? ` (${facts})` : ""}; ${next}`;
  }
  const why = record.reason === "cleanup"
    ? "in a Clean up"
    : `after ${record.idleMinutes} min idle`;
  return `${BRAND.NAME} powered ${deviceName || "this simulator"} off ${why} ${when}; ${next}`;
}

/** What `APPLE_DEVICE_MEMORY_WARNING_FILE` holds. */
export type AppleDeviceMemoryWarning = { at: string; text: string };

/**
 * The files ADE keeps in a simulator's own folder, for any simulator, an ADE
 * lane's or not. `root`: `appleDeviceDataRoot()`. Every call never throws;
 * `onWriteError` hears a write that failed.
 */
export function appleDeviceFiles(
  root: string,
  options: { onWriteError?: (udid: string, fileName: string, error: unknown) => void } = {},
) {
  const dir = (udid: string) => path.join(root, udid);
  const file = (udid: string, name: string) => path.join(root, udid, name);
  const mtime = (filePath: string): number => {
    try {
      return fs.statSync(filePath).mtimeMs;
    } catch {
      return 0;
    }
  };
  const writeInto = (udid: string, name: string, text: string): boolean => {
    try {
      // Only into a directory that exists: the device may be gone.
      if (!fs.existsSync(dir(udid))) return false;
      fs.writeFileSync(file(udid, name), text, "utf8");
      return true;
    } catch (error) {
      options.onWriteError?.(udid, name, error);
      return false;
    }
  };
  const remove = (udid: string, name: string): void => {
    try {
      fs.rmSync(file(udid, name), { force: true });
    } catch {
      // A leftover file only adds a stale sentence.
    }
  };
  const lastActivityMs = (udid: string): number => mtime(file(udid, APPLE_DEVICE_ACTIVITY_FILE));
  const lastInstallChangeMs = (udid: string): number =>
    mtime(path.join(dir(udid), "data", "Containers", "Bundle", "Application"));
  const writePowerOff = (udid: string, record: AppleDevicePowerOffRecord): boolean =>
    writeInto(udid, APPLE_DEVICE_POWER_OFF_FILE, JSON.stringify(record));
  const clearMemoryWarning = (udid: string): void => remove(udid, APPLE_DEVICE_MEMORY_WARNING_FILE);
  return {
    /** ADE's last recorded use (`ade-last-activity`); 0 when there is none. */
    lastActivityMs,
    /** When an app was last installed or removed on the device, from its bundle folder; 0 when unreadable. */
    lastInstallChangeMs,
    writePowerOff,
    /** Why ADE last powered this device off, or null when it did not (or booted it since). */
    readPowerOff: (udid: string): AppleDevicePowerOffRecord | null => {
      try {
        return parseDevicePowerOffRecord(fs.readFileSync(file(udid, APPLE_DEVICE_POWER_OFF_FILE), "utf8"));
      } catch {
        return null;
      }
    },
    clearPowerOff: (udid: string): void => remove(udid, APPLE_DEVICE_POWER_OFF_FILE),
    /**
     * ADE shut the device down because the computer was short of memory:
     * record why for the next command, and drop the warning before it (the
     * shutdown is the news now). Returns the record.
     */
    recordMemoryPowerOff: (
      udid: string,
      shutdown: { nowMs: number; name: string; facts: SimulatorReclaimFacts },
    ): AppleDevicePowerOffRecord => {
      const lastUse = Math.max(lastActivityMs(udid), lastInstallChangeMs(udid));
      const record: AppleDevicePowerOffRecord = {
        at: new Date(shutdown.nowMs).toISOString(),
        reason: "memory",
        idleMinutes: lastUse > 0 ? Math.max(0, Math.round((shutdown.nowMs - lastUse) / 60_000)) : 0,
        name: shutdown.name,
        facts: shutdown.facts,
      };
      writePowerOff(udid, record);
      clearMemoryWarning(udid);
      return record;
    },
    writeMemoryWarning: (udid: string, warning: AppleDeviceMemoryWarning): boolean =>
      writeInto(udid, APPLE_DEVICE_MEMORY_WARNING_FILE, JSON.stringify(warning)),
    /** The unseen warning, removed as it is read: it shows once. */
    takeMemoryWarning: (udid: string): AppleDeviceMemoryWarning | null => {
      let raw: string;
      try {
        raw = fs.readFileSync(file(udid, APPLE_DEVICE_MEMORY_WARNING_FILE), "utf8");
      } catch {
        return null;
      }
      remove(udid, APPLE_DEVICE_MEMORY_WARNING_FILE);
      try {
        const value = JSON.parse(raw) as Partial<AppleDeviceMemoryWarning> | null;
        return value && typeof value.text === "string" && value.text.trim() && typeof value.at === "string"
          ? { at: value.at, text: value.text.trim() }
          : null;
      } catch {
        return null;
      }
    },
    clearMemoryWarning,
  };
}

export type AppleDeviceFiles = ReturnType<typeof appleDeviceFiles>;

type MemoryWarningEntry = { device: AppleLaneDevice; warning: AppleDeviceMemoryWarning };
type MemoryPowerOffEntry = { device: AppleLaneDevice; record: AppleDevicePowerOffRecord & { reason: "memory" } };

/**
 * What the machine's low-memory pass left for a lane's devices
 * (`simulatorMemoryReclaim.ts`), for the answer of an agent's next device
 * command: each unseen warning, shown once, and why ADE shut a device down,
 * shown until it boots again. An extra's shutdown is named by its own boot
 * (`bootExtraDevice`). A shutdown record of a device the device list shows
 * as Booted is stale: it is dropped and removed. With no device list, no
 * shutdown is named. `restore` puts the warnings back, for a call that fails
 * or cannot carry a notice.
 */
export async function takeLaneMemoryNotices(args: {
  files: AppleDeviceFiles;
  devices: readonly AppleLaneDevice[];
  mode: "drive" | "check";
  /** The udids the device list shows as Booted; null when it cannot be read. Read only when a shutdown record needs it. */
  bootedUdids: () => Promise<ReadonlySet<string> | null>;
}): Promise<{ notices: string[]; restore: () => void }> {
  const { files } = args;
  const warnings = args.devices
    .map((device) => ({ device, warning: files.takeMemoryWarning(device.udid) }))
    .filter((entry): entry is MemoryWarningEntry => entry.warning !== null);
  const records = args.devices
    .filter((device) => !device.extra)
    .map((device) => ({ device, record: files.readPowerOff(device.udid) }))
    .filter((entry): entry is MemoryPowerOffEntry => entry.record?.reason === "memory");
  const shutdowns: MemoryPowerOffEntry[] = [];
  if (records.length > 0) {
    const booted = await args.bootedUdids().catch(() => null);
    if (booted) {
      for (const entry of records) {
        if (booted.has(entry.device.udid)) files.clearPowerOff(entry.device.udid);
        else shutdowns.push(entry);
      }
    }
  }
  const next = args.mode === "drive" ? "this command boots it again if it needs it." : "boot it again when needed.";
  return {
    notices: [
      ...shutdowns.map(({ device, record }) => describeDevicePowerOff(record, device.name, next)),
      ...warnings.map(({ warning }) => warning.text),
    ],
    restore: () => {
      for (const { device, warning } of warnings) files.writeMemoryWarning(device.udid, warning);
    },
  };
}

export type LaneDeviceMaintenanceDeps = {
  laneDevices: LaneDeviceRegistry;
  run: RunCommand;
  /** Power off through the service's own path, so the helper and recorder hear it. */
  powerOffDevice: (device: AppleLaneDevice) => Promise<void>;
  /**
   * This process is streaming, recording, testing or launching on the device.
   * With `onlyWatchedStreams`, a stream nobody is viewing does not count.
   */
  isBusyHere: (udid: string, options?: { onlyWatchedStreams?: boolean }) => boolean;
  /**
   * Whether the device's lane is actively busy/running (active lease, build,
   * install, test run, chat session, hub session, pending stream, or recording).
   * Checked before deleting any idle shutdown simulator.
   */
  isLaneBusy?: (device: AppleLaneDevice) => boolean;
  /**
   * Delete one eligible unused shutdown DAEX-owned simulator and forget its
   * lane-device row so a fresh sim recreates cleanly on next launch.
   * Must invoke `beforeDelete` inside the per-lane lifecycle lock immediately
   * before `simctl delete` (without calling `powerOffDevice`).
   * Returning `false` signals the delete was skipped (e.g. became busy or booted).
   */
  deleteDevice?: (
    device: AppleLaneDevice,
    beforeDelete: () => Promise<boolean>,
  ) => Promise<boolean | void>;
  /**
   * Free disk bytes on the CoreSimulator volume (`~/Library/Developer/CoreSimulator/Devices`).
   * Defaults to `fs.promises.statfs`. Returning `null` fails closed (Layer 3 does not delete).
   */
  freeDiskBytes?: () => Promise<number | null>;
  /** Project root used to detect marked leftover simulators belonging to this project. */
  projectRoot?: string | null;
  deviceDataRoot?: string | null;
  idleMs?: number;
  now?: () => number;
  logger: {
    info: (event: string, data?: Record<string, unknown>) => void;
    debug: (event: string, data?: Record<string, unknown>) => void;
    warn: (event: string, data?: Record<string, unknown>) => void;
  };
};

export function createLaneDeviceMaintenance(deps: LaneDeviceMaintenanceDeps) {
  const now = deps.now ?? (() => Date.now());
  const root = () => deps.deviceDataRoot?.trim() || appleDeviceDataRoot();
  const idleMs = deps.idleMs ?? appleIdlePowerOffMs();
  const startedAt = now();
  const touchThrottle = createPerKeyThrottle(TOUCH_THROTTLE_MS, now);
  let stopTimers: (() => void) | null = null;
  let started = false;
  let stopped = false;
  let refreshInFlight: Promise<void> | null = null;
  let refreshQueued = false;
  let refreshGeneration = 0;
  let cleanupRunning: Promise<AppleDeviceCleanupResult> | null = null;
  let diskCleanupRunning: Promise<IdleDiskCleanupResult> | null = null;

  const activityFile = (udid: string) => path.join(root(), udid, APPLE_DEVICE_ACTIVITY_FILE);

  /** Record that something used the device. Throttled; never throws. */
  const touch = (udid: string): void => {
    if (!touchThrottle.take(udid)) return;
    const at = now();
    try {
      // Only into a directory that exists: the device may be gone.
      if (!fs.existsSync(path.join(root(), udid))) return;
      fs.writeFileSync(activityFile(udid), new Date(at).toISOString(), "utf8");
    } catch (error) {
      deps.logger.debug("apple.device_activity_touch_failed", {
        udid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** The device folder's files; a power-off record that cannot be written is logged. */
  const files = (): AppleDeviceFiles => appleDeviceFiles(root(), {
    onWriteError: (udid, _fileName, error) => {
      deps.logger.debug("apple.device_power_off_record_failed", {
        udid,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  /** Why ADE last powered this device off, or null when it did not (or booted it since). */
  const readPowerOff = (udid: string): AppleDevicePowerOffRecord | null => files().readPowerOff(udid);

  /**
   * ADE booted the device again: the old power-off is no longer the news, and
   * neither is a low-memory warning about the boot before. Never throws.
   */
  const clearPowerOff = (udid: string): void => {
    files().clearPowerOff(udid);
    files().clearMemoryWarning(udid);
  };

  const bootedByFile = (udid: string) => path.join(root(), udid, APPLE_DEVICE_BOOTED_BY_FILE);

  /** A chat, or null when something other than an agent's call brought the device up. Never throws. */
  const recordBootedBy = (udid: string, chatSessionId: string | null): void => {
    try {
      if (!chatSessionId) {
        fs.rmSync(bootedByFile(udid), { force: true });
      } else if (fs.existsSync(path.join(root(), udid))) {
        fs.writeFileSync(bootedByFile(udid), chatSessionId, "utf8");
      }
    } catch (error) {
      deps.logger.debug("apple.device_booted_by_record_failed", {
        udid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const readBootedBy = (udid: string): string | null => {
    try {
      return fs.readFileSync(bootedByFile(udid), "utf8").trim() || null;
    } catch {
      return null;
    }
  };

  /**
   * Power off every ADE device that is booted and idle. Returns what it
   * powered off. With `force`, "idle" means "nothing is using it right now",
   * whatever the last activity was. `onlyUdids` limits the pass: an agent's
   * request may power off its own lane's device and nobody else's.
   * `onlyBootedBy` limits it further, to devices one of these chats booted.
   */
  type IdlePassResult = {
    poweredOff: AppleDeviceCleanupResult["poweredOff"];
    skipped: AppleDeviceCleanupResult["powerOffSkipped"];
    /** ADE could not read the devices, or a power-off failed. */
    failed?: true;
  };
  const runIdlePass = async (
    options: { force?: boolean; onlyUdids?: ReadonlySet<string> | null; onlyBootedBy?: ReadonlySet<string> | null } = {},
  ): Promise<IdlePassResult> => {
    const poweredOff: AppleDeviceCleanupResult["poweredOff"] = [];
    let failed = false;
    const done = (skipped: IdlePassResult["skipped"] = null): IdlePassResult => ({
      poweredOff,
      skipped,
      ...(failed || skipped === "process-list-unavailable" ? { failed: true as const } : {}),
    });
    if (!options.force && idleMs <= 0) return done();
    const devices = deps.laneDevices.list().filter((device) => (
      (isAdeOwnedLaneDevice(device.origin) || readBootedBy(device.udid) !== null)
      && (!options.onlyUdids || options.onlyUdids.has(device.udid))
    ));
    if (!devices.length) return done();
    let states: Map<string, { state: string; lastBootedAtMs?: number | null }>;
    try {
      const { stdout } = await deps.run("xcrun", ["simctl", "list", "devices", "--json"], { timeoutMs: 30_000 });
      states = parseSimctlDevices(stdout);
    } catch {
      failed = true;
      return done();
    }
    let psOutput: string | null = null;
    for (const device of devices) {
      const listed = states.get(device.udid);
      // Off, by whatever means: whoever boots it next is a new question.
      if (listed?.state === "Shutdown") {
        recordBootedBy(device.udid, null);
        continue;
      }
      if (options.onlyBootedBy) {
        const bootedBy = readBootedBy(device.udid);
        if (!bootedBy || !options.onlyBootedBy.has(bootedBy)) continue;
      }
      // A device still booting is in use by whoever booted it (often a raw
      // `simctl boot` outside ADE): restart its idle clock, never power it off.
      if (listed?.state === "Booting") {
        touch(device.udid);
        continue;
      }
      if (listed?.state !== "Booted") continue;
      // An agent's `apple start` leaves its stream running with nobody watching;
      // that must not keep an idle or settled chat's device booted indefinitely.
      if (deps.isBusyHere(device.udid, { onlyWatchedStreams: true })) {
        touch(device.udid);
        continue;
      }
      // ADE's own record of use, and what the device shows of use outside
      // ADE: CoreSimulator's last boot (a raw `simctl boot`) and the last
      // app install or removal (a raw `simctl install`).
      const last = Math.max(
        files().lastActivityMs(device.udid),
        startedAt,
        listed.lastBootedAtMs ?? 0,
        files().lastInstallChangeMs(device.udid),
      );
      if (!options.force && now() - last < idleMs) continue;
      if (psOutput === null) {
        psOutput = await deps.run("ps", ["-axo", "command="], { timeoutMs: 10_000 })
          .then((result) => result.stdout)
          .catch(() => null);
        // No process list means no way to tell what else uses the devices.
        if (psOutput === null) return done("process-list-unavailable");
        if (simulatorAppRunning(psOutput)) {
          deps.logger.debug("apple.lane_device_idle_skipped_simulator_app", {});
          return done("simulator-app-open");
        }
      }
      if (externalToolUsesDevice(psOutput, device)) {
        touch(device.udid);
        continue;
      }
      try {
        await deps.powerOffDevice(device);
        poweredOff.push({ udid: device.udid, name: device.name });
        const idleMinutes = Math.round((now() - last) / 60_000);
        files().writePowerOff(device.udid, {
          at: new Date(now()).toISOString(),
          reason: options.force ? "cleanup" : "idle",
          idleMinutes,
        });
        deps.logger.info("apple.lane_device_idle_powered_off", {
          laneId: device.laneId,
          udid: device.udid,
          extra: device.extra === true,
          idleMinutes,
        });
      } catch (error) {
        failed = true;
        deps.logger.warn("apple.lane_device_idle_power_off_failed", {
          laneId: device.laneId,
          udid: device.udid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return done();
  };

  let loggedDiskFreeReadFailure = false;
  const warnDiskFreeReadFailedOnce = (meta: Record<string, unknown>): void => {
    if (loggedDiskFreeReadFailure) {
      deps.logger.debug("apple.lane_device_disk_free_read_failed", meta);
      return;
    }
    loggedDiskFreeReadFailure = true;
    deps.logger.warn("apple.lane_device_disk_free_read_failed", meta);
  };

  const defaultFreeDiskBytes = async (): Promise<number | null> => {
    const target = root();
    const probePath = fs.existsSync(target) ? target : os.homedir();
    try {
      const stats = await fs.promises.statfs(probePath);
      const bytes = Number(stats.bavail) * Number(stats.bsize);
      return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
    } catch (error) {
      warnDiskFreeReadFailedOnce({
        path: probePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const readFreeDiskBytes = async (): Promise<number | null> => {
    try {
      const value = deps.freeDiskBytes ? await deps.freeDiskBytes() : await defaultFreeDiskBytes();
      return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    } catch (error) {
      warnDiskFreeReadFailedOnce({
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const isDeviceOrLaneBusy = (device: AppleLaneDevice): boolean => {
    if (deps.isBusyHere(device.udid)) return true;
    if (deps.isLaneBusy?.(device)) return true;
    if (isRemoteWorkLaneId(device.laneId)) {
      const projectRoot = deps.projectRoot?.trim();
      if (projectRoot) {
        const copy = findRemoteWorkCopyForLane(projectRoot, device.laneId);
        if (copy && isRemoteWorkCopyInUse(projectRoot, copy.owner)) return true;
      }
    }
    return false;
  };

  const defaultDeleteDevice = async (
    device: AppleLaneDevice,
    beforeDelete: () => Promise<boolean>,
  ): Promise<boolean> => {
    if (deps.laneDevices.deviceDeleteIdle) {
      return await deps.laneDevices.deviceDeleteIdle({
        laneId: device.laneId,
        udid: device.udid,
        extra: device.extra === true,
        beforeDelete,
      });
    }
    if (!(await beforeDelete())) return false;
    if (device.extra) {
      return await deps.laneDevices.deviceDeleteExtra({ laneId: device.laneId, udid: device.udid });
    }
    const current = deps.laneDevices.get(device.laneId);
    if (!current || current.udid !== device.udid) return false;
    await deps.laneDevices.deviceDelete({ laneId: device.laneId, udid: device.udid });
    return true;
  };

  /**
   * 3-layer idle iOS Simulator disk cleanup, strictly preserving every
   * simulator that is in use anywhere or not DAEX-owned:
   *
   * - Layer 1: unused shutdown DAEX-owned remote-work simulators idle > 48h.
   * - Layer 2: unused shutdown DAEX-owned lane simulators beyond the 4 most
   *   recently used AND idle > 7 days.
   * - Layer 3: personal Mac low-disk backstop (< 20 GiB free on CoreSimulator
   *   volume) deletes eligible unused shutdown DAEX-owned simulators oldest
   *   last-activity first until free disk >= 20 GiB or none remain.
   */
  const executeIdleDiskCleanup = async (): Promise<IdleDiskCleanupResult> => {
    const deleted: AppleDeviceCleanupResult["deleted"] = [];
    const errors: AppleDeviceCleanupResult["errors"] = [];
    const ownedDevices = deps.laneDevices.list().filter((device) => isAdeOwnedLaneDevice(device.origin));
    if (!ownedDevices.length) return { deleted, errors, skipped: null };

    let states: Map<string, { state: string; lastBootedAtMs?: number | null }>;
    try {
      const { stdout } = await deps.run("xcrun", ["simctl", "list", "devices", "--json"], { timeoutMs: 30_000 });
      states = parseSimctlDevices(stdout);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger.warn("apple.lane_device_disk_cleanup_list_failed", { error: message });
      errors.push({
        udid: null,
        message: `Could not read the simulator list: ${message}`,
      });
      return { deleted, errors, skipped: null };
    }

    const currentNow = now();
    const deviceFiles = files();
    const computeLastActivityMs = (
      device: AppleLaneDevice,
      listedLastBootedAtMs?: number | null,
    ): number => {
      const parsedCreatedAt = Date.parse(device.createdAt);
      const createdAtMs = Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0 ? parsedCreatedAt : 0;
      const observed = Math.max(
        deviceFiles.lastActivityMs(device.udid),
        listedLastBootedAtMs ?? 0,
        deviceFiles.lastInstallChangeMs(device.udid),
        createdAtMs,
      );
      return observed > 0 ? observed : startedAt;
    };

    type ShutdownCandidate = {
      device: AppleLaneDevice;
      lastActivityMs: number;
      idleAgeMs: number;
      remoteWork: boolean;
    };

    const shutdownCandidates: ShutdownCandidate[] = [];
    for (const device of ownedDevices) {
      const listed = states.get(device.udid);
      // Strict guard: never delete Booted, Booting, Shutting Down, or unknown devices.
      if (!listed || listed.state !== "Shutdown") continue;
      const lastActivityMs = computeLastActivityMs(device, listed.lastBootedAtMs);
      shutdownCandidates.push({
        device,
        lastActivityMs,
        idleAgeMs: Math.max(0, currentNow - lastActivityMs),
        remoteWork: isRemoteWorkLaneId(device.laneId),
      });
    }
    if (!shutdownCandidates.length) return { deleted, errors, skipped: null };

    let abortedReason: IdleDiskCleanupResult["skipped"] = null;
    const readFreshProcessGuard = async (): Promise<string | null> => {
      const stdout = await deps.run("ps", ["-axo", "pid=,ppid=,command="], { timeoutMs: 10_000 })
        .then((result) => result.stdout)
        .catch(() => null);
      if (stdout === null) {
        abortedReason = "process-list-unavailable";
        deps.logger.debug("apple.lane_device_idle_disk_skipped", { reason: abortedReason });
        return null;
      }
      if (simulatorAppRunning(stdout)) {
        abortedReason = "simulator-app-open";
        deps.logger.debug("apple.lane_device_idle_disk_skipped", { reason: abortedReason });
        return null;
      }
      if (testRunWithUnknownDevice(stdout)) {
        abortedReason = "test-run-active";
        deps.logger.debug("apple.lane_device_idle_disk_skipped", { reason: abortedReason });
        return null;
      }
      return stdout;
    };

    const isStillIdleForLayer = (
      freshLastActivityMs: number,
      candidate: ShutdownCandidate,
      layer: "remote-work-idle" | "lane-idle-overflow" | "low-disk",
    ): boolean => {
      // Any new activity/boot/install recorded after the pass snapshot skips deletion.
      if (freshLastActivityMs > candidate.lastActivityMs) return false;
      const freshIdleAgeMs = Math.max(0, now() - freshLastActivityMs);
      if (layer === "remote-work-idle") return freshIdleAgeMs > REMOTE_WORK_SIM_IDLE_DELETE_MS;
      if (layer === "lane-idle-overflow") return freshIdleAgeMs > LANE_SIM_IDLE_DELETE_MS;
      return freshIdleAgeMs >= LOW_DISK_RECENT_ACTIVITY_GUARD_MS;
    };

    const deletedUdids = new Set<string>();
    const tryDeleteCandidate = async (
      candidate: ShutdownCandidate,
      layer: "remote-work-idle" | "lane-idle-overflow" | "low-disk",
      reason: string,
      freeBytesBefore?: number | null,
    ): Promise<"deleted" | "skipped" | "aborted" | "error"> => {
      if (!isAdeOwnedLaneDevice(candidate.device.origin)) return "skipped";
      if (isDeviceOrLaneBusy(candidate.device)) return "skipped";
      const verifyFreshBeforeDelete = async (): Promise<boolean> => {
        if (!isAdeOwnedLaneDevice(candidate.device.origin)) return false;
        if (isDeviceOrLaneBusy(candidate.device)) return false;
        // Re-read fresh `ps` right before deleting each individual simulator.
        const psOutput = await readFreshProcessGuard();
        if (psOutput === null) return false;
        if (externalToolUsesDevice(psOutput, candidate.device)) return false;
        // Re-check disk activity timestamps before spawning `simctl list`.
        if (!isStillIdleForLayer(computeLastActivityMs(candidate.device, null), candidate, layer)) {
          return false;
        }
        // Re-read fresh `simctl` state for this UDID right before deleting.
        const { stdout } = await deps.run("xcrun", ["simctl", "list", "devices", "--json"], { timeoutMs: 30_000 });
        const freshStates = parseSimctlDevices(stdout);
        const freshListed = freshStates.get(candidate.device.udid);
        if (!freshListed || freshListed.state !== "Shutdown") return false;
        const freshLastActivityMs = computeLastActivityMs(candidate.device, freshListed.lastBootedAtMs);
        if (!isStillIdleForLayer(freshLastActivityMs, candidate, layer)) return false;
        // Final in-process busy re-check after async `ps` and `simctl` awaits.
        if (isDeviceOrLaneBusy(candidate.device)) return false;
        return true;
      };
      try {
        const deletedOk = deps.deleteDevice
          ? (await deps.deleteDevice(candidate.device, verifyFreshBeforeDelete)) !== false
          : await defaultDeleteDevice(candidate.device, verifyFreshBeforeDelete);
        if (abortedReason) return "aborted";
        if (!deletedOk) return "skipped";
        deletedUdids.add(candidate.device.udid);
        deleted.push({ udid: candidate.device.udid, name: candidate.device.name, reason });
        deps.logger.info("apple.lane_device_idle_disk_deleted", {
          laneId: candidate.device.laneId,
          udid: candidate.device.udid,
          name: candidate.device.name,
          extra: candidate.device.extra === true,
          layer,
          reason,
          idleHours: Math.round((candidate.idleAgeMs / (60 * 60_000)) * 10) / 10,
          ...(typeof freeBytesBefore === "number" ? { freeBytesBefore } : {}),
        });
        return "deleted";
      } catch (error) {
        if (abortedReason) return "aborted";
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ udid: candidate.device.udid, message });
        deps.logger.warn("apple.lane_device_idle_disk_delete_failed", {
          laneId: candidate.device.laneId,
          udid: candidate.device.udid,
          layer,
          error: message,
        });
        return "error";
      }
    };

    const byOldestFirst = (a: ShutdownCandidate, b: ShutdownCandidate): number =>
      (a.lastActivityMs - b.lastActivityMs) || a.device.udid.localeCompare(b.device.udid);
    const byNewestFirst = (a: ShutdownCandidate, b: ShutdownCandidate): number =>
      (b.lastActivityMs - a.lastActivityMs) || a.device.udid.localeCompare(b.device.udid);

    const abortedResult = (): IdleDiskCleanupResult => ({
      deleted,
      errors,
      skipped: abortedReason,
    });

    // Layer 1: Remote-work copies idle > 48h.
    const layer1Candidates = shutdownCandidates
      .filter((entry) => entry.remoteWork && entry.idleAgeMs > REMOTE_WORK_SIM_IDLE_DELETE_MS)
      .sort(byOldestFirst);
    for (const candidate of layer1Candidates) {
      const outcome = await tryDeleteCandidate(candidate, "remote-work-idle", "remote-work simulator idle > 48h");
      if (outcome === "aborted") return abortedResult();
    }

    // Layer 2: Lane simulators — keep 4 most recently used shutdown sims; delete beyond top 4 AND idle > 7d.
    const laneShutdown = shutdownCandidates
      .filter((entry) => !entry.remoteWork && !deletedUdids.has(entry.device.udid))
      .sort(byNewestFirst);
    const layer2Candidates = laneShutdown
      .slice(MAX_IDLE_SHUTDOWN_LANE_SIMS)
      .filter((entry) => entry.idleAgeMs > LANE_SIM_IDLE_DELETE_MS)
      .sort(byOldestFirst);
    for (const candidate of layer2Candidates) {
      const outcome = await tryDeleteCandidate(
        candidate,
        "lane-idle-overflow",
        "lane simulator idle > 7d (beyond 4 most recent)",
      );
      if (outcome === "aborted") return abortedResult();
    }

    // Layer 3: Personal Mac low-disk backstop (< 20 GiB free on CoreSimulator volume).
    const layer3Candidates = shutdownCandidates
      .filter((entry) => !deletedUdids.has(entry.device.udid))
      .sort(byOldestFirst);
    if (layer3Candidates.length > 0) {
      let freeBytes = await readFreeDiskBytes();
      if (freeBytes !== null && freeBytes < LOW_DISK_FREE_BYTES) {
        for (const candidate of layer3Candidates) {
          if (freeBytes === null || freeBytes >= LOW_DISK_FREE_BYTES) break;
          const outcome = await tryDeleteCandidate(
            candidate,
            "low-disk",
            "low disk space (< 20 GiB free)",
            freeBytes,
          );
          if (outcome === "aborted") return abortedResult();
          if (outcome === "deleted") {
            freeBytes = await readFreeDiskBytes();
          }
        }
      }
    }

    return abortedResult();
  };

  const runIdleDiskCleanup = async (): Promise<IdleDiskCleanupResult> => {
    const pass = diskCleanupRunning ?? executeIdleDiskCleanup().finally(() => {
      diskCleanupRunning = null;
    });
    diskCleanupRunning = pass;
    return await pass;
  };

  /**
   * The cleanup pass. One reconcile + idle disk cleanup at a time: a second
   * caller shares the one in flight. A requested power-off always runs after
   * it, so a Clean up that lands during a background pass still powers off
   * what it was asked to.
   */
  const runCleanup = async (
    options: { powerOffIdle?: boolean; onlyUdids?: ReadonlySet<string> | null } = {},
  ): Promise<AppleDeviceCleanupResult> => {
    const executePass = async (): Promise<AppleDeviceCleanupResult> => {
      const reconciled = await deps.laneDevices.reconcile();
      const diskCleanup = await runIdleDiskCleanup();
      return {
        deleted: [...reconciled.deleted, ...diskCleanup.deleted],
        poweredOff: [...reconciled.poweredOff],
        forgottenRows: [...reconciled.forgottenRows],
        released: [...reconciled.released],
        errors: [...reconciled.errors, ...diskCleanup.errors],
      };
    };
    const pass = cleanupRunning ?? executePass().finally(() => {
      cleanupRunning = null;
    });
    cleanupRunning = pass;
    const reconciled = await pass;
    const result: AppleDeviceCleanupResult = {
      deleted: [...reconciled.deleted],
      poweredOff: [...reconciled.poweredOff],
      forgottenRows: [...reconciled.forgottenRows],
      released: [...reconciled.released],
      errors: [...reconciled.errors],
    };
    if (options.powerOffIdle) {
      const idle = await runIdlePass({ force: true, onlyUdids: options.onlyUdids ?? null });
      result.poweredOff.push(...idle.poweredOff);
      result.powerOffSkipped = idle.skipped;
    }
    return result;
  };

  /**
   * Whether this project actually has any iOS simulator maintenance work:
   * bound lane/extra rows, or an active (non-kept) marker pointing to this
   * project root. Mirrors Android's `androidLaneMaintenance.ts` so non-iOS
   * projects arm zero background timers and never spawn `xcrun simctl`.
   */
  const wantedAsync = async (): Promise<boolean> => {
    if (deps.laneDevices.list().length > 0) return true;
    const projectRoot = deps.projectRoot?.trim();
    if (!projectRoot) return false;
    const markers = await listAppleDeviceMarkersAsync(root());
    // Re-check bound rows after the async marker scan so a device added while
    // scanning never evaluates to false.
    if (deps.laneDevices.list().length > 0) return true;
    return markers.some(({ marker }) => (
      !marker.keptAt
      && (appleMarkerIsProject(marker, projectRoot) || appleMarkerMovedToProject(marker, projectRoot))
    ));
  };

  const applyArmed = (want: boolean): void => {
    if (!started || stopped) return;
    if (want && !stopTimers) {
      stopTimers = startDeviceMaintenanceTimers([
        {
          firstMs: CLEANUP_FIRST_MS,
          everyMs: CLEANUP_TICK_MS,
          run: () => runCleanup().finally(() => refresh()),
        },
        ...(idleMs > 0
          ? [{ everyMs: IDLE_TICK_MS, run: () => runIdlePass().finally(() => refresh()) }]
          : []),
      ], (error) => {
        deps.logger.warn("apple.lane_device_maintenance_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      deps.logger.info("apple.lane_device_maintenance_armed", { armed: true });
    } else if (!want && stopTimers) {
      stopTimers();
      stopTimers = null;
      deps.logger.info("apple.lane_device_maintenance_armed", { armed: false });
    }
  };

  /**
   * Re-evaluates whether background maintenance timers should be armed.
   * Called on startup, on every device create/attach/detach/delete, and after
   * each pass so timers arm dynamically and stop once the last device goes.
   */
  const refresh = (): void => {
    if (!started || stopped) return;
    const generation = ++refreshGeneration;
    // Fast synchronous path: if this project holds any bound lane or extra
    // device row, arm immediately without touching CoreSimulator on disk.
    try {
      if (deps.laneDevices.list().length > 0) {
        applyArmed(true);
        return;
      }
    } catch (error) {
      deps.logger.warn("apple.lane_device_maintenance_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = (async () => {
      try {
        const want = await wantedAsync();
        if (generation === refreshGeneration) {
          applyArmed(want);
        }
      } catch (error) {
        deps.logger.warn("apple.lane_device_maintenance_check_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        refreshInFlight = null;
        if (refreshQueued && started && !stopped) {
          refreshQueued = false;
          refresh();
        }
      }
    })();
  };

  const start = (): void => {
    if (started || stopped) return;
    started = true;
    refresh();
  };

  const stop = (): void => {
    stopped = true;
    refreshGeneration += 1;
    refreshQueued = false;
    stopTimers?.();
    stopTimers = null;
  };

  /**
   * Shut one lane device down because the computer is short of memory, through
   * the service's own power path, and record why for the next command. The
   * caller decided it is idle (`classifySimulatorForMemoryReclaim`).
   */
  const powerOffForMemory = async (
    device: AppleLaneDevice,
    facts: SimulatorReclaimFacts,
  ): Promise<AppleDevicePowerOffRecord> => {
    await deps.powerOffDevice(device);
    return files().recordMemoryPowerOff(device.udid, { nowMs: now(), name: device.name, facts });
  };

  return {
    touch,
    readPowerOff,
    clearPowerOff,
    recordBootedBy,
    readBootedBy,
    runIdlePass,
    runIdleDiskCleanup,
    runCleanup,
    powerOffForMemory,
    files,
    refresh,
    start,
    stop,
  };
}

export type LaneDeviceMaintenance = ReturnType<typeof createLaneDeviceMaintenance>;
