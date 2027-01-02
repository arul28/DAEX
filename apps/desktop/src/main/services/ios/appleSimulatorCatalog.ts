import { AdeExpectedError } from "../../../shared/expectedError";
import os from "node:os";
import path from "node:path";
import type {
  AppleInstalledRuntime,
  AppleInstalledSimulator,
  AppleLaneDeviceFamily,
  AppleSimulatorDeviceType,
} from "../../../shared/types/iosSimulator";
import { AppleNoInstalledSimulatorsError, AppleRuntimeNotInstalledError } from "./appleDeviceErrors";
import { compareAppleRuntimesNewestFirst } from "../../../shared/appleRuntimeVersions";

/**
 * What `simctl` says this Mac has: runtimes, the device types each one runs,
 * and the device set. Pure parsing and picking, so every caller reads
 * `simctl` output the same way and the precedence is testable without a Mac.
 */

/** Where CoreSimulator keeps one directory per simulator, all of its data in it. */
export function appleDeviceDataRoot(home = os.homedir()): string {
  return path.join(home, "Library", "Developer", "CoreSimulator", "Devices");
}

/**
 * Which family a simulator belongs to.
 *
 * Read off the device-type identifier first and the name second: a user can
 * rename a simulator to anything, and "iPad" in a custom name is not evidence.
 */
export function appleDeviceFamily(input: { deviceTypeIdentifier?: string | null; name?: string | null }): AppleLaneDeviceFamily {
  const haystack = `${input.deviceTypeIdentifier ?? ""} ${input.name ?? ""}`;
  if (/ipad/i.test(haystack)) return "ipad";
  if (/watch/i.test(haystack)) return "watch";
  return "iphone";
}


/**
 * `com.apple.CoreSimulator.SimRuntime.iOS-26-3` → `iOS 26.3`, and the same for
 * watchOS, tvOS, xrOS. A model-specific runtime's hardware suffix is not part
 * of its name: `iOS-27-2-iPhone19-4` is `iOS 27.2`, as simctl names it.
 */
function appleRuntimeName(runtimeKey: string): string {
  const tail = runtimeKey.split(".").pop() ?? runtimeKey;
  const match = /^([A-Za-z]+)-(\d+(?:-\d+)*)(?:-|$)/u.exec(tail);
  return match ? `${match[1]} ${match[2]!.replace(/-/g, ".")}` : tail;
}

export type SimctlListedDevice = {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  /** The CoreSimulator runtime key it is listed under (`com.apple.CoreSimulator.SimRuntime.iOS-27-1`). */
  runtimeIdentifier: string;
  isAvailable: boolean;
  /** Why simctl marks it unavailable (`runtime profile not found ...`); null when it says nothing. */
  availabilityError: string | null;
  deviceTypeIdentifier: string | null;
  /**
   * When CoreSimulator last booted or used it (`lastBootedAt`, or
   * `lastUsedAt` on newer Xcodes), in ms; null when it says neither. Set
   * by a boot outside ADE too (a raw `simctl boot`).
   */
  lastBootedAtMs?: number | null;
};

type SimctlListDevicesJson = {
  devices?: Record<string, Array<{
    udid?: string;
    name?: string;
    state?: string;
    isAvailable?: boolean;
    availabilityError?: string;
    deviceTypeIdentifier?: unknown;
    lastBootedAt?: unknown;
    lastUsedAt?: unknown;
  }>>;
};

/**
 * `simctl list devices [available] --json`, every device by udid.
 *
 * Throws when the output has no device set at all, so a caller that deletes
 * on "not listed" never acts on an empty answer it could not read.
 */
export function parseSimctlDevices(stdout: string): Map<string, SimctlListedDevice> {
  const parsed = JSON.parse(stdout) as SimctlListDevicesJson;
  if (!parsed || typeof parsed.devices !== "object" || parsed.devices === null) {
    throw new Error("simctl list devices returned no device set");
  }
  const all = new Map<string, SimctlListedDevice>();
  for (const [runtimeKey, devices] of Object.entries(parsed.devices)) {
    const runtime = appleRuntimeName(runtimeKey);
    for (const device of devices ?? []) {
      if (!device.udid) continue;
      all.set(device.udid, {
        udid: device.udid,
        name: device.name ?? device.udid,
        state: device.state ?? "Unknown",
        runtime,
        runtimeIdentifier: runtimeKey,
        isAvailable: device.isAvailable !== false && !device.availabilityError,
        availabilityError: typeof device.availabilityError === "string" && device.availabilityError.trim() ? device.availabilityError.trim() : null,
        deviceTypeIdentifier: typeof device.deviceTypeIdentifier === "string" ? device.deviceTypeIdentifier : null,
        lastBootedAtMs: simctlTimeMs(device.lastBootedAt, device.lastUsedAt),
      });
    }
  }
  return all;
}

