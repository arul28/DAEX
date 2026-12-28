import fs from "node:fs";
import path from "node:path";
import { isForeignUncPath } from "../shared/utils";
import {
  APPLE_PLAN_PREF_SLOTS,
  isApplePlanPrefSlot,
  isAppleSpendConsentResource,
  isMobilePlanIntent,
  type ApplePlanBuild,
  type ApplePlanPreferencesResult,
  type ApplePlanPrefSlot,
  type ApplePlanRequestArgs,
  type AppleRequesterSurfaceKind,
  type AppleSpendConsentResource,
} from "../../../shared/applePlan";
import { applePlanWorkspace, appleWorkspacePath, resolveAppleNamedFolder } from "./appleWorkspace";
import { isPathInside } from "../shared/pathCompare";
import { previewAppleShare } from "./unsignedIpaBuilder";
import { cloudCreditScaleOf } from "../../../shared/cloudUnitWords";
import { revokeAppleSpendGrant } from "./appleSpendRevocation";
import type { CloudAccountStatus } from "../adeCloud/cloudAccountStatus";
import {
  computeCloudPhoneEligibility,
  measureAuthoritativeCloudIphoneMinutesTodayUtc,
} from "../adeCloud/cloudPhoneEligibility";
import type { CloudPhoneStatusView } from "../../../shared/cloudPhone";
import { resolveProjectKeysForRoot } from "./appleLocalRelease";
import { discoverPhysicalDevices } from "./applePhysicalDevice";
import { appStoreConnectAllowsCloud, normalizeAppStoreConnectProjectKey, type AppStoreConnectStatus } from "../../../shared/appStoreConnect";
import { borrowedMacFact } from "../devicePicks/devicePlaces";
import { adeCloudComputerOs } from "../adeCloud/cloudComputerRules";
import type { AppleDeviceListResult } from "../../../shared/types/iosSimulator";
import { APPLE_LAST_DEVICE_TYPE_KEY } from "../ios/laneDeviceRegistry";
import { captureProblem } from "../../../shared/sentry/capture";
import { memoryPressureReader } from "../machineStats/memoryPressure";
import { readHydratedMachineChecksSetting, type PeerHealthProbeResult } from "../../../shared/machineChecksTrust";
import { readExpoCliAccount } from "../expo/expoCliAccount";
import {
  ApplePlanPreferenceWriteDeniedError,
  createApplePlanPrefsStore,
  parseHumanWriterKind,
  type ApplePlanPrefsDb,
} from "./applePlanPrefs";
import {
  createApplePlanResolver,
  defaultProbeHost,
  type ApplePlanResolver,
  type ApplePlanResolverDeps,
  type RawCloudMacFact,
  type PhysicalIphoneProbe,
  type RawAscFact,
  type RawCloudIphoneFact,
  type RawHostProbeResult,
  type RawPeerMacFact,
} from "./applePlanResolver";

/**
 * The card's simulator line reads this Mac's runtimes for the plan's own lane:
 * a call with no lane would be taken as the one busy lane's and keep that
 * lane's device awake. A failed read is no line on the card, and a warning.
 */
function readSimulatorModels(service: ApplePlanRuntimeHost["iosSimulatorService"]): ApplePlanResolverDeps["readSimulatorModels"] {
  const deviceList = service?.deviceList?.bind(service);
  if (!deviceList) return null;
  return async (laneId) => {
    const list = await deviceList({ installed: false, runtimes: true, laneId }).catch((error: unknown) => {
      captureProblem("Apple plan could not read installed simulator runtimes", {
        level: "warning",
        handled: true,
        fingerprint: ["apple", "plan_simulator_models_read_failed"],
        tags: { area: "apple_plan" },
        extra: { error: error instanceof Error ? error.message : String(error) },
      });
      return null;
    });
    return list?.runtimes?.length ? { runtimes: list.runtimes, lastDeviceType: list.lastDeviceType ?? null } : null;
  };
}

/**
 * Runtime glue that connects `createApplePlanResolver` and `createApplePlanPrefsStore`
 * to a DAEX project runtime (`AdeRuntime`), even when `runtime.iosSimulatorService`
 * is null (Windows, Linux, or runtime-backed desktop).
 */

