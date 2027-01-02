/* ──────────────────────────────────────────────────────────────────────────
   CHECKS ON OTHER COMPUTERS AND LIVE HEALTH ASSESSMENT

   Running iOS Simulator or Android Emulator checks automatically on another
   personal computer requires explicit permission for that computer.
   Local checks on the current computer are independent of this setting.

   Account setting key (dot-separated so push-relay `parseSettingKey`
   `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` accepts it):
     `machine.checks-allowed.<machineKey>` in scope `all`.

   Zero Node or Electron imports: main, renderer, shared and `ade-cli` share
   the exact same rules.
   ────────────────────────────────────────────────────────────────────────── */

import { ACCOUNT_SCOPE_ALL } from "./accountSettingsScope";
import type { DevicePickKind, ResolvedDevicePick } from "./devicePicks";
import type { MachineMemoryStressLevel, MachineMemoryStressReason } from "./types/machineStats";

/** Account settings key prefix (scope `all`) for per-computer automatic checks trust. */
export const MACHINE_CHECKS_SETTING_PREFIX = "machine.checks-allowed.";

/** Human-only refusal message when an agent tries to change `machine.checks-allowed.*`. */
export const MACHINE_CHECKS_PERSON_ONLY_MESSAGE =
  "Only you can change whether agents run checks on a computer without asking. Open Settings › Your computers.";

/** Card question id for the explicit opt-in checkbox shown when a local peer has checks-allowed OFF. */
export const APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID = "apple_plan_always_allow_machine" as const;
export const APPLE_PLAN_ALWAYS_ALLOW_VALUE = "allow" as const;
export const APPLE_PLAN_ALWAYS_ALLOW_DECLINE_VALUE = "no" as const;

export type MachineChecksSettingRecord = {
  allowed: boolean;
  updatedAt: string;
};

/**
 * Account setting key for one computer's checks-without-asking preference.
 * Null when the key contains characters rejected by push-relay's `parseSettingKey`.
 */
export function machineChecksSettingKey(machineKey: string | null | undefined): string | null {
  const key = machineKey?.trim();
  if (!key || !/^[A-Za-z0-9._-]+$/.test(key)) return null;
  return `${MACHINE_CHECKS_SETTING_PREFIX}${key}`;
}

/** Extracts `<machineKey>` from `machine.checks-allowed.<machineKey>`, or null otherwise. */
export function machineChecksKeyFromSetting(settingKey: string | null | undefined): string | null {
  const key = settingKey?.trim();
  if (!key || !key.startsWith(MACHINE_CHECKS_SETTING_PREFIX)) return null;
  const machineKey = key.slice(MACHINE_CHECKS_SETTING_PREFIX.length).trim();
  return machineKey && /^[A-Za-z0-9._-]+$/.test(machineKey) ? machineKey : null;
}

/**
 * Reads a stored `machine.checks-allowed.<key>` value.
 * - Explicit `false` (or `{ allowed: false }`): user turned auto-checks OFF -> always ask.
 * - Explicit `true` (or `{ allowed: true }`): user explicitly enabled auto-checks.
 * - Absent or unrecognized values grant no permission and carry no revocation.
 */
export function readMachineChecksSetting(
  raw: unknown,
  rowUpdatedAt?: string | null,
): { allowed: boolean; explicit: boolean; updatedAtMs: number | null } {
  const parseTs = (value: unknown): number | null => {
    if (typeof value !== "string" || !value.trim()) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  };
  const fallbackTs = parseTs(rowUpdatedAt);
  if (raw === false) return { allowed: false, explicit: true, updatedAtMs: fallbackTs };
  if (raw === true) return { allowed: true, explicit: true, updatedAtMs: fallbackTs };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { allowed?: unknown; updatedAt?: unknown };
    const ts = parseTs(obj.updatedAt) ?? fallbackTs;
    if (obj.allowed === false) return { allowed: false, explicit: true, updatedAtMs: ts };
    if (obj.allowed === true) return { allowed: true, explicit: true, updatedAtMs: ts };
  }
  return { allowed: false, explicit: false, updatedAtMs: null };
}

export type MachineChecksSettingState = {
  /** False when the account settings cache has not hydrated yet — callers MUST fail closed (never default ON). */
  loaded: boolean;
  allowed: boolean;
  explicit: boolean;
  updatedAtMs: number | null;
};

