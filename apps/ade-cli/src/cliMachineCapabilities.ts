/**
 * Read-only per-machine desktop capability summary for `daex devices` and
 * `daex machines list --capabilities`.
 *
 * Combines real, read-only status from each machine (`mac_desktop.getStatus`,
 * plus on this machine only: `runShareScreen({ action: "status" })`) into one consistent shape across local Mac,
 * Windows, Linux, DAEX Cloud Mac and DAEX Cloud Linux.
 *
 * Rules:
 * - Never prompt, start a screen, grant access, wake a sleeping machine, or
 *   expose personal contents (no window titles, app lists, display names, or
 *   screenshots are read into this summary).
 * - Distinguish the agent-isolated lane screen (`agentLane`) from the person's
 *   own screen (`personalScreen`).
 * - Report `"unknown"` whenever real status was not read, a field was omitted
 *   by an older runtime, or no cross-machine read interface exists (such as
 *   another Mac/Windows machine's personal screen-sharing consent).
 */
import { desktopProductName, describeDesktopSeat, WINDOWS_DESKTOP_NEXT_STEP } from "../../desktop/src/shared/desktopSeat";
import { isCloudMacInstanceId } from "../../desktop/src/shared/cloudMac";
import { remoteMachineHostPlatform } from "../../desktop/src/shared/machineIdentity";
import {
  LINUX_DESKTOP_ENCODER_REQUIREMENT,
  type DesktopSeatSummary,
  type LinuxDesktopHostFacts,
  type MacDesktopDisplay,
  type WindowsDesktopStatus,
} from "../../desktop/src/shared/types/macDesktop";
import { asString, isRecord, renderTable, type JsonObject } from "./cliObservationFormat";
import { machineListLabel } from "./cliMachineTargeting";

export type DesktopCapabilityState = "available" | "blocked" | "unsupported" | "unknown";

export type MachineEnvironmentKind =
  | "local_mac"
  | "local_windows"
  | "local_linux"
  | "cloud_mac"
  | "cloud_linux"
  | "unknown";

export type CapabilityEntry = {
  state: DesktopCapabilityState;
  reason: string | null;
  active: boolean | null;
};

export type RealInputAccess =
  | "direct"
  | "lease_required"
  | "refused_remote"
  | "unsupported"
  | "unknown";

export type LaneDesktopCapabilities = {
  product: string | null;
  seat: string | null;
  viewing: CapabilityEntry;
  input: CapabilityEntry & { realInput: RealInputAccess };
  streaming: CapabilityEntry;
};

export type PersonalAgentAccess =
  | "none"
  | "scout_local_only"
  | "windows_shared_local_opt_in"
  | "unknown";

export type OwnerSharingState = "off" | "view" | "control" | "unsupported" | "unknown";

export type PersonalDesktopCapabilities = {
  agentAccess: PersonalAgentAccess;
  viewing: CapabilityEntry;
  input: CapabilityEntry;
  streaming: CapabilityEntry & { ownerSharing: OwnerSharingState };
};

export type MachineDesktopCapabilitySummary = {
  machine: string;
  machineKey: string | null;
  source: "here" | "machine";
  online: boolean;
  platform: string | null;
  cloud: boolean;
  environment: MachineEnvironmentKind;
  statusRead: "ok" | "unavailable";
  statusError: string | null;
  agentLane: LaneDesktopCapabilities;
  personalScreen: PersonalDesktopCapabilities;
};

export type CloudComputerHint = {
  cloud: true;
  isCloudMac: boolean;
};

export type LocalShareScreenSnapshot = {
  supported: boolean;
  sharing: "off" | "view" | "control";
  expiresAt: string | null;
};

export type ScreenStatusRead =
  | { ok: true; value: JsonObject }
  | { ok: false; error: string };

export type MachineCapabilityInput = {
  machine: string;
  machineKey: string | null;
  here: boolean;
  online: boolean;
  platform: string | null;
  cloud: boolean;
  cloudMacHint?: boolean;
  screenStatus: ScreenStatusRead | null;
  /** Local machine only: from `runShareScreen({ action: "status" })`. */
  localShareScreen?: LocalShareScreenSnapshot | null;
};

/**
 * Extracts per-machine cloud hints (`cloud: true`, `isCloudMac`) from the
 * answer of `cloud.call { action: "list" }`. Never wakes any machine.
 */
