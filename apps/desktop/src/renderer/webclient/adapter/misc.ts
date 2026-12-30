import type {
  CopilotAccountsRemoveArgs,
  CopilotAccountsSetDefaultArgs,
  CopilotAccountsSetWhereArgs,
  CopilotAccountsSignInReadArgs,
  CopilotAccountsSignInStartArgs,
  CopilotGithubAccountsResponse,
  CopilotGithubSignInReadResponse,
  CopilotGithubSignInStartResponse,
  CopilotMachineAccountsSnapshot,
} from "../../../shared/types/copilotAccounts";
import type { BrowserAccountClient } from "../account/client";
import type { WorkToolShowAck, WorkToolShowRequest } from "../../../shared/types/workToolShow";
import { markExpected } from "../../../shared/expectedError";
import { WEB_PASSWORDS_SENTENCE } from "../../../shared/adeCloud/accountCalls";
import type { CtoAccountCopyStatus, CtoAdoptAccountCopyArgs, CtoAdoptAccountCopyResult } from "../../../shared/ctoAccountCopy";
import {
  EMPTY_AGENT_TOOLS_CACHE_SNAPSHOT,
  emptyCtoArchivePage,
  peerToRuntimeDeviceState,
  type AiConfig,
  type CloudAgentArchiveArgs,
  type CloudAgentLaunchArgs,
  type CloudAgentList,
  type CloudAgentListArgs,
  type CloudAgentOpenResult,
  type CloudAgentRef,
  type CtoAttentionState,
  type CtoNeedsSnapshot,
  type CtoSnapshot,
  type CtoMemorySnapshot,
  type CtoPreviewSystemPromptArgs,
  type CtoRefreshContextResult,
  type CtoSystemPromptPreview,
  type CtoUpdateIdentityArgs,
  type CtoUpdateNotesArgs,
  type CtoUpdateOpenWorkArgs,
  type CtoGetSkillArgs,
  type CtoWriteSkillArgs,
  type CtoWriteSkillResult,
  type CtoDeleteSkillArgs,
  type CtoSkillFile,
  type CtoUndoLearnedArgs,
  type CtoUndoLearnedResult,
  type CtoTidyMemoryArgs,
  type CtoTidyMemoryResult,
  type CtoArchiveQuery,
  type CtoArchivePage,
  type CtoRecallArchivedArgs,
  type CtoGetLinearIssuePickerDataResult,
  type NormalizedLinearIssue,
  type CursorAgentUsage,
  type CursorCloudAgentSummary,
  type CursorCloudArtifactDownload,
  type CursorCloudArtifactSummary,
  type CursorCloudCreateRunRequest,
  type CursorCloudCreateRunResult,
  type CursorCloudFleetEvent,
  type CursorCloudFleetResult,
  type CursorCloudFollowUpRequest,
  type CursorCloudFollowUpResult,
  type CursorCloudListAgentsResult,
  type CursorCloudListRunsResult,
  type CursorCloudPullIntoLaneResult,
  type CursorCloudRepository,
  type CursorCloudStreamRunRequest,
  type CursorCloudStreamRunResult,
  type PersonalChatStreamEventsResult,
  type SyncDeviceRuntimeState,
  type SyncRoleSnapshot,
} from "../../../shared/types";
import {
  BUILT_IN_BROWSER_TAB_LIMIT_DEFAULT,
  type BuiltInBrowserStatus,
} from "../../../shared/types/builtInBrowser";
import type { MuseBinaryStatus } from "../../../shared/museBinary";
import type { GetProviderContextInventoryArgs, ProviderContextInventory } from "../../../shared/types/providerContext";
import { WEB_KEYBINDING_DEFINITIONS } from "../../../shared/keybindings";
import { getStoredZoomLevel, zoomFactorForDisplay, zoomFactorForLevel } from "../../lib/zoom";
import { applyHostedWebZoom } from "../../lib/webZoom";
import { chatSessionFromRemoteSummary } from "./infra/chatSessionShape";
import { createBackoffPoller } from "../../lib/backoffPoller";
import { forwardLogToSentry } from "../../../shared/sentry/logBridge";
import { isPageHidden, observePageVisibility } from "../../lib/pageVisibility";
import { appleEndpointReader, createAppleDeviceNamespace } from "./appleDevice";
import { createAndroidDeviceNamespace } from "./androidDevice";
import { createSurfaceStreamMembers } from "./surfaceStream";
import { createComputerUseNamespace } from "./computerUse";
import { createGithubNamespace, githubUnknownStatus } from "./githubStub";
import { createLinearSignInMembers, disconnectLinear, saveLinearKey } from "./linearSignIn";
import { createProviderAccountsNamespace } from "./providerAccounts";
import { scoutAwareToolCommands } from "./scoutToolCommands";
import type { AdapterInfra, AdeNamespace, MiscCall } from "./types";
import { assertProjectCtoScout } from "../../../main/services/bots/botRegistryWrites";
import { codedError, parseCodedErrorMessage } from "../../../shared/codedError";
import { UnsupportedRemoteCommandError } from "./infra/commandCaller";
import { DEFAULT_API_CREDENTIAL_ID, isAntigravityKeyProvider, type AccountProviderKeySummary, type ApiCredentialRemoveResult, type ApiCredentialStoreArgs, type ApiCredentialSummary } from "../../../shared/types/apiCredentials";
import { isAdeCloudTargetId } from "../../../shared/adeCloud/binding";
import { savedChatsMachineKey } from "../../../shared/cloudSavedChats";
import { assertWebMachinePinRoutable, assertWebRuntimePinRoutable, guardPinnedMembers, resolveWebPinScope, type RuntimePinArg, type RuntimePinScope } from "./runtimePinGuard";
import type { ExportHistoryArgs, ExportHistoryResult, ListOperationsArgs, OperationRecord } from "../../../shared/types/git";
import { buildHistoryExport } from "../../../shared/historyExport";
import { triggerBrowserDownload } from "../../lib/transcriptExport";

export type MiscNamespaces = {
  sync: AdeNamespace<"sync">;
  keybindings: AdeNamespace<"keybindings">;
  onboarding: AdeNamespace<"onboarding">;
  modelPicker: AdeNamespace<"modelPicker">;
  ai: AdeNamespace<"ai">;
  apiCredentials: Window["ade"]["apiCredentials"];
  github: AdeNamespace<"github">;
  projectConfig: AdeNamespace<"projectConfig">;
  zoom: AdeNamespace<"zoom">;
  layout: AdeNamespace<"layout">;
  tilingTree: AdeNamespace<"tilingTree">;
  workTools: AdeNamespace<"workTools">;
  rebase: AdeNamespace<"rebase">;
  history: AdeNamespace<"history">;
  cto: NonNullable<Window["ade"]["cto"]>;
  projectSecrets: AdeNamespace<"projectSecrets">;
  transcription: AdeNamespace<"transcription">;
  agentTools: AdeNamespace<"agentTools">;
  cloudAgents: AdeNamespace<"cloudAgents">;
  adeCli: AdeNamespace<"adeCli">;
  devTools: AdeNamespace<"devTools">;
  localhost: AdeNamespace<"localhost">;
  tests: AdeNamespace<"tests">;
  computerUse: AdeNamespace<"computerUse">;
  iosSimulator: AdeNamespace<"iosSimulator">;
  androidEmulator: AdeNamespace<"androidEmulator">;
  builtInBrowser: AdeNamespace<"builtInBrowser">;
  usage: Partial<Window["ade"]["usage"]>;
  providerInstances: AdeNamespace<"providerInstances">;
  automations: AdeNamespace<"automations">;
};

import type {
  OpenCodeOAuthStartResult,
  OpenCodeOAuthStatusEvent,
  OpenCodeProviderAuthMethods,
  OpenCodeAccountActionResult,
  OpenCodeAccountsResult,
  OpenCodeCloudConnectResult,
  PiAuthStatusEvent,
  PiLoginProvider,
  CursorSdkAuthEvent,
  CursorSdkAuthStatus,
  CursorSdkLoginResult,
  AdeUsagePriceOverrides,
  AdeUsageStats,
  UsageSnapshot,
  PinnedProviderToolStatus,
  PinnedToolStatusArgs,
  AntigravitySignInCancelArgs,
  AntigravitySignInCompleteArgs,
  AntigravitySignInStartArgs,
  AntigravitySignInState,
  AgentCliLoginRefArgs,
  AgentCliLoginStartArgs,
  AgentCliLoginStatus,
  AgentCliLoginSubmitCodeArgs,
} from "../../../shared/types";
import { BRAND } from "../../../shared/brand";

/** The web client's answer for the Muse binary actions: nothing known, nothing fetched. */
const MUSE_BINARY_STATUS_UNAVAILABLE: MuseBinaryStatus = {
  state: "missing",
  path: null,
  pinnedVersion: null,
  receivedBytes: null,
  totalBytes: null,
  errorKind: null,
  error: null,
};

