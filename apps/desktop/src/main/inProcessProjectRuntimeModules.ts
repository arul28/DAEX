import { createChatRuntimeBudget } from "./services/chat/chatRuntimeBudget";
import { createAndroidStreamHub } from "./services/android/androidStream";
/**
 * Lazy-loaded barrel for modules used only by the in-process project runtime
 * (`__ADE_IN_PROCESS_PROJECT_RUNTIME__`). Keeping them in one dynamically
 * imported module lets esbuild dead-code-eliminate the entire graph in normal
 * daemon-backed desktop builds without a fragile positional `Promise.all` tuple.
 */
export {
  createAgentChatService,
  listMachineProviderAccountChatLoad,
  writeSessionLinearIssueContextFile,
} from "./services/chat/agentChatService";
export { createPtyService } from "./services/pty/ptyService";
export { createProjectConfigService } from "./services/config/projectConfigService";
export {
  createAutomationAdeActionLookup,
  getAdeActionDomainServices,
  requestSessionAttentionForRuntime,
  stopCloudExpoForLane,
} from "./services/adeActions/registry";
export { createSyncService } from "./services/sync/syncService";
export { openKvDb } from "./services/state/kvDb";
export { createLaneService } from "./services/lanes/laneService";
export {
  createLaneHotSparePool,
  hotSpareConfigFromProjectConfig,
  configuredDepRootsFromProjectConfig,
} from "./services/lanes/hotSparePool";
export { createLaneEnvironmentService } from "./services/lanes/laneEnvironmentService";
export { createLaneTemplateService } from "./services/lanes/laneTemplateService";
export { createProjectNewLaneSettings } from "./services/lanes/projectNewLaneSettings";
export { runDefaultLaneEnvironmentSetup } from "./services/lanes/laneEnvironmentSetup";
export { createLaneWorktreeLockService } from "./services/lanes/laneWorktreeLockService";
export { createPortAllocationService } from "./services/lanes/portAllocationService";
export { createLaneProxyService } from "./services/lanes/laneProxyService";
export {
  releaseLaneRuntimeResources,
  teardownArchivedLaneEnvironment,
} from "./services/lanes/laneRuntimeLifecycle";
export { createOAuthRedirectService } from "./services/lanes/oauthRedirectService";
export { createRuntimeDiagnosticsService } from "./services/lanes/runtimeDiagnosticsService";
export {
  createSessionService,
  STALE_RUNNING_SESSION_RESCAN_DELAY_MS,
} from "./services/sessions/sessionService";
export { createLateBoundSettle, createSettleWiring } from "./services/sessions/settleWiring";
export { createSessionDeltaService } from "./services/sessions/sessionDeltaService";
export { createDiffService } from "./services/diffs/diffService";
export { createConflictService } from "./services/conflicts/conflictService";
export { createDiskPressureMonitor } from "./services/storage/diskPressure";
export { createStorageInsightsService } from "./services/storage/storageInsightsService";
export { createTestService } from "./services/tests/testService";
export { createOperationService } from "./services/history/operationService";
export { createGitOperationsService } from "./services/git/gitOperationsService";
export { createProjectSearchService } from "./services/search/searchServiceWiring";
export { createExternalSessionsService } from "./services/externalSessions/externalSessionsService";
export { chatImportedRefsProvider } from "./services/externalSessions/liveChatProviderRefs";
export { createAiIntegrationService } from "./services/ai/aiIntegrationService";
export { createPrService } from "./services/prs/prService";
export { createPrPollingService } from "./services/prs/prPollingService";
export { createPrWatchService } from "./services/prs/prWatchService";
export {
  createPrShellLinkWatcher,
  shellPrBodyRepairVia,
} from "./services/prs/prShellLinkWatcher";
export {
  chatLivenessReader,
  createPrMergeAutoSettlementService,
} from "./services/prs/prMergeAutoSettlementService";
export { emitPrCardsForChange } from "./services/prs/prChatCards";
export {
  createAutomationService,
  dispatchLaneAutomation,
} from "./services/automations/automationService";
export { createAutomationPlannerService } from "./services/automations/automationPlannerService";
export { createAutomationSecretService } from "./services/automations/automationSecretService";
export {
  createAutomationIngressService,
  createKvIngressCursorStore,
} from "./services/automations/automationIngressService";
export {
  createLinearAccessTokenGetter,
  createLinearIngressService,
} from "./services/automations/linearIngressService";
export { buildLinearAutomationDispatches } from "./services/automations/linearAutomationDispatch";
export { createCursorCloudIngressService } from "./services/automations/cursorCloudIngressService";
export { createCursorCloudFleetService } from "./services/chat/cursorCloudFleetService";
export { createCloudAgentsServiceFromHost } from "./services/chat/cloudAgentsService";
export { resolveDevinCloudBinary } from "./services/chat/devinCloudBinary";
export { buildCursorCloudAutomationDispatches } from "./services/automations/cursorCloudAutomationDispatch";
export { openCursorCloudCredentialStore } from "./services/chat/cursorCloudCreateOptions";
export { createGithubPollingService } from "./services/automations/githubPollingService";
export { createWebhookRemoteSource } from "./services/automations/webhookAutomationFactory";
export { createCtoStateService } from "./services/cto/ctoStateService";
export { createCtoMemoryService } from "./services/cto/ctoMemoryService";