/**
 * Reads `machine.checks-allowed.<machineKey>` from a hydrated account settings store.
 * If the store has a relay and has never completed an initial sync (`lastSyncedAt == null`),
 * attempts one bounded `sync()` first and fails closed (`loaded: false`) if still unhydrated
 * so a cold cache never defaults ON over an explicit OFF set on another computer.
 */
export async function readHydratedMachineChecksSetting(
  store: {
    get(scope: string, key: string): unknown;
    list?(scope?: string): Array<{ key: string; updatedAt?: string }>;
    hasRelay?(): boolean;
    health?(): { lastSyncedAt: string | null };
    sync?(): Promise<unknown>;
  } | null | undefined,
  machineKey: string | null | undefined,
  options: { timeoutMs?: number; logger?: { warn(event: string, meta?: Record<string, unknown>): void } | null } = {},
): Promise<MachineChecksSettingState> {
  const settingKey = machineChecksSettingKey(machineKey);
  if (!store || !settingKey) {
    return { loaded: false, allowed: false, explicit: false, updatedAtMs: null };
  }
  const hasRelay = typeof store.hasRelay === "function" ? store.hasRelay() : false;
  const lastSynced = typeof store.health === "function" ? store.health().lastSyncedAt : "local";
  if (hasRelay && !lastSynced) {
    if (typeof store.sync !== "function") {
      return { loaded: false, allowed: false, explicit: false, updatedAtMs: null };
    }
    const timeoutMs = options.timeoutMs ?? 2_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        store.sync(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          (timer as { unref?: () => void } | undefined)?.unref?.();
        }),
      ]);
    } catch (error) {
      options.logger?.warn("machine_checks.settings_sync_failed", { error: error instanceof Error ? error.message : String(error) });
      return { loaded: false, allowed: false, explicit: false, updatedAtMs: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!store.health?.().lastSyncedAt) {
      return { loaded: false, allowed: false, explicit: false, updatedAtMs: null };
    }
  }
  const raw = store.get(ACCOUNT_SCOPE_ALL, settingKey);
  let rowUpdatedAt: string | null = null;
  if (raw !== undefined && typeof store.list === "function") {
    const row = store.list(ACCOUNT_SCOPE_ALL).find((entry) => entry.key === settingKey);
    rowUpdatedAt = row?.updatedAt ?? null;
  }
  const parsed = readMachineChecksSetting(raw, rowUpdatedAt);
  return {
    loaded: true,
    allowed: parsed.allowed,
    explicit: parsed.explicit,
    updatedAtMs: parsed.updatedAtMs,
  };
}

/**
 * Discriminated result for `machine.health` peer probes.
 * Separates genuine older peers (`unsupported`) from failed/timed-out probes on
 * modern peers (`unavailable`) so failed probes never inherit the older-peer fallback.
 */
export type PeerHealthProbeResult =
  | { status: "available"; health: MachineHealthSnapshot }
  | { status: "unsupported" }
  | { status: "unavailable"; reason: string };

export type PeerAutoChecksBlockReason =
  | "not_eligible"
  | "setting_unloaded"
  | "setting_off"
  /** Verified, eligible and healthy. A chat approval can cover this peer. */
  | "setting_unset"
  /** Keep separate from load-only "busy", which can resume previously authorized work. */
  | "setting_unset_busy"
  | "busy"
  | "health_unavailable"
  | "unsupported";

export type PeerAutoChecksDecision = {
  allow: boolean;
  reason?: PeerAutoChecksBlockReason;
  /** True when ownership/Cloud verification explicitly failed (`verifiedOwn === false` or `isCloud === true`). */
  ownershipFailed?: boolean;
  notice?: string | null;
  busy?: boolean;
  /** Non-null when the person explicitly turned automatic checks OFF for this computer. */
  settingRevokedAtMs?: number | null;
  load?: MachineLoadAssessment | null;
};

/** Immediate approval grace window after an explicit user pick (covers immediate replan + command start). */
export const SAVED_PEER_PICK_GRACE_MS = 2 * 60_000;
const SAVED_PEER_PICK_FUTURE_SKEW_MS = 60_000;

