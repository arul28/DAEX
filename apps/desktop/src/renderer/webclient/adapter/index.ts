import { copyOperations, type ProjectOperations } from "../../../shared/projectCopyPlan";
import { reportPersistenceFailure } from "../../lib/reportPersistenceFailure";
import { assertWebRuntimePinRoutable } from "./runtimePinGuard";
import { createManagedVoice } from "./voice";
import type { AutoUpdateSnapshot, ProjectInfo } from "../../../shared/types";
import type { UpdateTrack } from "../../../shared/updateTrack";
import type { SyncMobileProjectSummary } from "../../../shared/types/sync";
import { sharedWebDomainCache, type AdeSyncClient, type WebDomainCache } from "../sync";
import { BrowserAccountClient, browserAccountIsSignedIn } from "../account/client";
import { createComposioAccountClient } from "../../../shared/composioAccountClient";
import type {
  ComposioApprovalDecision,
  ComposioApprovalStatus,
  ComposioProjectsScope,
  ComposioTierPolicy,
  ComposioWhereScope,
} from "../../../shared/composioConnections";
import { MAC_APP_IDS, type MacAppId, type MacAppStatus } from "../../../shared/types/macAppsIntegration";

function unsupportedMacAppStatus(id: MacAppId): MacAppStatus {
  return {
    id,
    supported: false,
    connected: false,
    readEnabled: false,
    writeMode: "off",
    deleteMode: "off",
    access: "unsupported",
  };
}
import { createAccountNamespace } from "./account";
import { createAccountSettingsNamespace } from "./accountSettings";
import { createWebClientUpdateGate } from "./clientUpdateGate";
import { createLaneShareGuestDirectory } from "../../../shared/laneShareGuestDirectory";
import { createAgentChatNamespace } from "./agentChat";
import { createArchiveNamespace } from "./archive";
import { createChatLaunchNamespace } from "./chatLaunch";
import { createDiagnosticsNamespace } from "./diagnostics";
import { createAnalyticsNamespace } from "./analytics";
import { createAttentionNamespace } from "./attention";
import { createAppNamespace, webKeepAwakeMethods, webUpdateMethods } from "./app";
import { createExternalSessionsNamespace } from "./externalSessions";
import { createFilesNamespace } from "./files";
import { createGitNamespaces } from "./git";
import { createJiraNamespace } from "./jira";
import { createVerifyNamespace } from "./verify";
import { createAppStoreConnectNamespace } from "./appStoreConnect";
import { CommandCaller } from "./infra/commandCaller";
import { EventBus } from "./infra/eventBus";
import {
  ALL_INVALIDATION_DOMAINS,
  createInvalidationScheduler,
  isFullInvalidationTableSet,
  type InvalidationDomain,
} from "./infra/invalidation";
import { createLocalState } from "./infra/localState";
import { createProjectState } from "./infra/projectState";
import { withFallbackProxy } from "./infra/proxy";
import { TerminalRegistry } from "./infra/registries";
import { createLanesNamespace } from "./lanes";
import { createAppControlNamespace } from "./appControl";
import { createMacDesktopNamespace } from "./macDesktop";
import { createMachineStatsNamespace } from "./machineStats";
import { createMiscNamespaces } from "./misc";
import { createProjectNamespace } from "./project";
import { createPrsNamespace } from "./prs";
import { createPersonalChatsNamespace } from "./personalChats";
import { createWebBots } from "./bots";
import { createRemoteRuntimeNamespace } from "./remoteRuntime";
import { createSessionsPtyNamespaces } from "./sessionsPty";
import { createWebCloudAccessNamespace, createWebCloudNamespace, createWebCloudLaunchesNamespace } from "./cloud";
import { createWebProviderLoginsNamespace } from "./providerLogins";
import { createWebCloudPhoneNamespace } from "./cloudPhone";
import { createGithubAccountAppWebMethods, createWebPublisher } from "./githubStub";
import { createWebGithubDirectNamespace } from "../github/directAdapter";
import type { AdapterEvents, AdapterInfra } from "./types";
import { guardPreloadPassPinnedMembers } from "./preloadPassPins";
import { createSearchNamespace } from "./search";
import { BRAND } from "../../../shared/brand";
import { remotePinMachineName, takenFromBrowser, WEB_HOST_CAPABILITIES, type WebHostCapabilities } from "./hostCapabilities";

