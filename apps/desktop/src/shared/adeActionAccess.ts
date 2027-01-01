/**
 * Whether each ADE action only reads, or changes something.
 *
 * Every action in `ADE_ACTION_ALLOWLIST` (main/services/adeActions/actionPolicy)
 * is declared here, once, as `read` or `write`; `actionPolicy.test.ts` fails
 * when the two disagree, so a new action cannot ship undeclared.
 *
 * Two decisions read it. While a project tab is switching, the preload refuses
 * a write, because the project it was meant for is ambiguous, and lets a read
 * go ahead. After a dropped connection, the runtime pools run a call again only
 * when `isReplaySafeAdeAction` says so.
 *
 * Declare by what the action does, not by its name. `lane.portGetLease`
 * creates the lease it cannot find, `automations.webhookGetEndpoint` and
 * `automations.webhookList` register URLs with the relay, and
 * `ai.getCursorAgentUsage` records billed usage, so all four are writes.
 * When unsure, declare `write`: a read declared as a write only fails during a
 * switch, but a write declared as a read can land on the wrong project.
 *
 * `live` marks what only the running brain can answer (`isLiveOnlyAdeAction`):
 * `"all"` for a whole domain, or the named actions.
 */

import { CLOUD_PHONE_BUILD_ACTIONS, CLOUD_PHONE_SPEND_ACTIONS, CLOUD_PHONE_USER_ONLY_ACTIONS } from "./cloudPhone";
import { BRAND } from "./brand";
import type { CloudWakeReason } from "./adeCloud/wakeReason";

export type AdeActionAccess = "read" | "write";

type AdeActionAccessTable = Readonly<
  Record<string, {
    readonly read: readonly string[];
    readonly write: readonly string[];
    readonly live?: "all" | readonly string[];
  }>
>;