/** The newest of simctl's ISO times, in ms, or null when none parses. */
function simctlTimeMs(...values: unknown[]): number | null {
  let best: number | null = null;
  for (const value of values) {
    const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(ms) && (best === null || ms > best)) best = ms;
  }
  return best;
}

/** The installed, available simulators in `simctl list devices` output, for the picker. */
export function appleInstalledSimulatorsFrom(devices: Map<string, SimctlListedDevice>): AppleInstalledSimulator[] {
  const installed: AppleInstalledSimulator[] = [];
  for (const device of devices.values()) {
    if (!device.isAvailable || !device.name) continue;
    installed.push({
      udid: device.udid,
      name: device.name,
      runtime: device.runtime,
      runtimeIdentifier: device.runtimeIdentifier,
      state: device.state,
      isAvailable: true,
      family: appleDeviceFamily({ deviceTypeIdentifier: device.deviceTypeIdentifier, name: device.name }),
      deviceTypeIdentifier: device.deviceTypeIdentifier,
    });
  }
  return installed;
}

type SimctlRuntimesJson = {
  runtimes?: Array<{
    identifier?: string;
    name?: string;
    version?: string;
    buildversion?: string;
    bundlePath?: string;
    platform?: string;
    isAvailable?: boolean;
    supportedDeviceTypes?: Array<{ identifier?: string; name?: string; productFamily?: string }>;
  }>;
};

const BETA_RUNTIME_TEXT_RE = /(?:^|[-_\s./])(?:beta|seed)(?:\d*$|[-_\s./])/i;
/** Apple seed/beta iOS builds use a 5xxx+ build number ending in a lowercase letter (e.g. `23E5207q`). */
const BETA_BUILD_VERSION_RE = /^\d+[A-Z]5\d{3,}[a-z]$/;

/** Tracks runtimes parsed from `simctl` whose `buildversion`/`bundlePath` marked them beta/seed. */
const parsedBetaRuntimes = new WeakSet<AppleInstalledRuntime>();

/** Whether an installed simulator runtime is a beta/seed release rather than a stable release. */
export function isBetaAppleRuntime(runtime: {
  identifier?: string | null;
  name?: string | null;
  version?: string | null;
  buildversion?: string | null;
  bundlePath?: string | null;
}): boolean {
  if (parsedBetaRuntimes.has(runtime as AppleInstalledRuntime)) return true;
  if (
    BETA_RUNTIME_TEXT_RE.test(runtime.name ?? "")
    || BETA_RUNTIME_TEXT_RE.test(runtime.version ?? "")
    || BETA_RUNTIME_TEXT_RE.test(runtime.identifier ?? "")
    || BETA_RUNTIME_TEXT_RE.test(runtime.bundlePath ?? "")
  ) {
    return true;
  }
  const build = runtime.buildversion?.trim() ?? "";
  return Boolean(build && BETA_BUILD_VERSION_RE.test(build));
}

/**
 * `simctl list runtimes available --json` into the installed runtimes, iOS
 * first and newest first. Two runtimes of one platform at the same version
 * sort the one that runs more device types first, so "the newest" never
 * depends on the order simctl happened to print them in.
 */
export function parseAppleInstalledRuntimes(stdout: string): AppleInstalledRuntime[] {
  const parsed = JSON.parse(stdout) as SimctlRuntimesJson;
  const runtimes: AppleInstalledRuntime[] = [];
  for (const runtime of parsed.runtimes ?? []) {
    if (!runtime.identifier || !runtime.name || runtime.isAvailable === false) continue;
    const deviceTypes: AppleSimulatorDeviceType[] = [];
    for (const type of runtime.supportedDeviceTypes ?? []) {
      if (!type.identifier || !type.name) continue;
      deviceTypes.push({
        identifier: type.identifier,
        name: type.name,
        family: appleDeviceFamily({ deviceTypeIdentifier: type.identifier, name: `${type.productFamily ?? ""} ${type.name}` }),
      });
    }
    const entry: AppleInstalledRuntime = {
      identifier: runtime.identifier,
      name: runtime.name,
      version: runtime.version ?? "",
      platform: runtime.platform ?? runtime.name.split(" ")[0] ?? "",
      deviceTypes,
    };
    if (isBetaAppleRuntime(runtime)) {
      parsedBetaRuntimes.add(entry);
    }
    runtimes.push(entry);
  }
  return runtimes.sort(compareAppleRuntimesNewestFirst);
}

/** `simctl list devicetypes -j`: the profile bundle of one device type, or null. */
export function deviceTypeBundlePath(stdout: string, deviceTypeIdentifier: string): string | null {
  const parsed = JSON.parse(stdout) as { devicetypes?: Array<{ identifier?: unknown; bundlePath?: unknown }> };
  const type = (parsed.devicetypes ?? []).find((entry) => entry.identifier === deviceTypeIdentifier);
  return typeof type?.bundlePath === "string" && type.bundlePath ? type.bundlePath : null;
}