export function createMiscNamespaces(
  infra: AdapterInfra,
  accountClient?: Pick<BrowserAccountClient, "copilotGithubRequest" | "getSnapshot">,
): MiscNamespaces {
  const { client, commands, events, localState, state } = infra;

  // A read carries a fallback; a mutation has none — its fallback could never
  // be resolved — so the two shapes stay disjoint at the wrapper too.
  const mutation = { idempotent: false } as const;

  function call<T>(
    action: string,
    args: unknown,
    // Mirror CommandCaller's Fallback<T>: an eager value, or a lazy resolver
    // that may throw/reject (used by must-succeed calls with no offline shape).
    fallback: T | (() => T | Promise<T>),
    idempotent = true,
  ): Promise<T> {
    return idempotent
      ? commands.call<T>(action, asRecord(args), { fallback })
      : commands.call<T>(action, asRecord(args), mutation);
  }

  // A populated command catalog can establish version skew. Before the
  // handshake, or after a null reply, the computer simply hasn't answered.
  async function providerRead<T>(action: string, args: unknown): Promise<T> {
    const unanswered = (): never => { throw codedError("The computer did not answer.", "host_unavailable"); };
    if (!commands.hasAction(action) && !commands.knowsActions()) return unanswered();
    try {
      const result = await commands.call<T>(action, asRecord(args), { authoritative: true, retainLastRead: false, fallback: unanswered });
      return result ?? unanswered();
    } catch (error) {
      if (action === "ai.listProviderApiKeys" && /^Choose Anthropic or OpenAI\.?$/.test(parseCodedErrorMessage(error).message)) {
        throw new UnsupportedRemoteCommandError(action);
      }
      throw error;
    }
  }

  async function saveProviderKey(args: ApiCredentialStoreArgs, pin?: RuntimePinArg): Promise<string | null> {
    assertWebMachinePinRoutable("ai.addProviderApiKey", pin, client);
    // Earlier hosts accepted a replacement but ignored its id and wrote an
    // unused second key. The remove action shipped with id-aware writes.
    if (!commands.hasAction("ai.removeProviderApiKey")) {
      const provider = args.provider;
      if (args.credentialId && args.credentialId !== DEFAULT_API_CREDENTIAL_ID) {
        throw codedError("Update DAEX on that computer to replace a saved key.", "unsupported_action");
      }
      if (provider === "anthropic" || provider === "openai") {
        const rows = await providerRead<ApiCredentialSummary[]>("ai.listProviderApiKeys", { provider });
        if (rows.some(row => row.source === "store" && row.credentialId === DEFAULT_API_CREDENTIAL_ID)) {
          throw codedError("Update DAEX on that computer to replace a saved key.", "unsupported_action");
        }
      }
    }
    const result = await commands.call<{ saved: boolean; credentialId?: string }>("ai.addProviderApiKey", asRecord(args), mutation);
    if (!result?.saved) throw new Error("The computer couldn’t save this key.");
    return result.credentialId ?? null;
  }

  const apiCredentials: Window["ade"]["apiCredentials"] = {
    async testConnection(args, pin) {
      assertWebMachinePinRoutable("ai.testProviderApiKey", pin, client);
      return commands.call("ai.testProviderApiKey", asRecord(args), mutation);
    },
    async setWhere(args, pin) {
      assertWebMachinePinRoutable("ai.setProviderApiKeyWhere", pin, client);
      return commands.call<AccountProviderKeySummary>("ai.setProviderApiKeyWhere", asRecord(args), mutation);
    },
    async saveAccount(args, pin) {
      assertWebMachinePinRoutable("ai.saveAccountProviderApiKey", pin, client);
      return commands.call<AccountProviderKeySummary>("ai.saveAccountProviderApiKey", asRecord(args), mutation);
    },
    async listAccount(pin) {
      assertWebMachinePinRoutable("ai.listAccountProviderApiKeys", pin, client);
      return providerRead<AccountProviderKeySummary[]>("ai.listAccountProviderApiKeys", {});
    },
    async list(args = {}, pin) {
      assertWebMachinePinRoutable("ai.listProviderApiKeys", pin, client);
      return providerRead<ApiCredentialSummary[]>("ai.listProviderApiKeys", args);
    },
    async get({ provider, credentialId = DEFAULT_API_CREDENTIAL_ID }, pin) {
      const rows = await apiCredentials.list({ provider }, pin);
      return rows.find(row => row.provider === provider && row.credentialId === credentialId) ?? null;
    },
    async store(args, pin) {
      const credentialId = await saveProviderKey(args, pin);
      // Legacy hosts can save a single Antigravity key but cannot list it.
      if (isAntigravityKeyProvider(args.provider) && !commands.hasAction("ai.removeProviderApiKey")) return null;
      if (!credentialId) throw new Error("Update DAEX on that computer to confirm which key was saved.");
      return apiCredentials.get({ provider: args.provider, credentialId }, pin);
    },
    async remove({ provider, credentialId = DEFAULT_API_CREDENTIAL_ID, accountOnly }, pin) {
      assertWebMachinePinRoutable("ai.removeProviderApiKey", pin, client);
      const result = await commands.call<ApiCredentialRemoveResult>("ai.removeProviderApiKey", {
        provider, credentialId, ...(accountOnly !== undefined ? { accountOnly } : {}),
      }, mutation);
      return { removed: result?.removed === true, credentialId };
    },
  };

  function syncSnapshot(): SyncRoleSnapshot {
    const status = client.getStatus();
    const now = new Date().toISOString();
    const endpoint = parseEndpoint(status.endpoint);
    const localDevice = {
      deviceId: status.selectedEnvId ?? "ade-web",
      siteId: status.selectedEnvId ?? "ade-web",
      name: typeof navigator === "undefined" ? `${BRAND.NAME} Web` : `${BRAND.NAME} Web (${navigator.platform || "browser"})`,
      platform: "unknown",
      deviceType: "browser",
      createdAt: status.connectedAt ?? now,
      updatedAt: status.lastSeenAt ?? now,
      lastSeenAt: status.lastSeenAt,
      lastHost: endpoint.host,
      lastPort: endpoint.port,
      tailscaleIp: null,
      ipAddresses: [],
      metadata: {},
    };
    const brainStatus = state.getBrainStatus();
    return {
      mode: status.state === "connected" ? "viewer" : "standalone",
      role: "viewer",
      runtimeMode: "viewer",
      runtimeRole: "viewer",
      localDevice,
      currentBrain: (brainStatus?.brain as unknown as SyncRoleSnapshot["currentBrain"]) ?? null,
      currentRuntime: (brainStatus?.runtime as unknown as SyncRoleSnapshot["currentRuntime"]) ?? null,
      clusterState: null,
      bootstrapToken: null,
      pairingPin: null,
      pairingPinConfigured: false,
      runtimeName: status.hostName,
      pairingConnectInfo: null,
      connectedPeers: brainStatus?.connectedPeers ?? [],
      tailnetDiscovery: {
        state: "idle",
        serviceName: "_ade._tcp",
        servicePort: endpoint.port ?? 0,
        target: endpoint.host,
        updatedAt: status.lastSeenAt,
        error: status.error,
        stderr: null,
      },
      client: {
        state: status.state,
        host: endpoint.host,
        port: endpoint.port,
        connectedAt: status.connectedAt,
        lastSeenAt: status.lastSeenAt,
        latencyMs: null,
        syncLag: null,
        lastRemoteDbVersion: 0,
        brainDeviceId: status.hostDeviceId,
        hostDeviceId: status.hostDeviceId,
        hostName: status.hostName,
        error: status.error,
        message: status.error,
        savedDraft: null,
      },
      transferReadiness: { ready: true, blockers: [], survivableState: [] },
      survivableStateText: "",
      blockingStateText: "",
    } as unknown as SyncRoleSnapshot;
  }

  function localSyncSnapshot(): SyncRoleSnapshot {
    const routed = syncSnapshot();
    const now = new Date().toISOString();
    const localDevice = {
      ...routed.localDevice,
      deviceId: "ade-web",
      siteId: "ade-web",
      name: typeof navigator === "undefined" ? `${BRAND.NAME} Web` : `${BRAND.NAME} Web (${navigator.platform || "browser"})`,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      lastHost: null,
      lastPort: null,
    };
    return {
      ...routed,
      mode: "standalone",
      localDevice,
      currentBrain: null,
      currentRuntime: null,
      runtimeName: `${BRAND.NAME} Web`,
      connectedPeers: [],
      tailnetDiscovery: {
        ...routed.tailnetDiscovery,
        state: "disabled",
        servicePort: 0,
        target: null,
        error: null,
      },
      client: {
        ...routed.client,
        state: "disconnected",
        host: null,
        port: null,
        connectedAt: null,
        lastSeenAt: null,
        brainDeviceId: null,
        hostDeviceId: null,
        hostName: null,
        error: null,
        message: null,
      },
    };
  }

  function syncDevices(): SyncDeviceRuntimeState[] {
    const snapshot = syncSnapshot();
    const local = snapshot.localDevice;
    const localRuntime: SyncDeviceRuntimeState = {
      ...local,
      isLocal: true,
      isBrain: false,
      isHost: false,
      connectionState: "self",
      connectedAt: snapshot.client.connectedAt,
      lastAppliedAt: null,
      remoteAddress: snapshot.client.host,
      remotePort: snapshot.client.port,
      latencyMs: snapshot.client.latencyMs,
      syncLag: snapshot.client.syncLag,
    };
    const peers = snapshot.connectedPeers.map((peer) => peerToRuntimeDeviceState(peer, {
      appVersion: peer.appVersion,
      appBuild: peer.appBuild,
      bundleIdentifier: peer.bundleIdentifier,
    }));
    return [localRuntime, ...peers];
  }

  infra.addDispose(
    client.onBrainStatus((payload) => {
      state.setBrainStatus(payload);
      events.emit("syncStatus", { type: "sync-status", snapshot: syncSnapshot() });
    })
  );

  infra.addDispose(
    client.subscribe(() => {
      events.emit("syncStatus", { type: "sync-status", snapshot: syncSnapshot() });
    })
  );

  infra.addDispose(
    events.on("githubInvalidated", async () => {
      if (!events.hasListeners("githubStatusChanged")) return;
      // A computer that is reconnecting, or a project switch, ends the read;
      // the status shown stays until the next invalidation reads it again.
      const status = await call("github.getStatus", {}, githubUnknownStatus()).catch((error: unknown) => {
        forwardLogToSentry("warn", "web.github_status_reread_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      if (status) events.emit("githubStatusChanged", status);
    })
  );

  infra.addDispose(
    events.on("rebaseInvalidated", (event) => {
      events.emit("rebaseEvent", {
        type: "rebase-needs-updated",
        polledAt: event.at,
        needs: [],
      } as never);
    })
  );

  const sync: Record<string, unknown> = {
    getStatus: async () => syncSnapshot(),
    getLocalStatus: async () => localSyncSnapshot(),
    refreshDiscovery: async () => syncSnapshot(),
    listDevices: async () => syncDevices(),
    updateLocalDevice: async (args: unknown) => ({
      ...syncSnapshot().localDevice,
      ...asRecord(args),
      updatedAt: new Date().toISOString(),
    }),
    connectToBrain: async () => syncSnapshot(),
    disconnectFromBrain: async () => syncSnapshot(),
    forgetDevice: async () => syncSnapshot(),
    getTransferReadiness: async () => syncSnapshot().transferReadiness,
    transferBrainToLocal: async () => syncSnapshot(),
    getPin: async () => ({ pin: null }),
    setPin: async () => syncSnapshot(),
    generatePin: async () => syncSnapshot(),
    clearPin: async () => syncSnapshot(),
    getRuntimeName: async () => ({ runtimeName: syncSnapshot().runtimeName }),
    setRuntimeName: async () => syncSnapshot(),
    clearRuntimeName: async () => syncSnapshot(),
    setActiveLanePresence: async (args: unknown) => {
      await call("lanes.presence.announce", args, undefined, false);
    },
    getCloudRelayStatus: async () => ({
      relayWssUrl: "",
      machineKey: "",
      relayUrl: "",
      connected: false,
      activeTunnels: 0,
      relayBridgeValidated: false,
      lastFailureAt: null,
      lastControlOpenAt: null,
      lastBridgeValidationAt: null,
      lastControlError: "unsupported",
      lastError: "unsupported",
    }),
    onEvent: (listener: (event: unknown) => void) => events.on("syncStatus", listener as never),
  };

  const keybindings: Record<string, unknown> = {
    get: async () => ({
      definitions: WEB_KEYBINDING_DEFINITIONS,
      overrides: localState.get("keybindingOverrides", []),
    }),
    set: async (overrides: unknown[]) => {
      localState.set("keybindingOverrides", overrides);
      return { definitions: WEB_KEYBINDING_DEFINITIONS, overrides };
    },
  };

  const onboarding: Record<string, unknown> = {
    getStatus: async () => onboardingStatus(),
    detectDefaults: async () => ({ tools: [], project: state.getProject() }),
    setDismissed: async () => onboardingStatus(),
    complete: async () => onboardingStatus(),
  };

  const modelPicker: Record<string, unknown> = {
    getFavorites: () => call("modelPicker.getFavorites", {}, { favorites: localState.get("modelFavorites", []) }),
    setFavorites: async (favorites: string[]) => {
      localState.set("modelFavorites", favorites);
      return await call("modelPicker.setFavorites", { favorites }, { favorites }, false);
    },
    toggleFavorite: async (modelId: string) => {
      const favorites = new Set(localState.get<string[]>("modelFavorites", []));
      if (favorites.has(modelId)) favorites.delete(modelId);
      else favorites.add(modelId);
      const next = Array.from(favorites);
      localState.set("modelFavorites", next);
      return await call("modelPicker.toggleFavorite", { modelId }, { favorites: next, isFavorite: favorites.has(modelId) }, false);
    },
    getRecents: () => call("modelPicker.getRecents", {}, { recents: localState.get("modelRecents", []) }),
    pushRecent: async (modelId: string) => {
      const recents = [modelId, ...localState.get<string[]>("modelRecents", []).filter((id) => id !== modelId)].slice(0, 12);
      localState.set("modelRecents", recents);
      return await call("modelPicker.pushRecent", { modelId }, { recents }, false);
    },
  };

  // Desktop delivers ai.piAuthStatus over IPC. The web
  // sync protocol has no push channel for runtime-buffered events, but sign-in
  // status transitions land in the shared runtime event buffer, which we can pull
  // (unfiltered and non-destructively — the cursor is client-driven, so this never
  // starves the personal-chats drain) via personalChats.streamEvents. Drain it only
  // while a sign-in is active and re-emit each payload onto the adapter bus, so the
  // onPiAuthStatus subscription becomes live instead of
  // inert. Scoped to active flows to avoid a perpetual background poll.
  const OAUTH_STATUS_POLL_MS = 1_000;
  // A flow with no status for a minute is most likely waiting on the user, so
  // it drains at a slower pace until the next status arrives.
  const OAUTH_STATUS_QUIET_AFTER_MS = 60_000;
  const OAUTH_STATUS_QUIET_POLL_MS = 5_000;
  // Must outlive the longest flow it drains. A Pi device-code sign-in is
  // budgeted at ten minutes host-side, so expiring at five stranded the UI on
  // "Waiting for Pi…" while prompts and the completion event were still coming.
  const OAUTH_STATUS_MAX_MS = 21 * 60_000;
  const AUTH_TERMINAL_STATES: Record<string, Set<string>> = {
    piAuthStatus: new Set(["success", "error"]),
    cursorAuthStatus: new Set(["success", "error", "cancelled", "logged-out"]),
  };
  /** One key per flow, so start, terminal status, and cancel name the same entry. */
  const oauthFlowKey = (kind: string, providerId: string): string => `${kind}:${providerId}`;
  /** Entries come from `oauthFlowKey`, so both flows can drain at once. */
  const oauthActiveProviders = new Set<string>();
  let oauthDrainCursor: number | null = null;
  let oauthDrainTimer: ReturnType<typeof setTimeout> | null = null;
  let oauthDrainInFlight = false;
  /** A cancel landed while a read was in flight: that read's tail reads once more before it stops. */
  let oauthDrainAgain = false;
  let oauthDrainDeadline = 0;
  let oauthLastStatusAt = 0;
  let stopOAuthVisibility: (() => void) | null = null;

  const streamRuntimeEvents = (cursor: number, limit: number): Promise<PersonalChatStreamEventsResult> =>
    commands.call<PersonalChatStreamEventsResult>(
      "personalChats.streamEvents",
      { cursor, limit },
      { fallback: { events: [], nextCursor: cursor, hasMore: false }, idempotent: true, requireProject: false },
    );

  const clearOAuthTimer = (): void => {
    if (oauthDrainTimer != null) clearTimeout(oauthDrainTimer);
    oauthDrainTimer = null;
  };

  const stopOAuthDrain = (): void => {
    clearOAuthTimer();
    stopOAuthVisibility?.();
    stopOAuthVisibility = null;
    oauthDrainCursor = null;
    oauthDrainAgain = false;
    oauthActiveProviders.clear();
  };

  const scheduleOAuthPoll = (): void => {
    // A hidden tab reads nothing. Becoming visible resumes from the same cursor,
    // so statuses that arrived meanwhile still drain in order.
    if (oauthDrainTimer != null || isPageHidden()) return;
    const quiet = Date.now() - oauthLastStatusAt > OAUTH_STATUS_QUIET_AFTER_MS;
    oauthDrainTimer = setTimeout(() => {
      void pollOAuthStatus();
    }, quiet ? OAUTH_STATUS_QUIET_POLL_MS : OAUTH_STATUS_POLL_MS);
  };

  /** Drains now, unless a read is already in flight (it schedules the next one). */
  const resumeOAuthDrain = (): void => {
    if (oauthDrainCursor == null || oauthDrainInFlight) return;
    clearOAuthTimer();
    void pollOAuthStatus();
  };

  const observeOAuthVisibility = (): void => {
    if (stopOAuthVisibility) return;
    stopOAuthVisibility = observePageVisibility({ onHidden: clearOAuthTimer, onVisible: resumeOAuthDrain });
  };

  async function pollOAuthStatus(): Promise<void> {
    oauthDrainTimer = null;
    if (oauthDrainCursor == null || oauthDrainInFlight) return;
    let page: PersonalChatStreamEventsResult;
    oauthDrainInFlight = true;
    try {
      page = await streamRuntimeEvents(oauthDrainCursor, 200);
    } catch {
      oauthDrainInFlight = false;
      if (oauthActiveProviders.size > 0 && Date.now() <= oauthDrainDeadline) scheduleOAuthPoll();
      else stopOAuthDrain();
      return;
    }
    oauthDrainInFlight = false;
    if (oauthDrainCursor == null) return; // torn down mid-poll
    oauthDrainCursor = page.nextCursor;
    for (const event of page.events) {
      if (event.category !== "runtime") continue;
      const payload = event.payload as { kind?: unknown; event?: unknown };
      const kind = typeof payload?.kind === "string" ? payload.kind : "";
      const terminalStates = AUTH_TERMINAL_STATES[kind];
      if (!terminalStates || !payload.event || typeof payload.event !== "object") continue;
      const statusEvent = payload.event as PiAuthStatusEvent | CursorSdkAuthEvent;
      oauthLastStatusAt = Date.now();
      events.emit(kind as never, statusEvent as never);
      if (typeof statusEvent.providerId === "string" && terminalStates.has(statusEvent.state)) {
        oauthActiveProviders.delete(oauthFlowKey(kind, statusEvent.providerId));
      }
    }
    // The cancelled status lands after this page was read, so one more read runs before the drain stops.
    const drainAgain = oauthDrainAgain;
    oauthDrainAgain = false;
    if (drainAgain && Date.now() <= oauthDrainDeadline) {
      void pollOAuthStatus();
      return;
    }
    if (oauthActiveProviders.size === 0 || Date.now() > oauthDrainDeadline) stopOAuthDrain();
    else scheduleOAuthPoll();
  }

  /**
   * A cancelled flow drains once more, so its terminal status still reaches
   * listeners, then stops. Flows without a cancelled terminal state (Pi) would
   * otherwise drain until the deadline. A failed cancel keeps the flow watched,
   * because the host may still be running it.
   */
  const endOAuthFlowAfterCancel = <T>(kind: string, providerId: string, cancel: Promise<T>): Promise<T> =>
    cancel.then((result) => {
      oauthActiveProviders.delete(oauthFlowKey(kind, providerId));
      if (oauthActiveProviders.size === 0) {
        // A read in flight owns the drain: its tail reads once more instead of stopping on an empty set.
        if (oauthDrainInFlight) oauthDrainAgain = true;
        else resumeOAuthDrain();
      }
      return result;
    });

  const startOAuthDrain = async (kind: string, providerId: string): Promise<void> => {
    if (providerId) oauthActiveProviders.add(oauthFlowKey(kind, providerId));
    oauthDrainDeadline = Date.now() + OAUTH_STATUS_MAX_MS;
    oauthLastStatusAt = Date.now();
    observeOAuthVisibility();
    if (oauthDrainCursor == null && oauthDrainTimer == null) {
      // Advance to the buffer tail before the flow emits, so we skip stale
      // statuses left by a prior flow instead of replaying them.
      let cursor = 0;
      for (let i = 0; i < 64; i++) {
        const page = await streamRuntimeEvents(cursor, 1_000);
        cursor = page.nextCursor;
        if (!page.hasMore) break;
      }
      if (oauthDrainCursor == null) oauthDrainCursor = cursor;
    }
    scheduleOAuthPoll();
  };

  infra.addDispose(stopOAuthDrain);

  // An OpenCode sign-in belongs to the controller that started it. The host puts
  // its state in no event feed, so this page asks for it until the sign-in ends.
  type OpenCodeSignInWatch = { deadline: number; lost: number };
  const openCodeSignIns = new Map<string, OpenCodeSignInWatch>();
  const OPENCODE_SIGN_IN_LOST_AFTER = 3;

  const readOpenCodeSignIn = async (providerId: string, watch: OpenCodeSignInWatch): Promise<void> => {
    // Null is an answer here: the computer knows no sign-in of this controller.
    const status = await commands.call<OpenCodeOAuthStatusEvent | null>("ai.opencodeOAuthStatus", { providerId }, {
      authoritative: true,
      retainLastRead: false,
      fallback: unavailableOnHost("The computer did not answer."),
    });
    // Another sign-in for this provider started during the read.
    if (openCodeSignIns.get(providerId) !== watch) return;
    let ended: OpenCodeOAuthStatusEvent | null = status && status.state !== "pending" ? status : null;
    watch.lost = status ? 0 : watch.lost + 1;
    if (watch.lost >= OPENCODE_SIGN_IN_LOST_AFTER) {
      // The computer restarted, so it does not know this sign-in any more.
      ended = { providerId, state: "failed", error: `${BRAND.NAME} lost track of this sign-in. Look at the accounts, then try again.` };
    }
    if (!ended) return;
    openCodeSignIns.delete(providerId);
    events.emit("opencodeOAuthStatus" as never, ended as never);
  };

  const openCodeSignInPoller = createBackoffPoller({
    baseMs: 2_000,
    maxMs: 4_000,
    isActive: () => openCodeSignIns.size > 0,
    read: async () => {
      for (const [providerId, watch] of [...openCodeSignIns]) {
        if (Date.now() > watch.deadline) {
          openCodeSignIns.delete(providerId);
          events.emit("opencodeOAuthStatus" as never, { providerId, state: "timeout" } as never);
          continue;
        }
        // One read that fails must not hold back the others. The next pass asks again.
        await readOpenCodeSignIn(providerId, watch).catch(() => undefined);
      }
      if (openCodeSignIns.size === 0) openCodeSignInPoller.stop();
      return false;
    },
  });
  infra.addDispose(() => {
    openCodeSignIns.clear();
    openCodeSignInPoller.stop();
  });

  // The desktop receives Cursor's fleet event directly from the ingress
  // service. Hosted clients only have the sync command channel, so keep the
  // same event contract with a small, subscriber-scoped poll. It is dormant
  // until a fleet pane is mounted and emits only when the fleet changes.
  const cursorCloudFleetListeners = new Set<(event: CursorCloudFleetEvent) => void>();
  let cursorCloudFleetSnapshot = new Map<string, string>();
  // Identical snapshots back off: the first three polls stay at 2 s, then the
  // interval doubles up to this ceiling. A change or a fleet action resets it.
  const cursorCloudFleetPoller = createBackoffPoller({
    baseMs: 2_000,
    maxMs: 15_000,
    isActive: () => cursorCloudFleetListeners.size > 0,
    read: async () => {
      const result = await call<CursorCloudFleetResult>(
        "ai.cursorCloudFleet",
        { includeArchived: true, limit: 100 },
        { items: [], relayState: "unconfigured", lastEventAt: null, fetchedAt: new Date(0).toISOString() },
      );
      const next = new Map(result.items.map((entry) => [
        entry.agent.agentId,
        JSON.stringify({
          status: entry.runStatus ?? entry.agent.status ?? null,
          summary: entry.agent.summary,
          branch: entry.branch,
          prUrl: entry.prUrl,
          archived: entry.agent.archived === true,
        }),
      ]));
      const previousSize = cursorCloudFleetSnapshot.size;
      const changed = [...next.entries()].find(([agentId, value]) => cursorCloudFleetSnapshot.get(agentId) !== value);
      if (cursorCloudFleetSnapshot.size > 0 && changed) {
        const entry = result.items.find((candidate) => candidate.agent.agentId === changed[0]);
        if (entry) {
          const parsed = JSON.parse(changed[1]) as {
            status?: string | null;
            summary?: string;
            branch?: string | null;
            prUrl?: string | null;
          };
          const event: CursorCloudFleetEvent = {
            agentId: entry.agent.agentId,
            status: parsed.status ?? "unknown",
            summary: parsed.summary ?? entry.agent.summary,
            branchName: parsed.branch ?? entry.branch,
            prUrl: parsed.prUrl ?? entry.prUrl,
            eventId: `web-fleet-${Date.now()}-${entry.agent.agentId}`,
            createdAt: new Date().toISOString(),
          };
          events.emit("cursorCloudFleetEvent", event);
        }
      }
      cursorCloudFleetSnapshot = next;
      return changed !== undefined || next.size !== previousSize;
    },
  });
  const stopCursorCloudFleetPolling = (): void => {
    cursorCloudFleetPoller.stop();
    cursorCloudFleetListeners.clear();
    cursorCloudFleetSnapshot = new Map();
  };
  infra.addDispose(stopCursorCloudFleetPolling);
  const onCursorCloudFleetEvent = (listener: (event: CursorCloudFleetEvent) => void): (() => void) => {
    cursorCloudFleetListeners.add(listener);
    const unsubscribe = events.on("cursorCloudFleetEvent", listener);
    if (cursorCloudFleetListeners.size === 1) cursorCloudFleetPoller.start({ immediate: true });
    return () => {
      unsubscribe();
      cursorCloudFleetListeners.delete(listener);
      if (cursorCloudFleetListeners.size === 0) stopCursorCloudFleetPolling();
    };
  };
  /** Runs after a fleet action settles, so the list shows its effect at once. */
  const afterCursorCloudFleetAction = <T>(action: Promise<T>): Promise<T> =>
    action.finally(() => cursorCloudFleetPoller.kick());

  const ai: Record<string, unknown> = {
    // Pinned in the Electron contract: the AI status describes the machine that
    // answered it, so a pin naming another machine cannot be served from this
    // adapter's single connection.
    getStatus: async (args?: unknown, pin?: RuntimePinArg) => {
      const scope = resolveWebPinScope("ai.getStatus", pin, infra);
      // The host reads only these two flags. `undefined`, `{}` and the
      // all-false form are one request, so the readers that start together
      // (the AI cache, Cloud agents, the model options) share one answer of
      // ~47 KB instead of each sending its own. A plain read keeps its answer
      // for a few seconds; a forced read always asks the host.
      const record = asRecord(args);
      const force = record.force === true;
      const refreshOpenCodeInventory = record.refreshOpenCodeInventory === true;
      return await commands.call(
        scope === "machine" ? "ai.getMachineStatus" : "ai.getStatus",
        {
          ...(force ? { force: true } : {}),
          ...(refreshOpenCodeInventory ? { refreshOpenCodeInventory: true } : {}),
        },
        { fallback: aiStatus(), ...(force || refreshOpenCodeInventory ? {} : { cacheTtlMs: AI_STATUS_SHARED_READ_MS }) },
      );
    },
    // The connected brain answers; offline, or on any failure, `null` means
    // the caller's own logic decides, exactly as on desktop.
    jevDecide: async (request: unknown, pin?: RuntimePinArg) => {
      try {
        assertWebRuntimePinRoutable("ai.jevDecide", pin, infra);
        return await call("ai.jevDecide", request, null);
      } catch {
        return null;
      }
    },
    jevStatus: async (pin?: RuntimePinArg) => {
      try {
        assertWebRuntimePinRoutable("ai.jevStatus", pin, infra);
        return await call("ai.jevStatus", undefined, null);
      } catch {
        return null;
      }
    },
    getOpenCodeRuntimeDiagnostics: async () => ({ installed: false, available: false, diagnostics: [] }),
    isOpenCodeInstalled: async (pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.isOpenCodeInstalled", pin, infra);
      // The host has no such check to ask: only its full status says it
      // (`getStatus`). "Not installed" here would win over that status.
      throw new Error("DAEX Web can't check for OpenCode on its own.");
    },
    // Like the tools cache below: the pinned Muse binary belongs to a desktop
    // install, and the provider settings page that downloads it is hidden on
    // web. Report "not downloaded" and never start a 350 MB fetch from here.
    museBinaryStatus: async (pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.museBinaryStatus", pin, infra);
      return MUSE_BINARY_STATUS_UNAVAILABLE;
    },
    ensureMuseBinary: async (pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.ensureMuseBinary", pin, infra);
      return MUSE_BINARY_STATUS_UNAVAILABLE;
    },
    // The brain this client is connected to owns the chat, so a provider's
    // pinned tool status and its Download/Retry go there. Offline there is
    // nothing to report, so the card shows no download line.
    pinnedToolStatus: async (args: PinnedToolStatusArgs, pin?: RuntimePinArg) => {
      resolveWebPinScope("ai.pinnedToolStatus", pin, infra);
      return await call<PinnedProviderToolStatus | null>("ai.pinnedToolStatus", args, null);
    },
    // A provider page's Initial context window, built by the connected brain
    // on its own machine. There is no "Show in Finder" here: the files are on
    // that machine, not in this browser.
    getProviderContextInventory: async (args: GetProviderContextInventoryArgs, pin?: RuntimePinArg) => {
      // A machine-only binding has no project folder to inventory.
      if (resolveWebPinScope("ai.getProviderContextInventory", pin, infra) === "machine") {
        throw new UnsupportedRemoteCommandError("ai.getProviderContextInventory");
      }
      return providerRead<ProviderContextInventory>("ai.getProviderContextInventory", args);
    },
    pinnedToolDownload: async (args: { provider: string }, pin?: RuntimePinArg) => {
      resolveWebPinScope("ai.pinnedToolDownload", pin, infra);
      return await call<PinnedProviderToolStatus | null>("ai.pinnedToolDownload", args, null, false);
    },
    // Antigravity sign-in runs on the connected brain's machine; the web
    // client is always "another computer", so it shows the URL and the
    // paste field.
    antigravitySignInStatus: async (pin?: RuntimePinArg) => {
      resolveWebPinScope("ai.antigravitySignInStatus", pin, infra);
      return providerRead<AntigravitySignInState>("ai.antigravitySignInStatus", {});
    },
    antigravitySignInStart: async (args: AntigravitySignInStartArgs, pin?: RuntimePinArg) => {
      resolveWebPinScope("ai.antigravitySignInStart", pin, infra);
      return await call<AntigravitySignInState | null>("ai.antigravitySignInStart", { ...args, transport: "paste" }, null, false);
    },
    antigravitySignInComplete: async (args: AntigravitySignInCompleteArgs, pin?: RuntimePinArg) => {
      resolveWebPinScope("ai.antigravitySignInComplete", pin, infra);
      return await call<AntigravitySignInState | null>("ai.antigravitySignInComplete", args, null, false);
    },
    antigravitySignInCancel: async (args: AntigravitySignInCancelArgs, pin?: RuntimePinArg) => {
      resolveWebPinScope("ai.antigravitySignInCancel", pin, infra);
      return await call<AntigravitySignInState | null>("ai.antigravitySignInCancel", args, null, false);
    },
    copilotAccountsList: async (args?: { force?: boolean }, pin?: RuntimePinArg): Promise<CopilotMachineAccountsSnapshot> => {
      // If pinned to an online machine that exposes `ai.copilotAccountsList`,
      // ask it so we also get its local `copilot login` & default selection.
      if (pin && commands.hasAction("ai.copilotAccountsList")) {
        try {
          resolveWebPinScope("ai.copilotAccountsList", pin, infra);
          return await providerRead<CopilotMachineAccountsSnapshot>("ai.copilotAccountsList", args ?? {});
        } catch {
          // Fall through to direct account-directory read (zero-wake safe).
        }
      }
      if (!accountClient) {
        return {
          accounts: [],
          reusableGithubApp: null,
          copilotAppConfigured: false,
          defaultCloudGithubUserId: null,
          defaultGithubUserId: null,
          localCopilotLogin: null,
          localGhLogin: null,
          accountReachable: false,
        };
      }
      let query = "?isCloud=1";
      if (pin) {
        // A web target normally names a saved environment, not its directory key.
        const status = client.getStatus();
        const target = pin.kind === "remote" ? pin.targetId : status.selectedEnvId;
        const savedKey = target && savedChatsMachineKey(target);
        let deviceId = target === status.selectedEnvId ? status.hostDeviceId : null;
        if (target && !isAdeCloudTargetId(target) && !savedKey && !deviceId) {
          const environments = await client.listEnvironments();
          deviceId = environments.find(entry => entry.envId === target)?.hostDeviceId ?? null;
        }
        const machine = accountClient.getSnapshot().machines.find(entry =>
          savedKey ? entry.machineKey === savedKey : deviceId && entry.deviceId === deviceId);
        const cloud = isAdeCloudTargetId(target) || machine?.cloud != null
          || (machine && "isCloud" in machine && machine.isCloud === true);
        if (!cloud) {
          const machineKey = savedKey || machine?.machineKey;
          if (!machineKey) throw codedError("Could not identify the selected computer.", "host_unavailable");
          query = "?machineKey=" + encodeURIComponent(machineKey);
        }
      }
      const response = await accountClient.copilotGithubRequest({
        method: "GET",
        path: `/github/copilot/accounts${query}`,
      });
      if (response.status < 200 || response.status >= 300 || !response.body || typeof response.body !== "object") {
        const msg = (response.body as { error?: { message?: string } } | null)?.error?.message ?? "Couldn't load Copilot accounts.";
        return {
          accounts: [],
          reusableGithubApp: null,
          copilotAppConfigured: false,
          defaultCloudGithubUserId: null,
          defaultGithubUserId: null,
          localCopilotLogin: null,
          localGhLogin: null,
          accountReachable: false,
          error: msg,
        };
      }
      const data = response.body as CopilotGithubAccountsResponse;
      return {
        ...data,
        defaultGithubUserId: null,
        localCopilotLogin: null,
        localGhLogin: null,
        accountReachable: true,
      };
    },
    copilotAccountsReuseGithub: async (): Promise<CopilotGithubAccountsResponse> => {
      if (!accountClient) throw new Error("Sign in to DAEX first.");
      const response = await accountClient.copilotGithubRequest({
        method: "POST",
        path: "/github/copilot/accounts/reuse-github",
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error((response.body as { error?: { message?: string } } | null)?.error?.message ?? "Could not enable connected GitHub account.");
      }
      return response.body as CopilotGithubAccountsResponse;
    },
    copilotAccountsSignInStart: async (args?: CopilotAccountsSignInStartArgs): Promise<CopilotGithubSignInStartResponse> => {
      if (!accountClient) throw new Error("Sign in to DAEX first.");
      const returnTo = args?.returnTo ?? (typeof window !== "undefined" ? window.location.href : undefined);
      const response = await accountClient.copilotGithubRequest({
        method: "POST",
        path: "/github/copilot/sign-in",
        body: { client: args?.client ?? "web", ...(returnTo ? { returnTo } : {}) },
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error((response.body as { error?: { message?: string } } | null)?.error?.message ?? "Could not start GitHub Copilot sign-in.");
      }
      return response.body as CopilotGithubSignInStartResponse;
    },
    copilotAccountsSignInRead: async (args: CopilotAccountsSignInReadArgs): Promise<CopilotGithubSignInReadResponse> => {
      if (!accountClient) throw new Error("Sign in to DAEX first.");
      const response = await accountClient.copilotGithubRequest({
        method: "GET",
        path: `/github/copilot/sign-in/${encodeURIComponent(args.signInId)}`,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error((response.body as { error?: { message?: string } } | null)?.error?.message ?? "Could not read GitHub Copilot sign-in status.");
      }
      return response.body as CopilotGithubSignInReadResponse;
    },
    copilotAccountsSetWhere: async (args: CopilotAccountsSetWhereArgs): Promise<CopilotGithubAccountsResponse> => {
      if (!accountClient) throw new Error("Sign in to DAEX first.");
      const response = await accountClient.copilotGithubRequest({
        method: "PUT",
        path: `/github/copilot/accounts/${args.githubUserId}/where`,
        body: "where" in args ? { where: args.where }
          : { targetKey: args.targetKey, enabled: args.enabled, knownMachineKeys: args.knownMachineKeys },
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error((response.body as { error?: { message?: string } } | null)?.error?.message ?? "Could not update Copilot account scope.");
      }
      return response.body as CopilotGithubAccountsResponse;
    },
    copilotAccountsRemove: async (args: CopilotAccountsRemoveArgs): Promise<CopilotGithubAccountsResponse & { revokedAtGitHub?: boolean }> => {
      if (!accountClient) throw new Error("Sign in to DAEX first.");
      const response = await accountClient.copilotGithubRequest({
        method: "DELETE",
        path: `/github/copilot/accounts/${args.githubUserId}`,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error((response.body as { error?: { message?: string } } | null)?.error?.message ?? "Could not disconnect Copilot account.");
      }
      return response.body as CopilotGithubAccountsResponse & { revokedAtGitHub?: boolean };
    },
    copilotAccountsSetDefault: async (args: CopilotAccountsSetDefaultArgs, pin?: RuntimePinArg): Promise<CopilotMachineAccountsSnapshot> => {
      if (args.isCloud === true) {
        if (!accountClient) throw new Error("Sign in to DAEX first.");
        const response = await accountClient.copilotGithubRequest({
          method: "PUT",
          path: "/github/copilot/default-cloud",
          body: { githubUserId: args.githubUserId },
        });
        if (response.status < 200 || response.status >= 300) {
          throw new Error((response.body as { error?: { message?: string } } | null)?.error?.message ?? "Could not update the default Copilot account on DAEX Cloud.");
        }
        return {
          ...response.body as CopilotGithubAccountsResponse,
          defaultGithubUserId: null,
          localCopilotLogin: null,
          localGhLogin: null,
          accountReachable: true,
        };
      }
      resolveWebPinScope("ai.copilotAccountsSetDefault", pin, infra);
      return await call<CopilotMachineAccountsSnapshot>("ai.copilotAccountsSetDefault", args, () => {
        throw new Error("Could not update the default Copilot account on that computer.");
      }, false);
    },
    // An agent CLI's sign-in runs on the connected brain's machine; the web
    // client shows its link, code and paste field. A status read has no
    // offline shape: a sign-in the brain cannot report is an error.
    cliLoginStart: async (args: AgentCliLoginStartArgs, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.cliLoginStart", pin, infra);
      return await call<AgentCliLoginStatus>("ai.cliLoginStart", args.provider === "grok" ? { ...args, deviceAuth: true } : args, () => {
        throw new Error("The sign-in could not be started on that machine.");
      }, false);
    },
    cliLoginStatus: async (args: AgentCliLoginRefArgs, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.cliLoginStatus", pin, infra);
      return await call<AgentCliLoginStatus>("ai.cliLoginStatus", args, () => {
        throw new Error("The sign-in's status could not be read from that machine.");
      });
    },
    cliLoginSubmitCode: async (args: AgentCliLoginSubmitCodeArgs, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.cliLoginSubmitCode", pin, infra);
      return await call<AgentCliLoginStatus>("ai.cliLoginSubmitCode", args, () => {
        throw new Error("The code could not be sent to that machine.");
      }, false);
    },
    cliLoginCancel: async (args: AgentCliLoginRefArgs, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.cliLoginCancel", pin, infra);
      return await call<AgentCliLoginStatus>("ai.cliLoginCancel", args, () => {
        throw new Error("The sign-in could not be cancelled on that machine.");
      }, false);
    },
    // The Muse provider page (and its Settings host) is desktop-only, like the
    // binary download above.
    museSettings: async (_args: unknown, pin?: RuntimePinArg): Promise<never> => {
      assertWebRuntimePinRoutable("ai.museSettings", pin, infra);
      throw new Error(`Muse Code settings are available in the ${BRAND.NAME} desktop app.`);
    },
    museSettingsClose: async (_args: unknown, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("ai.museSettingsClose", pin, infra);
      return { ok: true as const };
    },
    // The pinned-tools cache is a property of the machine running the desktop
    // app, so a web client has no cache of its own to report and no business
    // kicking a 300 MB fetch on someone else's disk. An empty snapshot is the
    // honest answer: `fetching: false` and no tools, which onboarding renders
    // as the plain detected/not-detected treatment.
    getToolsCache: async () => EMPTY_AGENT_TOOLS_CACHE_SNAPSHOT,
    ensureToolsCache: async () => EMPTY_AGENT_TOOLS_CACHE_SNAPSHOT,
    onToolsCacheEvent: () => () => {},
    getProviderMachineSettings: async (pin?: RuntimePinArg) => {
      assertWebMachinePinRoutable("ai.getProviderMachineSettings", pin, client);
      return commands.call("ai.getProviderMachineSettings", {}, { fallback: () => { throw new Error("Machine settings unavailable."); } });
    },
    setProviderMachineSettings: async (args: unknown, pin?: RuntimePinArg) => {
      assertWebMachinePinRoutable("ai.setProviderMachineSettings", pin, client);
      return commands.call("ai.setProviderMachineSettings", asRecord(args), mutation);
    },
    listClaudeApiKeys: async (pin?: RuntimePinArg) => {
      assertWebMachinePinRoutable("ai.listClaudeApiKeys", pin, client);
      return commands.call("ai.listClaudeApiKeys", {}, { fallback: () => { throw new Error("Key summaries unavailable."); } });
    },
    listProviderApiKeys: (provider: string, pin?: RuntimePinArg) => apiCredentials.list({ provider }, pin),
    addProviderApiKey: async (args: ApiCredentialStoreArgs, pin?: RuntimePinArg) => {
      await saveProviderKey(args, pin);
    },
    // The legacy single-key replacement is desktop-only.
    storeApiKey: async () => {
      throw new Error(`Saving this API key is only available in the ${BRAND.NAME} desktop app on that machine.`);
    },
    deleteApiKey: async (provider: string) => {
      await call("ai.deleteApiKey", { provider }, undefined, false);
    },
    listApiKeys: async () => [],
    verifyApiKey: async () => ({ ok: false, error: "unsupported" }),
    verifyProviderSignIn: async (args: { provider: string }, pin?: RuntimePinArg) => {
      assertWebMachinePinRoutable("ai.verifyProviderSignIn", pin, client);
      return commands.call("ai.verifyProviderSignIn", args, mutation);
    },
    updateConfig: async (config: Partial<AiConfig>) => {
      await call("ai.updateConfig", config, undefined, false);
    },
    // The host's own answer, or an error: an empty list from a computer that
    // can't answer reads as "no way to sign in" and "no accounts".
    opencodeAuthMethods: () =>
      providerRead<{ methods: OpenCodeProviderAuthMethods }>("ai.opencodeAuthMethods", undefined),
    // Starting an OAuth flow has no meaningful offline fallback shape, so let it
    // reject when the host is unreachable rather than resolving to a fake result.
    opencodeOAuthStart: async (args: unknown) => {
      const providerId = oauthProviderId(args);
      const started = await call<OpenCodeOAuthStartResult>(
        "ai.opencodeOAuthStart",
        args,
        unavailableOnHost("OpenCode sign-in is unavailable in the web client while offline"),
        false,
      );
      // A refused start has no sign-in to watch.
      if (providerId && !started.error && !started.blockers?.length) {
        openCodeSignIns.set(providerId, { deadline: Date.now() + OAUTH_STATUS_MAX_MS, lost: 0 });
        openCodeSignInPoller.start();
        openCodeSignInPoller.resetBackoff();
      }
      return started;
    },
    opencodeOAuthCancel: async (args: unknown) => {
      const providerId = oauthProviderId(args);
      // A cancel that fails leaves the sign-in open on the host, so the poll goes on.
      await call<void>("ai.opencodeOAuthCancel", args, undefined, false);
      const watch = openCodeSignIns.get(providerId);
      if (!watch) return;
      // The approval can be faster than the cancel: the last state tells which one won.
      await readOpenCodeSignIn(providerId, watch).catch(() => undefined);
      if (openCodeSignIns.get(providerId) === watch) openCodeSignIns.delete(providerId);
      if (openCodeSignIns.size === 0) openCodeSignInPoller.stop();
    },
    setOpencodeProviderKey: (args: unknown) =>
      call<{ ok: boolean; error?: string }>(
        "ai.setOpencodeProviderKey",
        args,
        { ok: false, error: "OpenCode provider keys are unavailable in the web client while offline" },
        false,
      ),
    clearOpencodeProviderKey: (args: unknown) =>
      call<{ ok: boolean; error?: string }>(
        "ai.clearOpencodeProviderKey",
        args,
        { ok: false, error: "OpenCode provider keys are unavailable in the web client while offline" },
        false,
      ),
    opencodeAccounts: async (args: unknown, pin?: RuntimePinArg) => {
      assertWebMachinePinRoutable("ai.opencodeAccounts", pin, client);
      return providerRead<OpenCodeAccountsResult>("ai.opencodeAccounts", args);
    },
    opencodeAccountActivate: (args: unknown) =>
      call<OpenCodeAccountActionResult>(
        "ai.opencodeAccountActivate",
        args,
        { ok: false, error: "OpenCode accounts are unavailable in the web client while offline" },
        false,
      ),
    opencodeAccountRename: (args: unknown) =>
      call<OpenCodeAccountActionResult>(
        "ai.opencodeAccountRename",
        args,
        { ok: false, error: "OpenCode accounts are unavailable in the web client while offline" },
        false,
      ),
    opencodeAccountRemove: (args: unknown) =>
      call<OpenCodeAccountActionResult>(
        "ai.opencodeAccountRemove",
        args,
        { ok: false, error: "OpenCode accounts are unavailable in the web client while offline" },
        false,
      ),
    opencodeCloudConnect: (args: unknown) =>
      call<OpenCodeCloudConnectResult>(
        "ai.opencodeCloudConnect",
        args,
        { ok: false, error: "OpenCode cloud logins are unavailable in the web client while offline" },
        false,
      ),
    refreshModelsDev: () =>
      call<{ lastFetchedAt: number | null }>("ai.refreshModelsDev", undefined, { lastFetchedAt: null }),
    onOpencodeOAuthStatus: (cb: (status: OpenCodeOAuthStatusEvent) => void) =>
      events.on("opencodeOAuthStatus" as never, cb as never),
    piLoginProviders: () => call<PiLoginProvider[]>("ai.piLoginProviders", undefined, []),
    // Pi's sign-in blocks on prompts that only the host can answer, so an
    // offline web client has no honest fallback shape here either.
    piLoginStart: async (args: unknown) => {
      const providerId = oauthProviderId(args);
      await startOAuthDrain("piAuthStatus", providerId);
      try {
        return await call<{ ok: boolean; error?: string }>(
          "ai.piLoginStart",
          args,
          unavailableOnHost("Pi sign-in is unavailable in the web client while offline"),
          false,
        );
      } catch (error) {
        if (providerId) oauthActiveProviders.delete(oauthFlowKey("piAuthStatus", providerId));
        if (oauthActiveProviders.size === 0) stopOAuthDrain();
        throw error;
      }
    },
    piLoginSubmit: (args: unknown) =>
      call<{ ok: boolean; error?: string }>(
        "ai.piLoginSubmit",
        args,
        { ok: false, error: "Pi sign-in is unavailable in the web client while offline" },
        false,
      ),
    piLoginCancel: (args: unknown) =>
      endOAuthFlowAfterCancel(
        "piAuthStatus",
        oauthProviderId(args),
        call<void>("ai.piLoginCancel", args, undefined, false),
      ),
    onPiAuthStatus: (cb: (status: PiAuthStatusEvent) => void) =>
      events.on("piAuthStatus" as never, cb as never),
    cursorAuthStatus: () =>
      call<CursorSdkAuthStatus>("ai.cursorAuthStatus", undefined, {
        sdkStatus: "logged-out",
        adeKeyPresent: false,
        loginInProgress: false,
      }),
    cursorAuthLogin: async () => {
      await startOAuthDrain("cursorAuthStatus", "cursor");
      try {
        return await call<CursorSdkLoginResult>(
          "ai.cursorAuthLogin",
          undefined,
          unavailableOnHost("Cursor sign-in is unavailable in the web client while offline"),
          false,
        );
      } catch (error) {
        oauthActiveProviders.delete(oauthFlowKey("cursorAuthStatus", "cursor"));
        if (oauthActiveProviders.size === 0) stopOAuthDrain();
        throw error;
      }
    },
    cursorAuthLogout: () =>
      call<{ ok: boolean; error?: string }>(
        "ai.cursorAuthLogout",
        undefined,
        { ok: false, error: "Cursor sign-out is unavailable in the web client while offline" },
        false,
      ),
    cursorAuthCancel: () =>
      endOAuthFlowAfterCancel("cursorAuthStatus", "cursor", call<void>("ai.cursorAuthCancel", undefined, undefined, false)),
    onCursorAuthStatus: (cb: (status: CursorSdkAuthEvent) => void) =>
      events.on("cursorAuthStatus" as never, cb as never),
    cursorCloudListRepositories: (args?: { refresh?: boolean }) =>
      call<CursorCloudRepository[]>("ai.listCursorCloudRepositories", args ?? {}, [], true),
    cursorCloudListAgents: (args?: { includeArchived?: boolean; limit?: number; cursor?: string | null }) =>
      call<CursorCloudListAgentsResult>(
        "ai.listCursorCloudAgents",
        args ?? {},
        { items: [] },
      ),
    cursorCloudListRuns: (args: { agentId: string; limit?: number; cursor?: string | null }) =>
      call<CursorCloudListRunsResult>("ai.listCursorCloudRuns", args, { items: [] }),
    cursorCloudCreateRun: (args: CursorCloudCreateRunRequest) =>
      afterCursorCloudFleetAction(call<CursorCloudCreateRunResult>(
        "ai.createCursorCloudRun",
        args,
        unavailableOnHost("Cursor Cloud launches are unavailable while the host is offline."),
        false,
      )),
    cursorCloudGetLaneSecretNames: (laneId: string) =>
      call<string[]>("ai.getCursorCloudLaneSecretNames", { laneId }, []),
    cursorCloudArchiveAgent: (agentId: string) =>
      afterCursorCloudFleetAction(call<void>("ai.archiveCursorCloudAgent", { agentId }, unavailableOnHost("Cursor Cloud archive is unavailable while the host is offline."), false)),
    cursorCloudUnarchiveAgent: (agentId: string) =>
      afterCursorCloudFleetAction(call<void>("ai.unarchiveCursorCloudAgent", { agentId }, unavailableOnHost("Cursor Cloud unarchive is unavailable while the host is offline."), false)),
    cursorCloudDeleteAgent: (agentId: string) =>
      afterCursorCloudFleetAction(call<void>("ai.deleteCursorCloudAgent", { agentId }, unavailableOnHost("Cursor Cloud delete is unavailable while the host is offline."), false)),
    cursorCloudGetAgent: (agentId: string) =>
      call<CursorCloudAgentSummary | null>("ai.getCursorCloudAgent", { agentId }, null),
    cursorCloudGetUsage: (args: { agentId: string; runId?: string | null }) =>
      call<CursorAgentUsage>("ai.getCursorAgentUsage", args, { agentId: args.agentId, runId: args.runId ?? null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null, reasoningTokens: null, cost: null }),
    cursorCloudStreamRun: (args: CursorCloudStreamRunRequest) =>
      call<CursorCloudStreamRunResult>("ai.cursorCloudStreamRun", args, unavailableOnHost("Cursor Cloud streaming is unavailable while the host is offline."), false),
    cursorCloudCancelRun: (args: { agentId: string; runId: string }) =>
      afterCursorCloudFleetAction(call<void>("ai.cancelCursorCloudRun", args, unavailableOnHost("Cursor Cloud cancellation is unavailable while the host is offline."), false)),
    cursorCloudFollowUp: (args: CursorCloudFollowUpRequest) =>
      afterCursorCloudFleetAction(call<CursorCloudFollowUpResult>("ai.cursorCloudFollowUp", args, unavailableOnHost("Cursor Cloud follow-up is unavailable while the host is offline."), false)),
    cursorCloudListArtifacts: (agentId: string) =>
      call<CursorCloudArtifactSummary[]>("ai.listCursorCloudArtifacts", { agentId }, []),
    cursorCloudDownloadArtifact: (args: { agentId: string; path: string }) =>
      call<CursorCloudArtifactDownload>("ai.downloadCursorCloudArtifact", args, unavailableOnHost("Cursor Cloud artifacts are unavailable while the host is offline."), false),
    cursorCloudOpenChat: (args: unknown) =>
      call("ai.openCursorCloudChat", args, unavailableOnHost("Opening a Cursor Cloud chat is unavailable in the web client while offline"), false),
    cursorCloudWatchMirror: (args: unknown) =>
      call("ai.watchCursorCloudMirror", args, undefined, false),
    cursorCloudFleet: (args?: { includeArchived?: boolean; limit?: number }) =>
      call<CursorCloudFleetResult>("ai.cursorCloudFleet", args ?? {}, { items: [], relayState: "unconfigured", lastEventAt: null, fetchedAt: new Date(0).toISOString() }),
    cursorCloudPullIntoLane: (agentId: string) =>
      call<CursorCloudPullIntoLaneResult>("ai.cursorCloudPullIntoLane", { agentId }, unavailableOnHost("Pulling a Cursor Cloud branch requires the host desktop."), false),
    cursorCloudResolveLane: (agentId: string) =>
      call<{ laneId: string; laneName: string; created: boolean }>("ai.cursorCloudResolveLane", { agentId }, unavailableOnHost("Resolving a Cursor Cloud lane requires the host desktop."), false),
    cursorCloudStopRun: (agentId: string) =>
      afterCursorCloudFleetAction(call<{ stopped: boolean }>("ai.cursorCloudStopRun", { agentId }, unavailableOnHost("Stopping a Cursor Cloud run is unavailable while the host is offline."), false)),
    onCursorCloudFleetEvent,
  };

  const projectConfig: Record<string, unknown> = {
    get: async (pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("projectConfig.get", pin, infra);
      return await call("projectConfig.get", {}, projectConfigSnapshot(state.getProject()?.rootPath ?? ""));
    },
    validate: async () => projectConfigSnapshot(state.getProject()?.rootPath ?? "").validation,
    // A snapshot fallback here would echo the settings back as if they were
    // stored: Settings renders "Saved" and the write is gone. Fail loudly
    // instead when the host has no descriptor for it.
    save: (candidate: unknown) => call<Record<string, unknown>>(
      "projectConfig.save",
      { candidate },
      unavailableOnHost(`That machine is running an older ${BRAND.NAME} that can't save these settings.`),
      false,
    ),
    // A fallback snapshot would hide the notice without answering it, so a
    // host without the command fails loudly.
    resolveAccountSettingNotice: async (args: { key: string; choice: "use_local" | "keep" }, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("projectConfig.resolveAccountSettingNotice", pin, infra);
      return await call(
        "projectConfig.resolveAccountSettingNotice",
        { key: args.key, choice: args.choice },
        unavailableOnHost(`That machine is running an older ${BRAND.NAME} that can't answer this notice.`),
        false,
      );
    },
    diffAgainstDisk: async () => ({
      sharedChanged: false,
      localChanged: false,
      sharedHash: "",
      localHash: "",
    }),
  };

  const zoom = createZoomNamespace(infra);
  const localNamespaces = createLocalPersistenceNamespaces(localState);

  const rebase: Record<string, unknown> = {
    scanNeeds: () => call("rebase.scanNeeds", {}, []),
    // No offline answer: "no need" would read as "no conflicts".
    getNeed: async (laneId: string, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("rebase.getNeed", pin, infra);
      return call("rebase.getNeed", { laneId }, () => {
        throw new Error("Couldn't check for conflicts.");
      });
    },
    onEvent: (listener: (event: unknown) => void) => events.on("rebaseEvent", listener as never),
  };

  const history: Record<string, unknown> = {
    listOperations: async (args?: ListOperationsArgs, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("history.listOperations", pin, infra);
      return await call<OperationRecord[]>("history.listOperations", args, []);
    },
    exportOperations: async (
      args: ExportHistoryArgs,
      pin?: RuntimePinArg,
    ): Promise<ExportHistoryResult> => {
      assertWebRuntimePinRoutable("history.exportOperations", pin, infra);
      const status = args.status;
      const listArgs: ListOperationsArgs = {
        ...(typeof args.laneId === "string" ? { laneId: args.laneId } : {}),
        ...(typeof args.kind === "string" ? { kind: args.kind } : {}),
        ...(typeof status === "string" && status !== "all" ? { status } : {}),
        limit: typeof args.limit === "number" ? args.limit : 1000,
      };
      const rows = await call<OperationRecord[]>("history.listOperations", listArgs, () => {
        throw new Error("History export is unavailable on this machine.");
      });
      const filteredRows = status && status !== "all"
        ? rows.filter((row) => row.status === status)
        : rows;
      const exportedAt = new Date().toISOString();
      const project = state.getProject();
      const format = args.format === "csv" ? "csv" : "json";
      const { content, fileName } = buildHistoryExport({
        format,
        rows: filteredRows,
        exportedAt,
        project: { rootPath: project?.rootPath ?? "", displayName: project?.displayName ?? BRAND.NAME },
        filters: { laneId: listArgs.laneId, kind: listArgs.kind, status },
      });
      triggerBrowserDownload(fileName, content, format === "json" ? "application/json" : "text/csv");
      return {
        cancelled: false,
        savedPath: fileName,
        bytesWritten: new TextEncoder().encode(content).byteLength,
        exportedAt,
        rowCount: filteredRows.length,
        format,
      };
    },
  };

  return {
    sync: sync as AdeNamespace<"sync">,
    keybindings: keybindings as AdeNamespace<"keybindings">,
    onboarding: onboarding as AdeNamespace<"onboarding">,
    modelPicker: modelPicker as AdeNamespace<"modelPicker">,
    ai: ai as AdeNamespace<"ai">,
    apiCredentials,
    github: guardPinnedMembers(createGithubNamespace({
      call,
      onStatusChanged: (listener) => events.on("githubStatusChanged", listener as never),
    }), "github", { detectRepo: 0, listRepoAutolinks: 1, createRepoAutolink: 1, setAccountCredentialOnComputer: 1 }, infra) as AdeNamespace<"github">,
    projectConfig: projectConfig as AdeNamespace<"projectConfig">,
    zoom: zoom as AdeNamespace<"zoom">,
    layout: localNamespaces.layout as AdeNamespace<"layout">,
    tilingTree: localNamespaces.tilingTree as AdeNamespace<"tilingTree">,
    workTools: createWorkToolsNamespace(infra),
    rebase: rebase as AdeNamespace<"rebase">,
    history: history as AdeNamespace<"history">,
    cto: createCtoNamespace(call, infra, commands),
    projectSecrets: createProjectSecretsNamespace(),
    transcription: createTranscriptionNamespace(),
    agentTools: { detect: async () => [] } as AdeNamespace<"agentTools">,
    cloudAgents: {
      list: (args: CloudAgentListArgs) =>
        call<CloudAgentList>("ai.listCloudAgents", args, {
          provider: args.provider,
          items: [],
          fetchedAt: new Date(0).toISOString(),
          capabilities: { stop: false, archive: false, vmShell: false, web: false },
          unavailableReason: `Cloud agents are unavailable: the host is offline or runs an older ${BRAND.NAME}.`,
          models: [],
        }),
      open: (args: CloudAgentRef) =>
        call<CloudAgentOpenResult>("ai.openCloudAgent", args, unavailableOnHost("Opening a cloud agent requires the host desktop."), false),
      stop: (args: CloudAgentRef) =>
        call<{ stopped: true }>("ai.stopCloudAgent", args, unavailableOnHost("Stopping a cloud agent requires the host desktop."), false),
      archive: (args: CloudAgentArchiveArgs) =>
        call<{ archived: boolean }>("ai.archiveCloudAgent", args, unavailableOnHost("Archiving a cloud agent requires the host desktop."), false),
      launch: (args: CloudAgentLaunchArgs) =>
        call<CloudAgentOpenResult>("ai.launchCloudAgent", args, unavailableOnHost("Launching a cloud agent requires the host desktop."), false),
    },
    adeCli: ({
      getStatus: async () => ({ installed: false, path: null, version: null }),
      installForUser: async () => ({ installed: false, path: null, error: "unsupported" }),
    } as unknown as AdeNamespace<"adeCli">),
    devTools: ({ detect: async () => ({ tools: [] }) } as unknown as AdeNamespace<"devTools">),
    localhost: { probePort: async () => false } as AdeNamespace<"localhost">,
    tests: createTestStubs() as AdeNamespace<"tests">,
    computerUse: createComputerUseNamespace(infra),
    iosSimulator: guardPinnedMembers(createAppleDeviceNamespace(call, appleEndpointReader(client)),
      "iosSimulator", { controlGrant: 1, clearSpendConsent: 1, getPlanPreferences: 1, setPlanPreference: 1, clearPlanPreference: 1 }, infra),
    androidEmulator: createAndroidDeviceNamespace(call, appleEndpointReader(client)),
    builtInBrowser: {
      ...createNativeUnavailableNamespace(),
      // `getStatus` is the one member of this namespace whose *shape* is load
      // bearing: the Work tools pane and the corner card treat the browser as a
      // read-only tool and call it on the web client too, then read
      // `status.tabs`. A bare `{ supported: false }` handed them `undefined`
      // and crashed the Work tab on render, so the unavailable answer is a real
      // `BuiltInBrowserStatus` that happens to describe an empty browser.
      getStatus: async () => unsupportedBuiltInBrowserStatus(),
      // Dev-server discovery reads this machine's PTY output. A phone or a web
      // tab has none, so the honest answer is an empty list rather than the
      // desktop's — the launchpad simply shows no chips.
      getDevServers: async () => ({ servers: [] }),
      loginImport: createLoginImportUnavailableStub(),
      // The stub implements the handful of members the web client actually
      // reaches for; the rest of the namespace is deliberately absent so a
      // caller that needs it feature-detects instead of getting a fake.
    } as unknown as AdeNamespace<"builtInBrowser">,
    usage: createUsageStubs(call, infra),
    providerInstances: createProviderAccountsNamespace(call, pin => assertWebMachinePinRoutable("providerInstances.list", pin, client)),
    automations: createAutomationStubs(call, infra) as AdeNamespace<"automations">,
  };
}

/**
 * Read-only Work tools-pane mirror for the hosted web client.
 *
 * The browser and App Control panes cannot run here — they need a
 * `WebContentsView` and a CDP connection to a local app — so the web client
 * shows what the desktop is doing instead of pretending to offer it.
 * `setActiveTool` is a deliberate no-op: publishing an active tool is the
 * privilege of the surface that actually has one open, and a web tab echoing
 * its own picker would overwrite the desktop's truth on every phone.
 */
function createWorkToolsNamespace(infra: AdapterInfra): AdeNamespace<"workTools"> {
  const { client, commands, state } = infra;
  // The same calls for a lane's tools and, through its home's bots scope, a scout's.
  const tools = scoutAwareToolCommands(infra);
  const call = <T>(action: string, args: unknown, fallback: T): Promise<T> => tools.call<T>(action, asRecord(args), { fallback });
  const listeners = new Map<(request: WorkToolShowRequest) => void, string>();
  let live: { projectId: string; subscriptionId: string; off: () => void } | null = null;

  function detach() {
    if (!live) return;
    const { projectId, subscriptionId, off } = live;
    live = null;
    off();
    if (client.getStatus().state === "connected") {
      void client.sendCommand("workTools.unsubscribeShow", { subscriptionId }, { projectId }).catch(() => {});
    }
  }

  function reconcile() {
    const projectId = state.getProjectId();
    if (client.getStatus().state !== "connected" || !projectId || ![...listeners.values()].includes(projectId)
      || !["subscribeShow", "unsubscribeShow", "acknowledgeShow"].every((name) => commands.hasAction(`workTools.${name}`))) {
      detach();
      return;
    }
    if (live?.projectId === projectId) return;
    detach();
    const subscriptionId = crypto.randomUUID();
    const off = client.onShowRequest(projectId, subscriptionId, (request) => {
      if (state.getProjectId() !== projectId) return;
      for (const [listener, project] of listeners) {
        if (project === projectId) listener(request);
      }
    });
    live = { projectId, subscriptionId, off };
    void commands.call("workTools.subscribeShow", { subscriptionId }, { idempotent: false }).catch(() => {
      if (live?.subscriptionId === subscriptionId) detach();
    });
  }
  infra.addDispose(client.subscribe(reconcile));
  infra.addDispose(infra.events.on("projectBoundary", reconcile));
  infra.addDispose(infra.events.on("projectChanged", reconcile));
  infra.addDispose(() => { listeners.clear(); detach(); });

  return {
    getLaneState: (laneId: string) => call("workTools.getLaneState", { laneId }, null),
    setActiveTool: async () => {},
    readObservationPreview: (observationPath: string) =>
      call("workTools.readObservationPreview", { path: observationPath }, null),
    onShowRequest: (listener: (request: WorkToolShowRequest) => void, pin) => {
      assertWebRuntimePinRoutable("workTools.onShowRequest", pin, infra);
      const project = state.getProjectId();
      if (!project) return () => {};
      listeners.set(listener, project);
      reconcile();
      return () => { listeners.delete(listener); reconcile(); };
    },
    acknowledgeShow: async (ack: WorkToolShowAck, pin) => {
      assertWebRuntimePinRoutable("workTools.acknowledgeShow", pin, infra);
      if (!live || live.projectId !== state.getProjectId()) return { ok: false };
      return commands.call<{ ok: boolean }>("workTools.acknowledgeShow",
        { ...ack, subscriptionId: live.subscriptionId }, { idempotent: false });
    },
    // Watching (and driving) a browser tab on the connected machine, through
    // the same commands the phone uses. A viewer that is not a controller
    // still reads frames; its input and layout size are refused there.
    readBrowserTabFrame: (args: unknown) => call("workTools.readBrowserTabFrame", args, null),
    sendBrowserTabInput: (args: unknown) => call("workTools.sendBrowserTabInput", args, { ok: false }),
    ...createSurfaceStreamMembers(tools, appleEndpointReader(client)),
    noteWatching: async (_pin: unknown, tool?: string) => { await call("workTools.noteWatching", { tool }, null); },
    // Take over and hand back, through the same commands the phone uses. The
    // web client hears a hold change through the chat's hand-off card, so it
    // subscribes to no runtime stream here.
    listHolds: (args: unknown) => call("workTools.listHolds", args, { holds: [] }),
    takeOver: (args: unknown) => call("workTools.takeOver", args, null),
    handBack: (args: unknown) => call("workTools.handBack", args, null),
    onHoldChanged: () => () => {},
    // The web client has no browser to light up.
    listDevServers: async () => ({ servers: [] }),
    onDevServer: () => () => {},
  } as AdeNamespace<"workTools">;
}

function createZoomNamespace(infra: AdapterInfra): Record<string, unknown> {
  const { localState } = infra;
  // AppShell re-applies the stored level on mount; doing it at install too means
  // a reload paints at the user's zoom instead of flashing 100% first.
  applyHostedWebZoom(zoomFactorForDisplay(getStoredZoomLevel()));
  return {
    getLevel: () => localState.get("zoomLevel", 0),
    setLevel: (level: number) => {
      localState.set("zoomLevel", level);
      applyHostedWebZoom(zoomFactorForLevel(level));
    },
    getFactor: () => zoomFactorForLevel(localState.get("zoomLevel", 0)),
    onCommand: () => () => {},
  };
}

function createLocalPersistenceNamespaces(localState: AdapterInfra["localState"]): Pick<MiscNamespaces, "layout" | "tilingTree"> {
  return {
    layout: {
      get: async (layoutId: string) => localState.get(`layout:${layoutId}`, null),
      set: async (layoutId: string, layout: unknown) => {
        localState.set(`layout:${layoutId}`, layout);
      },
    } as AdeNamespace<"layout">,
    tilingTree: {
      get: async (layoutId: string) => localState.get(`tilingTree:${layoutId}`, null),
      set: async (layoutId: string, tree: unknown) => {
        localState.set(`tilingTree:${layoutId}`, tree);
      },
    } as AdeNamespace<"tilingTree">,
  };
}


// Wired method-by-method on purpose. The browser may sign in to Linear, save a
// key and disconnect (`linearSignIn.ts`); the host takes the last two only from
// the person's own phone or browser. The agent and issue-tracker actions below
// use their scoped action domains, whose policy explicitly controls their reads
// and writes.
// The CTO page passes its home machine's pin (preload/global.d.ts `cto`): a
// pin naming another machine must refuse, not read or create a CTO session on
// this one. Values are the pin's argument position.
const CTO_PINNED_MEMBER_ARG_INDEX: Record<string, number> = {
  getState: 1,
  ensureSession: 1,
  refreshContext: 0,
  updateIdentity: 1,
  getMemory: 0,
  updateNotes: 1,
  updateOpenWork: 1,
  getSkill: 1,
  writeSkill: 1,
  deleteSkill: 1,
  undoLearned: 1,
  tidyMemory: 1,
  searchMemoryArchive: 1,
  recallArchivedNote: 1,
  getLinearConnectionStatus: 0,
  setLinearToken: 1,
  clearLinearToken: 0,
  getOnboardingState: 0,
  completeOnboardingStep: 1,
  previewSystemPrompt: 1,
  getLinearProjects: 0,
  getLinearAgentOverview: 0,
  startLinearAgentInstall: 0,
  getLinearAgentInstallSession: 1,
  registerLinearAgentMember: 1,
  unregisterLinearAgentMember: 0,
  updateLinearAgentSettings: 1,
  uninstallLinearAgent: 0,
  startLinearOAuth: 0,
  getLinearOAuthSession: 1,
  runProjectScan: 0,
  getAttention: 0,
  getNeeds: 0,
  adoptAccountCopy: 1,
  getAccountCopyStatus: 0,
};

function createCtoNamespace(
  call: MiscCall,
  scope: RuntimePinScope,
  commands: AdapterInfra["commands"],
): NonNullable<Window["ade"]["cto"]> {
  return guardPinnedMembers<NonNullable<Window["ade"]["cto"]>>({
    getState: () => call<CtoSnapshot>(
      "cto.getState",
      {},
      unavailableOnHost(`The CTO isn't available on the connected ${BRAND.NAME} host.`),
    ),
    // Materializes the primary lane's CTO chat session, so it is a write: never
    // let it resolve to a fabricated session the chat pane would then address.
    // A scout id must be this project's own CTO scout (the desktop's check,
    // `assertProjectCtoScout`): an older host ignores the id, so any other
    // scout would land on this project's CTO chat. Other scouts go through
    // `window.ade.bots.call` to their own home.
    ensureSession: async (args?: unknown) => {
      const botId = args && typeof args === "object" ? (args as { botId?: unknown }).botId : undefined;
      if (botId !== undefined && botId !== null && botId !== "") {
        const projectId = scope.state.getProjectId();
        const project = projectId ? scope.state.getCatalogProjects().find((entry) => entry.id === projectId) : undefined;
        const origin = project?.repoOwner && project.repoName ? `https://github.com/${project.repoOwner}/${project.repoName}` : null;
        assertProjectCtoScout(botId, { origin });
      }
      const summary = await call<Record<string, unknown>>(
        "cto.ensureSession",
        args,
        unavailableOnHost(`The CTO chat isn't available on the connected ${BRAND.NAME} host.`),
        false,
      );
      return chatSessionFromRemoteSummary(summary);
    },
    getAttention: () => call<CtoAttentionState>(
      "cto.getAttention",
      {},
      { status: "unknown", awaitingInput: false, since: null },
    ),
    // An older host has no needs: no card, never an error. A host that has
    // them and cannot answer rejects, so the card keeps its lines or says it
    // couldn't load instead of showing nothing waiting.
    getNeeds: async () => (commands.hasAction("cto.getNeeds")
      ? await commands.call<CtoNeedsSnapshot>("cto.getNeeds", {}, { fallback: { needs: [] }, authoritative: true })
      : { needs: [] }),
    getMemory: () => call<CtoMemorySnapshot>(
      "cto.getMemory",
      {},
      unavailableOnHost(`The CTO's memory isn't available on the connected ${BRAND.NAME} host.`),
    ),
    updateNotes: (args: CtoUpdateNotesArgs) => call<CtoMemorySnapshot>(
      "cto.updateNotes",
      args,
      unavailableOnHost(`The CTO's notes can't be changed on the connected ${BRAND.NAME} host.`),
      false,
    ),
    updateOpenWork: (args: CtoUpdateOpenWorkArgs) => call<CtoMemorySnapshot>(
      "cto.updateOpenWork",
      args,
      unavailableOnHost(`The CTO's open work can't be changed on the connected ${BRAND.NAME} host.`),
      false,
    ),
    getSkill: (args: CtoGetSkillArgs) => call<CtoSkillFile | null>(
      "cto.getSkill",
      args,
      unavailableOnHost(`The CTO's skills aren't available on the connected ${BRAND.NAME} host.`),
    ),
    writeSkill: (args: CtoWriteSkillArgs) => call<CtoWriteSkillResult>(
      "cto.writeSkill",
      args,
      unavailableOnHost(`The CTO's skills can't be changed on the connected ${BRAND.NAME} host.`),
      false,
    ),
    deleteSkill: (args: CtoDeleteSkillArgs) => call<CtoMemorySnapshot>(
      "cto.deleteSkill",
      args,
      unavailableOnHost(`The CTO's skills can't be changed on the connected ${BRAND.NAME} host.`),
      false,
    ),
    undoLearned: (args: CtoUndoLearnedArgs) => call<CtoUndoLearnedResult>(
      "cto.undoLearned",
      args,
      unavailableOnHost(`Undo isn't available on the connected ${BRAND.NAME} host.`),
      false,
    ),
    tidyMemory: (args: CtoTidyMemoryArgs) => call<CtoTidyMemoryResult>(
      "cto.tidyMemory",
      args,
      unavailableOnHost(`Tidy needs a newer ${BRAND.NAME} on the connected host.`),
      false,
    ),
    // An older host has no archive: the section stays hidden rather than erroring.
    searchMemoryArchive: (args: CtoArchiveQuery) => call<CtoArchivePage>(
      "cto.searchMemoryArchive",
      args,
      emptyCtoArchivePage(),
    ),
    recallArchivedNote: (args: CtoRecallArchivedArgs) => call<CtoMemorySnapshot>(
      "cto.recallArchivedNote",
      args,
      unavailableOnHost(`The CTO's archive can't be changed on the connected ${BRAND.NAME} host.`),
      false,
    ),
    // `crossMachineEnabled` is the desktop's alone; the host strips it.
    updateIdentity: (args: CtoUpdateIdentityArgs) => call<CtoSnapshot>(
      "cto.updateIdentity",
      { patch: args?.patch ?? {} },
      unavailableOnHost(`The CTO's settings can't be changed on the connected ${BRAND.NAME} host.`),
      false,
    ),
    adoptAccountCopy: (args: CtoAdoptAccountCopyArgs) => call<CtoAdoptAccountCopyResult>(
      "cto.adoptAccountCopy",
      { home: args?.home ?? null, ...(args?.fromHome ? { fromHome: args.fromHome } : {}) },
      unavailableOnHost(`The connected ${BRAND.NAME} host can't take the CTO in yet.`),
      false,
    ),
    getAccountCopyStatus: () => call<CtoAccountCopyStatus>(
      "cto.getAccountCopyStatus",
      {},
      { available: false, savedAt: null, ownerName: null, ownerIsThisMachine: false },
    ),
    refreshContext: () => call<CtoRefreshContextResult>(
      "cto.refreshContext",
      {},
      unavailableOnHost(`The CTO can't be refreshed on the connected ${BRAND.NAME} host.`),
      false,
    ),
    previewSystemPrompt: (args?: CtoPreviewSystemPromptArgs) => call<CtoSystemPromptPreview>(
      "cto.previewSystemPrompt",
      args?.identityOverride ? { identityOverride: args.identityOverride } : {},
      unavailableOnHost(`The CTO's prompt isn't available on the connected ${BRAND.NAME} host.`),
    ),
    // The host registers this one `viewerAllowed`, and the CTO tab ships on web
    // now, so leaving it unwired made the Linear panel fall through to the
    // fallback proxy and report a permanently disconnected Linear.
    getLinearConnectionStatus: () => call("cto.getLinearConnectionStatus", {}, {
      tokenStored: false,
      connected: false,
      authMode: null,
      tokenExpiresAt: null,
      oauthConfigured: false,
      message: "Linear status is unavailable while disconnected from this machine.",
      checkedAt: new Date().toISOString(),
    }),
    ...createLinearSignInMembers({ commands }),
    setLinearToken: (args: { token: string }, pin?: RuntimePinArg) => saveLinearKey(commands, args, pin),
    clearLinearToken: (pin?: RuntimePinArg) => disconnectLinear(commands, pin),
    getLinearProjects: () => call("cto.getLinearProjects", {}, []),
    getLinearQuickView: () => call("cto.getLinearQuickView", {}, null),
    getLinearIssuePickerData: () => call("cto.getLinearIssuePickerData", {}, null),
    searchLinearIssues: (args?: unknown) => call("cto.searchLinearIssues", args, { issues: [] }),
    getLinearIssueComments: (args?: unknown) => call("cto.getLinearIssueComments", args, []),
    getLinearIssue: (args?: unknown) => call("cto.getLinearIssue", args, null),
    createLinearIssueComment: (args?: unknown) => call("cto.createLinearIssueComment", args, null, false),
    createLinearIssue: (args?: unknown) => call("cto.createLinearIssue", args, null, false),
    getLinearIssueCreateOptions: (args?: unknown) => call("cto.getLinearIssueCreateOptions", args, null),
    listLinearProjectMilestones: (args?: unknown) => call("cto.listLinearProjectMilestones", args, []),
    uploadLinearFile: (args?: unknown) => call("cto.uploadLinearFile", args, null, false),
    updateLinearIssue: (args?: unknown) => call("cto.updateLinearIssue", args, null),
    // No computer takes a cancel by name, so this is an edit to the team's Canceled state.
    cancelLinearIssue: async (issueId: string) => {
      const unavailable = unavailableOnHost(`Linear issue cancellation is unavailable on the connected ${BRAND.NAME} host.`);
      const issue = await call<NormalizedLinearIssue | null>("cto.getLinearIssue", { issueId }, unavailable);
      if (!issue) throw new Error("Linear did not return that issue.");
      if (issue.stateType === "completed" || issue.stateType === "canceled") return { canceled: false, issue };
      const { states } = await call<CtoGetLinearIssuePickerDataResult>("cto.getLinearIssuePickerData", {}, unavailable);
      const canceled = states.find((state) => state.type === "canceled" && state.teamKey === issue.teamKey);
      if (!canceled) throw new Error(`Team ${issue.teamKey} has no Canceled state.`);
      const updated = await call<NormalizedLinearIssue | null>("cto.updateLinearIssue", { issueId: issue.id, stateId: canceled.id }, unavailable, false);
      return { canceled: true, issue: updated };
    },
    countLinearIssues: (args?: unknown) => call("cto.countLinearIssues", args, { counts: {} }),
    getLinearCustomViews: () => call("cto.getLinearCustomViews", {}, []),
    // An older host without these commands: preferences reject (the list uses
    // Linear's defaults), the rail is empty, and a document reads as missing.
    getLinearViewPreferences: (args?: unknown) => call("cto.getLinearViewPreferences", args, unavailableOnHost(`Linear display settings are unavailable on the connected ${BRAND.NAME} host.`)),
    updateLinearViewPreferences: (args?: unknown) => call("cto.updateLinearViewPreferences", args, unavailableOnHost(`Linear display settings are unavailable on the connected ${BRAND.NAME} host.`), false),
    getLinearRailData: (args?: unknown) => call("cto.getLinearRailData", args ?? {}, { cycles: [], initiatives: [], favorites: [], documents: [] }),
    getLinearDocument: (args?: unknown) => call("cto.getLinearDocument", args, null),
    getLinearAgentOverview: () => call("linear_agent.getOverview", {}, {
      available: false,
      message: `The ${BRAND.NAME} Linear agent is unavailable on the connected ${BRAND.NAME} host.`,
      status: null,
      rules: [],
      activeSessions: [],
    }),
    startLinearAgentInstall: () => call(
      "linear_agent.startInstall",
      {},
      unavailableOnHost(`Linear agent installation is unavailable on the connected ${BRAND.NAME} host.`),
      false,
    ),
    getLinearAgentInstallSession: (sessionId: string) => call(
      "linear_agent.getInstallSession",
      { args: { sessionId } },
      unavailableOnHost(`Linear agent installation is unavailable on the connected ${BRAND.NAME} host.`),
    ),
    registerLinearAgentMember: (args?: { replace?: boolean }) => call(
      "linear_agent.registerMember",
      { args: { replace: args?.replace === true } },
      unavailableOnHost(`Linear agent routing is unavailable on the connected ${BRAND.NAME} host.`),
      false,
    ),
    unregisterLinearAgentMember: () => call(
      "linear_agent.unregisterMember",
      {},
      unavailableOnHost(`Linear agent routing is unavailable on the connected ${BRAND.NAME} host.`),
      false,
    ),
    updateLinearAgentSettings: (args: { fallbackMode: "reply" | "runner"; runner: "self" | null }) => call(
      "linear_agent.updateSettings",
      { args },
      unavailableOnHost(`Linear agent settings are unavailable on the connected ${BRAND.NAME} host.`),
      false,
    ),
    uninstallLinearAgent: () => call(
      "linear_agent.uninstall",
      {},
      unavailableOnHost(`Linear agent installation is unavailable on the connected ${BRAND.NAME} host.`),
      false,
    ),
    getLinearInbox: (args?: { first?: number; includeRead?: boolean }) => call(
      "linear_issue_tracker.listNotifications",
      { args: args ?? {} },
      unavailableOnHost(`Linear inbox reads are unavailable on the connected ${BRAND.NAME} host.`),
    ),
    markLinearNotification: (args: { notificationId: string; action: "read" | "archive" }) => call(
      "linear_issue_tracker.markNotification",
      { args },
      unavailableOnHost(`Linear inbox updates are unavailable on the connected ${BRAND.NAME} host.`),
      false,
    ),
    getLinearIssueRelationsIssue: (issueId: string) => call(
      "linear_issue_tracker.fetchIssueById",
      { argsList: [issueId] },
      unavailableOnHost(`Linear issue relations are unavailable on the connected ${BRAND.NAME} host.`),
    ),
  } as unknown as NonNullable<Window["ade"]["cto"]>, "cto", CTO_PINNED_MEMBER_ARG_INDEX, scope);
}

function createProjectSecretsNamespace(): AdeNamespace<"projectSecrets"> {
  return {
    // Not an empty list: a caller that read "no secrets" would offer a name
    // that is already taken. Every caller shows this sentence instead.
    list: async () => {
      throw markExpected(new Error(WEB_PASSWORDS_SENTENCE), "user");
    },
    // Saving one here used to resolve as if it worked while nothing was
    // stored, so a chat asking for a secret waited forever; every caller
    // shows this message instead.
    set: async () => {
      throw markExpected(new Error(WEB_PASSWORDS_SENTENCE), "user");
    },
  };
}

function createTranscriptionNamespace(): AdeNamespace<"transcription"> {
  const status = {
    installed: false,
    binaryInstalled: false,
    modelInstalled: false,
    downloading: false,
    binaryPath: null,
    modelPath: null,
  };
  return {
    transcribe: async () => ({ raw: "", cleaned: "" }),
    prepare: () => {},
    preview: async () => ({ raw: "", cleaned: "" }),
    status: async () => status,
    downloadModel: async () => status,
    onModelDownloadProgress: () => () => {},
    requestMicAccess: async () => ({ status: "unknown" }),
    claimCapture: async () => false,
    updateCapture: () => {},
    onCaptureState: (listener) => {
      let active = true;
      queueMicrotask(() => {
        if (active) listener(null);
      });
      return () => {
        active = false;
      };
    },
    controlCapture: () => {},
    onCaptureControl: () => () => {},
  };
}

function createTestStubs(): Record<string, unknown> {
  return {
    listSuites: async () => [],
    run: async () => null,
    stop: async () => undefined,
    listRuns: async () => [],
    getLogTail: async () => "",
    onEvent: () => () => {},
  };
}

/**
 * Login import reads cookie jars off a local disk with a local credential
 * store. A hosted browser tab has neither, and there is no action the sync host
 * could register that would change that — so this reports "not here" rather
 * than routing to the paired machine, whose cookies are not the ones the person
 * is looking at.
 */
function createLoginImportUnavailableStub(): Record<string, unknown> {
  const unavailable = (sourceId = "") => ({
    ok: false as const,
    sourceId,
    status: "unsupported" as const,
    reason: `Login import needs the ${BRAND.NAME} desktop app on the machine holding the browser.`,
    settingsPaneId: null,
  });
  return {
    capabilities: async () => ({ platform: "other" as const, anySupported: false, browsers: [] }),
    listSources: async () => ({
      platform: "other" as const,
      sources: [],
      capabilities: { platform: "other" as const, anySupported: false, browsers: [] },
    }),
    listDomains: async (args: { sourceId?: string } = {}) => unavailable(args.sourceId ?? ""),
    import: async (args: { sourceId?: string } = {}) => unavailable(args.sourceId ?? ""),
  };
}

/**
 * The built-in browser, described honestly as "not here".
 *
 * Every field of `BuiltInBrowserStatus` is present so callers can read it the
 * way they read the desktop's — `supported: false` is the flag they check, not
 * a licence to omit the rest of the record.
 */
function unsupportedBuiltInBrowserStatus(): BuiltInBrowserStatus & {
  supported: false;
  available: false;
  state: "unsupported";
} {
  return {
    supported: false,
    available: false,
    state: "unsupported",
    attached: false,
    partition: "",
    storageProfileKey: "global",
    collectionKey: "",
    collectionProjectRoot: null,
    persistentProfile: true,
    visible: false,
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    activeTabId: null,
    tabs: [],
    tabCount: 0,
    tabLimit: BUILT_IN_BROWSER_TAB_LIMIT_DEFAULT,
    url: null,
    title: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isInspecting: false,
    hasSelection: false,
    ownerLaneId: null,
    ownerChatSessionId: null,
    ownerClaimedAt: null,
    ownerLastActiveAt: null,
    ownerLeaseExpiresAt: null,
  };
}

function createNativeUnavailableNamespace(): Record<string, unknown> {
  return {
    getStatus: async () => ({ supported: false, available: false, state: "unsupported" }),
    listDevices: async () => [],
    onEvent: () => () => {},
  };
}

// The host has no push channel for usage, so the web client re-reads on its
// own: while a stats read says the host is still filling its caches (GitHub,
// provider ledger), and when a tab that has sat hidden comes back.
const USAGE_REFRESHING_RETRY_MS = [5_000, 15_000, 45_000, 120_000] as const;
const USAGE_STALE_ON_RETURN_MS = 10 * 60_000;

function createUsageStubs(call: MiscCall, infra: AdapterInfra): Partial<Window["ade"]["usage"]> {
  const listeners = new Set<(snapshot: UsageSnapshot) => void>();
  let retryIndex = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let demandFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
  let lastReadAt = 0;
  // The last stats read said the host was still filling its caches.
  let refreshing = false;
  let stopVisibility: (() => void) | null = null;

  // Listeners reload their own stats; the quota snapshot is what desktop
  // sends with the event, so they get the same shape here.
  const notify = async () => {
    if (listeners.size === 0) return;
    const snapshot = await call<UsageSnapshot | null>("usage.getQuotaSnapshot", {}, null).catch((error: unknown) => {
      console.debug("[ade-web] usage update skipped: quota snapshot unavailable", error);
      return null;
    });
    // Without a snapshot there is nothing honest to hand the listeners; the
    // next stats read (or tab return) tries again.
    if (!snapshot) return;
    for (const listener of [...listeners]) listener(snapshot);
  };
  const noteStats = (stats: AdeUsageStats | null) => {
    lastReadAt = Date.now();
    refreshing = stats?.freshness?.state === "refreshing";
    if (!refreshing) {
      retryIndex = 0;
      return;
    }
    if (retryTimer || retryIndex >= USAGE_REFRESHING_RETRY_MS.length || listeners.size === 0) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      // A hidden tab waits; becoming visible reads again (below).
      if (!isPageHidden()) void notify();
    }, USAGE_REFRESHING_RETRY_MS[retryIndex++]);
  };

  return {
    // The connected brain's numbers: a Settings page pinned to another
    // machine cannot be answered here, so it refuses rather than show these.
    getAdeStats: async (args = {}, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("usage.getAdeStats", pin, infra);
      const stats = await call<AdeUsageStats | null>("usage.getAdeStats", args, null);
      noteStats(stats);
      return stats as AdeUsageStats;
    },
    onUpdate: (cb: (snapshot: UsageSnapshot) => void) => {
      listeners.add(cb);
      stopVisibility ??= observePageVisibility({
        onHidden: () => {},
        onVisible: () => {
          if (refreshing || (lastReadAt && Date.now() - lastReadAt >= USAGE_STALE_ON_RETURN_MS)) void notify();
        },
      });
      return () => {
        listeners.delete(cb);
        if (listeners.size > 0) return;
        stopVisibility?.();
        stopVisibility = null;
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = null;
        if (demandFollowUpTimer) clearTimeout(demandFollowUpTimer);
        demandFollowUpTimer = null;
        // A later listener gets the full retry schedule again.
        retryIndex = 0;
      };
    },
    // An older host without the command answers null: ADE-only counts.
    getGithubContributions: () => call("usage.getGithubContributions", {}, null),
    getSnapshot: () => call("usage.getQuotaSnapshot", {}, null),
    // Web only: whether a computer is connected that can give provider
    // limits. With none (only the account answers), the band says where the
    // numbers come from instead of waiting for a reading that never comes.
    liveReadings: () => infra.commands.hasAction("usage.getQuotaSnapshot"),
    // Refresh is the user pressing the button: mark it non-idempotent so it
    // reaches the host instead of replaying a cached read, and so a failure
    // surfaces rather than resolving to a fake null snapshot.
    refresh: () => call("usage.refreshQuota", {}, null, false),
    getCostBreakdown: (args) => call("usage.getCostBreakdown", args, null),
    getModelDetail: (args) => call("usage.getModelDetail", args, null),
    getModelCatalog: (args = {}) => call("usage.getModelCatalog", args, null),
    getTurnUsageSummary: (args = {}) => call("usage.getTurnUsageSummary", args, null),
    getModelPriceOverrides: () => call("usage.getModelPriceOverrides", {}, null),
    // A save writes the host's price list: never replayed from a cached read.
    setModelPriceOverride: (args) => call<AdeUsagePriceOverrides>("usage.setModelPriceOverride", args, () => {
      throw new Error("This host cannot save model prices yet.");
    }, false),
    // A usage surface is on screen: the host's adaptive poller reads the
    // providers that are only read while someone watches (Antigravity). Best
    // effort — an older host without the command answers null, never an error.
    // Because the web adapter has no usage push stream, schedule one bounded
    // follow-up read to pick up the background poll once it finishes.
    noteDemand: async () => {
      if (!infra.commands.hasAction("usage.noteQuotaDemand")) return null;
      try {
        const snapshot = await call<UsageSnapshot | null>("usage.noteQuotaDemand", {}, null, false);
        if (listeners.size > 0 && !demandFollowUpTimer) {
          demandFollowUpTimer = setTimeout(() => {
            demandFollowUpTimer = null;
            if (!isPageHidden() && listeners.size > 0) void notify();
          }, 8_000);
        }
        return snapshot;
      } catch (error) {
        console.debug("[ade-web] usage demand not noted", error);
        return null;
      }
    },
    // refreshHistory is deliberately NOT mapped onto usage.refreshQuota: the
    // host keeps the cost-log rescan decoupled from quota polling, so aliasing
    // them would do unrelated work and still leave the stats stale. It needs
    // its own descriptor and stays with the fallback proxy rather than faking
    // liveness.
  } as Partial<Window["ade"]["usage"]>;
}

/**
 * Automations run on the user's computer; the web client cannot build or run
 * them. It can read webhook automations (the `automations.webhook*` remote
 * commands), so it shows what each URL is doing. Anything that changes a URL
 * stays on the computer. It can list rules and arm/remove a chat's auto
 * handoff through the host's `automations.list/saveDraft/deleteRule` commands.
 */
function createAutomationStubs(
  call: <T>(action: string, args: unknown, fallback: T | (() => T | Promise<T>), idempotent?: boolean) => Promise<T>,
  infra: Parameters<typeof assertWebRuntimePinRoutable>[2] & Pick<AdapterInfra, "commands">,
): Record<string, unknown> {
  const onComputer = async () => {
    throw new Error(`Make or change webhooks in ${BRAND.NAME} on your computer.`);
  };
  return {
    // The host's auto-handoff rule commands (the same ones the phone's session
    // menu uses). The list is authoritative: the auto-handoff editor deletes
    // the conditions a user turned off by id, so an empty fallback would read
    // as "no rules" and the menu would offer a fresh setup over real ones.
    // The host narrows saveDraft/deleteRule to `auto-handoff-*` chat-menu rules.
    list: async (pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("automations.list", pin, infra);
      return await infra.commands.call("automations.list", {}, { fallback: [], authoritative: true });
    },
    saveDraft: async (req: unknown, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("automations.saveDraft", pin, infra);
      return await call("automations.saveDraft", req, null, false);
    },
    deleteRule: async (args: { id: string }, pin?: RuntimePinArg) => {
      assertWebRuntimePinRoutable("automations.deleteRule", pin, infra);
      return await call("automations.deleteRule", args, null, false);
    },
    onEvent: () => () => {},
    webhooks: {
      list: async (pin?: RuntimePinArg) => {
        assertWebRuntimePinRoutable("automations.webhookList", pin, infra);
        return await call("automations.webhookList", {}, []);
      },
      listDeliveries: async (args: { hookId: string; limit?: number }, pin?: RuntimePinArg) => {
        assertWebRuntimePinRoutable("automations.webhookListDeliveries", pin, infra);
        return await call("automations.webhookListDeliveries", args, []);
      },
      getDelivery: async (args: { id: string }, pin?: RuntimePinArg) => {
        assertWebRuntimePinRoutable("automations.webhookGetDelivery", pin, infra);
        return await call("automations.webhookGetDelivery", args, null);
      },
      createEndpoint: onComputer,
      getEndpoint: onComputer,
      rotateEndpoint: onComputer,
      replayDelivery: onComputer,
      sendTest: onComputer,
    },
  };
}

function onboardingStatus(): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    status: "completed",
    completed: true,
    dismissed: true,
    completedAt: now,
    steps: [],
  };
}

/** How long readers share one plain `ai.getStatus` answer. A forced read never waits on it. */
const AI_STATUS_SHARED_READ_MS = 5_000;

/** The answer while no computer has given one (`AiSettingsStatus.placeholder`). */
function aiStatus(): Record<string, unknown> {
  return {
    placeholder: true,
    mode: "guest",
    availableProviders: {
      claude: {
        binary: { present: false, source: "missing", path: null },
        auth: { ready: false, mode: "none", detail: null },
      },
      codex: false,
      cursor: false,
      droid: false,
    },
    models: { claude: [], codex: [], cursor: [], droid: [] },
    features: [],
    availableModelIds: [],
    opencodeProviders: [],
    opencodeProvidersStale: true,
    modelsDevLastFetchedAt: null,
  };
}

function projectConfigSnapshot(rootPath: string): Record<string, unknown> {
  const file = { providerMode: "guest", ai: {}, tools: {}, version: 1 };
  return {
    shared: file,
    local: file,
    effective: { providerMode: "guest", rootPath },
    validation: { ok: true, errors: [], warnings: [] },
    trust: { sharedHash: "", localHash: "" },
    paths: {
      // The settings files are in DAEX's home on that computer, which this page cannot name.
      sharedPath: "",
      localPath: "",
    },
  };
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

function oauthProviderId(args: unknown): string {
  const providerId = asRecord(args).providerId;
  return typeof providerId === "string" ? providerId : "";
}

/**
 * Fallback for a host call that has no honest offline shape: reject rather than
 * resolve to a fabricated result the caller would go on to act on.
 */
export function unavailableOnHost(message: string): () => never {
  return () => {
    throw new Error(message);
  };
}

function parseEndpoint(endpoint: string | null): { host: string | null; port: number | null } {
  if (!endpoint) return { host: null, port: null };
  try {
    const url = new URL(endpoint);
    return { host: url.hostname || null, port: url.port ? Number(url.port) : null };
  } catch {
    return { host: null, port: null };
  }
}