export const ADE_ACTION_ACCESS: AdeActionAccessTable = {
  account: {
    read: [
      "getToken",
    ],
    write: [
      "startLogin", "pollLogin", "startDeviceLogin", "pollDeviceLogin", "status", "cancelLogin",
      "signOut", "createToken",
    ],
  },
  attention: {
    live: "all",
    read: [
      "getSnapshot", "getPreferences",
    ],
    write: [
      "acknowledge", "reportPresence", "putPreferences", "putMachinePreferences",
      "sendNotification",
    ],
  },
  keep_awake: {
    live: "all",
    read: ["getSnapshot"],
    write: ["setLevel", "migrateLegacyPreference", "fixSystemSleep"],
  },
  remote_mcp: {
    read: ["getStatus", "listActivity"],
    write: ["setEnabled", "setMachineIncluded", "createToken", "updateConnection", "setConnectionWebhook", "removeConnection"],
  },
  lane_share: {
    read: ["list", "listReceived", "links", "listRequests", "laneSettings", "moveList", "moveReceiveStatus", "movePackStatus"],
    write: [
      "create", "updateRights", "revoke", "resendInvite", "leave",
      "createLink", "revokeLink", "approveRequest", "denyRequest", "setLaneSettings",
      "moveStart", "moveRespond", "moveCancel", "moveReceivePrepare", "moveReceiveBegin", "moveReceiveChunk", "moveReceiveLand", "moveReceiveCancel", "movePackStart", "movePackChunk", "movePackRelease",
    ],
  },
  lane: {
    live: [
      "proxyAddRoute", "proxyRemoveRoute", "proxyStart", "proxyStop",
      "portAcquire", "portGetLease", "portRecoverOrphans", "portRelease",
    ],
    read: [
      "checkBranchName", "cloudStartBranch", "diagnosticsGetLaneHealth", "diagnosticsGetStatus", "getBranchDrift",
      "getDefaultTemplate", "getNewLaneDefaults", "getDeleteRisk", "getDependencyStatus", "getHotSparePoolStatus", "getLeftoverWorktree", "getReclaimRisk",
      "getEnvStatus", "getEnvInitIncomplete", "getOverlay", "getSummary", "getTemplate",
      "list", "listDeleteProgress", "listDeletedLanes", "listSnapshots",
      "listTemplates", "listLinearIssuesForLaneSessions",
      "listLinearIssuesForSession", "listGitHubIssuesForLaneSessions",
      "listGitHubIssuesForSession", "oauthDecodeState", "oauthGenerateRedirectUris",
      "listJiraIssuesForLaneSessions", "listJiraIssuesForSession",
      "oauthGetStatus", "oauthListSessions", "portListConflicts", "portListLeases",
      "previewBranchSwitch", "proxyGetPreviewInfo", "proxyGetStatus",
    ],
    write: [
      "acknowledgeDependencyStatus", "archive", "archiveAndReclaim", "attachLinearIssueToSession", "attachGitHubIssueToSession",
      "attachJiraIssueToSession",
      "cancelDelete", "cancelGitWrite", "create", "pushCloudStartBranch",
      "delete", "deleteGithubBranch", "deleteLeftoverWorktree", "deleteTemplate", "detachLinearIssueFromSession",
      "detachGitHubIssueFromSession", "diagnosticsActivateFallback",
      "detachJiraIssueFromSession",
      "diagnosticsDeactivateFallback", "diagnosticsRunFullCheck", "diagnosticsRunHealthCheck",
      "finish", "importBranch", "initEnv",
      "removeDeletedLane", "restoreDeletedLane",
      "linkLinearIssues", "oauthEncodeState", "oauthUpdateConfig", "portAcquire", "portGetLease",
      "portRecoverOrphans", "portRelease", "proxyAddRoute", "proxyRemoveRoute", "proxyStart",
      "proxyStop", "refreshSnapshots", "rebaseAbort", "rebasePush", "rebaseRollback",
      "rebaseStart", "rename", "renameBranch", "resolveBranchDrift", "applyTemplate", "saveTemplate",
      "setDefaultTemplate", "setNewLaneDefaults", "setComputerBranchNames", "switchBranch", "unarchive", "undoFinish", "unlinkLinearIssues",
      "updateAppearance",
    ],
  },
  proxy: {
    live: "all",
    read: [],
    write: [
      "ensureRunning", "setDisabled", "signIn", "signOut", "stop", "status",
    ],
  },
  git: {
    read: [
      "getCommit", "getCommitMessage", "isCommitInLaneHistory", "getConflictState",
      "getFileHistory", "getOpenPrForBranch", "getOriginRemote", "getUserIdentity",
      "getSyncStatus", "getSyncStatuses", "listBranches", "listCommitFiles", "listRecentCommits",
      "listStashes",
    ],
    write: [
      "abortRebase", "checkoutBranch", "cherryPickCommit", "commit", "continueRebase",
      "createTag", "discardFile", "fetch", "mergeAbort", "mergeBaseIn",
      "mergeContinue", "pull", "push", "rebaseAbort", "rebaseContinue", "redoLastHeadChange",
      "resetToCommit", "restoreStagedFile", "revertCommit", "stageAll", "stageFile",
      "stagePaths", "stash", "stashApply", "stashClear", "stashDrop", "stashPop", "stashPush",
      "sync", "undoLastHeadChange", "unstageAll", "unstageFile", "unstagePaths",
    ],
  },
  diff: {
    read: [
      "getChanges", "getBranchChanges", "getLaneDiffStats", "listLaneDiffStats", "getFileDiff",
      "getFilePatch",
    ],
    write: [],
  },
  conflicts: {
    read: [
      "getBatchAssessment", "getLaneStatus", "getRiskMatrix", "listOverlaps", "listProposals",
      "scanRebaseNeeds", "getRebaseNeed",
    ],
    write: [
      "applyProposal", "prepareProposal", "rebaseLane", "requestProposal", "runPrediction",
      "simulateMerge", "undoProposal",
    ],
  },
  pr: {
    read: [
      "getActionRuns", "getActionRunsByGithub", "getBranchRuns", "getActivity",
      "getActivityByGithub", "getWorkflowGraph", "getCheckLog", "getChecks", "getChecksByGithub",
      "getStatusByGithub", "getComments", "getCommentsByGithub", "getCommits",
      "getCommitsByGithub", "getConflictAnalysis", "getDetail", "getDetailBundle",
      "getDetailByGithub", "getDeployments", "getForLane", "getFiles", "getFilesByGithub",
      "getGithubSnapshot", "listGithubFilterOptions", "searchGithubPrs", "listGithubStacks",
      "getMobileGithubDetail", "getMobileSnapshot",
      "getPrHealth", "getReviewThreads", "getReviewThreadsByGithub",
      "searchMentionables", "getRepoReferences",
      "getReviews", "getReviewsByGithub", "getStatus", "listAll",
      "listPrsByLane",
      "listOpenPullRequests", "listSnapshots", "listWithConflicts", "listChatSessionsForPr",
      "getStackLinkOffer", "getChatWatches", "resolveMedia",
    ],
    write: [
      "addComment", "reconcileOnFocus", "syncLanePr",
      "cleanupBranch",
      "closePr", "createFromLane", "createLaneFromPrBranch",
      "createGithubStack", "delete",
      "ingestGithubWebhook", "land", "linkToLane", "postReviewComment",
      "reactToComment", "refresh", "addGithubStackPullRequests",
      "requestReviewers", "resolveReviewThread", "retargetBase", "reopenPr", "setDraft",
      "setAutoMerge", "replyToReviewThread", "rerunChecks", "setLabels", "addLabels", "removeLabels", "setAssignees",
      "setReviewThreadResolved",
      "preflightCreateLaneFromPrBranch", "submitReview", "syncGithubStacks",
      "unstackGithubStack", "linkChatSession", "unlinkChatSession", "linkChatStack",
      "setChatWatch", "updateBody", "updateBranch", "updateComment", "updateDescription",
      "updateTitle",
    ],
  },
  tests: {
    live: ["run", "stop"],
    read: [
      "getLogTail", "listRuns", "listSuites",
    ],
    write: [
      "run", "stop",
    ],
  },
  chat: {
    live: "all",
    read: [
      "getAvailableModels", "getLaunchDefaults", "getClaudeSessionInfo",
      "getClaudeSessionMessages", "getChatEventHistory", "getChatEventHistoryPage", "openBundle",
      "getContextUsage", "getClaudeUsage", "getImageDataUrl", "getMainTranscript", "getSubagentTranscript", "getTeamBoard",
      "getCodexRealtimeState", "getCodexGoal", "listClaudeOutputStyles",
      "getSessionCapabilities", "getSessionSummary", "getTurnStatus", "listPendingInputs", "getSlashCommands",
      "getTurnFileDiff", "getParallelLaunchState", "waitFor", "listWaits", "listEventWaits", "getLaunch", "getChatEvents",
      "listLaunches", "listScheduledWork", "getScheduledWorkState", "listInterruptedChats",
      "listClaudePlugins", "listCodexPlugins", "listCodexHooks", "listClaudeSessions", "listSessions",
      "listCliChildSessions", "listSubagents", "listDrafts", "getDraft", "listThreadComments",
      "getClaudePluginUi", "getCopilotShellAuthPrompts", "getMcpApp", "listMcpAppGrants",
      "modelCatalog", "codexFuzzyFileSearch", "fileSearch", "listMentionSuggestions",
      "preflightCrossMachineDestination", "getCrossMachineHandoffOptions",
      "getCrossMachineBatchMove", "crossMachineBatchSourceChanged",
      "previewCrossMachineHandoff", "resolveSmartLinkPreview", "resolveSmartLinkImage", "resolveSourceFavicons",
      "readTranscript", "readTranscriptPage", "readToolOutput", "suggestLaneNameFromPrompt",
      "generateAutoLaneIdentity", "resolveBranchVars", "listDeletedChats", "getDeletedChatDetail", "getDeviceSources", "getDevicePick",
      "getRootFullAccess", "getFallbackChain",
    ],
    write: [
      "archiveSession", "cancelDispatchedSteer", "cancelSteer", "createSession", "deleteSession",
      "reopenDeletedChat", "removeDeletedChats", "setRootFullAccess",
      "dispatchSteer", "editSteer", "ensureCtoSession", "moveSteer", "setCodexGoal",
      "setCodexGoalStatus", "clearCodexGoal", "setGoal", "editGoal", "pauseGoal", "resumeGoal", "clearGoal",
      "startCodexRealtime", "stopCodexRealtime",
      "startGeminiVoice", "executeGeminiVoiceTool", "syncGeminiVoiceState", "stopGeminiVoice",
      "resetCodexMemory", "terminateCodexBackgroundTerminal", "interrupt",
      "interruptWithQueueMode", "stopTask", "backgroundCommand", "messageSubagent", "controlSubagent", "restartSession", "refreshIntegrations", "armWait", "cancelWait", "createEventWait", "cancelEventWait", "armWebhook", "listWebhooks", "cancelWebhook",
      "holdBackgroundWork", "recoverTurn", "recoverCodexTurn", "resolveUnprocessedMessage", "reactToMessage",
      "recoverContinuity", "restoreCancelledQueue", "killDroidWorker", "launchCli",
      "launchHeadless", "startLaunch", "cancelLaunch", "retryLaunch", "resumeCloudCliSignIn", "startLaunchNow",
      "queueLaunchMessage", "completeLaunchClient", "createScheduledWork", "armUpdateResume", "releaseChatRuntime",
      "createDraft", "createDraftWithImages", "updateDraft", "deleteDraft", "claimDraft", "sendDraftNow",
      "createThreadComment", "updateThreadComment", "deleteThreadComment", "messageSession",
      "typeIntoCli", "actOnClaudePluginUi", "answerCopilotShellAuthPrompt",
      "approveToolUse", "handoffSession", "startSideChat", "endSideChat", "prepareCrossMachineHandoff",
      "validateCrossMachineSource", "fastForwardCrossMachineHandoffLane",
      "acceptCrossMachineHandoff", "markCrossMachineHandoff", "startCrossMachineHandoff",
      "cancelCrossMachineHandoff", "retryCrossMachineHandoff",
      "resolveCrossMachineHandoffApproval", "acknowledgeCrossMachineHandoff", "respondToInput",
      "clearAsk", "setDeviceSource", "setDevicePick", "askDevicePick",
      "startCrossMachineBatchMove", "retryCrossMachineBatchMove", "importCrossMachineHandoffLane",
      "resolveCrossMachineBatchMoveApproval",
      "dismissPendingInput", "reloadClaudePlugins", "rewindFiles", "saveTempAttachment",
      "saveTempAttachmentPart", "copyTempAttachment", "createAttachmentUpload", "sendMessage", "createSessionAndSend", "setClaudeOutputStyle",
      "setParallelLaunchState", "cancelScheduledWork", "resumeUsageLimitNow",
      "continueUsageLimitOnAlternate", "switchAccount", "setFallbackChain", "setScheduledWorkPaused",
      "setScheduledWorkItemPaused", "runScheduledWorkNow", "steer",
      "unarchiveSession", "updateSession", "regenerateSessionMetadata", "setSpawnKind", "setParent",
      "dismissSubagentTakeoverPrompt", "warmupModel", "prewarmDraft", "mcpAppRequest", "revokeMcpAppGrant",
      "leadSilent", "leadUpdate",
    ],
  },
  keybindings: {
    read: [
      "get",
    ],
    write: [
      "set",
    ],
  },
  ai: {
    read: [
      "getStatus", "jevDecide", "jevStatus", "getContinueAfterRestart", "getProviderMachineSettings", "getMachineUpdateTrack", "getOpenCodeRuntimeDiagnostics", "isOpenCodeInstalled", "museBinaryStatus", "pinnedToolStatus", "getProviderContextInventory", "antigravitySignInStatus", "copilotAccountsList", "copilotAccountsSignInRead", "cliLoginStatus", "listAccountProviderApiKeys", "listApiCredentials",
      "getApiCredential", "listApiKeys", "opencodeAuthMethods", "opencodeAccounts", "listHarnessRoutes",
      "piLoginProviders", "cursorAuthStatus", "listCursorCloudRepositories",
      "listCursorCloudAgents", "listCursorCloudRuns", "getCursorCloudLaneSecretNames",
      "getCursorCloudAgent", "listCursorCloudArtifacts", "getCursorCloudFleet",
      "listCloudAgents",
    ],
    write: [
      "getCursorAgentUsage", "ensureMuseBinary", "pinnedToolDownload", "antigravitySignInStart", "antigravitySignInComplete",
      "antigravitySignInCancel", "copilotAccountsReuseGithub", "copilotAccountsSignInStart", "copilotAccountsSetWhere", "copilotAccountsRemove", "copilotAccountsSetDefault", "cliLoginStart", "cliLoginSubmitCode", "cliLoginCancel",
      "museSettings", "museSettingsClose",
      "acpProviderDiagnostics", "runAcpProviderDoctor", "saveAccountProviderApiKey", "setProviderApiKeyWhere", "testProviderApiKey", "storeApiCredential", "removeApiCredential",
      "verifyApiKeyConnection", "loadProviderModels", "verifyProviderSignIn", "storeApiKey", "deleteApiKey", "updateConfig", "setContinueAfterRestart", "setProviderMachineSettings",
      "opencodeOAuthStart", "opencodeOAuthCancel", "setOpencodeProviderKey",
      "clearOpencodeProviderKey", "opencodeAccountActivate", "opencodeAccountRename",
      "opencodeAccountRemove", "opencodeCloudConnect", "refreshModelsDev", "testHarnessRoute", "harnessLaunchEnv",
      "piLoginStart", "piLoginSubmit", "piLoginCancel", "cursorAuthLogin", "cursorAuthLogout",
      "cursorAuthCancel", "createCursorCloudRun", "archiveCursorCloudAgent",
      "unarchiveCursorCloudAgent", "deleteCursorCloudAgent", "downloadCursorCloudArtifact",
      "cursorCloudStreamRun", "cancelCursorCloudRun", "cursorCloudFollowUp",
      "openCursorCloudChat", "watchCursorCloudMirror", "resolveCursorCloudAgentLane",
      "pullCursorCloudAgentIntoLane", "stopCursorCloudAgentRun", "openCloudAgent",
      "stopCloudAgent", "archiveCloudAgent", "launchCloudAgent",
    ],
  },
  onboarding: {
    read: [
      "detectDefaults", "getStatus",
    ],
    write: [
      "complete", "setDismissed",
    ],
  },
  automation_planner: {
    read: [],
    write: [
      "parseNaturalLanguage", "saveDraft", "simulate", "validateDraft",
    ],
  },
  cto_state: {
    live: "all",
    read: [
      "getAccountCopyStatus", "getHomeMachine", "getAttention", "getNeeds", "getIdentity", "getOnboardingState", "getSnapshot", "previewSystemPrompt",
    ],
    write: [
      "adoptAccountCopy", "setHomeMachine", "completeOnboardingStep", "refreshContext", "runProjectScan", "updateIdentity",
    ],
  },
  bots: {
    read: ["list"],
    write: ["registryWrite", "deleteBot"],
  },
  cto_memory: {
    read: [
      "getSkill", "getSnapshot", "searchArchive",
    ],
    write: [
      "deleteSkill", "recallArchived", "recordDiscovery", "tidy", "undoLearned", "updateNotes", "updateOpenWork", "writeSkill",
    ],
  },
  session: {
    live: "all",
    read: [
      "get", "getDelta", "getLifecycleSettings", "list",
      "listWorkGroups", "readTranscriptTail",
    ],
    write: [
      "backfillDeltas", "clearWokeMarker", "deleteSession", "dissolveWorkGroup", "moveOnBoard",
      "reportCliTurnSignal", "requestSessionAttention", "setSessionActivity", "setSessionStatusNote",
      "setSettleOverride", "setWorkGroup", "undoBoardMove", "snoozeSession", "snoozeSessions", "settleSession",
      "settleSessions", "updateLifecycleSettings", "updateWorkGroup", "unsettleSession", "unsettleSessions",
      "updateMeta", "wakeSession", "wakeSessions", "setLead", "generateLeadAvatar",
    ],
  },
  operation: {
    read: [
      "get", "list",
    ],
    write: [
      "finish", "start",
    ],
  },
  ade_project: {
    read: [
      "getSnapshot",
    ],
    write: [
      "clearLocalData", "initializeOrRepair", "runIntegrityCheck",
    ],
  },
  project_config: {
    read: [
      "diffAgainstDisk", "get",
    ],
    write: [
      "resolveAccountSettingNotice", "save", "setPrTranscriptGists", "validate",
    ],
  },
  project_secret: {
    // The open card lives in the running brain's chat.
    live: ["request", "answerWithSaved"],
    read: [
      "list", "get",
    ],
    write: [
      "set", "copy", "delete", "request", "exec", "answerWithSaved",
    ],
  },
  // Passwords: agents read summaries (sites, usernames, never a value). The
  // writes and the one value read (`resolveForFill`) are the person's, and
  // `resolveForFill` only for this computer's own desktop app.
  passwords: {
    // Sign-in needs the running brain's browser bridge and chats.
    live: ["signin", "signup", "requestLogin", "answerLoginWithSaved"],
    read: ["status", "activity", "code", "list", "loginsForPage", "previewLaneEnv"],
    write: ["saveLogin", "saveSecret", "remove", "importCsv", "importSecrets", "importLaneEnv", "exportSecrets", "sync", "resolveForFill", "setEnabled", "setCloudEnabled", "reset", "requestLogin", "answerLoginWithSaved", "signin", "signup", "recordUse", "revealValue", "passkeysForRp", "savePasskey"],
  },
  // Messages on the Mac the person sits at: reading follows its Read Texts
  // switch; each text an agent sends is approved on a card first.
  messages: {
    // Every call reaches the Mac the person sits at, through the running brain.
    live: "all",
    read: ["status", "recent", "chats", "codeWait"],
    write: ["send"],
  },
  // All 7 "This Mac" native integrations: Messages, Contacts, Notes, Reminders, Calendar, Mail, Location.
  mac_apps: {
    live: "all",
    read: ["listStatuses", "getStatus", "contactsSearch", "notesList", "remindersList", "calendarList", "mailList", "locationGet"],
    write: ["setSettings", "notesCreate", "notesDelete", "remindersCreate", "remindersComplete", "remindersDelete", "calendarCreate", "calendarDelete", "mailCompose"],
  },
  // Composio Platform app connections, 3-tier approvals, and MCP bridge (account-wide, Where-scoped).
  composio_apps: {
    live: ["requestConnect"],
    read: ["catalog", "list", "getChatPolicy", "listApprovals"],
    write: ["connect", "requestConnect", "update", "disconnect", "setChatPolicy", "resolveApproval", "mcpCall"],
  },
  // The account's App Store Connect key: the status never carries it.
  // Apple ID onboarding runs strictly in the local desktop brain (live-only).
  app_store_connect: {
    read: ["getStatus", "appleIdStatus", "appleIdWarmSession", "getLocalWebSessionStatus", "listApps", "appStatus", "activity"],
    write: [
      "connect", "verify", "disconnect", "setWhere",
      "setDefaultTeam", "removeTeam", "setProjectTeam", "setAllowLocalAscLogin",
      "appleIdStart", "appleIdSubmitCode", "appleIdSelectTeam", "appleIdConfirmCreate", "appleIdCancel",
    ],
    live: [
      "setAllowLocalAscLogin", "getLocalWebSessionStatus",
      "appleIdStart", "appleIdStatus", "appleIdSubmitCode", "appleIdSelectTeam", "appleIdConfirmCreate", "appleIdCancel", "appleIdWarmSession",
    ],
  },
  integration_connect: {
    live: ["request"],
    read: ["status"],
    write: ["request"],
  },
  project_publish: {
    live: ["request"],
    read: [],
    write: ["request"],
  },
  cloud: {
    read: [
      "access", "status", "list", "hours", "referral", "limits", "cloud_sign_in_status", "lane_launch_status", "saved_chat_machine",
      "health",
      "lanes", "lane_show", "lane_git", "saved_chats_list", "saved_chats_read", "sessions_list", "session_read", "backups_list", "snapshots_list", "jobs_list", "project_overview",
      "kept_lane_move_preview", "kept_lane_move_status", "pending_approvals", "runner_status",
    ],
    write: [
      "sleep", "wake", "computer_sign_in", "resize", "delete", "invite_redeem", "phone_provider",
      "kept_lane_move",
      "update", "set_limits", "lane_launch", "lane_launch_cancel", "tier_request", "tier_request_answer", "respond_approval", "recommend",
      "runner_ensure", "runner_stop", "runner_membership_register",
      "clear_caches", "grow_disk",
      "lane_delete", "lane_free", "lane_start", "lane_keep", "saved_chat_delete", "session_delete", "backup_forget", "snapshot_delete", "job_cancel",
      "cloud_sign_in_start", "cloud_sign_in_code", "cloud_sign_in_cancel", "cloud_sign_in_save_key", "cloud_sign_in_remove",
      "cloud_sign_in_keep",
    ],
    // Claude's sign-in for new machines is a terminal the brain keeps open.
    // A kept lane's move to this machine is a job in the brain.
    // Out-of-chat approval cards live in the running brain's in-memory broker.
    live: ["cloud_sign_in_start", "cloud_sign_in_code", "cloud_sign_in_cancel", "cloud_sign_in_keep", "kept_lane_move_preview", "kept_lane_move", "kept_lane_move_status", "pending_approvals", "respond_approval"],
  },
  mcp_registry: {
    live: ["request", "remove", "chatStatus"],
    read: ["list", "chatStatus"],
    write: ["request", "remove"],
  },
  settings: {
    read: ["list", "get"],
    write: ["set", "reset"],
  },
  account_settings: {
    read: [
      "list", "deletedKeys", "get",
    ],
    write: [
      "set", "remove", "sync",
    ],
  },
  account_vault: {
    read: [
      "list", "get",
    ],
    write: [
      "set", "remove", "sync", "pendingKeys", "setWhere",
    ],
  },
  linear_credentials: {
    read: [
      "getStatus",
    ],
    write: [
      "clearOAuthClientCredentials", "clearToken", "setOAuthClientCredentials", "setOAuthToken",
      "setToken",
    ],
  },
  linear_oauth: {
    read: [
      "getSession",
    ],
    write: [
      "cancelSession", "startSession",
    ],
  },
  linear_agent: {
    live: "all",
    read: [
      "getInstallSession", "getOverview",
    ],
    write: [
      "registerMember", "startInstall", "uninstall", "unregisterMember", "updateSettings",
    ],
  },
  linear_issue_tracker: {
    read: [
      "countIssues", "getIssueCreateOptions", "listProjectMilestones", "fetchIssueById",
      "fetchIssueComments", "getIssuePickerData", "getConnectionStatus", "getQuickView",
      "getStatus", "getWorkflowCatalog", "listCustomViews", "listLabels", "listIssues",
      "listNotifications", "listProjects", "listWorkflowStates", "listUsers", "searchIssues",
      "getViewPreferences", "getRailData", "getDocument",
      // Saves the issue's pictures into this project's cache; changes nothing in Linear.
      "fetchIssueImages",
    ],
    write: [
      "addIssueLabel", "addLabel", "archiveIssue", "cancelIssue", "createComment", "createFollowUpIssue",
      "deleteComment", "deleteIssue", "markIssueDuplicate", "reopenIssue", "restoreIssue",
      "createIssue", "createIssueRelation", "createProjectUpdate", "uploadFile",
      "fetchIssuesByIds", "graphql", "markNotification", "removeIssueLabel", "updateComment",
      "updateIssue", "updateIssueAssignee", "updateIssuePriority", "updateIssueState",
      "updateViewPreferences",
    ],
  },
  github: {
    read: [
      "getAppInstallationStatus", "getAppUserAuthStatus", "getRepoOrThrow", "getRemoteStatus",
      "getRequestBudget", "getStatus", "isRepoStarred", "listRepoAutolinks", "listRepoCollaborators",
      "listRepoIssues", "getIssue", "getRepoIssueSummary", "listRepoIssueList",
      "getIssueWriteAccess", "listIssueTemplates", "listIssueTypes", "listRepoMilestones",
      "listIssueComments", "listRepoLabels",
    ],
    write: [
      "clearToken", "clearAppUserAuth", "detectRepo", "createRepoAutolink", "createIssue",
      "linkSubIssue", "updateIssue", "commentOnIssue", "pollAppUserDeviceAuth",
      "publishCurrentProject", "setGhAccountSharing", "setAccountCredentialOnComputer", "setToken", "startAppUserDeviceAuth",
    ],
  },
  jira: {
    read: [
      "getConnectionStatus", "listProjects", "listIssues", "getIssue", "listComments",
      "listTransitions", "listAssignableUsers", "listLabels", "getCreateMeta",
    ],
    write: [
      "connect", "disconnect", "addComment", "updateIssue", "transitionIssue", "createIssue",
    ],
  },
  issues: {
    read: ["list", "get", "resolve"],
    write: ["comment", "setState", "create"],
  },
  usage: {
    read: [
      "getAdeUsageStats", "getCostBreakdown", "getModelCatalog", "getModelDetail", "getModelPriceOverrides",
      "getModelRoutes", "getModelSheet", "getRouterEfficiency", "getRouterShadowSummary", "getTurnUsageSummary",
      "getUsageLimits", "getUsageSnapshot",
    ],
    write: [
      "applyAccountRollups", "applyPeerLiveQuota", "consumeResetCredit", "forceRefresh", "noteQuotaDemand",
      "refreshHistory", "poll", "previewModelRoute", "refreshModelRegistry",
      "setModelPriceOverride", "start", "stop",
    ],
  },
  analytics: {
    read: [
      "getStatus",
    ],
    write: [
      "capture", "setEnabled", "flush",
    ],
  },
  storage: {
    read: [
      "cleanupPreview", "deletedLaneChatsSummary", "getSnapshot", "laneBuildOutputRemoved",
    ],
    write: [
      "cleanup", "compressNow", "runMaintenanceNow",
    ],
  },
  project_health: {
    read: [
      "getReport",
    ],
    write: [
      "fix", "ignore", "unignore",
    ],
  },
  archive: {
    read: [
      "list", "summary",
    ],
    write: [
      "delete", "restore",
    ],
  },
  budget: {
    read: [
      "checkBudget", "getConfig", "getCumulativeUsage",
    ],
    write: [
      "updateConfig",
    ],
  },
  update: {
    read: [
      "getSnapshot",
    ],
    write: [
      "checkForUpdates", "dismissInstalledNotice", "quitAndInstall",
    ],
  },
  file: {
    read: [
      "blame", "listTree", "listTreeChildren", "listWorkspaces", "quickOpen", "readFile",
      "readFileRange", "readHarnessArtifact", "searchText",
    ],
    write: [
      "createDirectory", "createFile", "deletePath", "refreshGitDecorations", "rename",
      "stopWatching", "watchWorkspace", "writeTextAtomic", "writeWorkspaceText",
    ],
  },
  pty: {
    live: "all",
    read: [
      "list", "getShellSettings",
    ],
    write: [
      "createAuthTerminal", "authTerminal", "create", "dispose", "resize", "resumeSession", "sendToSession", "write", "setDefaultShell", "releaseSignInHold",
    ],
  },
  terminal: {
    live: "all",
    read: [
      "list", "read", "preview", "activeForChat", "listWatches",
    ],
    write: [
      "write", "resize", "signal", "reattachChatCli", "watch", "unwatch",
    ],
  },
  layout: {
    read: [
      "get",
    ],
    write: [
      "set",
    ],
  },
  tiling_tree: {
    read: [
      "get",
    ],
    write: [
      "set",
    ],
  },
  remote_work: {
    live: "all",
    read: [
      "list",
    ],
    write: [
      "delete",
    ],
  },
  machine_stats: {
    live: "all",
    read: ["get", "getMemoryPressure", "listMemoryHogs"],
    write: ["stopProcessGroup"],
  },
  work_tools: {
    live: "all",
    read: [
      "getLaneState", "readObservationPreview", "listDevServers", "probePort", "noteWatching",
      "readBrowserTabFrame", "surfaceStreamTicket", "listHolds", "waitForHandBack",
    ],
    write: [
      "setActiveTool", "show", "acknowledgeShow", "stopDevServer", "sendBrowserTabInput", "surfaceControlGrant",
      "takeOver", "handBack", "handoff", "cancelHandoff",
    ],
  },
  computer_use_artifacts: {
    read: [
      "getOwnerSnapshot", "getBackendStatus", "listArtifacts", "listBrokenArtifacts",
      "readArtifactPreview", "readArtifactRange",
    ],
    write: [
      "deleteArtifacts", "ingestSceneSnapshot", "pruneBrokenArtifacts", "recoverArtifact",
      "updateArtifactReview",
    ],
  },
  // The ADE Cloud iPhone (`cloudPhoneService`): every action but the status
  // read can start a phone, which spends the account's credits, so all are writes.
  cloud_phone: {
    live: "all",
    read: ["getStatus", "tunnelStatus", "expoStatus"],
    write: ["stop", "extend", "tunnelStop", "expoStop", ...CLOUD_PHONE_SPEND_ACTIONS, ...CLOUD_PHONE_BUILD_ACTIONS, ...CLOUD_PHONE_USER_ONLY_ACTIONS],
  },
  ios_simulator: {
    live: "all",
    read: [
      "getStatus", "listDevices", "listLaunchTargets", "deviceList", "getStreamStatus",
      "getAppState", "getForegroundApp", "getScreenSnapshot", "getInspectorSnapshot",
      "settle", "watchFrame",
      "getDeviceSettings", "getEventLog", "recordList", "recordingsTotalBytes",
      "getPreviewCapability", "listPreviewTargets", "resolvePreviewMatch", "getDeviceSession",
      "runtimeList", "getPosture", "getDuoModel", "deviceLeaseStatus", "getAutoRecord", "derivedDataList", "expoPreviewStatus",
      "plan", "getPlanPreferences",
      "listPhysicalDevices", "expoCheckPhysicalCompat", "shareCrashes", "shareDryRun",
    ],
    write: [
      "claim", "attachToChatSession", "deviceLease", "deviceLeaseRelease", "deviceCreate", "deviceAttach", "deviceStart",
      "deviceStop", "deviceDetach", "devicePromote", "deviceDelete", "deviceCleanup", "runTests", "startStream",
      "stopStream", "frame", "launch", "relaunchApp", "terminateApp", "uninstallApp", "openUrl",
      "tap", "longPress", "typeText", "pressKey", "drag", "swipe", "scroll", "touch", "touchPath", "scrollToElement", "pressButton", "rotate", "setPosture", "duoAppStoreScreenshots", "addDuoSkill", "attachRenderProof", "requestRender", "renderAck", "renderComplete", "selectPoint",
      "inspectPoint", "findElement", "tapElement", "fillElement", "waitForElement",
      "assertVisible", "setAppearance", "setContentSize", "setAccessibilityOption",
      "setLocation", "clearLocation", "setPermission", "sendPushNotification", "setStatusBar",
      "clearStatusBar", "startEventLog", "stopEventLog", "screenshot", "captureProofBundle",
      "recordStart", "recordStop", "recordDelete", "ensurePreviewWorkspace",
      "renderCurrentPreview", "renderPreview", "openPreviewWorkspace", "shutdown", "openDevice",
      "closeDevice", "deviceDeleteInstalled", "runtimeInstall", "runtimeInstallCancel",
      "runtimeDelete", "runtimePrune", "xcodeRunFirstLaunch", "installApp", "setAutoRecord", "windowLayout",
      "derivedDataDelete", "expoPreview", "expoPreviewStop", "expoSkillsSync", "scaffoldStarter", "release",
      "setPlanPreference", "clearPlanPreference", "setSpendConsent", "clearSpendConsent",
      "runOnPhysicalDevice", "expoTunnelStart", "expoTunnelStop", "expoSendToPhone", "shareApp", "shareRevoke", "shareCrashesDownload",
    ],
  },
  mac_desktop: {
    live: "all",
    read: [
      "getStatus", "listWindows", "getStreamStatus", "watches",
    ],
    write: [
      "recheckPermissions", "requestPermission", "start", "stop", "open", "claimWindow",
      "releaseWindow", "quitApp", "focusWindow", "minimizeWindow", "closeWindow",
      "requestSharedDesktop", "observe", "click", "type", "press", "scroll", "drag", "move",
      "wait", "watch", "unwatch", "settle", "screenshot", "startRecording", "stopRecording", "requestInputLease", "present",
      "startStream", "stopStream", "takeControl", "returnControl", "renewLease", "setupWindows",
      "takeoverWindows", "useSharedDesktop",
    ],
  },
  copilot: {
    live: "all",
    read: ["getStatus"],
    write: ["start", "stop", "look", "annotate", "clear", "input", "do"],
  },
  android_emulator: {
    live: "all",
    read: [
      "getStatus", "listDevices", "getStreamStatus",
      // P1 agent suite: reads that change nothing on the device.
      "listApps", "getScreenSnapshot", "settle", "findElement", "waitForElement", "assertVisible",
      "readLog", "recordList", "deviceLeaseStatus", "getDeviceSettings",
      // P3 fold and the Compose preview list.
      "getPosture", "listComposePreviews",
      // P1 setup: the plan and the install's progress.
      "getSdkSetupPlan", "getSdkInstallState",
      // P3: the system image list.
      "listSystemImages",
      // Rec: the lane's auto-record switch and the machine preferences.
      "getAutoRecord", "getMachinePreferences",
      // Parity: an app's state and the app in front.
      "getAppState", "getForegroundApp",
    ],
    write: [
      "createDevice", "attachDevice", "start", "stop", "setKeepRunning", "releaseDevice", "deleteDevice",
      // Extra devices: one of the lane's extras becomes its device.
      "devicePromote",
      "startStream", "stopStream", "sendTouch", "tap", "swipe", "sendKey", "sendText",
      "rotate", "screenshot",
      // P1 look.
      "setDeviceColor", "requestRender", "renderAck", "renderComplete", "attachRenderProof",
      // P1 agent suite.
      "installApp", "launchApp", "terminateApp", "uninstallApp", "openUrl", "longPress", "drag",
      "scroll", "tapElement", "fillElement", "scrollToElement", "touchPath", "recordStart", "recordStop", "recordDelete",
      "deviceLease", "deviceLeaseRelease", "setLocation", "setAppearance", "setPermission",
      "captureProofBundle", "setDeviceSetting",
      // P3 fold and Compose previews (a render writes images and files proof).
      "setPosture", "renderComposePreviews",
      // Rec: the lane's auto-record switch; the machine preferences (user-only).
      "setAutoRecord", "setMachinePreferences",
      // P1 setup (user-only: the licences and the SDK folder are the person's).
      "installSdk", "cancelSdkInstall", "setSdkPath",
      // P3: system images (user-only, as the SDK install) and instrumentation tests.
      "installSystemImage", "removeSystemImage", "runInstrumentationTests",
      // Parity: keys, relaunch, one frame, Inspect at a point, the cleanup pass (Apple files them under write too).
      "pressKey", "relaunchApp", "frame", "inspectPoint", "selectPoint", "deviceCleanup",
      // Parity (device track): status bar, Clear location, Play Store screenshots (files proof), windows.
      "setStatusBar", "clearStatusBar", "clearLocation", "storeScreenshots", "windowLayout",
    ],
  },
  app_control: {
    live: "all",
    read: [
      "getStatus", "getSnapshot", "listTargets", "readTerminal", "listDrivers", "getTrace",
      "getRecordingStatus", "getLatestFrame",
    ],
    write: [
      "claim", "launch", "launchInTerminal", "connect", "stop", "focusWindow", "minimizeWindow",
      "screenshot", "inspectPoint", "selectPoint", "click", "typeText", "scroll", "dispatchKey",
      "attachToTarget", "writeTerminal", "signalTerminal", "observe", "agentClick", "agentHover",
      "agentFill", "agentClear", "agentType", "agentPress", "agentScroll", "agentWait", "settle",
      "windows", "switchWindow", "startRecording", "stopRecording", "captureProof",
    ],
  },
  built_in_browser: {
    live: "all",
    read: [
      "getStatus", "getDevServers", "listSessions", "getTrace", "readText", "getConsoleLog", "getNetworkLog",
      "listDownloads", "waitForDownload", "readClipboard",
      // Messages on the person's Mac: reached only through the `messages`
      // domain; the RPC server refuses them as browser actions.
      "messagesStatus", "messagesRecent", "messagesChats",
    ],
    write: [
      "requestOriginAccess", "claim", "startHandoff", "waitForHandoff", "startSession",
      "endSession", "showPanel", "setBounds", "navigate", "createTab", "switchTab", "closeTab",
      "reload", "goBack", "goForward", "stop", "observe", "click", "typeText", "dispatchKey",
      "scroll", "fill", "signin", "signup", "messagesSend", "clear", "wait", "settle", "startInspect", "stopInspect", "captureScreenshot",
      "selectPoint", "selectCurrent", "clearSelection", "setEmulation", "setZoom", "findInPage",
      "stopFindInPage", "setDevTools", "setNetworkLogging", "exportHar", "hover", "drag",
      "selectOption", "uploadFile", "dropFiles", "paste", "writeClipboard", "startRecording", "stopRecording", "noteDemoStep",
      "acknowledgeRemoteRequest", "replyRemoteCall", "attachUserBrowser", "detachUserBrowser",
    ],
  },
  automations: {
    live: [
      "saveRule", "deleteRule", "toggleRule", "setRunOn", "triggerManually", "planTest", "runTest", "cleanUpTestRun",
      "startIngress", "cancelScheduledCleanup", "linearIngressSetup", "linearIngressTeardown",
      "linearIngressPollNow", "webhookCreateEndpoint", "webhookRotateEndpoint", "webhookReplayDelivery",
      "webhookSendTest", "webhookCreateAutomation", "webhookRetire",
    ],
    read: [
      "list", "get", "getHistory", "listRuns", "getRunDetail", "getIngressStatus", "getCapabilities",
      "listIngressEvents", "listScheduledCleanups", "linearIngressGetStatus",
      "webhookListDeliveries", "webhookGetDelivery",
    ],
    write: [
      "webhookList",
      "saveRule", "deleteRule", "toggleRule", "setRunOn", "triggerManually", "planTest", "runTest",
      "cleanUpTestRun", "startIngress", "refreshWebhookGatewayStatus",
      "setWebhookGatewayPublicUrl", "cancelScheduledCleanup", "linearIngressSetup",
      "linearIngressTeardown", "linearIngressPollNow", "webhookCreateEndpoint",
      "webhookGetEndpoint", "webhookRotateEndpoint", "webhookReplayDelivery", "webhookSendTest",
      "webhookCreateAutomation", "webhookRetire",
    ],
  },
  issue: {
    read: [],
    write: [
      "addComment", "setLabels", "close", "reopen", "assign", "setTitle",
    ],
  },
  search: {
    read: [
      "query", "indexStatus",
    ],
    write: [
      "rebuildIndex",
    ],
  },
  "external-sessions": {
    read: [
      "list", "getDetail",
    ],
    write: [
      "import",
    ],
  },
  provider_instances: {
    read: [
      "list", "loginStatus", "getSettings",
    ],
    write: [
      "create", "remove", "signOut", "rename", "setDefault", "setAccent", "dismissReplaced", "removeOwnLogin",
      "restoreOwnLogin", "loginStart", "loginSubmitCode", "loginCancel", "setSettings", "loginCommand", "refresh",
    ],
  },
  provider_logins: {
    read: ["status"],
    write: ["captureNow", "use", "setCloud", "setCloudAll", "remove", "setOnComputer", "chooseComputers", "signOutEverywhere"],
  },
};