export function cloudComputerHintsOf(answer: unknown): Map<string, CloudComputerHint> {
  const body = isRecord(answer) && isRecord(answer.result) ? answer.result : answer;
  const machines = isRecord(body) && Array.isArray(body.machines) ? body.machines.filter(isRecord) : [];
  const out = new Map<string, CloudComputerHint>();
  for (const machine of machines) {
    const key = asString(machine.machineKey);
    if (!key) continue;
    const instanceId = asString(machine.instanceId) ?? "";
    const isCloudMac = isRecord(machine.mac) || (instanceId ? isCloudMacInstanceId(instanceId) : false);
    out.set(key, { cloud: true, isCloudMac });
  }
  return out;
}

function firstSentence(text: string): string {
  const line = text.split("\n")[0]!.trim();
  const end = line.search(/\.(\s|$)/);
  return end > 0 ? line.slice(0, end) : line;
}

function normalizedPlatform(platform: string | null | undefined): "darwin" | "win32" | "linux" | null {
  const host = remoteMachineHostPlatform(platform);
  return host === "darwin" || host === "win32" || host === "linux" ? host : null;
}

function resolveEnvironment(
  platform: "darwin" | "win32" | "linux" | null,
  cloud: boolean,
  isCloudMac: boolean,
): MachineEnvironmentKind {
  if (isCloudMac || (cloud && platform === "darwin")) return "cloud_mac";
  if (cloud && platform === "linux") return "cloud_linux";
  if (platform === "darwin") return "local_mac";
  if (platform === "win32") return "local_windows";
  if (platform === "linux") return "local_linux";
  return "unknown";
}

function unknownEntry(reason: string | null): CapabilityEntry {
  return { state: "unknown", reason, active: null };
}

function unavailableSummary(
  input: MachineCapabilityInput,
  platform: "darwin" | "win32" | "linux" | null,
  environment: MachineEnvironmentKind,
  reason: string,
): MachineDesktopCapabilitySummary {
  const product = platform ? desktopProductName(platform) : null;
  return {
    machine: input.machine,
    machineKey: input.machineKey,
    source: input.here ? "here" : "machine",
    online: input.online,
    platform,
    cloud: input.cloud || environment === "cloud_mac" || environment === "cloud_linux",
    environment,
    statusRead: "unavailable",
    statusError: reason,
    agentLane: {
      product,
      seat: null,
      viewing: unknownEntry(reason),
      input: { ...unknownEntry(reason), realInput: "unknown" },
      streaming: unknownEntry(reason),
    },
    personalScreen: personalCapabilities(input, environment),
  };
}

function asPermissionState(value: unknown): "granted" | "denied" | "unknown" {
  return value === "granted" || value === "denied" ? value : "unknown";
}

// A display can outlive its usable console session. These two restrictions
// apply even to an existing shared seat, unlike private-seat setup or ownership.
function windowsConsoleBlock(host: WindowsDesktopStatus): string | null {
  // Older status replies can carry the state without the corresponding flags.
  if (host.hostIsConsoleSession === false || host.state === "not_console_session") {
    return WINDOWS_DESKTOP_NEXT_STEP.not_console_session;
  }
  return host.locked || host.state === "locked" ? WINDOWS_DESKTOP_NEXT_STEP.locked : null;
}

// The stored owner preference doesn't prove a signed-in phone is authorized,
// or that the physical helper can capture. Lane permissions are separate.
function personalCapabilities(input: MachineCapabilityInput, environment: MachineEnvironmentKind): PersonalDesktopCapabilities {
  const share = input.here ? input.localShareScreen : null;
  const access: PersonalAgentAccess = !input.here ? "none"
    : environment === "local_mac" ? "scout_local_only"
    : environment === "local_windows" ? "windows_shared_local_opt_in" : "none";
  const result = (entry: CapabilityEntry, ownerSharing: OwnerSharingState): PersonalDesktopCapabilities => ({
    agentAccess: access,
    viewing: entry,
    input: ownerSharing === "view" ? { state: "blocked", reason: "Owner allows viewing only", active: false } : entry,
    streaming: { ...entry, ownerSharing },
  });
  if (environment === "cloud_mac" || environment === "cloud_linux" || environment === "local_linux") {
    return result({ state: "unsupported", reason: "Only lane screens are supported here", active: false }, "unsupported");
  }
  if (!share) return result(unknownEntry("Personal screen sharing status is local to the host"), "unknown");
  if (!share.supported) return result({ state: "unsupported", reason: "Screen sharing helper unavailable", active: false }, "unsupported");
  if (share.sharing === "off") return result({ state: "blocked", reason: "Screen sharing is off", active: false }, "off");
  return result(unknownEntry("Only paired devices can verify physical screen access"), share.sharing);
}