export type AdeWebAdapter = {
  ade: Window["ade"];
  bindProject(project: ProjectInfo | null, projectId?: string | null): void;
  replaceProject(project: ProjectInfo, projectId: string): void;
  dispose(): void;
};

const DOMAIN_EVENTS = {
  lanes: "lanesInvalidated",
  sessions: "sessionsInvalidated",
  chats: "chatsInvalidated",
  prs: "prsInvalidated",
  files: "filesInvalidated",
  github: "githubInvalidated",
  rebase: "rebaseInvalidated",
} as const satisfies Record<InvalidationDomain,
  | "lanesInvalidated"
  | "sessionsInvalidated"
  | "chatsInvalidated"
  | "prsInvalidated"
  | "filesInvalidated"
  | "githubInvalidated"
  | "rebaseInvalidated"
>;

export function createAdeWebAdapter(
  client: AdeSyncClient,
  initialCatalog?: SyncMobileProjectSummary[],
  providedAccountClient?: BrowserAccountClient,
  providedDomainCache?: WebDomainCache,
): AdeWebAdapter {
  const disposers: Array<() => void> = [];
  const addDispose = (dispose: () => void) => disposers.push(dispose);
  const state = createProjectState(client);
  const events = new EventBus<AdapterEvents>();
  const localState = createLocalState(() => state.getProjectId());
  const commands = new CommandCaller(client, state);
  const terminalRegistry = new TerminalRegistry();
  const domainCache = providedDomainCache ?? sharedWebDomainCache();
  const infra: AdapterInfra = {
    client,
    commands,
    state,
    events,
    localState,
    terminalRegistry,
    domainCache,
    addDispose,
  };

  addDispose(state.dispose);
  if (initialCatalog) {
    state.updateCatalog(initialCatalog);
  } else {
    void client.getProjectCatalog().then((catalog) => state.updateCatalog(catalog.projects)).catch(() => undefined);
  }
  // A reconnect can land on another host on the same machine (its project host
  // taking over from the machine-wide one), whose answers no view has read:
  // a cloud machine's lanes stayed "No lanes yet" until a reload. Everything
  // is read again each time a restored connection is ready, never on the first.
  // Deduplicate against `SyncConnection`'s synthetic `FULL_INVALIDATION_TABLES`
  // emitted on `hello_ok` so a reconnect fires exactly one full invalidation
  // instead of two (one synchronous on `ready` and one 250 ms later).
  let lastReadiness: string = client.getStatus().readiness;
  let readyBefore = lastReadiness === "ready";
  let lastReconnectInvalidationAtMs = Number.NEGATIVE_INFINITY;
  let invalidationScheduler: ReturnType<typeof createInvalidationScheduler> | null = null;
  const emitFullInvalidation = (): void => {
    invalidationScheduler?.clearPending();
    events.emit("invalidation", {
      tables: [],
      domains: [...ALL_INVALIDATION_DOMAINS],
      at: new Date().toISOString(),
    });
  };
  invalidationScheduler = createInvalidationScheduler(
    (listener) => client.onTablesChanged((tables, meta) => {
      if (meta?.source === "in_place_project_switch") {
        // Only scope/flush the exact synthetic in-place switch emission when
        // this adapter has an explicit bound project identity and the client is
        // ready. Real wire broadcasts (`meta === undefined`), unbound adapters,
        // and non-ready states preserve prior behavior verbatim.
        const boundProjectId = state.getBoundProjectId();
        if (boundProjectId !== null && client.getStatus().readiness === "ready") {
          // Another project's switch says nothing about this one. Real changes
          // already queued here still flush: pinned views can be reading it.
          if (boundProjectId !== meta.projectId) return;
          // Target adapter for this confirmed in-place switch: reset command
          // caches (including short-TTL shared reads like `ai.getStatus` and
          // retained fallback reads) and flush full invalidation synchronously
          // BEFORE `switchProject` resolves and the target surface mounts.
          lastReconnectInvalidationAtMs = Number.NEGATIVE_INFINITY;
          commands.invalidateCache();
          emitFullInvalidation();
          return;
        }
      }
      if (isFullInvalidationTableSet(tables) && readyBefore) {
        if (lastReadiness === "restoring") return;
        if (Date.now() - lastReconnectInvalidationAtMs < 50) return;
      }
      listener(tables);
    }),
    events as never,
  );
  addDispose(invalidationScheduler);
  if (typeof client.onActiveProjectChanged === "function") {
    addDispose(client.onActiveProjectChanged(() => {
      // An in-place project switch emits its own full table invalidation; never
      // suppress it under a reconnect deduplication window from <50 ms earlier.
      lastReconnectInvalidationAtMs = Number.NEGATIVE_INFINITY;
    }));
  }
  addDispose(
    events.on("invalidation", (event) => {
      for (const domain of event.domains) {
        events.emit(DOMAIN_EVENTS[domain], event);
      }
    })
  );
  addDispose(client.subscribe((status) => {
    if (status.readiness === lastReadiness) return;
    lastReadiness = status.readiness;
    if (status.readiness !== "ready") return;
    if (readyBefore) {
      lastReconnectInvalidationAtMs = Date.now();
      emitFullInvalidation();
    }
    readyBefore = true;
  }));

  const replaceProject = (project: ProjectInfo, projectId: string): void => {
    invalidationScheduler?.clearPending();
    events.emit("projectBoundary", { projectId });
    terminalRegistry.clear();
    state.bindProject(project, projectId);
    commands.invalidateCache();
    events.emit("projectChanged", project);
    events.emit("projectBindingChanged", null);
    emitFullInvalidation();
  };

  // Pushed new-lane launch updates. Guarded: test doubles and older sync
  // clients may not expose the listener.
  if (typeof client.onChatLaunchEvent === "function") {
    addDispose(client.onChatLaunchEvent((event) => events.emit("chatLaunchEvent", event)));
  }

  const { sessions, pty, terminal } = createSessionsPtyNamespaces(infra);
  const { git, diff, conflicts } = createGitNamespaces(infra);
  const accountClient = providedAccountClient ?? new BrowserAccountClient();
  const misc = createMiscNamespaces(infra, accountClient);
  const updateListeners = new Set<(snapshot: AutoUpdateSnapshot) => void>();
  const analytics = createAnalyticsNamespace(infra, accountClient);
  const githubDirect = createWebGithubDirectNamespace(accountClient);
  const accountSettings = createAccountSettingsNamespace(infra, accountClient);

  const hostCapabilities: WebHostCapabilities = {
    checkAction: (action, pin) => {
      const machineName = remotePinMachineName(pin)
        || client.getStatus().hostName?.trim()
        || null;
      if (!commands.knowsActions()) return { supported: null, machineName };
      return { supported: takenFromBrowser(commands.getDescriptor(action)), machineName };
    },
  };

  const surface = {
    [WEB_HOST_CAPABILITIES]: hostCapabilities,
    app: createAppNamespace(infra),
    account: createAccountNamespace(accountClient),
    voice: createManagedVoice(infra, accountClient),
    accountSettings,
    attention: createAttentionNamespace(infra, accountClient),
    analytics,
    diagnostics: createDiagnosticsNamespace(analytics),
    accountProjects: { list: () => accountClient.readAccountProjects() },
    projects: {
      ...copyOperations(async <T>(method: string, args: object) => await client.sendCommand(method, { ...args }, { projectId: null }) as T),
      createHosted: async (args) => {
        const requestId = (args as { requestId?: string }).requestId;
        const body = requestId ? { ...args, requestId } : args;
        const created = await accountClient.projectRequest("/account/projects/hosted", body) as Awaited<ReturnType<ProjectOperations["createHosted"]>>;
        if (!created?.project?.id || !created.remoteUrl) reportPersistenceFailure("web_project_create", "invalid_response");
        return created;
      },
      async nameFromPrompt(args, pin) {
        if (pin && commands.hasAction("projects.nameFromPrompt")) {
          assertWebRuntimePinRoutable("projects.nameFromPrompt", pin, infra);
          return commands.call("projects.nameFromPrompt", args, { idempotent: false });
        }
        const name = args.prompt.toLowerCase().replace(/https?:\/\/\S+/g, " ").match(/[a-z][a-z0-9]+/g)
          ?.filter((word) => !["please", "create", "build", "make", "an", "app", "for", "the"].includes(word)).slice(0, 4).join("-");
        return { name: name?.slice(0, 48).replace(/-+$/, "") || "new-project", modelId: null, source: "fallback" };
      },
    } satisfies ProjectOperations,
    project: createProjectNamespace(infra, replaceProject),
    remoteRuntime: createRemoteRuntimeNamespace(infra),
    machineStats: createMachineStatsNamespace(infra),
    lanes: {
      ...createLanesNamespace(infra),
      async finish(args, pin) {
        assertWebRuntimePinRoutable("lanes.finish", pin, infra);
        return commands.call("lanes.finish", args, { idempotent: false });
      },
      async undoFinish(args, pin) {
        assertWebRuntimePinRoutable("lanes.undoFinish", pin, infra);
        return commands.call("lanes.undoFinish", args, { idempotent: false });
      },
    } satisfies Partial<Window["ade"]["lanes"]>,
    archive: createArchiveNamespace(infra),
    sessions,
    agentChat: createAgentChatNamespace(infra),
    chatLaunch: createChatLaunchNamespace(infra),
    personalChats: createPersonalChatsNamespace(infra),
    // DAEX Scouts' registry from the relay. A call needs the scout's own
    // machine, which only the federated adapter can pick: it overrides `bots`.
    bots: createWebBots(
      { accountClient, settings: accountSettings, signedIn: () => browserAccountIsSignedIn(accountClient.getSnapshot().state) },
      null,
    ).namespace,
    pty,
    terminal,
    diff,
    files: createFilesNamespace(infra),
    search: createSearchNamespace(infra),
    externalSessions: createExternalSessionsNamespace(infra),
    git,
    conflicts,
    prs: createPrsNamespace(infra),
    sync: misc.sync,
    keybindings: misc.keybindings,
    projectSecrets: misc.projectSecrets,
    ai: misc.ai,
    apiCredentials: misc.apiCredentials,
    transcription: misc.transcription,
    modelPicker: misc.modelPicker,
    agentTools: misc.agentTools,
    cloudAgents: misc.cloudAgents,
    // Whether ADE Cloud is on comes from the account server itself: no computer needed.
    cloudAccess: createWebCloudAccessNamespace(infra, accountClient),
    // Settings › ADE Cloud and the machine lists read the account through the connected machine;
    // the plan and billing calls go to the account server with this browser's own sign-in.
    cloud: createWebCloudNamespace(infra, accountClient),
    // A chat on ADE Cloud from the account server itself, with no computer of the person's own.
    cloudLaunches: createWebCloudLaunchesNamespace(accountClient),
    adeCli: misc.adeCli,
    devTools: misc.devTools,
    onboarding: misc.onboarding,
    // The account's GitHub App sign-in asks the account directory with this
    // browser's own account session; no machine and no GitHub token.
    github: {
      ...misc.github,
      publishCurrentProject: createWebPublisher(accountClient, state, misc.github.publishCurrentProject!),
      ...createGithubAccountAppWebMethods(
        (request) => accountClient.githubAppRequest(request),
        githubDirect.onGrantChanged,
      ),
    } as typeof misc.github,
    // Direct GitHub reads with the account's GitHub App sign-in, from this
    // browser to api.github.com; the token stays in memory (C10).
    githubDirect: githubDirect.namespace,
    jira: createJiraNamespace(infra),
    verify: createVerifyNamespace(infra, accountClient),
    appStoreConnect: createAppStoreConnectNamespace(infra),
    rebase: misc.rebase,
    history: misc.history,
    zoom: misc.zoom,
    layout: misc.layout,
    tilingTree: misc.tilingTree,
    workTools: misc.workTools,
    tests: misc.tests,
    projectConfig: misc.projectConfig,
    cto: misc.cto,
    computerUse: misc.computerUse,
    iosSimulator: misc.iosSimulator,
    // The same Android pane as the desktop, over `android.*` and the relay.
    androidEmulator: misc.androidEmulator,
    // Watch-only App Control: status and live frames from the host.
    appControl: createAppControlNamespace(infra) as unknown as Window["ade"]["appControl"],
    // Live, read-only Mac Desktop view. The Electron namespace carries the
    // desktop-only members; this surface implements the live-view cut.
    macDesktop: createMacDesktopNamespace(infra),
    // Music belongs to a physical desktop. Declared absent on purpose: the
    // fallback proxy otherwise hands back a truthy stand-in, so
    // `window.ade.music` checks would pass on web and offer a dead control.
    music: undefined,
    // Its own window for a chat: only the desktop app has one (`popoutOffered`).
    popout: undefined,
    builtInBrowser: misc.builtInBrowser,
    // All 7 "This Mac" apps are macOS-desktop only; web reports unsupported cleanly.
    macApps: {
      listStatuses: async (): Promise<MacAppStatus[]> => MAC_APP_IDS.map(unsupportedMacAppStatus),
      getStatus: async (id: MacAppId): Promise<MacAppStatus> => unsupportedMacAppStatus(id),
      setSettings: async (id: MacAppId): Promise<MacAppStatus> => unsupportedMacAppStatus(id),
    },
    // Account-wide Composio connections work straight from the browser with no computer awake!
    composioApps: (() => {
      const composioClient = createComposioAccountClient({
        getBaseUrl: () => accountClient.getDirectoryBaseUrl(),
        getAccessToken: async () => await accountClient.getAccessToken().catch(() => null),
      });
      return {
        catalog: (query?: string) => composioClient.listCatalog(query),
        list: (sync?: boolean) => composioClient.listConnections(sync === true),
        connect: async (args: {
          toolkitSlug: string;
          appName?: string;
          label?: string;
          where?: ComposioWhereScope;
          projects?: ComposioProjectsScope;
          permissions?: Partial<ComposioTierPolicy>;
          openBrowser?: boolean;
        }) => {
          const started = await composioClient.startConnect({
            toolkitSlug: args.toolkitSlug,
            appName: args.appName,
            label: args.label,
            ...(args.where ? { where: args.where } : {}),
            ...(args.projects ? { projects: args.projects } : {}),
            ...(args.permissions ? { permissions: args.permissions } : {}),
            returnUrl: typeof window !== "undefined" ? window.location.href : undefined,
          });
          if (args.openBrowser !== false && started.redirectUrl && typeof window !== "undefined") {
            window.open(started.redirectUrl, "_blank", "noopener,noreferrer");
          }
          return started;
        },
        update: async (args: {
          connectionId: string;
          label?: string;
          where?: ComposioWhereScope;
          projects?: ComposioProjectsScope;
          permissions?: Partial<ComposioTierPolicy>;
          allowedActions?: string[];
        }) => ({
          connection: await composioClient.updateConnection(args.connectionId, args),
        }),
        disconnect: async (connectionId: string) => {
          await composioClient.disconnect(connectionId);
          return { ok: true as const, connectionId };
        },
        getChatPolicy: async (chatSessionId: string) => ({
          policy: await composioClient.getChatPolicy(chatSessionId),
        }),
        setChatPolicy: async (args: {
          chatSessionId: string;
          disabledConnections?: string[];
          disabledToolkits?: string[];
          tierOverrides?: Record<string, Partial<ComposioTierPolicy>>;
        }) => ({
          policy: await composioClient.setChatPolicy(args.chatSessionId, args),
        }),
        listApprovals: async (args?: {
          chatSessionId?: string;
          subjectId?: string;
          status?: ComposioApprovalStatus;
        }) => ({
          approvals: await composioClient.listApprovals(args),
        }),
        resolveApproval: async (
          requestId: string,
          decision: ComposioApprovalDecision,
        ) => ({
          approval: await composioClient.resolveApproval(requestId, decision),
        }),
      };
    })(),
    usage: misc.usage,
    providerInstances: misc.providerInstances,
    // The account's sign-ins (Settings › Providers, the ADE Cloud page), through the connected machine.
    providerLogins: createWebProviderLoginsNamespace(infra),
    // The ADE Cloud iPhone through the connected machine. `cloudPhoneView` stays
    // absent: the pane shows NoMac's flat view in an iframe on the web.
    cloudPhone: createWebCloudPhoneNamespace(infra),
    automations: misc.automations,
    updateCheckForUpdates: async () => undefined,
    // The web app has no install of its own to move between tracks.
    updateCheckTrackSwitch: async (target: UpdateTrack) => ({
      allowed: false as const,
      target,
      reason: `Switch update tracks in the ${BRAND.NAME} desktop app on that computer.`,
    }),
    updateSwitchTrack: async (target: UpdateTrack) => ({
      ok: false as const,
      target,
      reason: `Switch update tracks in the ${BRAND.NAME} desktop app on that computer.`,
    }),
    // The owner shares a lane from the desktop app on the account; the web
    // client has no runtime action channel for the owner's lane_share verbs.
    laneShare: {
      list: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      create: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      updateRights: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      revoke: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      resendInvite: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      listReceived: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      leave: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      links: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      createLink: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      revokeLink: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      listRequests: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      approveRequest: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      denyRequest: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      laneSettings: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      setLaneSettings: async () => { throw new Error(`lane_share_desktop_only: Share lanes from the ${BRAND.NAME} desktop app.`); },
      // A move lands work through a machine's own runtime; the web client has no such channel.
      move: async () => { throw new Error(`lane_share_desktop_only: Move chats from the ${BRAND.NAME} desktop app.`); },
      onEvent: () => () => {},
    },
    // The guest's side of lane sharing needs no machine: this browser's own
    // account session asks the account directory (the token goes nowhere
    // else). The shared lane is reached by the guest connection with a ticket.
    laneShareGuest: createLaneShareGuestDirectory({
      send: (request) => accountClient.laneShareRequest(request),
      trustedRelayBaseUrls: () => accountClient.getRelayBaseUrls(),
    }),
    // ADE MCP belongs to a physical machine; the manifest hides it on web.
    remoteMcpCall: async () => {
      throw new Error(`Manage ${BRAND.NAME} MCP on the computer itself.`);
    },
    keepAwakeGet: webKeepAwakeMethods.keepAwakeGet,
    keepAwakeSetLevel: webKeepAwakeMethods.keepAwakeSetLevel,
    keepAwakeFixSystemSleep: webKeepAwakeMethods.keepAwakeFixSystemSleep,
    // This tab installs nothing; the newest build on each track is only for
    // "Update & restart" on the account's other machines (`machineUpdates.ts`).
    // The last read answers at once and a fresh one arrives as an update
    // event, so no Settings page waits on the account directory.
    updateGetState: async () => {
      const known = accountClient.peekLatestReleases();
      void accountClient.readLatestReleases().then(async (latest) => {
        if (latest.stable === known.stable && latest.beta === known.beta) return;
        const next = { ...await webUpdateMethods.updateGetState(), latestByTrack: latest };
        for (const listener of updateListeners) listener(next);
      });
      return { ...await webUpdateMethods.updateGetState(), latestByTrack: known };
    },
    updateGetPreferences: webUpdateMethods.updateGetPreferences,
    updateSetPreferences: webUpdateMethods.updateSetPreferences,
    updateGetInstallImpact: webUpdateMethods.updateGetInstallImpact,
    updateQuitAndInstall: webUpdateMethods.updateQuitAndInstall,
    updateCancelAutoApply: webUpdateMethods.updateCancelAutoApply,
    updateDismissInstalledNotice: async () => undefined,
    updateRelaunchApp: async () => false,
    // Never blocks this tab; read for other machines' "runs an old ADE" panels.
    clientUpdateGate: createWebClientUpdateGate(accountClient),
    onUpdateEvent: (listener: (snapshot: AutoUpdateSnapshot) => void) => {
      updateListeners.add(listener);
      return () => {
        updateListeners.delete(listener);
      };
    },
    perf: {
      getConfig: async () => ({
        active: false,
        runId: null,
        scenario: null,
        initialRoute: null,
        projectRoot: state.getProject()?.rootPath ?? null,
        allowClaude: false,
        modelOverride: null,
      }),
      recordEvent: async () => ({ ok: true }),
      scenarioComplete: async () => ({ ok: true }),
      finalize: async () => ({ ok: true }),
    },
  };

  // A member that took a pin in the desktop preload pass refuses a pin this
  // adapter cannot serve, as the members built with a pin already do.
  guardPreloadPassPinnedMembers(surface as unknown as Record<string, unknown>, infra);

  return {
    ade: withFallbackProxy(surface as unknown as Window["ade"]),
    bindProject(project: ProjectInfo | null, projectId?: string | null): void {
      state.bindProject(project, projectId);
      events.emit("projectChanged", project);
      events.emit("projectBindingChanged", null);
    },
    replaceProject,
    dispose(): void {
      for (const dispose of disposers.splice(0)) dispose();
      events.clear();
    },
  };
}