const accessByAction = new Map<string, AdeActionAccess>();
const liveDomains = new Set<string>();
const liveActions = new Set<string>();
for (const [domain, declared] of Object.entries(ADE_ACTION_ACCESS)) {
  for (const action of declared.read) accessByAction.set(`${domain}.${action}`, "read");
  for (const action of declared.write) accessByAction.set(`${domain}.${action}`, "write");
  if (declared.live === "all") liveDomains.add(domain);
  else for (const action of declared.live ?? []) liveActions.add(`${domain}.${action}`);
}

/** The declared access, or null for an action this table does not know. */
export function adeActionAccess(domain: string, action: string): AdeActionAccess | null {
  return accessByAction.get(`${domain}.${action}`) ?? null;
}

/**
 * Actions that only the ADE desktop app on the computer that runs them may
 * call, never a desktop driving this computer from another one: the action
 * acts on what is in front of the person (a browser or a prompt on this screen).
 * Each one is also user-only (`ADE_ACTION_USER_ONLY` in actionPolicy).
 * The value is the refusal the person sees, the same in the preload and in
 * the brain.
 */
export const ADE_ACTION_THIS_DESKTOP_ONLY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  passwords: {
    resolveForFill: `Saved logins are filled by ${BRAND.NAME} on the computer whose browser shows the page.`,
    revealValue: `A saved value is shown only in ${BRAND.NAME} on the computer you are using, after Touch ID or Windows Hello.`,
    passkeysForRp: `Passkeys are used by ${BRAND.NAME}'s browser on the computer you are using.`,
    savePasskey: `Passkeys are saved by ${BRAND.NAME}'s browser on the computer you are using.`,
    exportSecrets: "A .env export is written on the computer you are using, after Touch ID or Windows Hello.",
  },
  app_store_connect: {
    setAllowLocalAscLogin: `Run this on that computer. Allowing this computer's local asc login is controlled only by you on that computer.`,
    appleIdStart: `Apple ID sign-in runs only in ${BRAND.NAME} on the computer you are using.`,
    appleIdStatus: `Apple ID sign-in runs only in ${BRAND.NAME} on the computer you are using.`,
    appleIdSubmitCode: `Apple ID sign-in runs only in ${BRAND.NAME} on the computer you are using.`,
    appleIdSelectTeam: `Apple ID sign-in runs only in ${BRAND.NAME} on the computer you are using.`,
    appleIdConfirmCreate: `Apple ID sign-in runs only in ${BRAND.NAME} on the computer you are using.`,
    appleIdCancel: `Apple ID sign-in runs only in ${BRAND.NAME} on the computer you are using.`,
    appleIdWarmSession: `Apple ID sign-in runs only in ${BRAND.NAME} on the computer you are using.`,
  },
};

