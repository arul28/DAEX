import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { BRAND } from "../../../shared/brand";
import { markExpected } from "../../../shared/expectedError";
import { detectExpoProject } from "../expo/expoProjectDetect";
import { isAbortError, sharedXcodeBuildGate, type XcodeBuildGateOwner } from "../ios/xcodeBuildGate";
import { runCommandWithLimit } from "../ios/xcodebuildProcess";

const execFileAsync = promisify(execFile);

/**
 * Physical iPhone discovery, selection, build, install, and launch via Apple's
 * `xcrun devicectl` (Xcode 15+ CoreDevice).
 *
 * Design invariants:
 * - Never runs at startup; always on-demand with a fast bounded timeout.
 * - Cross-platform safe: returns a clean structured refusal on Windows/Linux
 *   without spawning `xcrun`.
 * - Preferred physical iPhone UDID is saved per user on this Mac (under the
 *   machine DAEX home, NEVER per lane) so every lane targets the same phone.
 * - Locked-phone launch failures NEVER loop: install succeeds and launch
 *   returns a plain-English `device_locked` result immediately.
 */

export const PHYSICAL_DEVICE_DISCOVER_TIMEOUT_MS = 8_000;
export const PHYSICAL_DEVICE_INSTALL_TIMEOUT_MS = 180_000;
export const PHYSICAL_DEVICE_LAUNCH_TIMEOUT_MS = 20_000;
export const PHYSICAL_DEVICE_BUILD_TIMEOUT_MS = 10 * 60_000;

export type PhysicalDeviceConnectionType = "wired" | "localNetwork" | "unknown";

export type PhysicalDeviceReadiness =
  | "ready"
  | "locked"
  | "developer_mode_off"
  | "untrusted"
  | "ddi_unavailable"
  | "wifi_unreachable"
  | "disconnected";

export type PhysicalAppleDevice = {
  /** Classic hardware UDID (used by xcodebuild `-destination id=<udid>`). */
  udid: string;
  /** CoreDevice identifier (accepted by `xcrun devicectl --device`). */
  coreDeviceId: string;
  name: string;
  model: string | null;
  osVersion: string | null;
  osBuild: string | null;
  platform: string;
  connectionType: PhysicalDeviceConnectionType;
  tunnelState: string | null;
  pairingState: string | null;
  developerModeStatus: string | null;
  ddiServicesAvailable: boolean | null;
  readiness: PhysicalDeviceReadiness;
  readinessMessage: string | null;
};

/** What to tell the person when the Mac can see a paired iPhone but has no USB or Wi-Fi link to it. */
export const PHYSICAL_DEVICE_UNKNOWN_CONNECTION_HINT =
  "Unlock your iPhone, connect it with a USB cable, or join the same Wi-Fi as this Mac.";

export type PhysicalDeviceErrorCode =
  | "unsupported_platform"
  | "devicectl_unavailable"
  | "discover_failed"
  | "no_devices"
  | "device_not_found"
  | "multiple_devices"
  | "device_locked"
  | "developer_mode_off"
  | "untrusted_computer"
  | "xcode_device_support_outdated"
  | "free_apple_id_limit"
  | "wifi_unreachable"
  | "device_unreachable"
  | "build_failed"
  | "install_failed"
  | "launch_failed";

export type PhysicalDeviceErrorClassification = {
  code: PhysicalDeviceErrorCode;
  message: string;
  suggestion: string;
  retryable: boolean;
  /** Extracted iOS version when Xcode Device Support is outdated. */
  iosVersion?: string | null;
};

export type PreferredPhysicalDeviceRecord = {
  udid: string;
  coreDeviceId?: string | null;
  name?: string | null;
  updatedAt: string;
};

export type PhysicalDeviceDiscoveryResult = {
  supported: boolean;
  reason?: string;
  devices: PhysicalAppleDevice[];
  preferredUdid: string | null;
  /** `summarizePhysicalDeliveryReadiness` of this result, for callers that only need the verdict. */
  delivery?: PhysicalDeliveryReadiness;
};

export type PhysicalDeviceRunResult = {
  ok: boolean;
  device: PhysicalAppleDevice | null;
  bundleId: string | null;
  appPath: string | null;
  installed: boolean;
  launched: boolean;
  pid: number | null;
  bundleIdAutoSuffixed?: { from: string; to: string } | null;
  warnings: string[];
  errorCode?: PhysicalDeviceErrorCode;
  message: string;
  suggestion?: string;
  /** Populated when `errorCode === "multiple_devices"` so callers can pick one. */
  candidates?: PhysicalAppleDevice[];
};