/** One Android stream hub (the emulators' live pictures) for every project context in this process. */
export const androidStreamHub = createAndroidStreamHub();

/** One warm-runtime budget for every project context in this process. */
export const chatRuntimeBudget = createChatRuntimeBudget();

export { createLaneRuntimeEnvResolver, createSessionLinearEnvResolver } from "./services/pty/terminalSessionEnv";
export { createLinearClient } from "./services/cto/linearClient";
export { createLinearIssueTracker } from "./services/cto/linearIssueTracker";
export { createLinearLiveStatusService } from "./services/cto/linearLiveStatusService";
export { createLinearChatLinkPublisher, publishLinearLaneCard } from "./services/cto/linearLaneCardService";
export { createComputerUseArtifactBrokerService } from "./services/computerUse/computerUseArtifactBrokerService";
export { createIosSimulatorService } from "./services/ios/iosSimulatorService";
export { readProjectSimModel } from "./services/apple/applePlanPrefs";
export { createMacDesktopService } from "./services/macDesktop/macDesktopService";
export { createAndroidEmulatorService } from "./services/android/androidEmulatorService";
export { sqlAndroidLaneDeviceRepo } from "./services/android/androidLaneRelease";
export { resolveScrcpyServerJarPath } from "./services/android/scrcpyServer";
export { createMacDesktopLogger } from "./services/macDesktop/macDesktopLogger";
export { createWindowsDesktopSeatAdapter } from "./services/windowsDesktop/windowsDesktopSeatProvider";
export { createLinuxDesktopSeatAdapter } from "./services/linuxDesktop/linuxDesktopSeatProvider";
export { feedDemoTrackFromChatEvent } from "./services/demoVideo/demoTrackRegistry";
export { createAppleStreamRelayForService } from "./services/ios/appleStreamRelayForService";
export { hasAppleLocalViewer } from "./services/ios/appleLocalViewers";
export { createAppControlService } from "./services/appControl/appControlService";
export { createDemoEngineSet } from "./services/demoVideo/demoEngines";
export { staleLaneDays } from "../shared/laneCleanup";
export { createRegisteredSyncPeerGate } from "./services/state/syncPeerCompactionGate";
export { terminalShellPreferenceStoreFor } from "./services/pty/terminalShells";
export { createSupervisedPtyLoader } from "./services/pty/supervisedPtyHost";
export { appControlFrameEventLaneId } from "../shared/appControlFrameDemand";
export { createProcessRegistryService } from "./services/runtime/processRegistryService";
export { readHeadShaViaFs } from "./services/git/gitHeadFs";
export { createJobEngine } from "./services/jobs/jobEngine";
export { consumeFirstOpenStabilityMarker } from "./services/projects/projectLocalDatabase";
export { createTerminalWatchService } from "./services/pty/terminalWatchService";
export { openExternalUrl } from "./services/shared/externalLinks";
export { createAdeProjectService } from "./services/projects/adeProjectService";
export { createConfigReloadService } from "./services/projects/configReloadService";
export { createKeybindingsService } from "./services/keybindings/keybindingsService";
export { createAgentToolsService } from "./services/agentTools/agentToolsService";
export { createOnboardingService } from "./services/onboarding/onboardingService";
export { createProjectSecretService } from "./services/secrets/projectSecretService";
export { createBudgetCapService } from "./services/usage/budgetCapService";
export { getSessionWithChatProjection } from "./services/sessions/chatSessionProjection";
export { DEFAULT_APPLE_REMOTE_BITRATE_KBPS } from "../shared/appleDeviceSettings";
export { resolveSessionLaneId } from "./services/lanes/resolveSessionLaneId";
