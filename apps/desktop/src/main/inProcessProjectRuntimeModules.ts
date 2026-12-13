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
export { createProjectNewLaneSettings } from "./services/lanes/newLaneSettingsStore";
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