/**
 * Derives a consistent read-only capability summary for one machine from its
 * real status reads. Never mutates or fabricates facts.
 */
export function buildMachineDesktopCapabilities(input: MachineCapabilityInput): MachineDesktopCapabilitySummary {
  const status = input.screenStatus?.ok ? input.screenStatus.value : null;
  const reportedPlatform = status ? asString(status.platform) : null;
  const platform = normalizedPlatform(reportedPlatform ?? input.platform);
  const isCloudMac = status?.cloudMac === true || input.cloudMacHint === true;
  const cloud = input.cloud || isCloudMac;
  const environment = resolveEnvironment(platform, cloud, isCloudMac);

  if (!input.screenStatus || !input.screenStatus.ok) {
    const reason = input.screenStatus && !input.screenStatus.ok
      ? firstSentence(input.screenStatus.error)
      : input.online ? "desktop status not read" : "offline";
    return unavailableSummary(input, platform, environment, reason);
  }

  const raw = input.screenStatus.value;
  const display = isRecord(raw.display) ? (raw.display as unknown as MacDesktopDisplay) : null;
  const driver = isRecord(raw.driver) ? raw.driver : null;
  const driverState = asString(driver?.state);
  const driverMessage = asString(driver?.message);
  const stream = isRecord(raw.stream) ? raw.stream : null;
  const lanes = Array.isArray(raw.lanes) ? raw.lanes.filter(isRecord) : [];
  const windowsDesktop = isRecord(raw.windowsDesktop) ? (raw.windowsDesktop as unknown as WindowsDesktopStatus) : null;
  const linuxDesktop = isRecord(raw.linuxDesktop) ? (raw.linuxDesktop as unknown as LinuxDesktopHostFacts) : null;
  const permissionsRaw = isRecord(raw.permissions) ? raw.permissions : null;
  const permissions = permissionsRaw
    ? {
        screenRecording: asPermissionState(permissionsRaw.screenRecording),
        accessibility: asPermissionState(permissionsRaw.accessibility),
      }
    : null;
  const displayMode = asString(raw.displayMode);
  const supported = raw.supported;
  const unsupportedReason = asString(raw.unsupportedReason);
  const derivedSeat = platform
    ? describeDesktopSeat({
        platform,
        supported: supported === true,
        display,
        windowsDesktop,
        linuxDesktop,
        cloudMac: isCloudMac,
      })
    : null;
  const seatRecord = isRecord(raw.seat) ? (raw.seat as Partial<DesktopSeatSummary>) : null;
  const seatSummary = derivedSeat ? { ...derivedSeat, ...(seatRecord ?? {}) } : null;

  const laneActive = Boolean(display) || lanes.length > 0;
  const streamActive = stream?.running === true || lanes.some((lane) => lane.streaming === true);
  const streamError = asString(stream?.lastError);
  const product = platform ? desktopProductName(platform) : asString(seatSummary?.product);

  // Build agentLane capabilities from real platform-specific status.
  let agentLane: LaneDesktopCapabilities;

  if (supported === false) {
    const reason = firstSentence(unsupportedReason ?? driverMessage ?? "lane screen unsupported on this machine");
    const isTransientDriver = driverState === "crash_loop" || driverState === "protocol_error" || driverState === "starting";
    const state: DesktopCapabilityState = isTransientDriver ? "blocked" : "unsupported";
    agentLane = {
      product,
      seat: null,
      viewing: { state, reason, active: false },
      input: { state, reason, active: false, realInput: isTransientDriver ? "unknown" : "unsupported" },
      streaming: { state, reason, active: false },
    };
  } else if (driverState === "crash_loop" || driverState === "protocol_error") {
    const reason = firstSentence(driverMessage ?? `desktop driver is in ${driverState} state`);
    agentLane = {
      product,
      seat: null,
      viewing: { state: "blocked", reason, active: false },
      input: { state: "blocked", reason, active: false, realInput: "unknown" },
      streaming: { state: "blocked", reason, active: false },
    };
  } else if (environment === "local_mac" || environment === "cloud_mac") {
    const isCloud = environment === "cloud_mac";
    const seat = isCloud
      ? "cloud-mac"
      : display?.mode === "offscreen-region" || displayMode === "offscreen-region"
        ? "offscreen-region"
        : display?.mode === "virtual" || displayMode === "virtual"
          ? "virtual-display"
          : null;
    const realInput: RealInputAccess = isCloud
      ? "direct"
      : input.here
        ? "lease_required"
        : "refused_remote";

    if (displayMode === "unavailable") {
      const reason = "no virtual or offscreen lane display available on this Mac";
      agentLane = {
        product,
        seat,
        viewing: { state: "blocked", reason, active: laneActive },
        input: { state: "blocked", reason, active: laneActive, realInput },
        streaming: { state: "blocked", reason, active: streamActive },
      };
    } else if (driverState === "starting" && (!permissions || (permissions.screenRecording === "unknown" && permissions.accessibility === "unknown"))) {
      const reason = firstSentence(driverMessage ?? "Mac Desktop helper is starting; permission state unknown");
      agentLane = {
        product,
        seat,
        viewing: { state: "unknown", reason, active: laneActive },
        input: { state: "unknown", reason, active: laneActive, realInput },
        streaming: { state: "unknown", reason, active: streamActive },
      };
    } else {
      const sr = permissions?.screenRecording ?? "unknown";
      const ax = permissions?.accessibility ?? "unknown";
      const offscreenNote = seat === "offscreen-region"
        ? "off-screen region of main display (virtual display unavailable)"
        : null;

      const viewing: CapabilityEntry = sr === "granted"
        ? { state: "available", reason: offscreenNote, active: laneActive }
        : sr === "denied"
          ? { state: "blocked", reason: "Screen Recording permission denied on this Mac", active: laneActive }
          : { state: "unknown", reason: "Screen Recording permission status not reported", active: laneActive };

      const inputReason = isCloud
        ? "accessibility and direct real input ready (no lease needed on DAEX Cloud Mac)"
        : input.here
          ? "accessibility ready; real input requires user lease (daex screen lease)"
          : "accessibility ready; real input lease is refused from another machine";
      const laneInput: LaneDesktopCapabilities["input"] = ax === "granted"
        ? { state: "available", reason: inputReason, active: laneActive, realInput }
        : ax === "denied"
          ? { state: "blocked", reason: "Accessibility permission denied on this Mac", active: laneActive, realInput }
          : { state: "unknown", reason: "Accessibility permission status not reported", active: laneActive, realInput };

      const streaming: CapabilityEntry = sr === "granted"
        ? {
            state: "available",
            reason: streamError ?? (isCloud ? "native lane stream ready (Cloud Mac account viewer fallback)" : offscreenNote),
            active: streamActive,
          }
        : sr === "denied"
          ? { state: "blocked", reason: "Screen Recording permission denied on this Mac", active: streamActive }
          : { state: "unknown", reason: "Screen Recording permission status not reported", active: streamActive };

      agentLane = { product, seat, viewing, input: laneInput, streaming };
    }
  } else if (environment === "local_windows") {
    const consoleBlock = windowsDesktop && windowsConsoleBlock(windowsDesktop);
    if (!windowsDesktop) {
      const reason = driverState === "starting"
        ? firstSentence(driverMessage ?? "Windows Desktop helper is starting; host status unknown")
        : "Windows Desktop host facts not reported by this machine";
      agentLane = {
        product,
        seat: display?.seatMode ?? null,
        viewing: { state: "unknown", reason, active: laneActive },
        input: { state: "unknown", reason, active: laneActive, realInput: "unknown" },
        streaming: { state: "unknown", reason, active: streamActive },
      };
    } else if (consoleBlock) {
      const blocked = { state: "blocked", reason: consoleBlock, active: laneActive } as const;
      agentLane = {
        product,
        seat: display?.seatMode ?? windowsDesktop.seatMode ?? null,
        viewing: blocked,
        input: { ...blocked, realInput: "unknown" },
        streaming: { ...blocked, active: streamActive },
      };
    } else if (display?.seatMode === "shared") {
      // Active shared seat on the user's main Windows desktop (distinguished from private).
      const note = "active on shared main Windows desktop (not an isolated private seat)";
      agentLane = {
        product,
        seat: "shared",
        viewing: { state: "available", reason: note, active: true },
        input: { state: "available", reason: `${note}; real input covered by shared-seat consent`, active: true, realInput: input.here ? "lease_required" : "refused_remote" },
        streaming: { state: "available", reason: streamError ?? note, active: streamActive },
      };
    } else if (display?.seatMode === "private" || windowsDesktop.privateAvailable) {
      const pwNote = windowsDesktop.passwordSaved === false
        ? "private seat ready (first start asks user to sign in on PC until password is saved)"
        : null;
      agentLane = {
        product,
        seat: "private",
        viewing: { state: "available", reason: pwNote, active: laneActive },
        input: {
          state: "available",
          reason: pwNote ?? "private Windows seat has its own pointer and keyboard (no lease needed)",
          active: laneActive,
          realInput: "direct",
        },
        streaming: { state: "available", reason: streamError ?? pwNote, active: streamActive },
      };
    } else {
      const unavailableCode = windowsDesktop.privateUnavailableReason;
      const isUnsupportedEdition = unavailableCode === "unsupported_platform";
      const state: DesktopCapabilityState = isUnsupportedEdition ? "unsupported" : "blocked";
      const reason = seatSummary?.privateUnavailable
        ?? (unavailableCode ? `private Windows seat unavailable (${unavailableCode})` : "private Windows seat unavailable");
      agentLane = {
        product,
        seat: "private",
        viewing: { state, reason, active: laneActive },
        input: { state, reason, active: laneActive, realInput: isUnsupportedEdition ? "unsupported" : "unknown" },
        streaming: { state, reason, active: streamActive },
      };
    }
  } else if (environment === "local_linux" || environment === "cloud_linux") {
    if (!linuxDesktop) {
      const reason = driverState === "starting"
        ? firstSentence(driverMessage ?? "Linux Desktop helper is starting; package and encoder status unknown")
        : "Linux Desktop package and encoder facts not reported by helper";
      agentLane = {
        product,
        seat: "virtual-display",
        viewing: { state: "unknown", reason, active: laneActive },
        input: { state: "unknown", reason, active: laneActive, realInput: "unknown" },
        streaming: { state: "unknown", reason, active: streamActive },
      };
    } else {
      const missing = Array.isArray(linuxDesktop.missing)
        ? linuxDesktop.missing.filter((entry): entry is string => typeof entry === "string")
        : [];
      const coreMissing = missing.filter((pkg) => pkg === "xvfb" || pkg === "openbox" || pkg === "dbus");
      const atspiMissing = missing.includes("at-spi2-core");
      const ffmpegMissing = missing.includes("ffmpeg");
      const encoderMissing = missing.includes(LINUX_DESKTOP_ENCODER_REQUIREMENT);
      const encoder = asString(linuxDesktop.encoder);

      const viewing: CapabilityEntry = coreMissing.length
        ? { state: "blocked", reason: `missing Linux screen packages: ${coreMissing.join(", ")}`, active: laneActive }
        : { state: "available", reason: atspiMissing ? "Xvfb viewing ready; at-spi2-core missing (screenshots work, accessibility tree unavailable)" : null, active: laneActive };

      const laneInput: LaneDesktopCapabilities["input"] = coreMissing.length
        ? { state: "blocked", reason: `missing Linux screen packages: ${coreMissing.join(", ")}`, active: laneActive, realInput: "direct" }
        : {
            state: "available",
            reason: atspiMissing
              ? "point/keyboard input ready (no lease needed); at-spi2-core missing (no accessibility handles)"
              : "private Xvfb pointer and keyboard ready (no lease needed)",
            active: laneActive,
            realInput: "direct",
          };

      let streaming: CapabilityEntry;
      if (coreMissing.length) {
        streaming = { state: "blocked", reason: `missing Linux screen packages: ${coreMissing.join(", ")}`, active: streamActive };
      } else if (encoderMissing) {
        streaming = { state: "blocked", reason: "installed ffmpeg has no H.264 encoder (streaming and recording unavailable)", active: streamActive };
      } else if (ffmpegMissing || !encoder) {
        streaming = { state: "blocked", reason: "ffmpeg missing (required for live desktop streaming and recording)", active: streamActive };
      } else {
        streaming = { state: "available", reason: streamError ?? `H.264 (${encoder}) ready`, active: streamActive };
      }

      agentLane = { product, seat: "virtual-display", viewing, input: laneInput, streaming };
    }
  } else {
    const reason = "host platform not reported in desktop status";
    agentLane = {
      product,
      seat: null,
      viewing: unknownEntry(reason),
      input: { ...unknownEntry(reason), realInput: "unknown" },
      streaming: unknownEntry(reason),
    };
  }

  return {
    machine: input.machine,
    machineKey: input.machineKey,
    source: input.here ? "here" : "machine",
    online: input.online,
    platform,
    cloud,
    environment,
    statusRead: "ok",
    statusError: null,
    agentLane,
    personalScreen: personalCapabilities(input, environment),
  };
}