/**
 * The pixels per point of a device type's own screens, from its profile's
 * `capabilities.plist` (as JSON): the scale of every integrated display when
 * they all agree. The iPhone Duo's two panels are both @3x. Null when the
 * profile names none, or when its screens disagree, so the caller keeps its
 * other evidence instead of picking one screen's scale for the other.
 */
export function deviceTypeScreenScale(capabilities: unknown): number | null {
  if (!capabilities || typeof capabilities !== "object") return null;
  const root = (capabilities as { capabilities?: unknown }).capabilities;
  if (!root || typeof root !== "object") return null;
  const displays = (root as { displays?: unknown }).displays;
  const scales = new Set<number>();
  if (Array.isArray(displays)) {
    for (const display of displays) {
      if (!display || typeof display !== "object") continue;
      const { displayType, scale } = display as { displayType?: unknown; scale?: unknown };
      if (displayType !== "integrated") continue;
      if (typeof scale === "number" && Number.isFinite(scale) && scale > 0) scales.add(scale);
    }
  }
  if (scales.size === 1) return [...scales][0] ?? null;
  if (scales.size > 1) return null;
  const dimensions = (root as { ScreenDimensionsCapability?: unknown }).ScreenDimensionsCapability;
  const main = dimensions && typeof dimensions === "object"
    ? (dimensions as Record<string, unknown>)["main-screen-scale"]
    : undefined;
  return typeof main === "number" && Number.isFinite(main) && main > 0 ? main : null;
}

const matchesName = (value: string, wanted: string): boolean =>
  value === wanted || value.toLowerCase() === wanted.toLowerCase();

/**
 * Does `wanted` name this simulator? The udid first, then the exact name,
 * then the name ignoring case — the one precedence every attach, detach and
 * "is this my device" check uses.
 */
export function matchesSimulatorName(device: { udid: string; name: string }, wanted: string): boolean {
  const trimmed = wanted.trim();
  if (!trimmed) return false;
  return device.udid === trimmed || matchesName(device.name, trimmed);
}

/**
 * The runtime and device type a new lane device is made from.
 *
 * The model: an explicit `deviceType`, else `from`'s model (an installed
 * simulator whose model and runtime to copy, never its data), else the model
 * the person chose for this project (`preferredDeviceType`, Settings or the
 * plan card), else the model this project used last, else the first iPhone
 * the chosen runtime lists (CoreSimulator lists the newest first). A chosen or
 * last-used model no installed runtime runs is passed over, never an error.
 *
 * The runtime: an explicit `runtime`, else `from`'s runtime by its exact
 * CoreSimulator identifier (its display name only when the identifier is
 * unknown). An exact identifier match beats every name or version match; when
 * more than one installed runtime answers to what was named, the first of them
 * that runs the wanted model, else the first of them. With no runtime named,
 * the newest iOS runtime that runs the wanted model; when none runs it, the
 * newest iOS runtime. The wanted model is the explicit or `from`'s one, else
 * the chosen one, else the remembered one (the first of them that a candidate
 * runtime runs). `runtimes` must be in `parseAppleInstalledRuntimes` order.
 */
