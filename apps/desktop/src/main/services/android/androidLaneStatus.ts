import type {
  AndroidAppCrash,
  AndroidAvd,
  AndroidLaneDeviceStatus,
  AndroidLaneExtraStatus,
  AndroidPowerOffRecord,
  AndroidRunningEmulator,
} from "../../../shared/types/androidEmulator";
import { loadAndroidAvd } from "./androidAvds";
import type { AndroidDiscoveredEmulator } from "./androidEmulatorProcess";
import type { AndroidLaneState as LaneState } from "./androidEmulatorServiceDeps";
import type { AndroidLaneDeviceRepo } from "./androidLaneRelease";

/*
 * The lane's status as `getStatus` reads it: its device, the AVD, the state
 * the service and the running emulator say, the last failure, and its extra
 * devices. Split out of `androidEmulatorService.ts`.
 *
 * Every chat and Work page on screen reads it, so it never scans the SDK: a
 * lane with no device reads no file at all, and adb is looked for only while
 * the lane's emulator really runs. Then two of DAEX's own small files (the
 * settings, the emulators it started) are checked for a change with one stat
 * each; every other file is read off the event loop.
 *
 * Node built-ins and relative imports only, so it runs under `tsx`.
 */

export function createAndroidLaneStatus(ctx: {
  laneDevices: AndroidLaneDeviceRepo;
  peekLane: (laneId: string) => LaneState | undefined;
  avdHome: string;
  /** The SDK's adb, or null without an SDK. */
  locateAdb: () => Promise<string | null>;
  runningNow: (avdName: string) => Promise<AndroidDiscoveredEmulator | null>;
  asRunning: (adbPath: string | null, emulator: AndroidDiscoveredEmulator) => Promise<AndroidRunningEmulator>;
  crashWatch: {
    ensure: (laneId: string, device: { serial: string; adbPath: string }) => void;
    latest: (laneId: string) => AndroidAppCrash | null;
  };
  /** The pin and the idle limit (`androidEmulatorUse.ts`). */
  laneStatusFields: (avdName: string, startedByAde: boolean | null) => Promise<Pick<AndroidLaneDeviceStatus, "keepRunning" | "idleStopMinutes">>;
  poweredOffRecord: (laneId: string) => AndroidPowerOffRecord | null;
  extraStatuses: (laneId: string) => Promise<AndroidLaneExtraStatus[]>;
}) {
  return async (laneId: string): Promise<AndroidLaneDeviceStatus> => {
    const state = ctx.peekLane(laneId) ?? null;
    const device = ctx.laneDevices.get(laneId);
    const error = state?.error ?? null;
    const hasExtras = ctx.laneDevices.extras(laneId).length > 0;
    if (!device) {
      const bare: AndroidLaneDeviceStatus = { laneId, device: null, avd: null, state: state?.transient ?? "none", error };
      return hasExtras ? { ...bare, extras: await ctx.extraStatuses(laneId) } : bare;
    }
    const emulator = await ctx.runningNow(device.avdName);
    const adbPath = emulator ? await ctx.locateAdb() : null;
    // A lane that is still booting is not asked for `sys.boot_completed`: the
    // boot wait already asks, and the answer is "starting" either way.
    const running = emulator
      ? state?.transient === "starting"
        ? { ...emulator, startedByAde: true, booted: false }
        : await ctx.asRunning(adbPath, emulator)
      : null;
    const avd = await loadAndroidAvd(ctx.avdHome, device.avdName);
    const avdWithRunning: AndroidAvd | null = avd ? { ...avd, running } : null;
    const derived: AndroidLaneDeviceStatus["state"] = state?.transient
      ?? (running ? (running.booted ? "booted" : "starting") : error ? "crashed" : "off");
    // A booted emulator is watched for crashes of the lane's app, once. Not
    // when the lane gave it back during the reads above: nothing would stop
    // that watch.
    const stillHeld = ctx.laneDevices.get(laneId)?.avdName === device.avdName;
    if (derived === "booted" && running && adbPath && stillHeld) ctx.crashWatch.ensure(laneId, { serial: running.serial, adbPath });
    return {
      laneId,
      device,
      avd: avdWithRunning,
      state: derived,
      error: derived === "crashed" || derived === "off" ? error : null,
      appCrash: derived === "booted" ? ctx.crashWatch.latest(laneId) : null,
      ...await ctx.laneStatusFields(device.avdName, running?.startedByAde ?? null),
      // Parity: "ADE powered it off after 21 min idle", until the next start.
      poweredOff: derived === "off" ? ctx.poweredOffRecord(laneId) : null,
      ...(hasExtras ? { extras: await ctx.extraStatuses(laneId) } : {}),
    };
  };
}