/** The refusal for a caller that is not this computer's own desktop app, or null when any user client may call it. */
export function thisDesktopOnlyRefusal(domain: string, action: string): string | null {
  return ADE_ACTION_THIS_DESKTOP_ONLY[domain]?.[action] ?? null;
}

/**
 * Whether only the running brain can answer this action.
 *
 * A runtime that is not the brain (the CLI's in-process runtime when no brain
 * answers) is right for project state on disk: lanes, git, PRs, settings. It
 * is wrong for state the brain holds. Its chat service is a stub that mints
 * ids and never runs a turn; its terminals, devices, browsers and schedules
 * die with the command. So whole domains are live (chats, sessions,
 * terminals, devices), and in domains whose reads work from disk the actions
 * that change brain-held state are: scheduled automations and their ingress,
 * test runs, lane proxies and port leases.
 */
export function isLiveOnlyAdeAction(domain: string, action: string): boolean {
  return liveDomains.has(domain) || liveActions.has(`${domain}.${action}`);
}

// Writes that are idempotent, so a call whose answer was lost to a dropped
// connection may run again: they prepare or record a state that a second run
// leaves as it was.
const REPLAY_SAFE_WRITES = new Set<string>([
  "chat.prepareCrossMachineHandoff",
  "chat.validateCrossMachineSource",
  "chat.markCrossMachineHandoff",
  // Writes the given choice for one device kind; the same choice twice leaves
  // it as it was (only its `chosenAt` moves). A cloud computer restarting
  // drops the link mid-call, and a replay beats an "outcome unknown" error.
  "chat.setDeviceSource",
  // The same pick twice saves the same pick, and its agent is told only of a move.
  "chat.setDevicePick",
  "file.refreshGitDecorations",
  "lane.portGetLease",
  // Single-flighted and throttled on the host; a second run is a no-op sync.
  "pr.reconcileOnFocus",
  // Clears a marker; clearing it again leaves it cleared.
  "session.clearWokeMarker",
  // Publishes which tool a desktop has open; the same publish twice is a no-op.
  "work_tools.setActiveTool",
  // Each part says where it starts; a repeat is answered, not added again.
  "chat.saveTempAttachmentPart",
]);