export function pickAppleDeviceSpec(input: {
  runtimes: AppleInstalledRuntime[];
  installed?: AppleInstalledSimulator[];
  runtime?: string | null;
  deviceType?: string | null;
  from?: string | null;
  /** The person's own pick for this project (the `sim_model` preference). */
  preferredDeviceType?: string | null;
  lastDeviceType?: string | null;
}): { runtime: AppleInstalledRuntime; deviceType: AppleSimulatorDeviceType } {
  const runtimes = input.runtimes.filter((runtime) => runtime.deviceTypes.length > 0);
  if (!runtimes.length) throw new AppleNoInstalledSimulatorsError();
  const runtimeNames = runtimes.map((runtime) => runtime.name);
  let wantedRuntime = input.runtime?.trim() || null;
  let wantedType = input.deviceType?.trim() || null;
  const from = input.from?.trim();
  if (from) {
    const installed = input.installed ?? [];
    const source = installed.find((device) => device.udid === from)
      ?? installed.find((device) => matchesSimulatorName(device, from));
    if (!source) {
      throw new AdeExpectedError(`No installed simulator matches ${from}. Run device-list --installed to see what this Mac has.`, "user");
    }
    wantedRuntime ??= source.runtimeIdentifier?.trim() || source.runtime;
    wantedType ??= source.deviceTypeIdentifier;
  }
  const runsType = (candidate: AppleInstalledRuntime, wanted: string) =>
    candidate.deviceTypes.some((type) => type.identifier === wanted || matchesName(type.name, wanted));
  // The person's choice first, then the last-used model: the first of them a
  // runtime runs. One that none runs falls through to the next.
  const remembered = [input.preferredDeviceType, input.lastDeviceType]
    .map((value) => value?.trim() || null)
    .filter((value): value is string => Boolean(value));
  const named = (wanted: string) => {
    const byIdentifier = runtimes.filter((candidate) => candidate.identifier === wanted);
    return byIdentifier.length
      ? byIdentifier
      : runtimes.filter((candidate) => matchesName(candidate.name, wanted) || candidate.version === wanted);
  };
  let pool: AppleInstalledRuntime[];
  if (wantedRuntime) {
    pool = named(wantedRuntime);
  } else {
    const iosRuntimes = runtimes.filter((candidate) => candidate.platform === "iOS");
    const stableIosRuntimes = iosRuntimes.filter((candidate) => !isBetaAppleRuntime(candidate));
    const betaIosRuntimes = iosRuntimes.filter((candidate) => isBetaAppleRuntime(candidate));
    // Prefer stable iOS runtimes when auto-creating new lane simulators; fall
    // back to beta/seed runtimes only when no stable runtime exists (or when an
    // explicit deviceType is supported only by a beta runtime).
    pool = wantedType
      ? [...stableIosRuntimes, ...betaIosRuntimes]
      : (stableIosRuntimes.length > 0 ? stableIosRuntimes : betaIosRuntimes);
  }
  // Point releases can be narrow (iOS 27.1 runs only the iPhone Duo), and two
  // runtimes can answer to one name (`--runtime "iOS 27.2"`: the standard one
  // and a Duo-only one), so a runtime that runs the model wins.
  const modelToRun = wantedType ?? remembered.find((model) => pool.some((candidate) => runsType(candidate, model))) ?? null;
  const runningModel = (candidates: AppleInstalledRuntime[]) =>
    (modelToRun ? candidates.find((candidate) => runsType(candidate, modelToRun)) : undefined) ?? candidates[0];
  const runtime = runningModel(pool);
  if (!runtime) {
    throw wantedRuntime ? new AppleRuntimeNotInstalledError(`Runtime ${wantedRuntime}`, runtimeNames) : new AppleNoInstalledSimulatorsError();
  }
  const findType = (wanted: string) => runtime.deviceTypes.find((type) => type.identifier === wanted || matchesName(type.name, wanted));
  if (wantedType) {
    const type = findType(wantedType);
    if (!type) {
      throw new AppleRuntimeNotInstalledError(
        `Device type ${wantedType} on ${runtime.name}`,
        runtime.deviceTypes.slice(0, 8).map((candidate) => candidate.name),
      );
    }
    return { runtime, deviceType: type };
  }
  const deviceType = remembered.map(findType).find(Boolean)
    ?? runtime.deviceTypes.find((type) => type.family === "iphone")
    ?? runtime.deviceTypes[0]!;
  return { runtime, deviceType };
}

/**
 * `du -d 1 -k <root>` into per-device bytes plus the store's own total.
 *
 * ONE depth-1 pass answers both halves of the question the picker asks, which
 * is why it is `-d 1` on the store rather than a `-s` per device: the store is
 * tens of gigabytes and the owner who asked for this is at 15 GB free, so the
 * measurement must not itself be the expensive thing. `du` prints children
 * first and the argument last, so the line whose path IS the root is the
 * total; on a machine where that line never arrives the sum of the children is
 * the honest floor.
 *
 * Sizes are `-k`, so KiB. A child whose basename is not a udid-shaped
 * directory (`.DS_Store`, a stray file) counts toward the total and produces
 * no row, which is exactly what "total device data" should mean.
 */
export function parseAppleDeviceDiskUsage(input: {
  stdout: string;
  root: string;
}): { totalBytes: number; devices: Array<{ udid: string; bytes: number }> } {
  const root = input.root.replace(/\/+$/u, "");
  const devices: Array<{ udid: string; bytes: number }> = [];
  let total: number | null = null;
  let sum = 0;
  for (const line of input.stdout.split("\n")) {
    const match = /^(\d+)\s+(.*\S)\s*$/u.exec(line);
    if (!match) continue;
    const bytes = Number(match[1]) * 1024;
    const target = match[2]!.replace(/\/+$/u, "");
    if (target === root) {
      total = bytes;
      continue;
    }
    if (path.dirname(target) !== root) continue;
    sum += bytes;
    const udid = path.basename(target);
    // CoreSimulator names each directory for the udid. Anything else in the
    // store is real disk use with no device to attribute it to.
    if (/^[0-9A-F-]{20,}$/iu.test(udid)) devices.push({ udid, bytes });
  }
  return { totalBytes: total ?? sum, devices };
}