export type ApplePlanRuntimeHost = {
  projectId: string;
  projectRoot: string | null;
  db: (ApplePlanPrefsDb & { getJson?<T>(key: string): T | null }) | null;
  iosSimulatorService?: {
    getClaimedDevice?(args?: { laneId?: string | null }): string | null;
    getStatus?(args?: unknown): Promise<{
      supported?: boolean;
      platform?: string;
      laneDevice?: { udid?: string | null } | null;
      xcode?: { version?: string | null; firstLaunchPending?: boolean } | null;
    }>;
    /** With `runtimes`: the installed runtimes, their models, and the last-used model. */
    deviceList?(args: { installed?: boolean; runtimes?: boolean; laneId?: string | null }): Promise<Pick<AppleDeviceListResult, "runtimes" | "lastDeviceType">>;
  } | null;
  agentChatService?: {
    requestChatInput?: Parameters<typeof createApplePlanResolver>[0]["requestChatInput"];
    tellAgent?: (chatSessionId: string, text: string) => Promise<void>;
    recordChoiceReceipt?: Parameters<typeof createApplePlanResolver>[0]["recordChoiceReceipt"];
  } | null;
  /** Where the person said iPhone work runs, and how to ask them (`services/devicePicks`). */
  where?: ApplePlanResolverDeps["where"];
  /** This chat's own borrowed cloud Mac, when it has one. */
  ownCloudMacState?: (chatSessionId: string) => Promise<"running" | "asleep" | null>;
  /** Ship plans: is there an App Store Connect app for this bundle ID (read-only)? */
  lookupAscAppRecord?: Parameters<typeof createApplePlanResolver>[0]["lookupAscAppRecord"];
  getAccountId?: () => string | null;
  getAppStoreConnectStatus?: () => AppStoreConnectStatus | null;
  getCloudPhoneStatus?: (args: { approval?: { chatSessionId?: string | null }; slot?: string | null }) => Promise<CloudPhoneStatusView | null>;
  getCloudAccountStatus?: () => Promise<CloudAccountStatus | null>;
  accountSettings?: {
    get(scope: string, key: string): unknown;
    list?(scope?: string): Array<{ key: string; updatedAt?: string }>;
    hasRelay?(): boolean;
    health?(): { lastSyncedAt: string | null };
    sync?(): Promise<unknown>;
  } | null;
  readPeerHealth?: (machineKey: string, timeoutMs?: number) => Promise<PeerHealthProbeResult>;
  listAccountMachines?: () => Promise<Array<{
    machineKey?: string;
    deviceId?: string;
    name?: string | null;
    hostname?: string | null;
    platform?: string | null;
    online?: boolean;
    lastSeenAt?: string | null;
    isSelf?: boolean;
    isCloud?: boolean;
    verifiedOwn?: boolean;
    modelName?: string | null;
    sameLan?: boolean;
    adeVersion?: string | null;
    daexVersion?: string | null;
    xcodeVersion?: string | null;
  }>>;
  hasHumanCloudPhoneHold?: (input: { chatSessionId: string | null; laneId: string | null }) => boolean;
  resolveLaneRoot?: (laneId: string) => Promise<string | null>;
  /** The project's Primary lane (its own checkout), for a plan asked with no lane. */
  resolvePrimaryLaneId?: () => Promise<string | null>;
  probePhysicalIphones?: PhysicalIphoneProbe;
};

function isMacPlatform(value: string | null | undefined): boolean {
  const norm = (value ?? "").trim().toLowerCase();
  return norm === "darwin" || norm === "mac" || norm === "macos";
}

function looksLikeCloudMacHostname(value: string | null | undefined): boolean {
  const norm = (value ?? "").trim().toLowerCase();
  if (!norm) return false;
  return norm.startsWith("ade-cloud-") || norm.startsWith("daex-cloud-") || norm.includes("cloud-mac");
}