// Reads that are never run again: they wait on purpose, call a model, or walk
// a whole tree or disk. A replay repeats the whole cost, and a replayable
// remote call gets a 25s budget per attempt, less than these can need.
const UNREPLAYED_READS = new Set<string>([
  "chat.waitFor",
  // Blocks until a person hands a tool back.
  "work_tools.waitForHandBack",
  "chat.suggestLaneNameFromPrompt",
  "chat.generateAutoLaneIdentity",
  // Calls a model, and with `needsTools` a read-only agent task of minutes.
  "chat.resolveBranchVars",
  "conflicts.scanRebaseNeeds",
  "file.blame",
  "storage.cleanupPreview",
  "project_health.getReport",
]);

/**
 * Writes the app sends on its own (opening a view, window focus), never because
 * a person asked: they don't wake a sleeping cloud computer or keep one awake.
 */
const BACKGROUND_WRITES = new Set<string>([
  // Opening a provider's page in Settings loads its CLI facts on its own.
  // "Run doctor" is the person's (`ai.runAcpProviderDoctor`, a normal write).
  "ai.acpProviderDiagnostics",
  // Answers to a browser request the other machine sent: the window replies on
  // its own, and a machine that asked is awake already.
  "built_in_browser.acknowledgeRemoteRequest",
  "built_in_browser.replyRemoteCall",
  // Warm-ups a composer sends while a person types: the send loads what it needs.
  "chat.prewarmDraft",
  "chat.warmupModel",
  // Reads the repository's origin from git; a composer asks it on mount.
  "github.detectRepo",
  "pr.reconcileOnFocus",
  // A live view asks for its picture again by itself after a drop, and lets go
  // of it when it closes. The tool's own gate (`CloudToolGate`) wakes the
  // computer, and its "still watching" note keeps it awake.
  "android_emulator.startStream",
  "android_emulator.stopStream",
  "ios_simulator.startStream",
  "ios_simulator.stopStream",
  "mac_desktop.startStream",
  "mac_desktop.stopStream",
  "session.backfillDeltas",
  "session.clearWokeMarker",
  "work_tools.acknowledgeShow",
  "work_tools.setActiveTool",
]);