export type ExecCommandFn = (
  file: string,
  args: string[],
  options?: { cwd?: string; timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export type PhysicalDeviceServiceOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Override where the per-user preference JSON lives (defaults to machine DAEX home). */
  stateDir?: string;
  execCommand?: ExecCommandFn;
  discoverTimeoutMs?: number;
  installTimeoutMs?: number;
  launchTimeoutMs?: number;
  buildTimeoutMs?: number;
  /** Ends a build that waits for the Xcode gate or runs (the project closed). */
  signal?: AbortSignal;
  /** The build waits behind another `xcodebuild`. */
  onBuildWaiting?: (active: XcodeBuildGateOwner) => void;
  now?: () => number;
};

export class PhysicalDeviceError extends Error {
  readonly adeExpected = "environment" as const;

  constructor(
    readonly code: PhysicalDeviceErrorCode,
    message: string,
    readonly suggestion?: string,
    readonly candidates?: PhysicalAppleDevice[],
  ) {
    super(`${code}: ${message}`);
    this.name = "PhysicalDeviceError";
    markExpected(this, code === "multiple_devices" || code === "device_not_found" ? "user" : "environment");
  }
}

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const PREFERENCE_FILENAME = "apple-physical-device.json";

const defaultExecCommand: ExecCommandFn = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: options?.cwd,
    timeout: options?.timeout,
    maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
    env: options?.env,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asBool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function preferenceFilePath(options?: Pick<PhysicalDeviceServiceOptions, "stateDir" | "env">): string {
  const env = options?.env ?? process.env;
  const adeHome = env.ADE_HOME?.trim();
  const dir = options?.stateDir ?? (adeHome ? path.resolve(adeHome) : resolveDefaultAdeHome(env.ADE_PACKAGE_CHANNEL?.trim() || null));
  return path.join(dir, PREFERENCE_FILENAME);
}

/** Reads the user's saved preferred physical iPhone UDID (per user on this Mac, never per lane). */
export async function loadPreferredPhysicalDevice(
  options?: Pick<PhysicalDeviceServiceOptions, "stateDir" | "env">,
): Promise<PreferredPhysicalDeviceRecord | null> {
  const file = preferenceFilePath(options);
  try {
    const raw = JSON.parse(await fs.promises.readFile(file, "utf8")) as unknown;
    if (!isRecord(raw)) return null;
    const udid = asString(raw.udid);
    if (!udid) return null;
    return {
      udid,
      coreDeviceId: asString(raw.coreDeviceId),
      name: asString(raw.name),
      updatedAt: asString(raw.updatedAt) ?? new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

/** Saves the user's chosen physical iPhone UDID atomically in machine DAEX home (shared across all lanes). */
export async function savePreferredPhysicalDevice(
  record: { udid: string; coreDeviceId?: string | null; name?: string | null },
  options?: Pick<PhysicalDeviceServiceOptions, "stateDir" | "env" | "now">,
): Promise<PreferredPhysicalDeviceRecord> {
  const file = preferenceFilePath(options);
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const saved: PreferredPhysicalDeviceRecord = {
    udid: record.udid.trim(),
    coreDeviceId: record.coreDeviceId ?? null,
    name: record.name ?? null,
    updatedAt: new Date((options?.now ?? Date.now)()).toISOString(),
  };
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(saved, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.promises.rename(tmp, file);
  return saved;
}

/**
 * Auto-suffixes placeholder `com.example.*` bundle identifiers so Free Apple ID
 * Personal Team provisioning does not fail with "The app identifier cannot be registered".
 * Non-placeholder bundle IDs are returned unchanged.
 */
export function autoSuffixExampleBundleId(
  bundleId: string,
  seed: string,
): { bundleId: string; changed: boolean } {
  const trimmed = bundleId.trim();
  if (!/^com\.example\./i.test(trimmed)) {
    return { bundleId: trimmed, changed: false };
  }
  const suffix = createHash("sha256").update(seed).digest("hex").slice(0, 8);
  const tail = trimmed.replace(/^com\.example\./i, "").replace(/[^A-Za-z0-9.-]/g, "");
  const cleanTail = tail.replace(/^\.+|\.+$/g, "") || "app";
  return {
    bundleId: `com.daex-dev.u${suffix}.${cleanTail}`,
    changed: true,
  };
}

/**
 * Classifies `devicectl` / `xcodebuild` output into plain-English, actionable
 * physical-iPhone errors covering every real-world edge case.
 */
export function classifyPhysicalDeviceError(input: {
  stderr?: string | null;
  stdout?: string | null;
  jsonError?: unknown;
  device?: Pick<PhysicalAppleDevice, "name" | "osVersion" | "connectionType"> | null;
  phase?: "discover" | "build" | "install" | "launch";
}): PhysicalDeviceErrorClassification {
  const jsonText = input.jsonError ? JSON.stringify(input.jsonError) : "";
  const combined = [input.stderr ?? "", input.stdout ?? "", jsonText].filter(Boolean).join("\n");
  const lower = combined.toLowerCase();

  // 1. Developer Mode disabled on iOS 16+
  if (
    lower.includes("developer mode is disabled")
    || lower.includes("developer mode disabled")
    || lower.includes("developermodedisabled")
    || lower.includes("developer mode is not enabled")
    || lower.includes("enable developer mode")
    || lower.includes("kamddevelopermodedisabled")
  ) {
    return {
      code: "developer_mode_off",
      message: "Enable Developer Mode in Settings › Privacy & Security › Developer Mode on your iPhone (requires a quick reboot).",
      suggestion: "On your iPhone open Settings › Privacy & Security › Developer Mode, turn it on, reboot, and re-run.",
      retryable: false,
    };
  }

  // 2. Untrusted computer / pairing required
  if (
    lower.includes("trust this computer")
    || lower.includes("untrusted")
    || lower.includes("not paired")
    || lower.includes("pairing is required")
    || lower.includes("device is not paired")
    || lower.includes("invalid hostid")
    || lower.includes("user denied pairing")
    || lower.includes("pairing_required")
  ) {
    return {
      code: "untrusted_computer",
      message: "Tap 'Trust This Computer' on your iPhone.",
      suggestion: "Unlock your iPhone, tap 'Trust' on the prompt, enter your passcode, and try again.",
      retryable: false,
    };
  }

  // 3. Phone screen locked (especially during launch after successful install)
  if (
    lower.includes("device is locked")
    || lower.includes("locked by passcode")
    || lower.includes("bseopenapplicationerror")
    || lower.includes("fbsopenapplicationserviceerrordomain") && lower.includes("locked")
    || lower.includes("cannot launch") && lower.includes("locked")
    || lower.includes("unlock the device")
    || lower.includes("passcode protected")
    || lower.includes("device locked")
  ) {
    return {
      code: "device_locked",
      message: "Unlock your iPhone to open the app.",
      suggestion: "Unlock your iPhone screen and open the installed app, or re-run launch once unlocked.",
      retryable: false,
    };
  }

  // 4. iOS version newer than installed Xcode Device Support / DDI
  if (
    lower.includes("does not support") && lower.includes("ios")
    || lower.includes("xcode needs to be updated")
    || lower.includes("unsupported os version")
    || lower.includes("developer disk image") && (lower.includes("not found") || lower.includes("incompatible") || lower.includes("newer"))
    || lower.includes("ddi") && lower.includes("not available")
    || lower.includes("device support") && (lower.includes("missing") || lower.includes("update xcode"))
    || lower.includes("minimumosversion") && lower.includes("unsupported")
    || lower.includes("failed to prepare the device for development") && lower.includes("version")
  ) {
    const versionMatch =
      /(?:iOS|osVersionNumber["':\s]+)\s*(\d+(?:\.\d+){1,2})/i.exec(combined)
      ?? /version\s+(\d+\.\d+(?:\.\d+)?)/i.exec(combined);
    const iosVersion = input.device?.osVersion ?? versionMatch?.[1] ?? null;
    const label = iosVersion ? `iOS ${iosVersion}` : "this iPhone's iOS version";
    return {
      code: "xcode_device_support_outdated",
      message: `Update Xcode on this Mac to support ${label}.`,
      suggestion: `Open the App Store or Xcode Releases to update Xcode so it supports ${label}, or use \`${BRAND.CLI} apple share\` (AppDrop) to install without local Xcode Device Support.`,
      retryable: false,
      iosVersion,
    };
  }

  // 5. Free Apple ID / Personal Team signing limits (3 apps / 10 App IDs per 7 days)
  if (
    lower.includes("maximum number of apps for free development profiles")
    || lower.includes("maximum number of registered")
    || lower.includes("exceeded the maximum number of app ids")
    || lower.includes("10 app ids")
    || lower.includes("free provisioning")
    || lower.includes("personal team") && (lower.includes("limit") || lower.includes("cannot be registered") || lower.includes("provisioning profile"))
    || lower.includes("app identifier") && lower.includes("is not available")
    || lower.includes("code signing") && lower.includes("no profiles for")
    || lower.includes("requires a provisioning profile")
  ) {
    return {
      code: "free_apple_id_limit",
      message: "Free Apple ID signing hit Apple's Personal Team limit (max 3 installed apps at once, 10 App IDs per 7 days, expires every 7 days) or the bundle ID is already taken.",
      suggestion: `Remove an older dev app from your iPhone, use a unique bundle ID (avoid com.example.*), or run \`${BRAND.CLI} apple share\` (AppDrop) / sign in with a paid Apple Developer account.`,
      retryable: false,
    };
  }

  // 6. Wi-Fi client isolation / Tailscale / VPN / unreachable CoreDevice tunnel
  if (
    input.device?.connectionType === "localNetwork"
    && (
      lower.includes("timed out")
      || lower.includes("timeout")
      || lower.includes("no route to host")
      || lower.includes("unable to establish")
      || lower.includes("tunnel") && (lower.includes("unavailable") || lower.includes("disconnected") || lower.includes("failed") || lower.includes("refused"))
      || lower.includes("bonjour")
      || lower.includes("network unreachable")
      || lower.includes("connection refused")
      || lower.includes("cannot connect to device")
      || lower.includes("tailscale")
      || lower.includes("coredevice") && lower.includes("connect")
    )
    || lower.includes("local network") && (lower.includes("unreachable") || lower.includes("timed out") || lower.includes("isolated"))
    || lower.includes("coredevicetunnel") && lower.includes("failed")
    || lower.includes("remoted") && lower.includes("timed out")
  ) {
    return {
      code: "wifi_unreachable",
      message: "Your iPhone is paired over Wi-Fi but couldn't be reached (Wi-Fi client isolation, guest network, VPN, or Tailscale often blocks Apple's CoreDevice tunnel).",
      suggestion: `Plug your iPhone in via USB, or use \`${BRAND.CLI} apple share\` (AppDrop) or \`${BRAND.CLI} expo preview\` instead.`,
      retryable: false,
    };
  }

  // 7. devicectl missing (older Xcode / missing Command Line Tools)
  if (
    lower.includes("unable to find utility \"devicectl\"")
    || lower.includes("xcrun: error: invalid active developer path")
    || lower.includes("xcode-select: error")
  ) {
    return {
      code: "devicectl_unavailable",
      message: "Xcode 15 or newer (`xcrun devicectl`) is required to run on a physical iPhone from this Mac.",
      suggestion: `Install or select Xcode 15+ (\`sudo xcode-select -s /Applications/Xcode.app\`), or use \`${BRAND.CLI} apple share\` (AppDrop).`,
      retryable: false,
    };
  }

  const phase = input.phase ?? "launch";
  const tail = failureLines(combined);
  if (phase === "discover") {
    return {
      code: "discover_failed",
      message: tail ? `Discovering paired iPhones failed: ${tail}` : "Discovering paired iPhones failed.",
      suggestion: "Verify Xcode 15+ is installed and your iPhone is unlocked, trusted, and connected via USB or the same Wi-Fi.",
      retryable: false,
    };
  }
  if (phase === "build") {
    return {
      code: "build_failed",
      message: tail ? `Building for physical iPhone failed: ${tail}` : "Building for physical iPhone failed.",
      suggestion: "Check signing settings in Xcode or try `daex apple share` to build an unsigned .ipa.",
      retryable: false,
    };
  }
  if (phase === "install") {
    return {
      code: "install_failed",
      message: tail ? `Installing on your iPhone failed: ${tail}` : "Installing on your iPhone failed.",
      suggestion: "Make sure your iPhone is unlocked, trusted, and connected via USB or the same Wi-Fi.",
      retryable: false,
    };
  }
  return {
    code: "launch_failed",
    message: tail ? `Launching the app on your iPhone failed: ${tail}` : "Launching the app on your iPhone failed.",
    suggestion: "Unlock your iPhone and open the app manually, or try again.",
    retryable: false,
  };
}

/**
 * The lines of a failed xcodebuild or devicectl run that say what went wrong:
 * its `error:` lines (xcodebuild's own first), else the last few lines. Whole
 * lines, each at most 300 characters, never a 400-character slice that cut
 * the real error mid-word (`… | Build s`).
 */
export function failureLines(combined: string): string {
  const lines = combined.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const clip = (line: string) => (line.length > 300 ? `${line.slice(0, 299)}…` : line);
  const errors = [...new Set(lines.filter((line) => /(?:^|\s|:)error: /i.test(line)))]
    .sort((left, right) => Number(/^xcodebuild: error:/i.test(right)) - Number(/^xcodebuild: error:/i.test(left)));
  const picked = errors.length ? errors.slice(0, 3) : lines.filter((line) => !/^\*\* .* \*\*$/.test(line)).slice(-3);
  return picked.map(clip).join("\n");
}

/** Parses `xcrun devicectl list devices --json-output` JSON into normalized physical Apple devices. */
export function parseDevicectlListJson(raw: unknown): PhysicalAppleDevice[] {
  if (!isRecord(raw)) return [];
  const result = isRecord(raw.result) ? raw.result : raw;
  const list = Array.isArray(result.devices) ? result.devices : [];
  const devices: PhysicalAppleDevice[] = [];

  for (const item of list) {
    if (!isRecord(item)) continue;
    const hw = isRecord(item.hardwareProperties) ? item.hardwareProperties : {};
    const dp = isRecord(item.deviceProperties) ? item.deviceProperties : {};
    const cp = isRecord(item.connectionProperties) ? item.connectionProperties : {};

    const platform = (asString(hw.platform) ?? asString(dp.osPlatform) ?? "iOS").toLowerCase();
    // Filter to iOS/iPadOS physical devices (skip macOS/watchOS/tvOS/realityOS simulators or hosts).
    const reality = asString(hw.reality)?.toLowerCase();
    if (reality && reality !== "physical") continue;
    if (platform !== "ios" && platform !== "ipados") continue;

    const coreDeviceId = asString(item.identifier) ?? asString(hw.udid);
    const udid = asString(hw.udid) ?? coreDeviceId;
    if (!udid || !coreDeviceId) continue;

    const name = asString(dp.name) ?? asString(hw.marketingName) ?? udid;
    const model = asString(hw.marketingName) ?? asString(hw.productType);
    const osVersion = asString(dp.osVersionNumber);
    const osBuild = asString(dp.osBuildUpdate);
    const rawTransport = (asString(cp.transportType) ?? "").toLowerCase();
    const connectionType: PhysicalDeviceConnectionType =
      rawTransport === "wired" || rawTransport === "usb"
        ? "wired"
        : rawTransport === "localnetwork" || rawTransport === "wifi" || rawTransport === "network"
          ? "localNetwork"
          : "unknown";
    const tunnelState = asString(cp.tunnelState);
    const pairingState = asString(cp.pairingState);
    const developerModeStatus = asString(dp.developerModeStatus);
    const ddiServicesAvailable = asBool(dp.ddiServicesAvailable);

    let readiness: PhysicalDeviceReadiness = "ready";
    let readinessMessage: string | null = null;

    if (pairingState && pairingState.toLowerCase() !== "paired") {
      readiness = "untrusted";
      readinessMessage = "Tap 'Trust This Computer' on your iPhone.";
    } else if (developerModeStatus && developerModeStatus.toLowerCase() === "disabled") {
      readiness = "developer_mode_off";
      readinessMessage = "Enable Developer Mode in Settings › Privacy & Security › Developer Mode on your iPhone (requires a quick reboot).";
    } else if (tunnelState && ["unavailable", "disconnected"].includes(tunnelState.toLowerCase())) {
      if (connectionType === "localNetwork") {
        readiness = "wifi_unreachable";
        readinessMessage = "Paired over Wi-Fi but currently unreachable (check Wi-Fi isolation, VPN, or Tailscale, or connect via USB).";
      } else {
        readiness = "disconnected";
        readinessMessage = `iPhone is paired but not reachable right now. ${PHYSICAL_DEVICE_UNKNOWN_CONNECTION_HINT}`;
      }
    } else if (connectionType === "unknown") {
      // No USB or Wi-Fi link: not ready, whatever else devicectl says.
      readiness = "disconnected";
      readinessMessage = `iPhone is paired but not reachable right now. ${PHYSICAL_DEVICE_UNKNOWN_CONNECTION_HINT}`;
    } else if (ddiServicesAvailable === false) {
      readiness = "ddi_unavailable";
      readinessMessage = osVersion
        ? `Update Xcode on this Mac to support iOS ${osVersion}.`
        : "Update Xcode on this Mac to support this iPhone's iOS version.";
    }

    devices.push({
      udid,
      coreDeviceId,
      name,
      model,
      osVersion,
      osBuild,
      platform: platform === "ipados" ? "iPadOS" : "iOS",
      connectionType,
      tunnelState,
      pairingState,
      developerModeStatus,
      ddiServicesAvailable,
      readiness,
      readinessMessage,
    });
  }

  return devices;
}

/**
 * One answer to "can this Mac put an app on an iPhone right now?", from a
 * discovery result. `discoverPhysicalDevices` returns it as `delivery`, so
 * `apple devices --physical` and anything that reads a discovery (the
 * planner, in its own lane) share one verdict about this Mac.
 */
export type PhysicalDeliveryReadiness = {
  /** `ready`: at least one phone can take a build now. `needs_attention`: phones are paired, none ready. */
  state: "ready" | "needs_attention" | "no_devices" | "unsupported";
  readyDevices: Array<Pick<PhysicalAppleDevice, "udid" | "name" | "connectionType" | "osVersion">>;
  blockedDevices: Array<Pick<PhysicalAppleDevice, "udid" | "name" | "connectionType" | "readiness"> & { message: string }>;
  /** The one next step for the person, in plain words; null when ready. */
  hint: string | null;
};

export function summarizePhysicalDeliveryReadiness(discovery: PhysicalDeviceDiscoveryResult): PhysicalDeliveryReadiness {
  if (!discovery.supported) {
    return { state: "unsupported", readyDevices: [], blockedDevices: [], hint: discovery.reason ?? "This computer cannot install on an iPhone." };
  }
  // Discovery already marks a phone with no USB or Wi-Fi link as not ready.
  const readyDevices = discovery.devices
    .filter((device) => device.readiness === "ready")
    .map(({ udid, name, connectionType, osVersion }) => ({ udid, name, connectionType, osVersion }));
  const blockedDevices = discovery.devices
    .filter((device) => device.readiness !== "ready")
    .map(({ udid, name, connectionType, readiness, readinessMessage }) => ({
      udid,
      name,
      connectionType,
      readiness,
      message: readinessMessage ?? PHYSICAL_DEVICE_UNKNOWN_CONNECTION_HINT,
    }));
  if (readyDevices.length > 0) return { state: "ready", readyDevices, blockedDevices, hint: null };
  if (blockedDevices.length > 0) {
    return { state: "needs_attention", readyDevices, blockedDevices, hint: `${blockedDevices[0]!.name}: ${blockedDevices[0]!.message}` };
  }
  return {
    state: "no_devices",
    readyDevices,
    blockedDevices,
    hint: discovery.reason ?? "No iPhone is paired with this Mac. Connect it with a USB cable once and tap Trust This Computer.",
  };
}

/**
 * Resolves which physical iPhone to target from discovered devices + user request + saved per-user UDID.
 * Pure & deterministic so multi-device disambiguation is unit-testable on any OS.
 */
export function selectPhysicalDevice(args: {
  devices: PhysicalAppleDevice[];
  requested?: string | null;
  preferredUdid?: string | null;
}):
  | { ok: true; device: PhysicalAppleDevice; shouldSavePreference: boolean }
  | { ok: false; code: "no_devices" | "device_not_found" | "multiple_devices"; message: string; candidates?: PhysicalAppleDevice[] } {
  const { devices, preferredUdid } = args;
  const requested = args.requested?.trim() || null;
  const isGenericAlias = !requested || ["my-iphone", "iphone", "physical", "auto", "default"].includes(requested.toLowerCase());

  if (devices.length === 0) {
    return {
      ok: false,
      code: "no_devices",
      message: "No paired physical iPhone was found. Connect your iPhone via USB (or pair it on the same Wi-Fi in Xcode), unlock it, and tap 'Trust This Computer'.",
    };
  }

  if (!isGenericAlias && requested) {
    const lowerRequested = requested.toLowerCase();
    // Match unique hardware IDs (UDID / CoreDevice ID) before display names so a
    // display name can never shadow an identifier match.
    const exactId = devices.find(
      (d) => d.udid.toLowerCase() === lowerRequested || d.coreDeviceId.toLowerCase() === lowerRequested,
    );
    if (exactId) return { ok: true, device: exactId, shouldSavePreference: true };

    const exactNames = devices.filter((d) => d.name.toLowerCase() === lowerRequested);
    if (exactNames.length === 1) return { ok: true, device: exactNames[0]!, shouldSavePreference: true };
    if (exactNames.length > 1) {
      return {
        ok: false,
        code: "multiple_devices",
        message: `Multiple iPhones share the name "${requested}": ${exactNames.map((d) => `${d.name} (${d.udid})`).join(", ")}. Pass an exact UDID to choose your default iPhone.`,
        candidates: exactNames,
      };
    }

    const partial = devices.filter((d) => d.name.toLowerCase().includes(lowerRequested));
    if (partial.length === 1) return { ok: true, device: partial[0]!, shouldSavePreference: true };
    if (partial.length > 1) {
      return {
        ok: false,
        code: "multiple_devices",
        message: `Multiple iPhones matched "${requested}": ${partial.map((d) => `${d.name} (${d.udid})`).join(", ")}. Pass an exact UDID or name to pick your default iPhone.`,
        candidates: partial,
      };
    }
    return {
      ok: false,
      code: "device_not_found",
      message: `No physical iPhone matched "${requested}". Available: ${devices.map((d) => `${d.name} (${d.udid})`).join(", ")}.`,
      candidates: devices,
    };
  }

  // Generic alias (`--on my-iphone` or omitted): prefer saved per-user UDID first.
  if (preferredUdid) {
    const saved = devices.find(
      (d) => d.udid.toLowerCase() === preferredUdid.toLowerCase() || d.coreDeviceId.toLowerCase() === preferredUdid.toLowerCase(),
    );
    if (saved) return { ok: true, device: saved, shouldSavePreference: false };
  }

  // Prefer currently reachable devices when only one is reachable.
  const reachable = devices.filter((d) => d.readiness !== "disconnected" && d.readiness !== "wifi_unreachable");
  if (devices.length === 1) {
    return { ok: true, device: devices[0]!, shouldSavePreference: true };
  }
  if (reachable.length === 1) {
    return { ok: true, device: reachable[0]!, shouldSavePreference: true };
  }

  return {
    ok: false,
    code: "multiple_devices",
    message: `Multiple paired iPhones found (${devices.map((d) => `${d.name} [${d.udid}]`).join(", ")}). Choose one with \`${BRAND.CLI} apple run --on "<name-or-udid>"\` — ${BRAND.NAME} will remember your choice across all lanes.`,
    candidates: devices,
  };
}

async function runDevicectlJson(
  args: string[],
  timeoutMs: number,
  execCommand: ExecCommandFn,
): Promise<{ ok: true; json: unknown; stdout: string; stderr: string } | { ok: false; json: unknown; stdout: string; stderr: string; error: unknown }> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-devicectl-"));
  const jsonFile = path.join(tmpDir, "out.json");
  try {
    const fullArgs = ["devicectl", ...args, "--json-output", jsonFile];
    const { stdout, stderr } = await execCommand("xcrun", fullArgs, { timeout: timeoutMs });
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(await fs.promises.readFile(jsonFile, "utf8")) as unknown;
    } catch {
      parsed = null;
    }
    return { ok: true, json: parsed, stdout, stderr };
  } catch (error) {
    const errObj = error as { stdout?: unknown; stderr?: unknown };
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(await fs.promises.readFile(jsonFile, "utf8")) as unknown;
    } catch {
      parsed = null;
    }
    return {
      ok: false,
      json: parsed,
      stdout: typeof errObj?.stdout === "string" ? errObj.stdout : "",
      stderr: typeof errObj?.stderr === "string" ? errObj.stderr : (error instanceof Error ? error.message : String(error)),
      error,
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Discovers paired/attached physical iPhones via `xcrun devicectl list devices --json-output`.
 * Fast, bounded timeout, never blocks startup, cross-platform safe on Windows/Linux.
 */
export async function discoverPhysicalDevices(
  options: PhysicalDeviceServiceOptions = {},
): Promise<PhysicalDeviceDiscoveryResult> {
  const result = await discoverPhysicalDevicesRaw(options);
  return { ...result, delivery: summarizePhysicalDeliveryReadiness(result) };
}

async function discoverPhysicalDevicesRaw(
  options: PhysicalDeviceServiceOptions,
): Promise<PhysicalDeviceDiscoveryResult> {
  const platform = options.platform ?? process.platform;
  const preferred = await loadPreferredPhysicalDevice(options);

  if (platform !== "darwin") {
    return {
      supported: false,
      reason: `Physical iPhone discovery via devicectl requires macOS. On this ${platform} machine, use \`${BRAND.CLI} apple share\` (DAEX Cloud unsigned .ipa + AppDrop) or \`${BRAND.CLI} expo preview\` instead.`,
      devices: [],
      preferredUdid: preferred?.udid ?? null,
    };
  }

  const execCommand = options.execCommand ?? defaultExecCommand;
  const timeoutMs = options.discoverTimeoutMs ?? PHYSICAL_DEVICE_DISCOVER_TIMEOUT_MS;
  const run = await runDevicectlJson(["list", "devices"], timeoutMs, execCommand);
  if (!run.ok) {
    const classified = classifyPhysicalDeviceError({
      stderr: run.stderr,
      stdout: run.stdout,
      jsonError: run.json,
      phase: "discover",
    });
    return {
      supported: classified.code !== "devicectl_unavailable",
      reason: classified.message,
      devices: [],
      preferredUdid: preferred?.udid ?? null,
    };
  }

  const devices = parseDevicectlListJson(run.json);
  return {
    supported: true,
    devices,
    preferredUdid: preferred?.udid ?? null,
  };
}

/**
 * Extracts `TARGET_BUILD_DIR`, `FULL_PRODUCT_NAME`, `PRODUCT_BUNDLE_IDENTIFIER`,
 * and `targetCount` specifically from an application target block in
 * `xcodebuild -showBuildSettings` output (preferring `com.apple.product-type.application`
 * over App Clips or extensions).
 */
export function parseApplicationBuildSettings(stdout: string): {
  targetBuildDir: string | null;
  fullProductName: string | null;
  bundleId: string | null;
  targetCount: number;
} {
  const blocks = stdout.split(/^Build settings for action /m).filter((b) => b.trim().length > 0);
  let targetCount = 0;
  let exactApp: { targetBuildDir: string; fullProductName: string; bundleId: string | null } | null = null;
  let fallbackApp: { targetBuildDir: string; fullProductName: string; bundleId: string | null } | null = null;

  for (const block of blocks) {
    const targetBuildDir = /^\s*TARGET_BUILD_DIR = (.+)$/m.exec(block)?.[1]?.trim() ?? null;
    const fullProductName = /^\s*FULL_PRODUCT_NAME = (.+)$/m.exec(block)?.[1]?.trim() ?? null;
    const productType = /^\s*PRODUCT_TYPE = (.+)$/m.exec(block)?.[1]?.trim() ?? null;
    const wrapperExt = /^\s*WRAPPER_EXTENSION = (.+)$/m.exec(block)?.[1]?.trim() ?? null;
    const bundleId = /^\s*PRODUCT_BUNDLE_IDENTIFIER = (.+)$/m.exec(block)?.[1]?.trim() ?? null;
    if (targetBuildDir || fullProductName || productType) targetCount += 1;
    if (!targetBuildDir || !fullProductName || !fullProductName.endsWith(".app")) continue;

    if (productType === "com.apple.product-type.application") {
      exactApp ??= { targetBuildDir, fullProductName, bundleId };
    } else if (!productType && (!wrapperExt || wrapperExt === "app")) {
      fallbackApp ??= { targetBuildDir, fullProductName, bundleId };
    }
  }
  const picked = exactApp ?? fallbackApp;
  return {
    targetBuildDir: picked?.targetBuildDir ?? null,
    fullProductName: picked?.fullProductName ?? null,
    bundleId: picked?.bundleId ?? null,
    targetCount,
  };
}

async function prepareExpoIosForPhysicalDevice(
  projectRoot: string,
  execCommand: ExecCommandFn,
): Promise<void> {
  const expo = await detectExpoProject(projectRoot).catch(() => ({ isExpo: false }));
  if (!expo.isExpo) return;
  const iosDir = path.join(projectRoot, "ios");
  const hasProject = await fs.promises
    .readdir(iosDir)
    .then((entries) => entries.some((entry) => entry.endsWith(".xcodeproj")))
    .catch(() => false);
  if (!hasProject) {
    const localExpo = path.join(projectRoot, "node_modules", ".bin", "expo");
    const hasLocal = await fs.promises.access(localExpo).then(() => true).catch(() => false);
    const cmd = hasLocal ? localExpo : "npx";
    const cmdArgs = hasLocal
      ? ["prebuild", "--platform", "ios", "--no-install"]
      : ["expo", "prebuild", "--platform", "ios", "--no-install"];
    await execCommand(cmd, cmdArgs, {
      cwd: projectRoot,
      timeout: 10 * 60_000,
      env: { ...process.env, CI: "1" },
    });
  }
  const podfilePath = path.join(iosDir, "Podfile");
  const hasPodfile = await fs.promises.access(podfilePath).then(() => true).catch(() => false);
  if (hasPodfile) {
    const podsExists = await fs.promises.access(path.join(iosDir, "Pods")).then(() => true).catch(() => false);
    const lock = await fs.promises.readFile(path.join(iosDir, "Podfile.lock"), "utf8").catch(() => null);
    const manifest = await fs.promises.readFile(path.join(iosDir, "Pods", "Manifest.lock"), "utf8").catch(() => null);
    if (!podsExists || lock === null || lock !== manifest) {
      await execCommand("pod", ["install"], {
        cwd: iosDir,
        timeout: 10 * 60_000,
        env: { ...process.env, LANG: process.env.LANG || "en_US.UTF-8" },
      });
    }
  }
}

/** Finds an `.xcworkspace` or `.xcodeproj` inside `projectRoot` (or `projectRoot/ios`). */
async function findXcodeContainer(projectRoot: string, explicitProject?: string | null): Promise<{ flag: "-workspace" | "-project"; containerPath: string; workDir: string } | null> {
  if (explicitProject?.trim()) {
    const resolved = path.resolve(projectRoot, explicitProject.trim());
    if (resolved.endsWith(".xcworkspace")) return { flag: "-workspace", containerPath: resolved, workDir: path.dirname(resolved) };
    if (resolved.endsWith(".xcodeproj")) return { flag: "-project", containerPath: resolved, workDir: path.dirname(resolved) };
  }
  const dirs = [projectRoot, path.join(projectRoot, "ios")];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    const ws = entries.find((e) => e.endsWith(".xcworkspace") && e !== "project.xcworkspace");
    if (ws) return { flag: "-workspace", containerPath: path.join(dir, ws), workDir: dir };
    const pj = entries.find((e) => e.endsWith(".xcodeproj"));
    if (pj) return { flag: "-project", containerPath: path.join(dir, pj), workDir: dir };
  }
  return null;
}

export type RunOnPhysicalDeviceInput = {
  /** Target device selector: `"my-iphone"`, device name, or UDID. */
  target?: string | null;
  /** Prebuilt `.app` or `.ipa` path. When omitted, builds the project in `projectRoot`. */
  appPath?: string | null;
  /** Bundle ID to launch (auto-read from `.app/Info.plist` when omitted). */
  bundleId?: string | null;
  /** Project root used when building from source. */
  projectRoot?: string | null;
  /** Optional relative `.xcodeproj` or `.xcworkspace` path. */
  projectPath?: string | null;
  scheme?: string | null;
  configuration?: string | null;
  /** Optional DerivedData path (defaults inside `<projectRoot>/.ade/cache/ios-device/DerivedData`). */
  derivedDataPath?: string | null;
  /** Apple Development team ID (optional; Xcode automatic signing uses project default if omitted). */
  teamId?: string | null;
  /** Install only, do not launch. */
  installOnly?: boolean;
  rememberDevice?: boolean;
};

/**
 * Installs (and optionally builds & launches) an iOS app onto a paired physical iPhone
 * over USB or same-Wi-Fi using `xcrun devicectl`.
 *
 * Never enters an infinite retry loop when the screen is locked: install succeeds,
 * and launch returns `{ installed: true, launched: false, errorCode: "device_locked",
 * message: "Unlock your iPhone to open the app." }` immediately.
 */
export async function runOnPhysicalDevice(
  input: RunOnPhysicalDeviceInput,
  options: PhysicalDeviceServiceOptions = {},
): Promise<PhysicalDeviceRunResult> {
  const platform = options.platform ?? process.platform;
  const warnings: string[] = [];

  if (platform !== "darwin") {
    return {
      ok: false,
      device: null,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: "unsupported_platform",
      message: `Physical iPhone install via devicectl requires macOS. Use \`${BRAND.CLI} apple share\` (AppDrop) or \`${BRAND.CLI} expo preview\` from ${platform}.`,
      suggestion: `Run \`${BRAND.CLI} apple share\` to compile an unsigned .ipa in DAEX Cloud and install via AppDrop.`,
    };
  }

  const discovery = await discoverPhysicalDevices(options);
  if (!discovery.supported) {
    return {
      ok: false,
      device: null,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: "devicectl_unavailable",
      message: discovery.reason ?? "xcrun devicectl is not available on this Mac.",
    };
  }

  const selection = selectPhysicalDevice({
    devices: discovery.devices,
    requested: input.target,
    preferredUdid: discovery.preferredUdid,
  });
  if (!selection.ok) {
    return {
      ok: false,
      device: null,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: selection.code,
      message: selection.message,
      candidates: selection.candidates,
    };
  }

  const device = selection.device;

  // Pre-flight readiness checks from devicectl metadata so users get instant plain-English guidance.
  if (device.readiness === "developer_mode_off") {
    return {
      ok: false,
      device,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: "developer_mode_off",
      message: "Enable Developer Mode in Settings › Privacy & Security › Developer Mode on your iPhone (requires a quick reboot).",
      suggestion: "Turn on Developer Mode on your iPhone, reboot it, then run this command again.",
    };
  }
  if (device.readiness === "untrusted") {
    return {
      ok: false,
      device,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: "untrusted_computer",
      message: "Tap 'Trust This Computer' on your iPhone.",
      suggestion: "Unlock your iPhone, tap 'Trust', enter your passcode, and try again.",
    };
  }
  if (device.readiness === "wifi_unreachable") {
    return {
      ok: false,
      device,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: "wifi_unreachable",
      message: "Your iPhone is paired over Wi-Fi but couldn't be reached (Wi-Fi client isolation, guest Wi-Fi, or Tailscale/VPN can block CoreDevice).",
      suggestion: `Connect your iPhone via USB, or use \`${BRAND.CLI} apple share\` (AppDrop) / \`${BRAND.CLI} expo preview\` instead.`,
    };
  }
  if (device.readiness === "disconnected") {
    // The verdict `apple devices --physical` and the planner read
    // (`summarizePhysicalDeliveryReadiness`): not reachable now, so nothing is built.
    return {
      ok: false,
      device,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: "device_unreachable",
      message: `${device.name} is paired but not reachable right now, so nothing was built. ${device.readinessMessage ?? PHYSICAL_DEVICE_UNKNOWN_CONNECTION_HINT}`,
      suggestion: `Plug it in with a USB cable and unlock it, then check \`${BRAND.CLI} apple devices --physical --text\` says ready. Or use \`${BRAND.CLI} apple share\` (AppDrop).`,
    };
  }
  if (device.readiness === "ddi_unavailable") {
    const verLabel = device.osVersion ? `iOS ${device.osVersion}` : "this iPhone's iOS version";
    return {
      ok: false,
      device,
      bundleId: input.bundleId ?? null,
      appPath: input.appPath ?? null,
      installed: false,
      launched: false,
      pid: null,
      warnings,
      errorCode: "xcode_device_support_outdated",
      message: `Update Xcode on this Mac to support ${verLabel}.`,
      suggestion: `Update Xcode, or run \`${BRAND.CLI} apple share\` (AppDrop) to install without local Xcode Device Support.`,
    };
  }

  // Persist preferred physical iPhone only after readiness checks pass.
  if (selection.shouldSavePreference && input.rememberDevice !== false) {
    await savePreferredPhysicalDevice(
      { udid: device.udid, coreDeviceId: device.coreDeviceId, name: device.name },
      options,
    ).catch(() => undefined);
  }

  const execCommand = options.execCommand ?? defaultExecCommand;
  let resolvedAppPath = input.appPath ? path.resolve(input.appPath) : null;
  let resolvedBundleId = input.bundleId?.trim() || null;
  let bundleIdAutoSuffixed: { from: string; to: string } | null = null;

  // Build for physical iphoneos if no prebuilt `.app`/`.ipa` was provided.
  if (!resolvedAppPath) {
    if (!input.projectRoot) {
      return {
        ok: false,
        device,
        bundleId: resolvedBundleId,
        appPath: null,
        installed: false,
        launched: false,
        pid: null,
        warnings,
        errorCode: "build_failed",
        message: "Pass --app <path-to-.app-or-.ipa> or run inside an iOS/Xcode project.",
      };
    }
    const projectRoot = path.resolve(input.projectRoot);
    // Prepare Expo projects (prebuild + pod install only when ios/ has no .xcodeproj,
    // preserving hand-edited ios/ folders) before locating the Xcode container.
    if (!input.projectPath?.trim()) {
      try {
        await prepareExpoIosForPhysicalDevice(projectRoot, execCommand);
      } catch (error) {
        const errObj = error as { stdout?: unknown; stderr?: unknown };
        const classified = classifyPhysicalDeviceError({
          stderr: typeof errObj?.stderr === "string" ? errObj.stderr : (error instanceof Error ? error.message : String(error)),
          stdout: typeof errObj?.stdout === "string" ? errObj.stdout : "",
          device,
          phase: "build",
        });
        return {
          ok: false,
          device,
          bundleId: resolvedBundleId,
          appPath: null,
          installed: false,
          launched: false,
          pid: null,
          warnings,
          errorCode: classified.code,
          message: classified.message,
          suggestion: classified.suggestion,
        };
      }
    }
    const container = await findXcodeContainer(projectRoot, input.projectPath);
    if (!container) {
      return {
        ok: false,
        device,
        bundleId: resolvedBundleId,
        appPath: null,
        installed: false,
        launched: false,
        pid: null,
        warnings,
        errorCode: "build_failed",
        message: `No .xcworkspace or .xcodeproj found under ${projectRoot}.`,
      };
    }

    // Expo/React Native Debug builds expect a phone-reachable Metro server; default
    // them to Release so the JS bundle is embedded and launches standalone on iPhone.
    const isExpoOrRn = (await detectExpoProject(projectRoot)).isExpo
      || fs.existsSync(path.join(projectRoot, "metro.config.js"))
      || fs.existsSync(path.join(projectRoot, "metro.config.ts"));
    const configuration = input.configuration?.trim() || (isExpoOrRn ? "Release" : "Debug");

    // Pick scheme if omitted.
    let scheme = input.scheme?.trim() || null;
    if (!scheme) {
      try {
        const listed = await execCommand("xcodebuild", [container.flag, container.containerPath, "-list", "-json"], {
          cwd: container.workDir,
          timeout: 30_000,
        });
        const parsed = JSON.parse(listed.stdout) as { workspace?: { schemes?: string[] }; project?: { schemes?: string[] } };
        const schemes = parsed.workspace?.schemes ?? parsed.project?.schemes ?? [];
        const baseName = path.basename(container.containerPath).replace(/\.(xcworkspace|xcodeproj)$/i, "");
        scheme = schemes.find((s) => s === baseName) ?? schemes.find((s) => !s.startsWith("Pods-")) ?? schemes[0] ?? null;
      } catch (error) {
        const classified = classifyPhysicalDeviceError({
          stderr: error instanceof Error ? error.message : String(error),
          device,
          phase: "build",
        });
        return {
          ok: false,
          device,
          bundleId: resolvedBundleId,
          appPath: null,
          installed: false,
          launched: false,
          pid: null,
          warnings,
          errorCode: classified.code,
          message: classified.message,
          suggestion: classified.suggestion,
        };
      }
    }
    if (!scheme) {
      return {
        ok: false,
        device,
        bundleId: resolvedBundleId,
        appPath: null,
        installed: false,
        launched: false,
        pid: null,
        warnings,
        errorCode: "build_failed",
        message: "No Xcode scheme found to build for this physical iPhone.",
      };
    }

    const schemePartition = createHash("sha256")
      .update(`${container.containerPath}\0${scheme}\0${configuration}`)
      .digest("hex")
      .slice(0, 12);
    const derivedData = input.derivedDataPath
      ? path.resolve(input.derivedDataPath)
      : path.join(projectRoot, ".ade", "cache", "ios-device", `DerivedData-${schemePartition}`);

    const baseBuildArgs = [
      container.flag,
      container.containerPath,
      "-scheme",
      scheme,
      "-configuration",
      configuration,
      "-sdk",
      "iphoneos",
      "-destination",
      `id=${device.udid}`,
      "-derivedDataPath",
      derivedData,
    ];
    if (input.teamId?.trim()) {
      baseBuildArgs.push(`DEVELOPMENT_TEAM=${input.teamId.trim()}`);
    }

    // Read target build settings before building so we know the exact output
    // `.app` bundle AND can auto-suffix placeholder `com.example.*` bundle IDs
    // even when the caller did not pass `--bundle-id`.
    let targetBuildDir: string | null = null;
    let fullProductName: string | null = null;
    let schemeTargetCount: number | null = null;
    try {
      const settingsRes = await execCommand("xcodebuild", [...baseBuildArgs, "-showBuildSettings"], {
        cwd: container.workDir,
        timeout: 30_000,
      });
      const parsedSettings = parseApplicationBuildSettings(settingsRes.stdout);
      targetBuildDir = parsedSettings.targetBuildDir;
      fullProductName = parsedSettings.fullProductName;
      schemeTargetCount = parsedSettings.targetCount > 0 ? parsedSettings.targetCount : null;
      const detectedBundleId = parsedSettings.bundleId;
      if (!resolvedBundleId && detectedBundleId && !detectedBundleId.includes("$(")) {
        resolvedBundleId = detectedBundleId;
      }
    } catch {
      // Non-fatal: continue with build and fallback detection.
    }

    const buildArgs = [...baseBuildArgs, "-allowProvisioningUpdates"];

    // Auto-suffix placeholder com.example.* bundle IDs ONLY when build settings
    // confirmed a single target so extensions/companion targets are never overwritten.
    if (resolvedBundleId) {
      const suffixed = autoSuffixExampleBundleId(resolvedBundleId, `${os.userInfo().username}:${device.udid}`);
      if (suffixed.changed) {
        if (schemeTargetCount === 1) {
          bundleIdAutoSuffixed = { from: resolvedBundleId, to: suffixed.bundleId };
          resolvedBundleId = suffixed.bundleId;
          buildArgs.push(`PRODUCT_BUNDLE_IDENTIFIER=${suffixed.bundleId}`);
          warnings.push(`Replaced placeholder bundle ID ${bundleIdAutoSuffixed.from} with ${bundleIdAutoSuffixed.to} so Apple signing succeeds.`);
        } else {
          warnings.push(
            `Placeholder bundle ID ${resolvedBundleId} was detected, but could not confirm a single-target scheme (${schemeTargetCount ?? "unknown"} targets); skipped global override so extensions are not overwritten. Update the app target's bundle ID in Xcode if signing fails.`,
          );
        }
      }
    }
    buildArgs.push("build");

    const releaseGate = await sharedXcodeBuildGate.acquire({
      kind: "build",
      label: `device ${scheme} (${container.containerPath})`,
      signal: options.signal,
      onWaiting: options.onBuildWaiting,
    });
    try {
      await (options.execCommand ?? runCommandWithLimit)("xcodebuild", buildArgs, {
        cwd: container.workDir,
        timeout: options.buildTimeoutMs ?? PHYSICAL_DEVICE_BUILD_TIMEOUT_MS,
        signal: options.signal,
      });
    } catch (error) {
      // The project closed: no build failure to explain.
      if (options.signal?.aborted) throw error;
      // Stopped at the time limit: that is the reason, not what half a build printed.
      const errObj = (isAbortError(error) ? {} : error) as { stdout?: unknown; stderr?: unknown };
      const classified = classifyPhysicalDeviceError({
        stderr: typeof errObj?.stderr === "string" ? errObj.stderr : (error instanceof Error ? error.message : String(error)),
        stdout: typeof errObj?.stdout === "string" ? errObj.stdout : "",
        device,
        phase: "build",
      });
      return {
        ok: false,
        device,
        bundleId: resolvedBundleId,
        appPath: null,
        installed: false,
        launched: false,
        pid: null,
        bundleIdAutoSuffixed,
        warnings,
        errorCode: classified.code,
        message: classified.message,
        suggestion: classified.suggestion,
      };
    } finally {
      releaseGate();
    }

    if (targetBuildDir && fullProductName && fs.existsSync(path.join(targetBuildDir, fullProductName))) {
      resolvedAppPath = path.join(targetBuildDir, fullProductName);
    } else if (schemeTargetCount !== null && (!targetBuildDir || !fullProductName)) {
      return {
        ok: false,
        device,
        bundleId: resolvedBundleId,
        appPath: null,
        installed: false,
        launched: false,
        pid: null,
        bundleIdAutoSuffixed,
        warnings,
        errorCode: "build_failed",
        message: `Scheme "${scheme}" did not report an iOS application target to install.`,
        suggestion: "Specify an app scheme with --scheme <AppScheme>.",
      };
    } else {
      const productsDir = path.join(derivedData, "Build", "Products", `${configuration}-iphoneos`);
      let productEntries: string[] = [];
      try {
        productEntries = (await fs.promises.readdir(productsDir)).filter((entry) => entry.endsWith(".app"));
      } catch {
        productEntries = [];
      }
      if (productEntries.length === 0) {
        return {
          ok: false,
          device,
          bundleId: resolvedBundleId,
          appPath: null,
          installed: false,
          launched: false,
          pid: null,
          bundleIdAutoSuffixed,
          warnings,
          errorCode: "build_failed",
          message: `xcodebuild succeeded but no .app bundle was produced in ${productsDir}.`,
        };
      }
      if (productEntries.length > 1) {
        return {
          ok: false,
          device,
          bundleId: resolvedBundleId,
          appPath: null,
          installed: false,
          launched: false,
          pid: null,
          bundleIdAutoSuffixed,
          warnings,
          errorCode: "build_failed",
          message: `Multiple .app bundles found in ${productsDir} (${productEntries.join(", ")}); specify --scheme to select the exact target.`,
        };
      }
      resolvedAppPath = path.join(productsDir, productEntries[0]!);
    }
  }

  // Install via `xcrun devicectl device install app`
  const installRun = await runDevicectlJson(
    ["device", "install", "app", "--device", device.coreDeviceId, resolvedAppPath],
    options.installTimeoutMs ?? PHYSICAL_DEVICE_INSTALL_TIMEOUT_MS,
    execCommand,
  );
  if (!installRun.ok) {
    const classified = classifyPhysicalDeviceError({
      stderr: installRun.stderr,
      stdout: installRun.stdout,
      jsonError: installRun.json,
      device,
      phase: "install",
    });
    return {
      ok: false,
      device,
      bundleId: resolvedBundleId,
      appPath: resolvedAppPath,
      installed: false,
      launched: false,
      pid: null,
      bundleIdAutoSuffixed,
      warnings,
      errorCode: classified.code,
      message: classified.message,
      suggestion: classified.suggestion,
    };
  }

  // Require an authoritative bundle ID from `devicectl` install output before
  // auto-launch so a concurrent swap of the artifact path can never launch an
  // unrelated app. (`--install-only` still succeeds without auto-launch.)
  let verifiedInstalledBundleId: string | null = null;
  if (isRecord(installRun.json)) {
    const res = isRecord(installRun.json.result) ? installRun.json.result : null;
    const installedApps = Array.isArray(res?.installedApplications) ? res.installedApplications : [];
    const first = installedApps.find(isRecord);
    verifiedInstalledBundleId = asString(first?.bundleID) ?? asString(first?.bundleIdentifier);
  }
  if (verifiedInstalledBundleId) {
    if (resolvedBundleId && resolvedBundleId !== verifiedInstalledBundleId) {
      warnings.push(
        `Installed app bundle ID (${verifiedInstalledBundleId}) differed from requested (${resolvedBundleId}); launching ${verifiedInstalledBundleId}.`,
      );
    }
    resolvedBundleId = verifiedInstalledBundleId;
  }

  if (input.installOnly) {
    return {
      ok: true,
      device,
      bundleId: verifiedInstalledBundleId ?? resolvedBundleId,
      appPath: resolvedAppPath,
      installed: true,
      launched: false,
      pid: null,
      bundleIdAutoSuffixed,
      warnings,
      message: `Installed on ${device.name} (${device.connectionType === "localNetwork" ? "Wi-Fi" : "USB"}).`,
    };
  }

  if (!verifiedInstalledBundleId) {
    return {
      ok: false,
      device,
      bundleId: null,
      appPath: resolvedAppPath,
      installed: true,
      launched: false,
      pid: null,
      bundleIdAutoSuffixed,
      warnings,
      errorCode: "launch_failed",
      message: `Installed on ${device.name}, but the installed app's bundle identifier could not be verified for automatic launch.`,
      suggestion: "Tap the newly installed app icon on your iPhone to open it.",
    };
  }

  // Launch ONCE (never an infinite retry loop when the screen is locked!).
  const launchRun = await runDevicectlJson(
    ["device", "process", "launch", "--device", device.coreDeviceId, verifiedInstalledBundleId],
    options.launchTimeoutMs ?? PHYSICAL_DEVICE_LAUNCH_TIMEOUT_MS,
    execCommand,
  );
  if (!launchRun.ok) {
    const classified = classifyPhysicalDeviceError({
      stderr: launchRun.stderr,
      stdout: launchRun.stdout,
      jsonError: launchRun.json,
      device,
      phase: "launch",
    });
    return {
      ok: false,
      device,
      bundleId: resolvedBundleId,
      appPath: resolvedAppPath,
      installed: true,
      launched: false,
      pid: null,
      bundleIdAutoSuffixed,
      warnings,
      errorCode: classified.code,
      message: classified.code === "device_locked"
        ? "Unlock your iPhone to open the app."
        : classified.message,
      suggestion: classified.suggestion,
    };
  }

  let pid: number | null = null;
  if (isRecord(launchRun.json)) {
    const res = isRecord(launchRun.json.result) ? launchRun.json.result : null;
    const proc = isRecord(res?.process) ? res.process : null;
    if (typeof proc?.processIdentifier === "number" && Number.isFinite(proc.processIdentifier)) {
      pid = proc.processIdentifier;
    }
  }

  return {
    ok: true,
    device,
    bundleId: resolvedBundleId,
    appPath: resolvedAppPath,
    installed: true,
    launched: true,
    pid,
    bundleIdAutoSuffixed,
    warnings,
    message: `Installed and launched ${resolvedBundleId} on ${device.name} (${device.connectionType === "localNetwork" ? "Wi-Fi" : "USB"}).`,
  };
}