/** The scheme and the configuration a `ship` plan was asked for, without empty values. */
function planBuild(record: Record<string, unknown>): ApplePlanBuild {
  const named = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const scheme = named(record.scheme);
  const configuration = named(record.configuration);
  return { ...(scheme ? { scheme } : {}), ...(configuration ? { configuration } : {}) };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Computes today's UTC Cloud iPhone usage in minutes.
 * Prefers server-authoritative `usageTodayUtc` and falls back conservatively to `recent`.
 */
export function measureCloudIphoneMinutesTodayUtc(
  phoneStatus: CloudPhoneStatusView | null,
  nowMs: number,
): number | null {
  return measureAuthoritativeCloudIphoneMinutesTodayUtc(phoneStatus, nowMs);
}

/** Older status payloads only have raw Medium-hour units. */
function shownCredits(status: CloudAccountStatus | null, units: number | undefined): number | null {
  return units != null && Number.isFinite(units)
    ? Math.round(units * cloudCreditScaleOf(status) * 1000) / 1000 : null;
}

export function buildApplePlanRuntime(host: ApplePlanRuntimeHost) {
  const prefs = createApplePlanPrefsStore({ db: host.db });

  const probeHost = async (input: { laneId: string | null; minXcodeVersion: string | null }): Promise<RawHostProbeResult> => {
    const [base, status] = await Promise.all([
      defaultProbeHost({ minXcodeVersion: input.minXcodeVersion }),
      host.iosSimulatorService?.getStatus?.({ laneId: input.laneId }).catch(() => null),
    ]);
    // An unrelated booted simulator in activeDevice is never a lane claim.
    const udid = host.iosSimulatorService?.getClaimedDevice?.({ laneId: input.laneId }) ?? status?.laneDevice?.udid;
    if (udid) {
      base.hasLaneSimulator = true;
      base.laneSimulatorUdid = udid;
    }
    if (status?.supported === false && base.platform === "darwin" && base.readiness === "ready") {
      base.readiness = "xcode-select->CLT";
      base.detail = "Apple status reports missing Xcode tools.";
    }
    return base;
  };

  // A cold fleet and phone probe share the same catalog read.
  let pendingAccount: { id: string | null; request: Promise<CloudAccountStatus | null> } | null = null;
  const readAccount = () => {
    const id = host.getAccountId?.() ?? null;
    if (pendingAccount?.id === id) return pendingAccount.request;
    const request = (host.getCloudAccountStatus?.() ?? Promise.resolve(null)).catch(() => null).finally(() => {
      if (pendingAccount?.request === request) pendingAccount = null;
    });
    pendingAccount = { id, request };
    return request;
  };

  const probeFleet = async (): Promise<RawPeerMacFact[]> => {
    const [accountMachines, cloudStatus] = await Promise.all([
      host.listAccountMachines ? host.listAccountMachines().catch(() => []) : Promise.resolve([]),
      readAccount(),
    ]);

    const peers = new Map<string, RawPeerMacFact>();

    for (const m of accountMachines) {
      if (m.isSelf) continue;
      if (!isMacPlatform(m.platform)) continue;
      const key = (m.machineKey || m.deviceId || m.name || "").trim();
      if (!key) continue;
      const inferredCloud = m.isCloud === true || looksLikeCloudMacHostname(m.hostname ?? m.name);
      const verifiedOwn = !inferredCloud && m.verifiedOwn === true;
      peers.set(key, {
        machineKey: key,
        name: (m.name || m.hostname || key).trim(),
        online: m.online === true,
        isCloudMac: inferredCloud,
        sleeping: inferredCloud && m.online !== true,
        sameLan: m.sameLan === true,
        modelName: m.modelName ?? m.name ?? null,
        xcodeVersion: m.xcodeVersion ?? null,
        daexVersion: m.daexVersion ?? m.adeVersion ?? null,
        verifiedOwn,
      });
    }

    // Merge DAEX Cloud Macs from cloud.status (NEVER wakes them!)
    const prices = new Map(cloudStatus?.pricing?.computers?.map((price) => [price.instanceId, price]));
    for (const box of cloudStatus?.lanes ?? []) {
      if (!box.mac) continue;
      const key = (box.machineKey || box.instanceId || "").trim();
      if (!key) continue;
      const running = box.state === "running" || box.mac.phase === "running";
      const existing = peers.get(key);
      const price = prices.get(box.instanceId);
      const offer = cloudStatus?.mac;
      peers.set(key, {
        machineKey: key,
        name: (box.name || existing?.name || "DAEX Cloud Mac").trim(),
        online: running,
        isCloudMac: true,
        sleeping: !running,
        verifiedOwn: false,
        checksLoaded: true,
        checksAllowed: false,
        ratePerMin: price?.creditsPerMinute ?? offer?.creditsPerMinute
          ?? shownCredits(cloudStatus, box.ratePerMinute ?? offer?.ratePerMinute),
        billingNote: price?.price ?? offer?.rate ?? null,
        xcodeVersion: existing?.xcodeVersion ?? null,
        daexVersion: existing?.daexVersion ?? null,
      });
    }

    return await refreshPeerTrustAndHealth([...peers.values()]);
  };

  const refreshPeerTrustAndHealth = async (peers: readonly RawPeerMacFact[]): Promise<RawPeerMacFact[]> => {
    const readPeerHealth = host.readPeerHealth;
    return await Promise.all(peers.map(async (peer) => {
      if (peer.isCloudMac || peer.verifiedOwn !== true) return peer;
      const setting = await readHydratedMachineChecksSetting(host.accountSettings, peer.machineKey);
      const healthProbe: PeerHealthProbeResult | null = peer.online && readPeerHealth
        ? await readPeerHealth(peer.machineKey, 2_000).catch((error: unknown): PeerHealthProbeResult => {
            captureProblem("Apple plan peer health probe threw", {
              level: "warning",
              handled: true,
              fingerprint: ["apple", "peer_health_probe_threw"],
              tags: { area: "apple_plan" },
              extra: { error: error instanceof Error ? error.message : String(error) },
            });
            return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
          })
        : null;
      return {
        ...peer,
        checksLoaded: setting.loaded,
        checksAllowed: setting.allowed,
        checksAllowedExplicit: setting.explicit,
        checksUpdatedAtMs: setting.updatedAtMs,
        healthProbe,
        health: healthProbe?.status === "available" ? healthProbe.health : null,
      };
    }));
  };

  const probeCloudIphone = async (input: { chatSessionId: string | null; laneId?: string | null; slot?: string | null }): Promise<RawCloudIphoneFact> => {
    const [phoneStatus, cloudStatus] = await Promise.all([
      host.getCloudPhoneStatus
        ? host.getCloudPhoneStatus({
            approval: { chatSessionId: input.chatSessionId },
            ...(input.slot ? { slot: input.slot } : {}),
          }).catch(() => null)
        : Promise.resolve(null),
      readAccount(),
    ]);

    const humanHoldActive = host.hasHumanCloudPhoneHold?.({
      chatSessionId: input.chatSessionId,
      laneId: input.laneId ?? null,
    }) === true;

    const eligibility = computeCloudPhoneEligibility(phoneStatus, cloudStatus, {
      slot: input.slot ?? null,
      chatSessionId: input.chatSessionId,
      humanHoldActive,
    });

    let kindA: RawCloudIphoneFact["kindA"] = "unavailable";
    if (eligibility.available) {
      const creditsOut = !eligibility.extraCreditsEnabled
        && ((eligibility.creditsLeft !== null && eligibility.creditsLeft <= 0)
          || (phoneStatus?.minutes != null && phoneStatus.minutes.left <= 0));
      if (creditsOut) {
        kindA = "out-of-credits";
      } else if (eligibility.activeSession?.busyByOther || eligibility.activeSession?.unknownProvenance) {
        kindA = "busy";
      } else {
        kindA = "ok";
      }
    }

    // Kind B tracks native Expo previews. Releases use eligibility.capabilities.signedRelease.
    let kindB: RawCloudIphoneFact["kindB"] = "unavailable";
    if (eligibility.available) {
      if (eligibility.planRulesId === "free") {
        kindB = "plan-refused";
      } else if (eligibility.planRulesId === "paid") {
        kindB = "ok";
      }
    }

    // Eligibility uses raw account units. Present the balance and rates in shown credits.
    // Always store the full rate (as for Cloud Mac) so a saved yes stays valid
    // whether or not an ad discounts a minute, while the label shows both rates.
    const creditsLeft = shownCredits(cloudStatus, cloudStatus?.hours?.left);
    const ratePerMin = shownCredits(cloudStatus, cloudStatus?.credits?.iphonePerMinute)
      ?? cloudStatus?.pricing?.iphone?.creditsPerMinute
      ?? null;
    const rateLabel = cloudStatus?.iphone?.rate
      ?? cloudStatus?.pricing?.iphone?.price
      ?? (typeof ratePerMin === "number" && Number.isFinite(ratePerMin)
        ? `${ratePerMin} credit${ratePerMin === 1 ? "" : "s"}/min`
        : null);

    return {
      available: eligibility.available,
      kindA,
      kindB,
      ratePerMin,
      rateLabel,
      creditsLeft,
      planRulesId: eligibility.planRulesId,
      slotHolder: eligibility.activeSession
        ? {
            chatSessionId: eligibility.activeSession.holderChatSessionId,
            machineName: null,
            active: true,
          }
        : null,
      humanHoldActive: eligibility.humanHoldActive,
      eligibility,
      supportsTests: eligibility.debugTools.tests,
      usedMinutesToday: eligibility.usedMinutesTodayUtc,
      reason: eligibility.reason,
    };
  };

  const projectKeysCache = new Map<string, { atMs: number; gitFingerprint: string; keys: string[] }>();
  const PROJECT_KEYS_TTL_MS = 30_000;
  const gitIdentityFingerprint = (projectRoot: string): string => {
    const statTag = (candidate: string): string => {
      try {
        const st = fs.lstatSync(candidate, { bigint: true });
        return `${st.ino}:${st.mtimeNs}:${st.size}`;
      } catch {
        return "0";
      }
    };
    const dotGit = path.join(projectRoot, ".git");
    try {
      const st = fs.lstatSync(dotGit, { bigint: true });
      if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/im.exec(raw);
        if (!match?.[1]) return `F:${st.ino}:${st.mtimeNs}:${st.size}`;
        const adminDir = path.resolve(projectRoot, match[1].trim());
        if (isForeignUncPath(projectRoot, adminDir)) return `F:${st.ino}:${st.mtimeNs}:${st.size}`;
        let commonDir = path.dirname(path.dirname(adminDir));
        try {
          const common = fs.readFileSync(path.join(adminDir, "commondir"), "utf8").trim();
          if (common) {
            const candidate = path.resolve(adminDir, common);
            if (!isForeignUncPath(projectRoot, candidate)) commonDir = candidate;
          }
        } catch {
          // fallback to parent of worktrees/
        }
        return `W:${st.ino}:${st.mtimeNs}|${statTag(path.join(adminDir, "HEAD"))}|${statTag(path.join(commonDir, "config"))}`;
      }
      if (st.isDirectory()) {
        return `D:${st.ino}:${st.mtimeNs}|${statTag(path.join(dotGit, "HEAD"))}|${statTag(path.join(dotGit, "config"))}`;
      }
      return `O:${st.ino}:${st.mtimeNs}`;
    } catch {
      return `N:${statTag(projectRoot)}`;
    }
  };
  const cachedProjectKeys = async (projectRoot: string): Promise<string[]> => {
    const nowMs = Date.now();
    const gitFingerprint = gitIdentityFingerprint(projectRoot);
    const cached = projectKeysCache.get(projectRoot);
    if (cached && cached.gitFingerprint === gitFingerprint && nowMs - cached.atMs <= PROJECT_KEYS_TTL_MS) {
      return [...cached.keys];
    }
    const keys = await resolveProjectKeysForRoot(projectRoot);
    // Never cache empty/failed git probes so transient errors recover immediately on the next call.
    if (keys.length > 0) {
      projectKeysCache.set(projectRoot, { atMs: nowMs, gitFingerprint, keys });
      if (projectKeysCache.size > 16) {
        const oldest = projectKeysCache.keys().next().value;
        if (oldest !== undefined) projectKeysCache.delete(oldest);
      }
    }
    return [...keys];
  };

  const probeAsc = async ({ projectRoot }: { projectRoot: string | null }): Promise<RawAscFact> => {
    const status = host.getAppStoreConnectStatus?.() ?? null;
    if (!status) return { connected: false };
    const bindings = new Map(Object.entries(status.projectTeams ?? {}).map(([key, team]) =>
      [normalizeAppStoreConnectProjectKey(key), team.trim().toLowerCase()]));
    const keys = bindings.size && projectRoot ? await cachedProjectKeys(projectRoot) : [];
    keys.push(host.projectId);
    if (host.projectRoot) keys.push(`local:${host.projectRoot}`, host.projectRoot);
    const boundTeamId = keys.map((key) => bindings.get(normalizeAppStoreConnectProjectKey(key))).find(Boolean) ?? null;
    const teams = (status.teams ?? []).map((t) => ({ id: t.id.trim().toLowerCase(), name: t.teamName ?? t.keyName ?? null }));
    const boundTeam = teams.find((t) => t.id === boundTeamId);
    const defaultId = status.teams?.find((t) => t.isDefault)?.id.trim().toLowerCase() ?? status.issuerId?.toLowerCase();
    const defaultTeam = teams.find((t) => t.id === defaultId) ?? (teams.length === 1 ? teams[0] : null);
    return {
      connected: status.connected === true,
      offHere: status.offHere === true,
      teamCount: teams.length || (status.connected ? 1 : 0),
      boundTeamId: boundTeam?.id ?? boundTeamId,
      boundTeamName: boundTeam?.name ?? null,
      defaultTeamId: defaultTeam?.id ?? null,
      defaultTeamName: defaultTeam?.name ?? status.teamName ?? null,
      storage: status.storage,
      cloudAllowed: appStoreConnectAllowsCloud(status),
      allowLocalAscLogin: status.allowLocalAscLogin === true,
      teams,
    };
  };

  const probeCloudMac = async (input: { chatSessionId: string | null }): Promise<RawCloudMacFact | null> => {
    const [status, own] = await Promise.all([
      readAccount(),
      input.chatSessionId ? host.ownCloudMacState?.(input.chatSessionId).catch(() => null) ?? null : null,
    ]);
    return borrowedMacFact(status, own, adeCloudComputerOs()) ?? null;
  };

  const resolver: ApplePlanResolver = createApplePlanResolver({
    projectId: host.projectId,
    projectRoot: host.projectRoot,
    resolveLaneRoot: host.resolveLaneRoot,
    prefs,
    probeHost,
    probeFleet,
    refreshPeerTrustAndHealth,
    probeCloudIphone,
    probeCloudMac,
    where: host.where ?? null,
    hasHumanCloudPhoneHold: host.hasHumanCloudPhoneHold,
    probeAsc,
    getAccountId: host.getAccountId,
    probePhysicalIphones: host.probePhysicalIphones ?? (async () => {
      const result = await discoverPhysicalDevices();
      return {
        preferredUdid: result.preferredUdid,
        hint: result.delivery?.hint ?? result.reason,
        devices: result.devices.map((device) => ({
          udid: device.udid,
          name: device.name,
          osVersion: device.osVersion,
          model: device.model,
          transport: device.connectionType === "wired" ? "usb" : device.connectionType === "localNetwork" ? "wifi" : "unknown",
          paired: device.readiness !== "untrusted",
          developerModeEnabled: device.developerModeStatus ? device.developerModeStatus.toLowerCase() === "enabled" : null,
          readiness: device.readiness,
          readinessMessage: device.readinessMessage,
        })),
      };
    }),
    requestChatInput: host.agentChatService?.requestChatInput ?? null,
    tellAgent: host.agentChatService?.tellAgent ?? null,
    recordChoiceReceipt: host.agentChatService?.recordChoiceReceipt ?? null,
    lookupAscAppRecord: host.lookupAscAppRecord ?? null,
    // A free local run is only the obvious pick while this machine has room.
    readMemoryStress: async () => (await memoryPressureReader().get()).level,
    readExpoAccount: () => readExpoCliAccount(),
    // The models this Mac's runtimes run, for the card's simulator line.
    readSimulatorModels: readSimulatorModels(host.iosSimulatorService ?? null),
    readLastSimulatorModel: host.db?.getJson
      ? () => {
        try {
          const value = host.db?.getJson?.<string>(APPLE_LAST_DEVICE_TYPE_KEY);
          return typeof value === "string" && value.trim() ? value.trim() : null;
        } catch (error) {
          captureProblem("Apple plan could not read last simulator model", {
            level: "warning",
            handled: true,
            fingerprint: ["apple", "plan_last_sim_model_read_failed"],
            tags: { area: "apple_plan" },
            extra: { error: error instanceof Error ? error.message : String(error) },
          });
          return null;
        }
      }
      : null,
  });

  const requireValidHumanWriter = (record: Record<string, unknown>) => {
    const writer = parseHumanWriterKind(record.writer);
    if (!writer || record.agentCaller === true) {
      throw new ApplePlanPreferenceWriteDeniedError();
    }
    return { writer, agentCaller: false as const };
  };

  const methods = {
    plan: async (rawArgs?: unknown) => {
      const record = asObject(rawArgs);
      const intent = isMobilePlanIntent(record.intent) ? record.intent : "preview";
      const surface = (
        record.surface === "desktop-host"
        || record.surface === "desktop-remote"
        || record.surface === "web"
        || record.surface === "mobile"
        || record.surface === "headless"
      )
        ? (record.surface as AppleRequesterSurfaceKind)
        : null;
      const args: ApplePlanRequestArgs = {
        intent,
        ask: record.ask === true,
        ...(typeof record.targetPreference === "string" ? { targetPreference: record.targetPreference.trim() } : {}),
        ...(intent === "ship" ? { build: planBuild(record) } : {}),
        path: typeof record.path === "string" ? record.path : null,
        laneId: typeof record.laneId === "string" ? record.laneId : null,
        chatSessionId: typeof record.chatSessionId === "string" ? record.chatSessionId : null,
        planId: typeof record.planId === "string" ? record.planId : null,
        surface,
        ...(typeof record.timeoutMs === "number" ? { timeoutMs: record.timeoutMs } : {}),
        ...(record.change === true ? { change: true } : {}),
        ...(typeof record.why === "string" && record.why.trim() ? { why: record.why.trim() } : {}),
      };
      const projectRoot = typeof record.projectRoot === "string" ? record.projectRoot : undefined;
      // A folder outside the lane (a person's own app folder): only a caller the
      // brain marked as on this computer (`localCaller`: an agent here or a
      // terminal here). Never a chat on another machine, an outside AI app, or
      // a phone or web client, whose own folder paths mean nothing here.
      const outsideFolders = record.localCaller === true;
      // An agent or a terminal with no lane (a project's own checkout, opened
      // with no lane): its Primary lane, whose worktree is that checkout. Phone
      // previews and install links run in a lane, so a laneless plan offered
      // none of them. The app's own picker keeps its project-wide scope.
      if (!args.laneId?.trim() && record.agentCaller === true && host.resolvePrimaryLaneId) {
        const primary = await host.resolvePrimaryLaneId();
        if (primary) args.laneId = primary;
      }
      if (intent === "share" && record.dryRun === true) {
        const workspace = await applePlanWorkspace(host, args.laneId ?? null);
        const named = projectRoot?.trim();
        const outside = named && outsideFolders && path.isAbsolute(named) && !isPathInside(path.resolve(named), workspace)
          ? (await resolveAppleNamedFolder({ requested: named, laneRoot: args.laneId ? workspace : null, projectRoot: host.projectRoot ?? workspace, mode: "read" })).path
          : null;
        return previewAppleShare(outside ?? appleWorkspacePath(workspace, projectRoot ?? "."), {
          path: args.path,
          ipaPath: typeof record.ipaPath === "string" ? record.ipaPath : null,
          scheme: typeof record.scheme === "string" ? record.scheme : null,
          configuration: typeof record.configuration === "string" ? record.configuration : null,
          preferCloud: record.preferCloud === true,
          forceNewLink: record.forceNewLink === true,
          updateLink: typeof record.updateLink === "string" ? record.updateLink : null,
        });
      }
      return resolver.plan({ ...args, projectRoot, cwd: typeof record.cwd === "string" ? record.cwd : undefined, outsideFolders });
    },

    getPlanPreferences: (rawArgs?: unknown): ApplePlanPreferencesResult => {
      const record = asObject(rawArgs);
      const laneId = typeof record.laneId === "string" ? record.laneId : null;
      const chatSessionId = typeof record.chatSessionId === "string" ? record.chatSessionId : null;
      const pick = chatSessionId ? host.where?.resolve({ kind: "ios", chatSessionId, laneId }) : null;
      return {
        ...prefs.getPreferences({
          projectId: host.projectId,
          laneId,
          chatIosOverride: pick?.scope === "chat" ? pick.place : null,
        }),
        // The slots this brain stores, so a newer client can tell an older brain apart.
        slots: [...APPLE_PLAN_PREF_SLOTS],
      };
    },

    setPlanPreference: (rawArgs?: unknown) => {
      const record = asObject(rawArgs);
      const auth = requireValidHumanWriter(record);
      const slot = record.slot;
      if (!isApplePlanPrefSlot(slot)) {
        throw new Error(`slot must be a valid Apple plan preference slot (got ${String(slot)}).`);
      }
      const value = typeof record.value === "string" ? record.value : "";
      const laneId = typeof record.laneId === "string" && record.laneId.trim() ? record.laneId.trim() : null;
      const label = typeof record.label === "string" ? record.label : null;
      resolver.invalidateCache();
      return prefs.setPreference(
        { projectId: host.projectId, laneId, slot: slot as ApplePlanPrefSlot, value, label },
        auth,
      );
    },

    clearPlanPreference: (rawArgs?: unknown) => {
      const record = asObject(rawArgs);
      const auth = requireValidHumanWriter(record);
      const slot = record.slot;
      if (!isApplePlanPrefSlot(slot)) {
        throw new Error(`slot must be a valid Apple plan preference slot (got ${String(slot)}).`);
      }
      const laneId = typeof record.laneId === "string" && record.laneId.trim() ? record.laneId.trim() : null;
      resolver.invalidateCache();
      return prefs.clearPreference(
        { projectId: host.projectId, laneId, slot: slot as ApplePlanPrefSlot },
        auth,
      );
    },

    setSpendConsent: (rawArgs?: unknown) => {
      const record = asObject(rawArgs);
      const auth = requireValidHumanWriter(record);
      const resource = record.resource;
      if (!isAppleSpendConsentResource(resource)) {
        throw new Error(`resource must be cloud_iphone or cloud_mac (got ${String(resource)}).`);
      }
      const laneId = typeof record.laneId === "string" && record.laneId.trim() ? record.laneId.trim() : null;
      const capMinutesPerDay = typeof record.capMinutesPerDay === "number" ? record.capMinutesPerDay : null;
      const expiresAt = typeof record.expiresAt === "string" ? record.expiresAt : null;
      resolver.invalidateCache();
      return prefs.setSpendConsent(
        {
          projectId: host.projectId,
          laneId,
          resource: resource as AppleSpendConsentResource,
          capMinutesPerDay,
          expiresAt,
        },
        auth,
      );
    },

    clearSpendConsent: (rawArgs?: unknown) => {
      const record = asObject(rawArgs);
      const auth = requireValidHumanWriter(record);
      const resource = record.resource;
      if (!isAppleSpendConsentResource(resource)) {
        throw new Error(`resource must be cloud_iphone or cloud_mac (got ${String(resource)}).`);
      }
      const laneId = typeof record.laneId === "string" && record.laneId.trim() ? record.laneId.trim() : null;
      resolver.invalidateCache();
      return revokeAppleSpendGrant(
        prefs,
        { projectId: host.projectId, laneId, resource: resource as AppleSpendConsentResource },
        auth,
      );
    },
  };

  /** `places` stays out of the methods: those are actions any caller can name. */
  return { methods, places: resolver.places };
}