export function isBackgroundAdeWrite(domain: string, action: string): boolean {
  return BACKGROUND_WRITES.has(`${domain}.${action}`);
}

/**
 * Domains whose writes are local UI/focus/presence/telemetry/layout/cloud-control
 * state and must never wake a sleeping DAEX Cloud computer or keep one awake.
 */
const NON_WAKING_CLOUD_DOMAINS = new Set<string>([
  "attention",
  "keep_awake",
  "usage",
  "analytics",
  "layout",
  "tiling_tree",
  "onboarding",
  "keybindings",
  "session",
  "operation",
]);

/**
 * Individual write actions (beyond `BACKGROUND_WRITES` and `NON_WAKING_CLOUD_DOMAINS`)
 * that reflect passive reads with side effects, UI state, draft/attachment prep,
 * status/sync refreshes, or stop/cancel/dispose cleanups: none of these should
 * ever wake a sleeping DAEX Cloud computer or reset an awake computer's idle clock.
 */
const NON_WAKING_CLOUD_WRITES = new Set<string>([
  // The launch holds provider_sign_in. Opening, writing or polling its private PTY is never billable work.
  "pty.createAuthTerminal",
  "pty.authTerminal",
  // Account & auth status / cancellation
  "account.status",
  "account.pollLogin",
  "account.pollDeviceLogin",
  "account.cancelLogin",
  // Cloud server-control / cancel writes (machine-local cloud writes like clear_caches,
  // grow_disk, kept_lane_move, tier_request_answer, cloud_sign_in_start/code still wake)
  "cloud.sleep",
  "cloud.wake",
  "cloud.computer_sign_in",
  "cloud.resize",
  "cloud.delete",
  "cloud.invite_redeem",
  "cloud.phone_provider",
  "cloud.update",
  "cloud.set_limits",
  "cloud.runner_ensure",
  "cloud.runner_stop",
  "cloud.lane_launch",
  "cloud.lane_launch_cancel",
  "cloud.tier_request",
  "cloud.recommend",
  "cloud.lane_delete",
  "cloud.lane_free",
  "cloud.lane_start",
  "cloud.lane_keep",
  "cloud.saved_chat_delete",
  "cloud.session_delete",
  "cloud.backup_forget",
  "cloud.snapshot_delete",
  "cloud.job_cancel",
  "cloud.cloud_sign_in_cancel",
  "cloud.cloud_sign_in_save_key",
  "cloud.cloud_sign_in_remove",
  "cloud.cloud_sign_in_keep",
  // Lane housekeeping / passive refreshes / cancellations
  "lane.portGetLease",
  "lane.portRelease",
  "lane.portRecoverOrphans",
  "lane.refreshSnapshots",
  "lane.acknowledgeDependencyStatus",
  "lane.cancelDelete",
  "lane.cancelGitWrite",
  // Proxy status / stop
  "proxy.status",
  "proxy.stop",
  "proxy.setDisabled",
  "lane.proxyStop",
  // PR passive refreshes / syncs
  "pr.refresh",
  "pr.syncLanePr",
  "pr.syncGithubStacks",
  // GitHub's own events, passed on by a desktop
  "pr.ingestGithubWebhook",
  // Chat attachments, metadata, cleanup, stops, and dismissals (drafts are explicit scheduled sends and stay waking)
  "chat.ensureCtoSession",
  "chat.releaseChatRuntime",
  "chat.dismissPendingInput",
  "chat.clearAsk",
  "chat.setDeviceSource",
  "chat.setDevicePick",
  "chat.saveTempAttachment",
  "chat.saveTempAttachmentPart",
  "chat.copyTempAttachment",
  "chat.createAttachmentUpload",
  "chat.updateSession",
  "chat.dismissSubagentTakeoverPrompt",
  "chat.endSideChat",
  "chat.acknowledgeCrossMachineHandoff",
  "chat.cancelLaunch",
  "chat.completeLaunchClient",
  "chat.setParallelLaunchState",
  "chat.listWebhooks",
  "chat.holdBackgroundWork",
  "chat.stopTask",
  "chat.interrupt",
  "chat.interruptWithQueueMode",
  "chat.cancelSteer",
  "chat.cancelDispatchedSteer",
  "chat.killDroidWorker",
  "chat.terminateCodexBackgroundTerminal",
  "chat.stopCodexRealtime",
  "chat.stopGeminiVoice",
  // AI passive usage / refreshes / cancellations / stops
  "ai.getCursorAgentUsage",
  "ai.refreshModelsDev",
  "ai.saveAccountProviderApiKey",
  "ai.removeApiCredential",
  "ai.setProviderApiKeyWhere", "ai.testProviderApiKey",
  "ai.antigravitySignInStart",
  "ai.antigravitySignInComplete",
  "ai.antigravitySignInCancel",
  "ai.copilotAccountsReuseGithub",
  "ai.copilotAccountsSignInStart",
  "ai.copilotAccountsSetWhere",
  "ai.copilotAccountsRemove",
  "ai.copilotAccountsSetDefault",
  "ai.cliLoginCancel",
  "ai.opencodeOAuthCancel",
  "ai.piLoginCancel",
  "ai.cursorAuthCancel",
  "ai.museSettingsClose",
  "ai.stopCloudAgent",
  "ai.stopCursorCloudAgentRun",
  "ai.cancelCursorCloudRun",
  // CTO passive refreshes / onboarding
  "cto_state.refreshContext",
  "cto_state.runProjectScan",
  "cto_state.completeOnboardingStep",
  // Account sync / housekeeping
  "account_settings.sync",
  "account_vault.sync",
  "account_vault.pendingKeys",
  "passwords.sync",
  "passwords.recordUse",
  "linear_oauth.cancelSession",
  "linear_issue_tracker.fetchIssuesByIds",
  "linear_issue_tracker.updateViewPreferences",
  "linear_issue_tracker.markNotification",
  "storage.runMaintenanceNow",
  "storage.compressNow",
  "update.checkForUpdates",
  "update.dismissInstalledNotice",
  // File watchers & git decoration refresh (open/close tab lifecycle)
  "file.watchWorkspace",
  "file.stopWatching",
  "file.refreshGitDecorations",
  // Terminal / PTY layout & disposal
  "pty.resize",
  "pty.dispose",
  "pty.releaseSignInHold",
  "terminal.resize",
  "terminal.unwatch",
  // Work tools passive panel UI & stop
  "work_tools.show",
  "work_tools.stopDevServer",
  // Artifact housekeeping
  "computer_use_artifacts.ingestSceneSnapshot",
  "computer_use_artifacts.pruneBrokenArtifacts",
  "computer_use_artifacts.updateArtifactReview",
  // Cloud iPhone stop / keepAlive must never wake a sleeping computer
  "cloud_phone.stop",
  "cloud_phone.keepAlive",
  // Simulator / Desktop / Emulator / App Control / Browser passive UI, stops, releases
  "ios_simulator.deviceStop",
  "ios_simulator.shutdown",
  "ios_simulator.closeDevice",
  "ios_simulator.stopEventLog",
  "ios_simulator.recordStop",
  "ios_simulator.deviceLeaseRelease",
  "ios_simulator.runtimeInstallCancel",
  "ios_simulator.renderAck",
  "ios_simulator.renderComplete",
  "ios_simulator.windowLayout",
  "ios_simulator.expoPreviewStop",
  "ios_simulator.expoTunnelStop",
  "mac_desktop.stop",
  "mac_desktop.unwatch",
  "mac_desktop.releaseWindow",
  "mac_desktop.returnControl",
  "mac_desktop.recheckPermissions",
  "android_emulator.stop",
  "android_emulator.releaseDevice",
  "android_emulator.deviceLeaseRelease",
  "android_emulator.recordStop",
  "android_emulator.cancelSdkInstall",
  "android_emulator.renderAck",
  "android_emulator.renderComplete",
  "android_emulator.windowLayout",
  "app_control.stop",
  "app_control.stopRecording",
  "app_control.minimizeWindow",
  "copilot.stop",
  "tests.stop",
  "built_in_browser.showPanel",
  "built_in_browser.setBounds",
  "built_in_browser.switchTab",
  "built_in_browser.closeTab",
  "built_in_browser.endSession",
  "built_in_browser.stop",
  "built_in_browser.stopInspect",
  "built_in_browser.clearSelection",
  "built_in_browser.stopFindInPage",
  "built_in_browser.stopRecording",
  "built_in_browser.detachUserBrowser",
  // Automations status reads that register endpoints as side effects
  "automations.webhookList",
  "automations.webhookGetEndpoint",
  "automations.refreshWebhookGatewayStatus",
  "automations.cancelScheduledCleanup",
  // Provider passive refreshes & cancellations
  "provider_instances.refresh",
  "provider_instances.dismissReplaced",
  "provider_instances.loginCancel",
  "provider_logins.captureNow",
  // Passive reconnect / continuity / lifecycle hooks that must never wake a sleeping cloud computer
  "ai.watchCursorCloudMirror",
  "chat.armUpdateResume",
  "terminal.reattachChatCli",
  "proxy.ensureRunning",
  "project_config.validate",
  "cloud.runner_membership_register",
]);

