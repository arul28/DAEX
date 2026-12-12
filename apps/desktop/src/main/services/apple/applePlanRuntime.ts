import {
  isApplePlanPrefSlot,
  isAppleSpendConsentResource,
  isMobilePlanIntent,
  type ApplePlanPrefSlot,
  type ApplePlanRequestArgs,
  type AppleRequesterSurfaceKind,
  type AppleSpendConsentResource,
} from "../../../shared/applePlan";
import { applePlanWorkspace, appleWorkspacePath } from "./appleWorkspace";
import { previewAppleShare } from "./unsignedIpaBuilder";
import { cloudCreditScaleOf } from "../../../shared/cloudUnitWords";
import { revokeAppleSpendGrant } from "./appleSpendRevocation";
import type { CloudAccountStatus } from "../adeCloud/cloudAccountStatus";
import {
  computeCloudPhoneEligibility,
  measureAuthoritativeCloudIphoneMinutesTodayUtc,
} from "../adeCloud/cloudPhoneEligibility";
import type { CloudPhoneStatusView } from "../../../shared/cloudPhone";
import type { AppStoreConnectStatus } from "../../../shared/appStoreConnect";
import type { ChatDeviceSourcesResult, ChatSetDeviceSourceArgs } from "../../../shared/types/deviceSources";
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
  type PhysicalIphoneProbe,
  type RawAscFact,
  type RawCloudIphoneFact,
  type RawHostProbeResult,
  type RawPeerMacFact,
} from "./applePlanResolver";

/**
 * Runtime glue that connects `createApplePlanResolver` and `createApplePlanPrefsStore`
 * to a DAEX project runtime (`AdeRuntime`), even when `runtime.iosSimulatorService`
 * is null (Windows, Linux, or runtime-backed desktop).
 */

export type ApplePlanRuntimeHost = {
  projectId: string;
  projectRoot: string | null;
  db: ApplePlanPrefsDb | null;
  iosSimulatorService?: {
    getStatus?(args?: unknown): Promise<{
      supported?: boolean;
      platform?: string;
      device?: { udid?: string | null; laneId?: string | null } | null;
      xcode?: { version?: string | null; firstLaunchPending?: boolean } | null;
    }>;
  } | null;
  agentChatService?: {
    getDeviceSources?(args: { sessionId?: string }): ChatDeviceSourcesResult | null;
    setDeviceSource?(args: ChatSetDeviceSourceArgs): unknown;
    requestChatInput?: Parameters<typeof createApplePlanResolver>[0]["requestChatInput"];
  } | null;
  getAppStoreConnectStatus?: () => AppStoreConnectStatus | null;
  getCloudPhoneStatus?: (args: { approval?: { chatSessionId?: string | null }; slot?: string | null }) => Promise<CloudPhoneStatusView | null>;
  getCloudAccountStatus?: () => Promise<CloudAccountStatus | null>;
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
    modelName?: string | null;
    sameLan?: boolean;
    adeVersion?: string | null;
    daexVersion?: string | null;
    xcodeVersion?: string | null;
  }>>;
  hasHumanCloudPhoneHold?: (input: { chatSessionId: string | null; laneId: string | null }) => boolean;
  resolveLaneRoot?: (laneId: string) => Promise<string | null>;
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