/** Parses a saved device-pick timestamp whether stored as epoch ms or an ISO string. */
export function parseSavedPickAtMs(at: unknown): number {
  if (typeof at === "number" && Number.isFinite(at)) return at;
  if (typeof at === "string" && at.trim()) {
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/**
 * Shared saved-pick authorization evaluator for free local peers.
 * Used identically by `devicePickService` and `applePlanResolver`:
 * - If current eligibility allows automatic checks -> reuse.
 * - If the person explicitly turned OFF automatic checks AFTER this saved pick -> ask immediately.
 * - If the saved pick is a fresh explicit approval within the grace window -> reuse (so the
 *   user's explicit click + immediate replan/command launch never double-asks).
 * - Past the grace window, honor negative eligibility (`decision.allow === false`) so an
 *   unchecked once-approval while OFF, a newly busy computer, or an unavailable health probe
 *   cannot bypass permission indefinitely.
 */
export function evaluateSavedPeerPick(input: {
  decision: PeerAutoChecksDecision;
  savedAtMs: number;
  nowMs: number;
  machineName: string;
  graceMs?: number;
}): { reuse: boolean; notice: string | null; waitForRoom?: false } | { reuse: false; notice: string; waitForRoom: true } {
  const { decision, savedAtMs, nowMs, machineName } = input;
  if (decision.allow === true) return { reuse: true, notice: null };
  // Ownership/Cloud revalidation explicitly failed: never reuse a saved local-peer
  // pick, even within the grace window.
  if (decision.ownershipFailed === true) {
    return {
      reuse: false,
      notice: `Couldn't verify ${machineName} on your account right now. Confirm where to run your app.`,
    };
  }
  const graceMs = input.graceMs ?? SAVED_PEER_PICK_GRACE_MS;
  const revokedAfterPick = decision.settingRevokedAtMs != null
    && (!Number.isFinite(savedAtMs) || decision.settingRevokedAtMs > savedAtMs);
  if (revokedAfterPick) {
    return {
      reuse: false,
      notice: `Automatic checks are turned off for ${machineName}. Confirm where to run your app.`,
    };
  }
  const withinGrace = Number.isFinite(savedAtMs) && savedAtMs > 0
    && nowMs - savedAtMs <= graceMs
    && savedAtMs - nowMs <= SAVED_PEER_PICK_FUTURE_SKEW_MS;
  if (withinGrace) return { reuse: true, notice: null };
  // Busy is temporary only when load is the sole reason. A disabled or
  // unhydrated setting can carry the same busy telemetry but still needs consent.
  if (decision.reason === "busy") {
    return {
      reuse: false,
      waitForRoom: true,
      notice: `${machineName} is busy${decision.load ? ` (${decision.load.summary})` : ""}.`,
    };
  }
  if (decision.busy === true) {
    return {
      reuse: false,
      notice: decision.notice?.trim() || `${machineName} looks busy right now. Choose where to run your app.`,
    };
  }
  if (decision.reason === "setting_off") {
    return {
      reuse: false,
      notice: `Automatic checks are turned off for ${machineName}. Confirm where to run your app.`,
    };
  }
  if (decision.reason === "setting_unset") {
    return { reuse: false, notice: `Confirm whether to run checks on ${machineName}.` };
  }
  return {
    reuse: false,
    notice: decision.notice?.trim() || `Couldn't verify ${machineName}'s current availability. Confirm where to run your app.`,
  };
}

/** Apply a verified personal-machine grant after the fresh eligibility
 * probe. A one-time answer while auto checks are disabled covers only
 * its immediate, healthy continuation, never another kind of work. */
export function applyPeerApproval(
  decision: PeerAutoChecksDecision,
  grant: ResolvedDevicePick | "saved-pick",
  nowMs: number,
): PeerAutoChecksDecision {
  if (decision.ownershipFailed || (grant !== "saved-pick" && grant.price)) return decision;
  if (decision.reason === "setting_unset") return { ...decision, allow: true };
  if (decision.reason === "setting_unset_busy") return { ...decision, reason: "busy" };
  if (grant !== "saved-pick" && grant.currentAnswer && decision.reason === "setting_off" && decision.load?.status === "healthy"
    && evaluateSavedPeerPick({ decision, savedAtMs: parseSavedPickAtMs(grant.at), nowMs, machineName: grant.label }).reuse) {
    return { ...decision, allow: true };
  }
  return decision;
}

/**
 * Domains covered by per-computer permission for automatic checks.
 * Strictly iOS Simulator and Android Emulator ONLY.
 * NEVER `mac` (`mac_desktop`, `app_control`), `screen-control`, or DAEX Cloud.
 */
export function isAutoAllowedChecksDomain(domain: string, kind: DevicePickKind | null): boolean {
  if (kind === "ios" && domain === "ios_simulator") return true;
  if (kind === "android" && domain === "android_emulator") return true;
  return false;
}

/* ---------- Live machine health snapshot (`machine.health`) ---------- */

/**
 * Compact, privacy-safe live load snapshot returned by a machine's brain on
 * `machine.health`. Contains zero paths, zero project names, and zero user
 * process names — only resource headroom and build-tool counts.
 */
export type MachineHealthSnapshot = {
  at: number;
  memory: {
    level: MachineMemoryStressLevel;
    reasons: MachineMemoryStressReason[];
    availableBytes: number | null;
    totalBytes: number;
  };
  cpu: {
    busyPercent: number | null;
    cores: number;
  };
  disk: {
    freeBytes: number;
    totalBytes: number;
  } | null;
  power: {
    hasBattery: boolean;
    onBattery: boolean;
    batteryPercent: number | null;
  } | null;
  builds: Array<{ tool: string; count: number }> | null;
  bootedSimulators: number | null;
};

export type MachineLoadStatus = "healthy" | "busy" | "critical";

export type MachineLoadAssessment = {
  status: MachineLoadStatus;
  reasons: string[];
  summary: string;
};

const CPU_BUSY_THRESHOLD_PERCENT = 85;
const ACTIVE_BUILDS_BUSY_THRESHOLD = 2;
const LOW_BATTERY_THRESHOLD_PERCENT = 20;
const LOW_DISK_FREE_BYTES = 10 * 1024 ** 3;
const AVAILABLE_MEMORY_WARN_SHARE = 0.10;
const AVAILABLE_MEMORY_CRITICAL_SHARE = 0.05;

function formatGb(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  if (gb >= 10) return `${Math.round(gb)} GB`;
  return `${Math.max(0.1, Math.round(gb * 10) / 10)} GB`;
}

/**
 * Builds a validated live health snapshot from local stats + memory pressure probes.
 * Returns null when essential memory-pressure or CPU/memory measurements failed or
 * are missing so a broken/partial probe can NEVER masquerade as a healthy computer.
 */
export function buildUsableMachineHealthSnapshot(input: {
  at?: number;
  stats: {
    memory?: { availableBytes?: number | null; totalBytes?: number | null } | null;
    cpu?: { busyPercent?: number | null; cores?: number | null } | null;
    disk?: { freeBytes: number; totalBytes: number } | null;
    power?: { hasBattery: boolean; onBattery: boolean; batteryPercent: number | null } | null;
    builds?: Array<{ tool: string; count: number }> | null;
    xcode?: { bootedSimulators?: number | null } | null;
  } | null | undefined;
  pressure: {
    level: MachineMemoryStressLevel;
    reasons: MachineMemoryStressReason[];
    availableBytes: number | null;
    totalBytes: number;
  } | null | undefined;
}): MachineHealthSnapshot | null {
  // Memory pressure is mandatory: if the pressure reader failed, commit/swap/OS
  // pressure is unknown and we MUST fail closed instead of defaulting to "ok".
  if (!input.pressure) return null;
  const totalBytes = input.pressure.totalBytes || input.stats?.memory?.totalBytes || 0;
  const availableBytes = input.pressure.availableBytes ?? input.stats?.memory?.availableBytes ?? null;
  const cores = input.stats?.cpu?.cores ?? 0;
  const busyPercent = input.stats?.cpu?.busyPercent ?? null;
  const snapshot: MachineHealthSnapshot = {
    at: input.at ?? Date.now(),
    memory: {
      level: input.pressure.level,
      reasons: input.pressure.reasons,
      availableBytes,
      totalBytes,
    },
    cpu: {
      busyPercent,
      cores,
    },
    disk: input.stats?.disk ?? null,
    power: input.stats?.power ?? null,
    builds: input.stats?.builds ?? null,
    bootedSimulators: input.stats?.xcode?.bootedSimulators ?? null,
  };
  return isMachineHealthSnapshot(snapshot) ? snapshot : null;
}

/**
 * Assesses whether a local computer has comfortable headroom for automatic
 * simulator/emulator checks and cross-machine verification, or whether an
 * agent should ask the person first. Pure, deterministic, and fail-closed on
 * missing essential resource measurements.
 */
export function assessMachineLoad(health: MachineHealthSnapshot | null | undefined): MachineLoadAssessment | null {
  if (!isMachineHealthSnapshot(health)) return null;
  const reasons: string[] = [];
  let critical = false;

  const availText = health.memory.availableBytes != null ? `${formatGb(health.memory.availableBytes)} free` : null;
  const availableShare = health.memory.availableBytes != null && health.memory.totalBytes > 0
    ? health.memory.availableBytes / health.memory.totalBytes
    : null;
  const effectiveMemoryLevel: MachineMemoryStressLevel =
    health.memory.level === "critical" || (availableShare !== null && availableShare < AVAILABLE_MEMORY_CRITICAL_SHARE)
      ? "critical"
      : health.memory.level === "warn" || (availableShare !== null && availableShare < AVAILABLE_MEMORY_WARN_SHARE)
        ? "warn"
        : "ok";
  if (effectiveMemoryLevel === "critical") {
    critical = true;
    reasons.push(availText ? `memory critically low (${availText})` : "memory critically low");
  } else if (effectiveMemoryLevel === "warn") {
    reasons.push(availText ? `memory tight (${availText})` : "memory tight");
  }

  if (health.cpu.busyPercent != null && health.cpu.busyPercent >= CPU_BUSY_THRESHOLD_PERCENT) {
    reasons.push(`CPU busy (${Math.round(health.cpu.busyPercent)}%)`);
  }

  const builds = health.builds ?? [];
  const buildCount = builds.reduce((sum, entry) => sum + entry.count, 0);
  if (buildCount >= ACTIVE_BUILDS_BUSY_THRESHOLD) {
    const tools = builds.map((b) => (b.count > 1 ? `${b.tool} ×${b.count}` : b.tool)).join(", ");
    reasons.push(`${buildCount} builds running (${tools})`);
  }

  if (health.power?.onBattery && health.power.batteryPercent != null && health.power.batteryPercent <= LOW_BATTERY_THRESHOLD_PERCENT) {
    reasons.push(`low battery (${health.power.batteryPercent}%)`);
  }

  if (health.disk && health.disk.freeBytes < LOW_DISK_FREE_BYTES) {
    reasons.push(`low disk (${formatGb(health.disk.freeBytes)} free)`);
  }

  if (reasons.length > 0) {
    return {
      status: critical ? "critical" : "busy",
      reasons,
      summary: reasons.join(", "),
    };
  }

  const parts: string[] = [];
  if (health.cpu.busyPercent != null) parts.push(`CPU ${Math.round(health.cpu.busyPercent)}%`);
  if (availText) parts.push(availText);
  if (buildCount === 1) parts.push(`1 build (${builds[0]!.tool})`);
  if (health.power?.onBattery && health.power.batteryPercent != null) parts.push(`battery ${health.power.batteryPercent}%`);
  return {
    status: "healthy",
    reasons: [],
    summary: parts.length ? parts.join(", ") : "healthy",
  };
}

export function isMachineHealthSnapshot(value: unknown): value is MachineHealthSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.at !== "number" || !Number.isFinite(v.at)) return false;
  if (!v.memory || typeof v.memory !== "object" || Array.isArray(v.memory)) return false;
  const mem = v.memory as Record<string, unknown>;
  if (mem.level !== "ok" && mem.level !== "warn" && mem.level !== "critical") return false;
  if (!Array.isArray(mem.reasons) || !mem.reasons.every((r) => typeof r === "string")) return false;
  if (typeof mem.totalBytes !== "number" || !Number.isFinite(mem.totalBytes) || mem.totalBytes <= 0) return false;
  if (mem.availableBytes !== null && (typeof mem.availableBytes !== "number" || !Number.isFinite(mem.availableBytes) || mem.availableBytes < 0)) return false;
  if (!v.cpu || typeof v.cpu !== "object" || Array.isArray(v.cpu)) return false;
  const cpu = v.cpu as Record<string, unknown>;
  if (typeof cpu.cores !== "number" || !Number.isFinite(cpu.cores) || cpu.cores <= 0) return false;
  if (cpu.busyPercent !== null && (typeof cpu.busyPercent !== "number" || !Number.isFinite(cpu.busyPercent) || cpu.busyPercent < 0)) return false;
  // Require at least one usable live measurement so a failed probe never looks healthy.
  if (mem.availableBytes === null && cpu.busyPercent === null) return false;
  if (v.disk !== null) {
    if (!v.disk || typeof v.disk !== "object" || Array.isArray(v.disk)) return false;
    const disk = v.disk as Record<string, unknown>;
    if (typeof disk.freeBytes !== "number" || !Number.isFinite(disk.freeBytes) || disk.freeBytes < 0) return false;
    if (typeof disk.totalBytes !== "number" || !Number.isFinite(disk.totalBytes) || disk.totalBytes <= 0) return false;
  }
  if (v.power !== null) {
    if (!v.power || typeof v.power !== "object" || Array.isArray(v.power)) return false;
    const power = v.power as Record<string, unknown>;
    if (typeof power.hasBattery !== "boolean" || typeof power.onBattery !== "boolean") return false;
    if (power.batteryPercent !== null && (typeof power.batteryPercent !== "number" || !Number.isFinite(power.batteryPercent) || power.batteryPercent < 0 || power.batteryPercent > 100)) return false;
  }
  if (v.builds !== null) {
    if (!Array.isArray(v.builds)) return false;
    for (const entry of v.builds) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const item = entry as Record<string, unknown>;
      if (typeof item.tool !== "string" || !item.tool.trim()) return false;
      if (typeof item.count !== "number" || !Number.isFinite(item.count) || item.count < 0) return false;
    }
  }
  if (v.bootedSimulators !== null && (typeof v.bootedSimulators !== "number" || !Number.isFinite(v.bootedSimulators) || v.bootedSimulators < 0)) {
    return false;
  }
  return true;
}