/** Actions that represent a person sending a message, answer, or input into a live chat/CLI/shell. */
const USER_MESSAGE_CLOUD_WRITES = new Set<string>([
  "chat.sendMessage",
  "chat.createSessionAndSend",
  "chat.steer",
  "chat.editSteer",
  "chat.moveSteer",
  "chat.dispatchSteer",
  "chat.respondToInput",
  "chat.approveToolUse",
  "chat.typeIntoCli",
  "chat.messageSession",
  "chat.createThreadComment",
  "chat.recoverTurn",
  "chat.recoverCodexTurn",
  "chat.resumeUsageLimitNow",
  "chat.continueUsageLimitOnAlternate",
  "chat.answerCopilotShellAuthPrompt",
  "chat.actOnClaudePluginUi",
  "pty.write",
  "pty.sendToSession",
  "terminal.write",
]);

/**
 * Single policy deciding whether an ADE runtime action is allowed to wake a
 * sleeping DAEX Cloud computer (and count as active work on an awake one).
 * Returns the explicit `CloudWakeReason`, or `null` when the action must never wake.
 */
export function actionWakesCloudComputer(domain: string, action: string): CloudWakeReason | null {
  if (adeActionAccess(domain, action) !== "write") return null;
  if (isBackgroundAdeWrite(domain, action)) return null;
  if (NON_WAKING_CLOUD_DOMAINS.has(domain)) return null;
  const key = `${domain}.${action}`;
  if (NON_WAKING_CLOUD_WRITES.has(key)) return null;
  return USER_MESSAGE_CLOUD_WRITES.has(key) ? "user_message" : "user_command";
}