export function buildApplePlanDomainMethods(host: ApplePlanRuntimeHost) {
  const prefs = createApplePlanPrefsStore({ db: host.db });

  const probeHost = async (input: { laneId: string | null; minXcodeVersion: string | null }): Promise<RawHostProbeResult> => {
    const base = await defaultProbeHost({ minXcodeVersion: input.minXcodeVersion });
    if (host.iosSimulatorService?.getStatus) {
      try {
        const status = await host.iosSimulatorService.getStatus({ laneId: input.laneId });
        if (status?.device?.udid) {
          base.hasLaneSimulator = true;
          base.laneSimulatorUdid = status.device.udid;
        }
      } catch {
        // Keep base probe result when simulator service status is unavailable.
      }
    }
    return base;
  };

  const probeFleet = async (): Promise<RawPeerMacFact[]> => {
    const [accountMachines, cloudStatus] = await Promise.all([
      host.listAccountMachines ? host.listAccountMachines().catch(() => []) : Promise.resolve([]),
      host.getCloudAccountStatus ? host.getCloudAccountStatus().catch(() => null) : Promise.resolve(null),
    ]);

    const peers = new Map<string, RawPeerMacFact>();

    for (const m of accountMachines) {
      if (m.isSelf) continue;
      if (!isMacPlatform(m.platform)) continue;
      const key = (m.machineKey || m.deviceId || m.name || "").trim();
      if (!key) continue;
      const inferredCloud = m.isCloud === true || looksLikeCloudMacHostname(m.hostname ?? m.name);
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
        ratePerMin: price?.creditsPerMinute ?? offer?.creditsPerMinute
          ?? shownCredits(cloudStatus, box.ratePerMinute ?? offer?.ratePerMinute),
        billingNote: price?.price ?? offer?.rate ?? null,
        xcodeVersion: existing?.xcodeVersion ?? null,
        daexVersion: existing?.daexVersion ?? null,
      });
    }

    return [...peers.values()];
  };

  const probeCloudIphone = async (input: { chatSessionId: string | null; laneId?: string | null; slot?: string | null }): Promise<RawCloudIphoneFact> => {
    const [phoneStatus, cloudStatus] = await Promise.all([
      host.getCloudPhoneStatus
        ? host.getCloudPhoneStatus({
            approval: { chatSessionId: input.chatSessionId },
            ...(input.slot ? { slot: input.slot } : {}),
          }).catch(() => null)
        : Promise.resolve(null),
      host.getCloudAccountStatus ? host.getCloudAccountStatus().catch(() => null) : Promise.resolve(null),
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
      } else if (eligibility.activeSession?.busyByOther) {
        kindA = "busy";
      } else {
        kindA = "ok";
      }
    }

    // Fail closed when subscription status is unknown (`planRulesId === null`) instead of assuming paid (H7).
    let kindB: RawCloudIphoneFact["kindB"] = "unavailable";
    if (eligibility.available) {
      if (eligibility.planRulesId === "free") {
        kindB = "plan-refused";
      } else if (eligibility.planRulesId === "paid") {
        kindB = "ok";
      }
    }

    // Eligibility uses raw account units. Present the balance and rates in shown credits.
    const creditsLeft = shownCredits(cloudStatus, cloudStatus?.hours?.left);
    const ratePerMin = cloudStatus?.pricing?.iphone?.creditsPerMinute ?? shownCredits(cloudStatus, cloudStatus?.credits?.iphonePerMinute);
    const rateLabel = cloudStatus?.pricing?.iphone?.price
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
      supportsTests: eligibility.debugTools.tests,
      usedMinutesToday: eligibility.usedMinutesTodayUtc,
      reason: eligibility.reason,
    };
  };

  const probeAsc = async (): Promise<RawAscFact> => {
    const status = host.getAppStoreConnectStatus?.() ?? null;
    if (!status) return { connected: false };
    const projectTeams = status.projectTeams ?? {};
    const boundTeamId = projectTeams[host.projectId]
      ?? (host.projectRoot ? projectTeams[host.projectRoot] : undefined)
      ?? null;
    const teams = (status.teams ?? []).map((t) => ({ id: t.id, name: t.teamName ?? t.keyName ?? null }));
    const boundTeam = boundTeamId ? teams.find((t) => t.id === boundTeamId) ?? null : null;
    const defaultTeam = teams[0] ?? null;
    return {
      connected: status.connected === true,
      offHere: status.offHere === true,
      teamCount: teams.length || (status.connected ? 1 : 0),
      boundTeamId: boundTeam?.id ?? boundTeamId,
      boundTeamName: boundTeam?.name ?? null,
      defaultTeamId: defaultTeam?.id ?? null,
      defaultTeamName: defaultTeam?.name ?? status.teamName ?? null,
      role: status.connected ? "admin" : null,
      teams,
    };
  };

  const readChatIosOverride = (chatSessionId: string): string | null => {
    try {
      const res = host.agentChatService?.getDeviceSources?.({ sessionId: chatSessionId });
      const ios = res?.sources?.ios as ({ kind?: string; machineKey?: string; machineName?: string } | null | undefined);
      if (!ios) return null;
      if (ios.kind === "here") return "local-mac";
      if (ios.kind === "cloud") return "ios@cloud";
      if (ios.kind === "machine") return ios.machineKey ? `machine:${ios.machineKey}` : (ios.machineName ? `ios@${ios.machineName}` : null);
      return null;
    } catch {
      return null;
    }
  };

  const setChatIosOverride = (
    chatSessionId: string,
    target: { kind: "here" } | { kind: "cloud" } | { kind: "machine"; machineKey: string; machineName: string },
  ): void => {
    try {
      host.agentChatService?.setDeviceSource?.({ sessionId: chatSessionId, kind: "ios", source: target });
    } catch {
      // Best effort: chat override sync should never undo a saved human preference.
    }
  };

  const resolver: ApplePlanResolver = createApplePlanResolver({
    projectId: host.projectId,
    projectRoot: host.projectRoot,
    resolveLaneRoot: host.resolveLaneRoot,
    prefs,
    probeHost,
    probeFleet,
    probeCloudIphone,
    hasHumanCloudPhoneHold: host.hasHumanCloudPhoneHold,
    probeAsc,
    probePhysicalIphones: host.probePhysicalIphones,
    readChatIosOverride,
    setChatIosOverride,
    requestChatInput: host.agentChatService?.requestChatInput ?? null,
  });

  const requireValidHumanWriter = (record: Record<string, unknown>) => {
    const writer = parseHumanWriterKind(record.writer);
    if (!writer || record.agentCaller === true) {
      throw new ApplePlanPreferenceWriteDeniedError();
    }
    return { writer, agentCaller: false as const };
  };

  return {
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
        path: typeof record.path === "string" ? record.path : null,
        laneId: typeof record.laneId === "string" ? record.laneId : null,
        chatSessionId: typeof record.chatSessionId === "string" ? record.chatSessionId : null,
        planId: typeof record.planId === "string" ? record.planId : null,
        surface,
        ...(typeof record.timeoutMs === "number" ? { timeoutMs: record.timeoutMs } : {}),
      };
      const projectRoot = typeof record.projectRoot === "string" ? record.projectRoot : undefined;
      if (intent === "share" && record.dryRun === true) {
        const workspace = await applePlanWorkspace(host, args.laneId ?? null);
        return previewAppleShare(appleWorkspacePath(workspace, projectRoot ?? "."), {
          path: args.path,
          ipaPath: typeof record.ipaPath === "string" ? record.ipaPath : null,
          scheme: typeof record.scheme === "string" ? record.scheme : null,
          configuration: typeof record.configuration === "string" ? record.configuration : null,
          preferCloud: record.preferCloud === true,
          forceNewLink: record.forceNewLink === true,
          updateLink: typeof record.updateLink === "string" ? record.updateLink : null,
        });
      }
      return resolver.plan({ ...args, projectRoot, cwd: typeof record.cwd === "string" ? record.cwd : undefined });
    },

    getPlanPreferences: (rawArgs?: unknown) => {
      const record = asObject(rawArgs);
      const laneId = typeof record.laneId === "string" ? record.laneId : null;
      const chatSessionId = typeof record.chatSessionId === "string" ? record.chatSessionId : null;
      return prefs.getPreferences({
        projectId: host.projectId,
        laneId,
        chatIosOverride: chatSessionId ? readChatIosOverride(chatSessionId) : null,
      });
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
}