/* ── compact text formatting shared by `devices` and `machines list` ────── */

const ENV_LABEL: Readonly<Record<MachineEnvironmentKind, string>> = {
  local_mac: "local mac",
  local_windows: "local windows",
  local_linux: "local linux",
  cloud_mac: "cloud mac",
  cloud_linux: "cloud linux",
  unknown: "unknown",
};

function shortCapabilityCell(entry: CapabilityEntry, extra?: string | null): string {
  const active = entry.active === true ? " (on)" : "";
  const suffix = extra ? ` · ${extra}` : "";
  return `${entry.state}${active}${suffix}`;
}

function shortInputCell(input: LaneDesktopCapabilities["input"]): string {
  if (input.state !== "available") return shortCapabilityCell(input);
  const tag = input.realInput === "direct"
    ? "direct"
    : input.realInput === "lease_required"
      ? "a11y; --real needs lease"
      : input.realInput === "refused_remote"
        ? "a11y; --real refused remote"
        : null;
  return shortCapabilityCell(input, tag);
}

function shortPersonalCell(personal: PersonalDesktopCapabilities): string {
  const sharing = personal.streaming.ownerSharing;
  if (sharing === "unsupported" && personal.viewing.state === "unsupported") return "unsupported";
  if (sharing === "view" || sharing === "control") {
    if (personal.streaming.state === "blocked") return `blocked (owner ${sharing})`;
    if (personal.streaming.state === "unknown") return `unknown (owner ${sharing})`;
    return `owner ${sharing} (no agent)`;
  }
  if (sharing === "off") {
    if (personal.agentAccess === "windows_shared_local_opt_in") return "off (shared opt-in local)";
    if (personal.agentAccess === "scout_local_only") return "off (owner/Scout local)";
    return "off (owner-only)";
  }
  if (personal.streaming.state === "unknown") {
    return personal.agentAccess === "none" ? "unknown (local-only; no remote agent)" : "unknown";
  }
  return personal.streaming.state;
}

