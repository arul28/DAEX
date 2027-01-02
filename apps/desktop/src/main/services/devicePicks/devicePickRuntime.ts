/**
 * Connects the device picks of one project (`devicePickStore.ts`,
 * `devicePickService.ts`) to its chats, its database, the account's settings
 * and the computers and cloud it can use.
 */
import os from "node:os";
import type { AdeCardPayload } from "../../../shared/adeCard";
import { isTrackedAgentCliToolType, type TerminalToolType } from "../../../shared/types/sessions";
import { isChatToolType } from "../../../shared/sessionSpawnNesting";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { devicePickSettingKey, type DevicePickKind } from "../../../shared/devicePicks";
import { machineChecksSettingKey, readMachineChecksSetting } from "../../../shared/machineChecksTrust";
import type { CloudAccountStatus } from "../adeCloud/cloudAccountStatus";
import { adeCloudComputerOs } from "../adeCloud/cloudComputerRules";
import { captureFeatureUsedAnalytics } from "../analytics/featureProductAnalytics";
import { createApplePlanPrefsStore, type ApplePlanPrefsDb } from "../apple/applePlanPrefs";
import { saveSimulatorModelPick } from "../apple/applePlanSimulatorLine";
import type { createAgentChatService } from "../chat/agentChatService";
import type { CardRequestChatInput } from "../chat/chatCardRequest";
import { listDevicePlaces, type AccountComputer } from "./devicePlaces";
import { createDevicePickService, type DevicePickService, type WherePlace } from "./devicePickService";
import { createDevicePickStore } from "./devicePickStore";

type ChatService = Pick<ReturnType<typeof createAgentChatService>,
  | "getSessionOrchestrationParentId" | "getChatDevicePick" | "setChatDevicePick" | "getChatDevicePickHold" | "setChatDevicePickHold" | "closeStaleDeviceCards"
  | "openDeviceCards" | "respondToDaexCard" | "tellAgentAnswer" | "queueAgentNote" | "getActiveTurnId"
  | "getSessionSummary" | "emitAdeCard" | "getDevicePickLine" | "setDevicePickHost">;

type DevicePickRuntimeHost = {
  projectId: string;
  db: ApplePlanPrefsDb | null;
  chats: ChatService | null;
  session: (sessionId: string) => { tracked?: boolean; laneId?: string | null; toolType?: string | null; orchestrationParentSessionId?: string | null } | null;
  requestChatInput: CardRequestChatInput | null;
  accountSettings: { get(scope: string, key: string): unknown; set(scope: string, key: string, value: unknown): boolean; remove(scope: string, key: string): boolean } | null;
  /** This computer's account key. */
  selfKey: () => string | null;
  /** Fail-closed verification that `machineKey` is a non-Cloud local computer on the signed-in account. */
  verifyLocalMachineKey?: (machineKey: string) => Promise<boolean>;
  recheckPeer?: Parameters<typeof createDevicePickService>[0]["recheckPeer"];
  computers: () => Promise<AccountComputer[]>;
  /** Null with no cloud account: nothing to borrow. */
  cloudStatus: () => Promise<CloudAccountStatus | null>;
  /** This chat's own borrowed cloud computers. */
  ownCloud: (chatSessionId: string) => Promise<{ linux: "running" | "asleep" | null; mac: "running" | "asleep" | null }>;
  /** This computer has what an Android emulator needs. Null: it can't run one at all. */
  androidHere: () => Promise<"ready" | "not_set_up" | null>;
  iphonePlaces: (input: { chatSessionId: string | null; laneId: string | null; fresh: boolean }) => Promise<WherePlace[]>;
  /** True only when the automation run belongs to a rule saved by the person, not an agent. */
  isTrustedAutomationRun?: ((runId: string) => boolean) | null;
  analytics: Parameters<typeof captureFeatureUsedAnalytics>[0]["analytics"];
  warn: (event: string, data: Record<string, unknown>) => void;
};

/** How long the list of computers and the cloud's prices are reused for the Change panel. */
const PLACES_FRESH_MS = 30_000;

const OUTCOME = {
  asked: "started", picked: "completed", no: "denied", closed: "dismissed", changed: "completed", blocked: "blocked",
} as const;