/**
 * Single canonical decision function for automatic $0 local-computer simulator/emulator
 * checks. Shared across `multiProjectRpcServer`, `bootstrap` (CTO/Scout), and `applePlanResolver`.
 *
 * Fail-closed on:
 * - unverified peers (`verifiedOwn !== true`), Cloud targets, borrowed runners, or Cloud hosts
 * - domains outside the strict `ios_simulator`/`android_emulator` allowlist
 * - cold/unhydrated account settings (`setting.loaded !== true`)
 * - missing permission or explicit user opt-out
 * - modern peers whose health probe failed/timed out (`health.status === "unavailable"`)
 * - busy/critical live load (returns a clear busy notice for the approval card)
 *
 * Always computes live load / busy details when health is available (even when
 * `setting.allowed === false`) so saved-pick checks see busy pressure too.
 *
 * Older peers lacking `machine.health` (`health.status === "unsupported"`) auto-allow
 * ONLY when the person explicitly opted that computer in (`setting.explicit && setting.allowed`).
 */
export function evaluatePeerAutoChecks(input: {
  verifiedOwn: boolean | undefined;
  isCloud: boolean;
  ownRunner: boolean;
  hostIsCloud: boolean;
  domain: string;
  kind: DevicePickKind | null;
  machineName: string;
  setting: MachineChecksSettingState;
  health: PeerHealthProbeResult;
}): PeerAutoChecksDecision {
  if (
    input.verifiedOwn !== true
    || input.isCloud
    || input.ownRunner
    || input.hostIsCloud
    || !isAutoAllowedChecksDomain(input.domain, input.kind)
  ) {
    return {
      allow: false,
      reason: "not_eligible",
      ...(input.verifiedOwn !== true || input.isCloud ? { ownershipFailed: true } : {}),
    };
  }
  const load = input.health.status === "available" ? assessMachineLoad(input.health.health) : null;
  const busy = load != null && load.status !== "healthy";
  const busyNotice = busy
    ? `${input.machineName} looks busy right now (${load.summary}). Choose where to run your app.`
    : null;
  const loadDetails = load
    ? (busy ? { busy: true as const, load, notice: busyNotice } : { load })
    : {};

  if (!input.setting.loaded) {
    return { allow: false, reason: "setting_unloaded", ...loadDetails };
  }
  if (input.setting.explicit && !input.setting.allowed) {
    return { allow: false, reason: "setting_off", settingRevokedAtMs: input.setting.updatedAtMs, ...loadDetails };
  }
  // Older callers can still pass { allowed: true, explicit: false } for an unset preference.
  const optedIn = input.setting.explicit === true && input.setting.allowed === true;
  if (input.health.status === "available") {
    if (!load) return { allow: false, reason: "health_unavailable" };
    if (load.status === "healthy") {
      return optedIn ? { allow: true, load } : { allow: false, reason: "setting_unset", load };
    }
    return { allow: false, reason: optedIn ? "busy" : "setting_unset_busy", busy: true, load, notice: busyNotice };
  }
  if (input.health.status === "unsupported") {
    return optedIn ? { allow: true } : { allow: false, reason: "unsupported" };
  }
  // `unavailable`: modern peer whose probe failed/timed out -> fail closed and ask.
  return { allow: false, reason: "health_unavailable" };
}