/**
 * Renders the read-only per-machine desktop capability table + concise notes
 * explaining any blocked/unknown states.
 */
export function formatMachineCapabilitiesSection(machines: readonly MachineDesktopCapabilitySummary[]): string {
  if (!machines.length) return "";
  const table = renderTable(
    ["machine", "env", "lane view", "lane input", "lane stream", "personal screen"],
    machines.map((entry) => {
      const label = machineListLabel(entry.machine, entry.cloud);
      return [
        entry.source === "here" && !label.endsWith("(here)") ? `${label} (here)` : label,
        ENV_LABEL[entry.environment],
        shortCapabilityCell(entry.agentLane.viewing),
        shortInputCell(entry.agentLane.input),
        shortCapabilityCell(entry.agentLane.streaming),
        shortPersonalCell(entry.personalScreen),
      ];
    }),
    "Desktop capabilities (read-only)\n(no machines)",
    { fullColumns: ["machine", "env"] },
  );
  const notes: string[] = [];
  for (const entry of machines) {
    const label = entry.source === "here" ? `${entry.machine} (here)` : entry.machine;
    if (entry.statusRead === "unavailable") {
      notes.push(`  ${label}: desktop status unavailable (${entry.statusError ?? "unknown"})`);
      continue;
    }
    const reasons = new Set<string>();
    for (const part of [
      entry.agentLane.viewing.state !== "available" ? entry.agentLane.viewing.reason : null,
      entry.agentLane.input.state !== "available" ? entry.agentLane.input.reason : null,
      entry.agentLane.streaming.state !== "available" ? entry.agentLane.streaming.reason : null,
    ]) {
      if (part) reasons.add(part);
    }
    if (reasons.size) {
      notes.push(`  ${label} (agent lane): ${[...reasons].join("; ")}`);
    }
    if (entry.personalScreen.streaming.state === "unknown" && entry.personalScreen.streaming.reason) {
      notes.push(`  ${label} (personal): ${entry.personalScreen.streaming.reason}`);
    } else if (entry.personalScreen.streaming.ownerSharing === "view" || entry.personalScreen.streaming.ownerSharing === "control") {
      notes.push(`  ${label} (personal): ${entry.personalScreen.streaming.reason ?? `owner sharing ${entry.personalScreen.streaming.ownerSharing}`}`);
    }
  }
  return [
    "Desktop capabilities (read-only; agent lane vs personal screen)",
    table,
    ...(notes.length ? notes : []),
  ].join("\n");
}