export function createDevicePicks(host: DevicePickRuntimeHost): DevicePickService {
  const { chats } = host;
  /** A chat with a transcript here: a tracked CLI has none, and another computer's chat isn't ours to write to. */
  const isChatHere = (sessionId: string): boolean => Boolean(chats && isChatToolType(host.session(sessionId)?.toolType));
  const hasDeviceState = (sessionId: string): boolean => {
    const row = host.session(sessionId);
    return Boolean(chats && row && (isChatToolType(row.toolType)
      || (row.tracked && isTrackedAgentCliToolType(row.toolType as TerminalToolType))));
  };
  const settings = host.accountSettings;

  const prefs = createApplePlanPrefsStore({ db: host.db });
  const store = createDevicePickStore({
    projectId: host.projectId,
    prefs,
    hasProjectStore: host.db != null,
    everywhere: settings
      ? {
        read: (kind) => settings.get(ACCOUNT_SCOPE_ALL, devicePickSettingKey(kind)),
        write: (kind, pick) => {
          const ok = pick
            ? settings.set(ACCOUNT_SCOPE_ALL, devicePickSettingKey(kind), pick)
            : settings.remove(ACCOUNT_SCOPE_ALL, devicePickSettingKey(kind));
          if (!ok) throw new Error("Couldn’t save the account-wide pick.");
        },
      }
      : null,
    chats: {
      parentOf: (sessionId) => {
        const parent = chats?.getSessionOrchestrationParentId(sessionId)?.trim()
          || host.session(sessionId)?.orchestrationParentSessionId?.trim()
          || null;
        // Its starter can be on another computer: the card then shows in this chat.
        return parent && host.session(parent) ? parent : null;
      },
      laneOf: (sessionId) => host.session(sessionId)?.laneId?.trim() || null,
      pickOf: (sessionId, kind) => (hasDeviceState(sessionId) ? chats!.getChatDevicePick(sessionId, kind) : null),
      canSavePick: hasDeviceState,
      savePick: (sessionId, kind, pick) => {
        if (!hasDeviceState(sessionId)) throw new Error("This chat isn't on this computer.");
        chats!.setChatDevicePick(sessionId, kind, pick);
      },
    },
    selfKey: host.selfKey,
  });

  const recent = new Map<string, { at: number; places: Promise<WherePlace[]> }>();
  const places: Parameters<typeof createDevicePickService>[0]["places"] = async (target, { fresh }) => {
    const { kind, chatSessionId, laneId } = target;
    if (kind === "ios") return await host.iphonePlaces({ chatSessionId, laneId, fresh });
    const key = `${kind}\u0000${chatSessionId ?? ""}`;
    const known = recent.get(key);
    if (!fresh && known && Date.now() - known.at < PLACES_FRESH_MS) return await known.places;
    const read = (async () => {
      const [computers, cloud, ownCloud, android] = await Promise.all([
        host.computers().catch((error: unknown) => {
          host.warn("device_pick.computers_read_failed", { error: error instanceof Error ? error.message : String(error) });
          return [] as AccountComputer[];
        }),
        host.cloudStatus().catch((error: unknown) => {
          host.warn("device_pick.cloud_status_failed", { error: error instanceof Error ? error.message : String(error) });
          return null;
        }),
        chatSessionId
          ? host.ownCloud(chatSessionId).catch((error: unknown) => {
              host.warn("device_pick.own_cloud_failed", { chatSessionId, error: error instanceof Error ? error.message : String(error) });
              return { linux: null, mac: null };
            })
          : { linux: null, mac: null },
        kind === "android"
          ? host.androidHere().catch((error: unknown) => {
              host.warn("device_pick.android_status_failed", { error: error instanceof Error ? error.message : String(error) });
              return null;
            })
          : null,
      ]);
      const self = computers.find((entry) => entry.isSelf);
      return listDevicePlaces({
        kind,
        here: {
          able: kind === "android" ? android !== null : process.platform === "darwin",
          setUp: android !== "not_set_up",
          name: self?.name ?? os.hostname().replace(/\.local$/i, ""),
          machineKey: self?.machineKey ?? host.selfKey(),
        },
        computers,
        cloud,
        ownCloud,
        hostCloudOs: adeCloudComputerOs(),
        // Show the explicit opt-in checkbox ONLY when the user currently has auto-checks OFF for that peer.
        canAlwaysAllowChecks: (machineKey) => {
          if (!settings) return false;
          const settingKey = machineChecksSettingKey(machineKey);
          if (!settingKey) return false;
          return !readMachineChecksSetting(settings.get(ACCOUNT_SCOPE_ALL, settingKey)).allowed;
        },
      });
    })();
    recent.delete(key);
    recent.set(key, { at: Date.now(), places: read });
    if (recent.size > 64) recent.delete(recent.keys().next().value!);
    read.catch(() => recent.delete(key));
    return await read;
  };

  const summary = async (sessionId: string) => (isChatHere(sessionId) ? await chats!.getSessionSummary(sessionId) : null);

  const service = createDevicePickService({
    recheckPeer: host.recheckPeer,
    store,
    places,
    chats: {
      laneOf: (sessionId) => host.session(sessionId)?.laneId?.trim() || null,
      requestChatInput: host.requestChatInput,
      closeStaleCards: (sessionId, kind) => {
        if (isChatHere(sessionId)) chats!.closeStaleDeviceCards(sessionId, kind);
      },
      openCards: (sessionId) => (isChatHere(sessionId) ? chats!.openDeviceCards(sessionId) : []),
      answerCard: async (sessionId, itemId, answers) => {
        await chats!.respondToDaexCard({ sessionId, itemId, decision: answers ? "accept" : "decline", ...(answers ? { answers } : {}) });
      },
      canTell: hasDeviceState,
      tell: (sessionId, note) => chats!.tellAgentAnswer({ sessionId, note }),
      note: (sessionId, note) => chats!.queueAgentNote({ sessionId, note }),
      turnOf: (sessionId) => chats?.getActiveTurnId(sessionId) ?? null,
      titleOf: async (sessionId) => (await summary(sessionId))?.title?.trim() || null,
      isAutomationRun: async (sessionId) => {
        if (host.isTrustedAutomationRun) {
          for (const id of new Set([sessionId, store.rootOf(sessionId)])) {
            const runId = (await summary(id))?.automationRunId;
            if (runId && host.isTrustedAutomationRun(runId)) return true;
          }
          return false;
        }
        for (const id of new Set([sessionId, store.rootOf(sessionId)])) if ((await summary(id))?.automationRunId) return true;
        return false;
      },
      postLine: async (sessionId: string, card: AdeCardPayload) => {
        if (isChatHere(sessionId)) await chats!.emitAdeCard({ sessionId, card });
      },
      lastLine: (sessionId, kind) => (isChatHere(sessionId) ? chats!.getDevicePickLine(sessionId, kind) : null),
      holdOf: (sessionId, kind) => (hasDeviceState(sessionId) ? chats!.getChatDevicePickHold(sessionId, kind) : null),
      saveHold: (sessionId, kind, hold) => {
        if (hasDeviceState(sessionId)) chats!.setChatDevicePickHold(sessionId, kind, hold);
      },
    },
    saveSimulatorModel: (line, modelId) => saveSimulatorModelPick({ prefs, projectId: host.projectId, line, modelId }),
    onAlwaysAllowChecks: async (machineKey) => {
      if (!settings) return;
      const settingKey = machineChecksSettingKey(machineKey);
      if (!settingKey) return;
      // Fail closed: never save checks-allowed for a DAEX Cloud computer or unverified key.
      const verified = host.verifyLocalMachineKey ? await host.verifyLocalMachineKey(machineKey) : false;
      if (!verified) {
        throw new Error("Could not verify that this is one of your own local computers. Try again from Settings › Your computers.");
      }
      const ok = settings.set(ACCOUNT_SCOPE_ALL, settingKey, { allowed: true, updatedAt: new Date().toISOString() });
      if (!ok) throw new Error("Couldn’t save the computer checks setting.");
    },
    track: (action: keyof typeof OUTCOME, kind: DevicePickKind) => captureFeatureUsedAnalytics({
      analytics: host.analytics,
      surface: "api",
      feature: "connections",
      action: action === "changed" ? "device_pick_changed" : `device_pick_${kind}`,
      outcome: OUTCOME[action],
      automatic: action === "asked" || action === "blocked",
    }),
    warn: host.warn,
  });
  chats?.setDevicePickHost?.(service.host);
  return service;
}