/**
 * May a runtime call whose connection dropped before it answered run again?
 * Declared reads may, except the costly ones above; writes may not, except the
 * idempotent ones named above. Never a `start`: a replayed start whose first
 * answer was lost runs the work twice.
 */
export function isReplaySafeAdeAction(domain: string, action: string): boolean {
  const key = `${domain}.${action}`;
  if (REPLAY_SAFE_WRITES.has(key)) return true;
  return accessByAction.get(key) === "read" && !UNREPLAYED_READS.has(key);
}

/**
 * Whether a runtime action's call waits while the brain still runs it
 * (`shared/runningRequests.ts`). Work the caller needs the answer to does. A
 * replay-safe read keeps its plain budget: it can simply be asked again, and
 * its screen shows "couldn't load" with a retry instead of hanging on a read
 * that is stuck over there.
 */
export function actionWaitsWhileRunning(domain: string, action: string): boolean {
  return !isReplaySafeAdeAction(domain, action);
}

/**
 * The argument field that carries a chat write's idempotency/dedupe identifier,
 * keyed by action name (`chat.<action>`). Shared between IPC timeout sizing
 * (`ipcTimeouts.ts`) and remote reconnect replay (`remoteConnectionPool.ts`).
 */
export const CHAT_WRITE_DEDUPE_FIELD: Readonly<Record<string, string>> = {
  sendMessage: "clientSendId",
  typeIntoCli: "clientMessageId",
  createThreadComment: "clientId",
  deleteThreadComment: "commentId",
};

/** Returns a chat write's non-empty dedupe/idempotency identifier, or null when absent. */
export function chatWriteDedupeId(
  domain: string,
  action: string,
  args: unknown,
): string | null {
  if (domain !== "chat" || !args || typeof args !== "object") return null;
  const field = CHAT_WRITE_DEDUPE_FIELD[action];
  if (!field) return null;
  const value = (args as Record<string, unknown>)[field];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * The `automations.*` actions that start a rule. Who asked is stamped by DAEX
 * (the RPC server, an automation step), never taken from the caller's args.
 */
export const AUTOMATION_START_ACTIONS: ReadonlySet<string> = new Set(["triggerManually", "runTest", "webhookReplayDelivery"]);

/**
 * The CTO identity fields only the person may set (a scout's too): the
 * cross-machine switch, and the instructions, persona and voice that reach
 * every CTO prompt. An agent that could write them would steer the CTO with
 * no one asked. Checked on every route an agent can reach
 * (`cto_state.updateIdentity`, `bots.call updateIdentity`).
 */
export const CTO_IDENTITY_PERSON_ONLY_FIELDS = ["crossMachineEnabled", "systemPromptExtension", "persona", "personality"] as const;
export type CtoIdentityPersonOnlyField = (typeof CTO_IDENTITY_PERSON_ONLY_FIELDS)[number];

/** The person-only fields an identity patch names. */
export function ctoIdentityPatchPersonOnlyFields(patch: unknown): CtoIdentityPersonOnlyField[] {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return [];
  return CTO_IDENTITY_PERSON_ONLY_FIELDS.filter((key) => Object.prototype.hasOwnProperty.call(patch, key));
}
