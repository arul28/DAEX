#if DEBUG
import SwiftUI

@MainActor
enum WorkPreviewData {
  // The lane mirrors the local .ade database in this worktree. This checkout
  // does not currently have saved chat sessions, so the chat transcript below
  // is representative data attached to that real lane.
  static let timestamp = iso(minutesAgo: 13)
  static let threeHoursAgo = iso(minutesAgo: 180)
  static let twoDaysAgo = iso(minutesAgo: 60 * 48)
  static let syncService = SyncService()
  static let dictationController = DictationController()

  static let lane = LaneSummary(
    id: "558f15ec-b705-4f7c-9db5-c8a930343f4f",
    name: "Primary",
    description: "Main repository workspace",
    laneType: "primary",
    baseRef: "main",
    branchRef: "ade/mobile-droid-attempt-bbdcd095",
    worktreePath: "/Users/admin/Projects/ADE/.ade/worktrees/mobile-droid-attempt-bbdcd095",
    attachedRootPath: nil,
    isEditProtected: false,
    status: LaneStatus(dirty: true, ahead: 1, behind: 0, remoteBehind: 0, rebaseInProgress: false),
    color: "blue",
    icon: .bolt,
    tags: ["mobile", "work"],
    folder: nil,
    createdAt: timestamp,
    archivedAt: nil,
    devicesOpen: [
      DeviceMarker(deviceId: "desktop", displayName: "Mac", platform: "desktop"),
      DeviceMarker(deviceId: "ios", displayName: "iPhone", platform: "ios"),
    ]
  )

  static let chatSummary = AgentChatSessionSummary(
    sessionId: "preview-chat-session",
    laneId: lane.id,
    provider: "claude",
    model: "claude-sonnet-5",
    modelId: "anthropic/claude-sonnet-5",
    sessionProfile: nil,
    title: "Fix iOS Work tab lag",
    goal: "Make the Work tab responsive on iPhone",
    reasoningEffort: nil,
    codexFastMode: nil,
    fastMode: nil,
    executionMode: nil,
    permissionMode: "edit",
    interactionMode: "default",
    claudePermissionMode: "default",
    codexApprovalPolicy: nil,
    codexSandbox: nil,
    codexConfigSource: nil,
    opencodePermissionMode: nil,
    droidPermissionMode: nil,
    identityKey: nil,
    surface: "mobile",
    automationId: nil,
    automationRunId: nil,
    capabilityMode: nil,
    computerUse: nil,
    completion: nil,
    status: "active",
    idleSinceAt: nil,
    startedAt: timestamp,
    endedAt: nil,
    lastActivityAt: timestamp,
    lastOutputPreview: "Tracing TabView eager work, chat transcript churn, and keyboard focus latency.",
    summary: "Investigating mobile Work tab performance.",
    awaitingInput: false,
    threadId: nil,
    requestedCwd: lane.worktreePath
  )

  static let terminalSession = TerminalSessionSummary(
    id: chatSummary.sessionId,
    laneId: lane.id,
    laneName: lane.name,
    ptyId: nil,
    tracked: true,
    pinned: true,
    manuallyNamed: true,
    goal: chatSummary.goal,
    toolType: "claude-chat",
    title: chatSummary.title ?? "Work chat",
    status: "running",
    startedAt: timestamp,
    endedAt: nil,
    exitCode: nil,
    transcriptPath: ".ade/transcripts/chat/preview-chat-session.jsonl",
    headShaStart: "abc1234",
    headShaEnd: nil,
    lastOutputPreview: chatSummary.lastOutputPreview,
    summary: chatSummary.summary,
    runtimeState: "active",
    resumeCommand: nil,
    resumeMetadata: nil,
    chatIdleSinceAt: nil
  )

  static let iosSimLane = LaneSummary(
    id: "lane-ios-sim-editor",
    name: "ios sim editor",
    description: "Simulator and preview workflow lane",
    laneType: "worktree",
    baseRef: "main",
    branchRef: "ios-sim-editor-b0e2801b",
    worktreePath: "/Users/admin/Projects/ADE/.ade/worktrees/ios-sim-editor-b0e2801b",
    attachedRootPath: nil,
    isEditProtected: false,
    status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
    color: "purple",
    icon: .bolt,
    tags: ["ios", "preview"],
    folder: nil,
    createdAt: twoDaysAgo,
    archivedAt: nil,
    devicesOpen: [
      DeviceMarker(deviceId: "ios", displayName: "iPhone", platform: "ios")
    ]
  )

  static let rootLanes = [lane, iosSimLane]

  static let bumpBuildSummary = chatSummaryFixture(
    sessionId: "preview-bump-build",
    lane: lane,
    title: "Bump mobile build and publish iOS TestFlight",
    goal: "Create a fresh mobile build, upload it, and distribute it to beta testers.",
    status: "active",
    startedAt: timestamp,
    lastActivityAt: timestamp,
    preview: "Archiving ADE and waiting for App Store Connect processing."
  )

  static let automationSummary = chatSummaryFixture(
    sessionId: "preview-automation-github",
    lane: lane,
    title: "Automations GitHub Issue Workflow",
    goal: "Repair the GitHub issue automation flow.",
    status: "ended",
    startedAt: twoDaysAgo,
    endedAt: twoDaysAgo,
    lastActivityAt: twoDaysAgo,
    preview: "Session closed: Failed to authenticate. API Error: 401 {...",
    summary: "Session closed: Failed to authenticate. API Error: 401 {..."
  )

  static let rootSessions: [TerminalSessionSummary] = [
    sessionFixture(
      id: bumpBuildSummary.sessionId,
      lane: lane,
      title: bumpBuildSummary.title ?? "Bump mobile build and publish iOS TestFlight",
      toolType: "claude-chat",
      status: "running",
      runtimeState: "active",
      startedAt: timestamp,
      preview: bumpBuildSummary.lastOutputPreview,
      summary: bumpBuildSummary.summary
    ),
    sessionFixture(
      id: "preview-shell-session",
      lane: lane,
      title: "ADE shell session",
      toolType: "shell",
      status: "ended",
      runtimeState: "exited",
      startedAt: threeHoursAgo,
      endedAt: threeHoursAgo,
      preview: "The user is asking me to rewrite a terminal session summary.",
      summary: "The user is asking me to rewrite a terminal session summary."
    ),
    sessionFixture(
      id: automationSummary.sessionId,
      lane: lane,
      title: automationSummary.title ?? "Automations GitHub Issue Workflow",
      toolType: "claude-chat",
      status: "ended",
      runtimeState: "exited",
      startedAt: twoDaysAgo,
      endedAt: twoDaysAgo,
      preview: automationSummary.lastOutputPreview,
      summary: automationSummary.summary
    ),
    sessionFixture(id: "preview-ios-sim-1", lane: iosSimLane, title: "iOS sim editor", startedAt: timestamp),
    sessionFixture(id: "preview-ios-sim-2", lane: iosSimLane, title: "Simulator inspector polish", startedAt: threeHoursAgo),
    sessionFixture(id: "preview-ios-sim-3", lane: iosSimLane, title: "Preview target wiring", startedAt: twoDaysAgo),
    sessionFixture(id: "preview-ios-sim-4", lane: iosSimLane, title: "Files tab navigation", startedAt: twoDaysAgo),
    sessionFixture(id: "preview-ios-sim-5", lane: iosSimLane, title: "GitHub logo asset", startedAt: twoDaysAgo),
    sessionFixture(id: "preview-ios-sim-6", lane: iosSimLane, title: "Socket controls", startedAt: twoDaysAgo),
    sessionFixture(
      id: "preview-snoozed-session",
      lane: lane,
      title: "Rename the lane picker",
      status: "running",
      runtimeState: "active",
      startedAt: threeHoursAgo,
      preview: "Deferred until tomorrow morning.",
      snoozedUntil: "2099-01-01T00:00:00.000Z"
    ),
  ]

  /// A live PR whose checks are still running, on `iosSimLane`'s branch: the
  /// second half of the Waiting chip, and the reason those rows read as blocked
  /// on CI rather than as working.
  static let rootPullRequests: [PullRequestListItem] = [
    PullRequestListItem(
      id: "preview-pr-1",
      laneId: iosSimLane.id,
      laneName: iosSimLane.name,
      projectId: "preview-project",
      repoOwner: "arul",
      repoName: "ade",
      githubPrNumber: 1240,
      githubUrl: "https://github.com/arul/ade/pull/1240",
      title: "iOS sim editor polish",
      state: "open",
      baseBranch: iosSimLane.baseRef,
      headBranch: iosSimLane.branchRef,
      checksStatus: "pending",
      reviewStatus: "none",
      additions: 128,
      deletions: 24,
      lastSyncedAt: nil,
      createdAt: twoDaysAgo,
      updatedAt: timestamp,
      adeKind: "single",
      linkedGroupId: nil,
      linkedGroupType: nil,
      linkedGroupName: nil,
      linkedGroupPosition: nil,
      linkedGroupCount: 0,
      workflowDisplayState: nil,
      cleanupState: nil
    )
  ]

  static let rootChatSummaries: [String: AgentChatSessionSummary] = [
    bumpBuildSummary.sessionId: bumpBuildSummary,
    automationSummary.sessionId: automationSummary,
  ]

  /// The same roster with two Workstream Groups: "Ship the mobile grouping"
  /// spans both lanes, "Sync reliability" holds one chat. Used by the
  /// `work-list-groups` proof screen.
  static let shipGroup = SessionWorkGroup(
    id: createSessionWorkGroupId("Ship the mobile grouping"),
    name: "Ship the mobile grouping",
    icon: "rocket",
    color: "violet"
  )

  static let syncGroup = SessionWorkGroup(
    id: createSessionWorkGroupId("Sync reliability"),
    name: "Sync reliability",
    icon: "shield",
    color: "emerald"
  )

  /// "Ship the mobile grouping" holds one Main checkout chat, three chats from
  /// the ios sim editor lane (a nested lane cluster), two settled chats and
  /// one snoozed one (the group's quiet tails). "Sync reliability" is a single
  /// row.
  static var groupedRootSessions: [TerminalSessionSummary] {
    rootSessions.enumerated().map { index, session in
      var next = session
      switch index {
      case 0, 3, 4, 5, 9:
        next.workGroup = shipGroup
      case 6, 7:
        next.workGroup = shipGroup
        next.settledAt = "2026-12-11T18:00:00.000Z"
      case 1:
        next.workGroup = syncGroup
      default:
        break
      }
      return next
    }
  }

  /// The preview transcript plus two subagents (one running, one done), for
  /// the Duo fixtures' Agents tab.
  static var duoTranscript: [WorkChatEnvelope] {
    let base = transcript
    let next = (base.compactMap(\.sequence).max() ?? 0) + 1
    return base + [
      envelope(sequence: next, event: .subagentStarted(
        taskId: "duo-agent-1", agentId: "agent-1", agentType: "general-purpose",
        parentToolUseId: "tool-agent-1", description: "Profile the Work tab's tab-switch path",
        background: false, label: "Profiler", model: "claude-opus-5", reasoningEffort: nil, turnId: "turn-1"
      )),
      envelope(sequence: next + 1, event: .subagentProgress(
        taskId: "duo-agent-1", agentId: "agent-1", agentType: "general-purpose",
        parentToolUseId: "tool-agent-1", description: "Profile the Work tab's tab-switch path",
        summary: "Tracing body counts while switching from Work to Lanes and back.",
        toolName: "Bash", label: "Profiler", model: "claude-opus-5", reasoningEffort: nil, turnId: "turn-1"
      )),
      envelope(sequence: next + 2, event: .subagentStarted(
        taskId: "duo-agent-2", agentId: "agent-2", agentType: "Explore",
        parentToolUseId: "tool-agent-2", description: "Find every reload keyed on the database revision",
        background: false, label: "Explorer", model: "claude-sonnet-5", reasoningEffort: nil, turnId: "turn-1"
      )),
      envelope(sequence: next + 3, event: .subagentResult(
        taskId: "duo-agent-2", agentId: "agent-2", agentType: "Explore",
        parentToolUseId: "tool-agent-2", status: "completed",
        summary: "Four tabs reload on every revision; Lanes and Files ignore isTabActive.",
        label: "Explorer", model: "claude-sonnet-5", reasoningEffort: nil, turnId: "turn-1"
      )),
    ]
  }

  static let transcript: [WorkChatEnvelope] = [
    envelope(
      sequence: 1,
      event: .userMessage(
        text: "The iOS Work tab is lagging when I switch tabs and focus the chat input.",
        attachments: nil,
        turnId: "turn-1",
        steerId: nil,
        deliveryState: "delivered",
        processed: true
      )
    ),
    envelope(
      sequence: 2,
      event: .reasoning(
        text: "The root TabView is mounting every tab and several inactive tabs are doing reload work on local database revisions.",
        turnId: "turn-1",
        itemId: "reasoning-1",
        summaryIndex: nil
      )
    ),
    envelope(
      sequence: 3,
      event: .command(
        command: "rg -n \"TabView|localStateRevision\" apps/ios/ADE/Views",
        cwd: lane.worktreePath,
        output: "ContentView.swift:24: TabView(selection: $selectedTab)\nWorkRootScreen.swift:361: .task(id: localStateRevision)",
        status: .completed,
        itemId: "cmd-1",
        exitCode: 0,
        durationMs: 842,
        turnId: "turn-1"
      )
    ),
    envelope(
      sequence: 4,
      event: .fileChange(
        path: "apps/ios/ADE/App/ContentView.swift",
        diff: "+ WorkTabView(isActive: selectedTab == .work)",
        kind: "modified",
        status: .completed,
        itemId: "file-1",
        turnId: "turn-1"
      )
    ),
    envelope(
      sequence: 5,
      event: .assistantText(
        text: "I'm gating inactive tab reloads and removing input-path animation so the keyboard can appear without waiting on unrelated work.",
        turnId: "turn-1",
        itemId: "msg-1"
      )
    ),
    envelope(
      sequence: 6,
      event: .done(
        status: "completed",
        summary: "Performance pass applied.",
        usage: WorkUsageSummary(
          turnCount: 1,
          inputTokens: 18420,
          outputTokens: 3120,
          cacheReadTokens: 9200,
          cacheCreationTokens: 430,
          costUsd: 0.0842,
          contextTokens: 28_050
        ),
        turnId: "turn-1",
        model: "claude-sonnet-5",
        modelId: "anthropic/claude-sonnet-5"
      )
    ),
  ]

  static let artifact = ComputerUseArtifactSummary(
    id: "artifact-preview",
    artifactKind: "screenshot",
    backendStyle: "local",
    backendName: "ios-preview",
    sourceToolName: "simulator",
    originalType: "image",
    title: "Work tab screenshot",
    description: "Preview artifact row using local ADE-like data.",
    uri: "ade://artifact/artifact-preview",
    storageKind: "inline",
    mimeType: "image/png",
    metadataJson: nil,
    createdAt: timestamp,
    ownerKind: "chat_session",
    ownerId: chatSummary.sessionId,
    relation: "evidence",
    reviewState: nil,
    workflowState: nil,
    reviewNote: nil
  )

  static func envelope(sequence: Int, event: WorkChatEvent) -> WorkChatEnvelope {
    WorkChatEnvelope(sessionId: chatSummary.sessionId, timestamp: timestamp, sequence: sequence, event: event)
  }

  static func iso(minutesAgo: Int) -> String {
    let date = Date().addingTimeInterval(TimeInterval(-minutesAgo * 60))
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }

  static func chatSummaryFixture(
    sessionId: String,
    lane: LaneSummary,
    title: String,
    goal: String,
    status: String,
    startedAt: String,
    endedAt: String? = nil,
    lastActivityAt: String,
    preview: String,
    summary: String? = nil
  ) -> AgentChatSessionSummary {
    AgentChatSessionSummary(
      sessionId: sessionId,
      laneId: lane.id,
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
      sessionProfile: nil,
      title: title,
      goal: goal,
      reasoningEffort: nil,
      codexFastMode: nil,
      fastMode: nil,
      executionMode: nil,
      permissionMode: "edit",
      interactionMode: "default",
      claudePermissionMode: "default",
      codexApprovalPolicy: nil,
      codexSandbox: nil,
      codexConfigSource: nil,
      opencodePermissionMode: nil,
      droidPermissionMode: nil,
      identityKey: nil,
      surface: "mobile",
      automationId: nil,
      automationRunId: nil,
      capabilityMode: nil,
      computerUse: nil,
      completion: nil,
      status: status,
      idleSinceAt: nil,
      startedAt: startedAt,
      endedAt: endedAt,
      lastActivityAt: lastActivityAt,
      lastOutputPreview: preview,
      summary: summary ?? preview,
      awaitingInput: false,
      threadId: nil,
      requestedCwd: lane.worktreePath
    )
  }

  static func sessionFixture(
    id: String,
    lane: LaneSummary,
    title: String,
    toolType: String = "claude-chat",
    status: String = "ended",
    runtimeState: String = "exited",
    startedAt: String,
    endedAt: String? = nil,
    preview: String? = nil,
    summary: String? = nil,
    /// Set to park the row in the Waiting chip / Snoozed shelf. Applied after
    /// construction because the snooze columns are a later overlay on the model
    /// and the memberwise init would have to be spelled out in full to reach
    /// them from here.
    snoozedUntil: String? = nil,
    /// The Workstream Group this fixture chat belongs to.
    workGroup: SessionWorkGroup? = nil
  ) -> TerminalSessionSummary {
    var session = TerminalSessionSummary(
      id: id,
      laneId: lane.id,
      laneName: lane.name,
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: true,
      goal: summary,
      toolType: toolType,
      title: title,
      status: status,
      startedAt: startedAt,
      endedAt: endedAt,
      exitCode: status == "ended" ? 0 : nil,
      transcriptPath: ".ade/transcripts/chat/\(id).jsonl",
      headShaStart: "abc1234",
      headShaEnd: nil,
      lastOutputPreview: preview,
      summary: summary,
      runtimeState: runtimeState,
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: status == "ended" ? endedAt : nil
    )
    session.snoozedUntil = snoozedUntil
    session.snoozedAt = snoozedUntil == nil ? nil : startedAt
    session.workGroup = workGroup
    return session
  }
}

#Preview("Work tab root") {
  WorkRootPreviewHarness()
    .preferredColorScheme(.dark)
}

#Preview("Work tab root - light") {
  WorkRootPreviewHarness()
    .preferredColorScheme(.light)
}

#Preview("Work session list") {
  WorkPreviewSessionListScreen()
}

/// The session id of the fixture chat `workPreviewChatSessionView` renders.
let workPreviewChatSessionId = WorkPreviewData.chatSummary.sessionId

/// The fixture chat every chat preview renders. `laneTools`, when given, fills
/// the badge row's lane tool chips instead of polling a brain. `compactFirst`
/// turns it into an idle Claude chat whose 5-minute cache has expired, so the
/// composer offers Compact first.
@MainActor
func workPreviewChatSessionView(
  laneTools: WorkLaneToolsPreview? = nil,
  compactFirst: Bool = false,
  pendingSettingsAfterBackground: [String]? = nil,
  reasoningEffortChange: AgentChatReasoningEffortChange? = nil,
  transcript: [WorkChatEnvelope] = WorkPreviewData.transcript,
  isLead: Bool = false,
  isSideChat: Bool = false,
  onOpenSideChat: (() -> Void)? = nil,
  provider: String? = nil,
  providerSignInHost: ProviderAccountsHost? = nil,
  providerSignInMachineName: String? = nil,
  billingHold: WorkCloudBillingHold? = nil,
  isStreaming: Bool = false,
  ctoLive: CtoLiveModel? = nil,
  modelUpgradeCandidates: [String]? = nil,
  editSummary: ((inout AgentChatSessionSummary) -> Void)? = nil,
  parentTitle: String? = nil,
  chatGoal: ChatGoal? = nil,
  codexGoal: AgentChatCodexGoal? = nil,
  artifacts: [ComputerUseArtifactSummary] = [WorkPreviewData.artifact],
  artifactContent: [String: WorkLoadedArtifactContent] = [:],
  hasOlderHistory: Bool = false,
  isLive: Bool = true,
  errorMessage: String? = nil,
  onBackgroundCommand: (@MainActor (String) async -> Void)? = nil,
  openCodeKey: WorkOpenCodeKeyActions? = nil,
  onSend: (@MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode) async -> Bool)? = nil,
  onSelectModel: (@MainActor (String, String?) async -> Bool)? = nil,
  onSelectPayer: (@MainActor (String, String?, WorkPayerChange) async -> Bool)? = nil,
  onSelectEffort: (@MainActor (String) async -> Void)? = nil,
  onUseGrokSignIn: (@MainActor () async -> Void)? = nil
) -> WorkChatSessionView {
  var summary = WorkPreviewData.chatSummary
  if let provider {
    summary.provider = provider
    summary.model = provider
    summary.modelId = nil
  }
  editSummary?(&summary)
  summary.chatGoal = chatGoal
  summary.codexGoal = codexGoal
  if isSideChat {
    summary.sessionId = "preview-side-chat"
    summary.title = "Side chat"
    summary.sideChatParentSessionId = WorkPreviewData.chatSummary.sessionId
  }
  summary.pendingSettingsAfterBackground = pendingSettingsAfterBackground
  summary.reasoningEffortChange = reasoningEffortChange
  if let next = reasoningEffortChange?.next { summary.reasoningEffort = next }
  if compactFirst {
    summary.compactionIdleMode = "ask"
    summary.compactFirstMinTokens = 1_000
    summary.promptCache = AgentChatPromptCache(ttl: "5m", since: nil)
  }
  var summaryContext = WorkChatSummaryRenderContext(summary, parentTitle: parentTitle)
  summaryContext.offersSideChat = !isSideChat
  let actions = WorkChatSessionActions(
    onOpenLane: {},
    onSend: onSend ?? { _, _, _ in true },
    onSendWithCompaction: compactFirst ? { _, _, _, _ in true } : nil,
    onInterrupt: { _ in },
    onRestoreCancelledQueue: nil,
    onApproveRequest: { _, _, _ in },
    onRespondToQuestion: { _, _, _, _ in },
    onSubmitQuestionAnswers: { _, _, _ in },
    onDeclineQuestion: { _ in },
    onRespondToPermission: { _, _ in },
    onRetryLoad: {},
    onOpenFile: { _ in },
    onOpenPr: { _ in },
    onLoadArtifact: { _, _ in },
    onRefreshArtifacts: {},
    onCancelSteer: { _ in },
    onEditSteer: { _, _ in },
    onDispatchSteerInline: nil,
    onDispatchSteerInterrupt: nil,
    onMoveSteer: nil,
    onSelectModel: onSelectModel ?? { _, _ in true },
    onSelectRuntimeMode: { _ in true },
    onSelectEffort: onSelectEffort ?? { _ in },
    onSelectCodexFastMode: { _ in true },
    onSelectCopilotTiers: { _, _ in true }
  )
  if billingHold != nil { actions.onReviewCloudKey = {} }
  if let onSelectPayer { actions.onSelectPayer = onSelectPayer }
  actions.onUseGrokSignIn = onUseGrokSignIn
  actions.openCodeKey = openCodeKey
  var view = WorkChatSessionView(
    session: WorkChatSessionRenderContext(WorkPreviewData.terminalSession),
    chatSummaryContext: summaryContext,
    thread: workPreviewThreadModel(
      sessionId: WorkPreviewData.terminalSession.id,
      transcript: transcript,
      artifacts: artifacts,
      provider: summary.provider,
      isStreaming: isStreaming,
      isLead: isLead,
      chatGoal: chatGoal,
      hasOlderHistory: hasOlderHistory
    ),
    artifacts: artifacts,
    cardExpansionSnapshot: WorkCardExpansionState(expandedIds: ["cmd-1"]),
    cardExpansionRenderSignature: workCardExpansionRenderSignature(
      WorkCardExpansionState(expandedIds: ["cmd-1"])
    ),
    artifactContentRenderSignature: workLoadedArtifactContentRenderSignature(artifactContent),
    artifactDrawerPresentedSnapshot: false,
    sendingSnapshot: false,
    errorMessageSnapshot: errorMessage,
    cardExpansion: .constant(WorkCardExpansionState(expandedIds: ["cmd-1"])),
    artifactContent: .constant(artifactContent),
    fullscreenImage: Binding<WorkFullscreenImage?>.constant(nil),
    artifactDrawerPresented: .constant(false),
    artifactRefreshInFlight: false,
    artifactRefreshError: nil,
    sending: .constant(false),
    errorMessage: .constant(errorMessage),
    isLive: isLive,
    hostUnreachable: false,
    canComposeMessages: true,
    canSendMessages: billingHold == nil,
    sendWillQueue: false,
    sendWillQueueIsReconnect: false,
    activeSendModesAvailable: true,
    queueAwareStopAvailable: true,
    transportHealth: .connected,
    composerDraftRestore: nil,
    actions: actions,
    actionsAvailabilityMask: actions.availabilityMask,
    resolvedSessionStatus: compactFirst ? "idle" : normalizedWorkChatSessionStatus(
      session: WorkPreviewData.terminalSession,
      summary: WorkPreviewData.chatSummary
    ),
    lanesRenderSignature: workLaneListRenderSignature([]),
    subagentSnapshotsRenderSignature: workSubagentSnapshotsRenderSignature([]),
    scheduledWorkSnapshotsRenderSignature: workScheduledWorkSnapshotsRenderSignature([]),
    previewLaneTools: laneTools
  )
  if let billingHold {
    view.providerSignInIsAdeCloud = true
    view.cloudChatUsesKey = billingHold.onKey
    view.sendBlockedReason = billingHold.message
    view.cloudBillingFailure = billingHold.reason
  }
  view.onOpenSideChat = onOpenSideChat
  view.onBackgroundCommand = onBackgroundCommand
  view.ctoLive = ctoLive
  view.providerSignInHost = providerSignInHost
  if let providerSignInMachineName { view.providerSignInMachineName = providerSignInMachineName }
  if let modelUpgradeCandidates { view.loadModelUpgradeCandidates = { modelUpgradeCandidates } }
  if chatGoal != nil {
    // The machine advertises the shared goal actions, so the sheet shows them.
    view.onEditChatGoal = { _ in }
    view.onSetChatGoalPaused = { _ in }
    view.onClearChatGoal = {}
  }
  if codexGoal != nil {
    // The machine advertises Codex's goal actions, so the sheet shows them.
    view.onSetCodexGoal = { _ in }
    view.onSetCodexGoalPaused = { _ in }
    view.onMarkCodexGoalOutcome = { _ in }
    view.onClearCodexGoal = {}
  }
  return view
}

/// Fixtures for `chat-goal` and `chat-auto-review`.
@MainActor
enum WorkProviderRowsPreviewData {
  static let goal = ChatGoal(
    objective: "Every Work row reads the same state on the phone and the desktop",
    status: "active",
    checks: 2,
    lastReason: "Two rows still read Done after a stop."
  )

  private static func at(_ minutesAgo: Int, _ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
    WorkChatEnvelope(
      sessionId: WorkPreviewData.chatSummary.sessionId,
      timestamp: WorkPreviewData.iso(minutesAgo: minutesAgo),
      sequence: sequence,
      event: event
    )
  }

  static let goalTranscript: [WorkChatEnvelope] = [
    at(12, 1, .userMessage(text: "/goal Every Work row reads the same state on the phone and the desktop", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
    at(12, 2, .chatGoalUpdated(goal: goal, turnId: "turn-1")),
    at(3, 3, .assistantText(text: "I matched Stopped and Ready on the phone's rows. Two rows still read Done after a stop, so I'm checking the restart path next.", turnId: "turn-1", itemId: "a1")),
  ]

  /// `chat-goal-codex`: a manual compact that found nothing to compact yet
  /// (a note, no Retry), then the agent's reply under the live goal.
  static let codexGoalTranscript: [WorkChatEnvelope] = [
    at(12, 1, .userMessage(text: "/compact", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
    at(12, 2, .contextCompact(summary: "state:failed\nfailReason:nothing_to_compact", isInProgress: false, postTokens: nil, turnId: "turn-1", compactionId: "compact-1")),
    at(3, 3, .assistantText(text: "I matched Stopped and Ready on the phone's rows. Two rows still read Done after a stop, so I'm checking the restart path next.", turnId: "turn-2", itemId: "a1")),
  ]

  /// `chat-compaction-ends`: a Copilot chat with each way a compaction can end
  /// without a summary: a real failure (amber, the reason on its line), a
  /// cancel and nothing to compact yet (quiet notes, no Retry).
  static let compactionEndsTranscript: [WorkChatEnvelope] = [
    at(14, 1, .userMessage(text: "Add a retry to the checkout payment call", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
    at(13, 2, .contextCompact(summary: "state:failed\nprovider:copilot\nAuto\nfailReason:timed_out\nfailure:summarizer exceeded its deadline", isInProgress: false, postTokens: nil, turnId: "turn-1", compactionId: "compact-failed")),
    at(12, 3, .assistantText(text: "The payment call now retries twice with backoff, and only on a timeout or a 5xx.", turnId: "turn-1", itemId: "a1")),
    at(9, 4, .userMessage(text: "Also log each retry", attachments: nil, turnId: "turn-2", steerId: nil, deliveryState: nil, processed: true)),
    at(8, 5, .contextCompact(summary: "state:failed\nprovider:copilot\nAuto\nfailReason:interrupted\nfailure:Compaction Cancelled", isInProgress: false, postTokens: nil, turnId: "turn-2", compactionId: "compact-cancelled")),
    at(7, 6, .assistantText(text: "Each retry now logs the attempt number and the status it got.", turnId: "turn-2", itemId: "a2")),
    at(3, 7, .userMessage(text: "/compact", attachments: nil, turnId: "turn-3", steerId: nil, deliveryState: nil, processed: true)),
    at(3, 8, .contextCompact(summary: "state:failed\nprovider:copilot\nManual\nfailReason:nothing_to_compact", isInProgress: false, postTokens: nil, turnId: "turn-3", compactionId: "compact-empty")),
  ]

  /// `chat-run-in-background`: a Claude turn with long commands still running.
  static let runInBackgroundTranscript: [WorkChatEnvelope] = [
    at(4, 1, .userMessage(text: "Run the desktop tests and build the image", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
    at(3, 2, .toolCall(tool: "Read", argsText: "{\"file_path\":\"package.json\"}", itemId: "toolu_read_1", parentItemId: nil, turnId: "turn-1")),
    at(3, 3, .toolResult(tool: "Read", resultText: "{ \"scripts\": { \"test\": \"vitest run\" } }", itemId: "toolu_read_1", parentItemId: nil, turnId: "turn-1", status: .completed, sources: nil, sourceRefsOmittedForMobile: nil)),
    at(3, 4, .toolCall(tool: "Read", argsText: "{\"file_path\":\"Dockerfile\"}", itemId: "toolu_read_2", parentItemId: nil, turnId: "turn-1")),
    at(3, 5, .toolResult(tool: "Read", resultText: "FROM node:24-slim", itemId: "toolu_read_2", parentItemId: nil, turnId: "turn-1", status: .completed, sources: nil, sourceRefsOmittedForMobile: nil)),
    at(2, 6, .toolCall(tool: "Bash", argsText: "{\"command\":\"npm test\",\"description\":\"Run the desktop tests\"}", itemId: "toolu_bash_1", parentItemId: nil, turnId: "turn-1")),
  ]

  static let autoReviewTranscript: [WorkChatEnvelope] = [
    at(9, 1, .userMessage(text: "Clean the build folder and rerun the iOS tests", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
    at(8, 2, .autoApprovalReview(review: WorkAutoApprovalReview(
      started: false,
      verdict: "denied",
      riskLevel: "high",
      action: "rm -rf ~/Library/Developer/Xcode/DerivedData",
      rationale: "The command deletes a folder outside the workspace that other projects share. The request named only this project's build folder.",
      reviewId: "review-1",
      overridable: true
    ), turnId: "turn-1")),
    at(7, 3, .autoApprovalReview(review: WorkAutoApprovalReview(
      started: false,
      verdict: "approved",
      riskLevel: "low",
      action: "rm -rf build",
      rationale: "Deletes this project's build folder only.",
      reviewId: "review-2"
    ), turnId: "turn-1")),
    at(6, 4, .assistantText(text: "Auto-review blocked deleting the shared DerivedData folder, so I removed this project's build folder instead and started the tests.", turnId: "turn-1", itemId: "a1")),
    at(1, 5, .autoApprovalReview(review: WorkAutoApprovalReview(
      started: true,
      action: "xcodebuild test -scheme ADE"
    ), turnId: "turn-1")),
  ]
}

#Preview("Work CLI · active turn") {
  WorkCliPreviewHost(state: .active)
}

#Preview("Work CLI · idle with request") {
  WorkCliPreviewHost(state: .idle)
}

enum WorkCliPreviewState {
  case active, idle, approval

  var transcript: String {
    let progress: String
    switch self {
    case .active: progress = "• Checking the simulator build…"
    case .idle: progress = "• Choose a simulator to preview the app."
    case .approval: progress = "• Ready to run the iOS test suite."
    }
    return [
      "\u{1B}[1mCodex\u{1B}[0m  ·  release notes",
      "",
      "› Review the changes for this release.",
      "",
      "• I checked the last three commits.",
      "  Two changes affect the iOS app.",
      "",
      "  \u{1B}[32m✓\u{1B}[0m Open a lane from a shared link",
      "  \u{1B}[32m✓\u{1B}[0m Resume a session after reconnecting",
      "",
      progress, ""
    ].joined(separator: "\r\n")
  }

  @MainActor var requests: [WorkPendingInputItem] {
    if self == .approval {
      let detail = """
      {
        "request": {
          "requestId": "cli-approval", "itemId": "cli-approval", "kind": "approval",
          "source": "codex", "blocking": true, "questions": [], "allowsFreeform": false,
          "description": "Check the release changes on the iOS simulator.",
          "providerMetadata": {
            "tool": "shell", "command": "daex apple test --scheme ADE --only ADETests",
            "agentCard": {
              "v": 1, "headline": "Run the iOS tests?", "asker": { "toolName": "shell" },
              "body": {
                "kind": "approve", "about": { "kind": "command", "label": "daex" },
                "subject": { "label": "daex apple test", "verbatim": "daex apple test --scheme ADE --only ADETests" },
                "choices": [], "allowForChat": { "scope": "command", "label": "Allow this command for this chat" }
              }
            }
          }
        }
      }
      """
      return derivePendingWorkInputs(from: [
        WorkPreviewData.envelope(sequence: 1, event: .approvalRequest(
          description: "Check the release changes on the iOS simulator.", detail: detail, itemId: "cli-approval", turnId: "turn-1"
        ))
      ])
    }
    guard self == .idle else { return [] }
    let (question, detail) = WorkApplePlanCardFixtures.detailText("sim-model", blocking: false)
    return derivePendingWorkInputs(from: [
      WorkPreviewData.envelope(sequence: 1, event: .approvalRequest(
        description: question, detail: detail, itemId: "cli-apple-plan", turnId: "turn-1"
      ))
    ])
  }
}

extension EnvironmentValues {
  @Entry var cliPreview: WorkCliPreviewState?
}

private struct WorkCliPreviewHost: View {
  let state: WorkCliPreviewState
  var duo = false
  @StateObject private var pane = DuoWorkPaneModel()

  private var lane: LaneSummary {
    var lane = WorkPreviewData.iosSimLane
    lane.name = "iOS"
    return lane
  }

  var body: some View {
    let row = WorkPreviewData.sessionFixture(
      id: "preview-cli-turn", lane: lane, title: "Release notes",
      toolType: "codex-orchestrated", status: "running", runtimeState: state == .active ? "running" : "idle",
      startedAt: WorkPreviewData.timestamp
    )
    NavigationStack {
      WorkSessionDestinationView(
        sessionId: row.id, initialOpeningPrompt: nil, initialSession: row,
        initialChatSummary: nil, isLive: false, navigationChrome: .pushedDetail,
        lanes: [lane], duoPane: duo ? pane : nil
      )
    }
    .environment(\.cliPreview, state)
    .environmentObject(WorkPreviewData.syncService)
    .environmentObject(WorkPreviewData.dictationController)
    .preferredColorScheme(.dark)
  }
}

#Preview("Work chat") {
  NavigationStack {
    workPreviewChatSessionView()
  }
  .environmentObject(WorkPreviewData.syncService)
  .environmentObject(WorkPreviewData.dictationController)
}

/// The Work preview transcript as a thread, for the Duo's `duo-work*`
/// fixtures, which mount the real destination rather than the bare chat view.
@MainActor
func workPreviewDuoThreadModel(sessionId: String) -> ChatThreadModel {
  workPreviewThreadModel(
    sessionId: sessionId,
    transcript: WorkPreviewData.duoTranscript,
    artifacts: [WorkPreviewData.artifact],
    provider: WorkPreviewData.chatSummary.provider
  )
}

/// The `duo-work*` chat's filed proof.
@MainActor
func workPreviewDuoArtifacts() -> [ComputerUseArtifactSummary] {
  [WorkPreviewData.artifact]
}

/// `duo-work-plain`: a quiet chat, the opening exchange only and no proof.
@MainActor
func workPreviewDuoPlainThreadModel(sessionId: String) -> ChatThreadModel {
  workPreviewThreadModel(
    sessionId: sessionId,
    transcript: Array(WorkPreviewData.duoTranscript.prefix(2)),
    artifacts: [],
    provider: WorkPreviewData.chatSummary.provider
  )
}

/// A thread model holding one frame folded from a fixed transcript, for
/// previews that have no host to stream from.
@MainActor
func workPreviewThreadModel(
  sessionId: String,
  transcript: [WorkChatEnvelope],
  artifacts: [ComputerUseArtifactSummary],
  provider: String,
  isStreaming: Bool = false,
  isLead: Bool = false,
  chatGoal: ChatGoal? = nil,
  hasOlderHistory: Bool = false
) -> ChatThreadModel {
  let key = ChatThreadKey(machineKey: "preview", sessionId: sessionId, scope: .project("preview"))
  let model = ChatThreadModel(key: key, engine: ChatThreadEngine(key: key, store: nil), registry: nil)
  let snapshot = buildWorkChatTimelineSnapshot(
    transcript: transcript,
    fallbackEntries: [],
    artifacts: artifacts,
    localEchoMessages: [],
    usageLimitTurnId: nil,
    isLead: isLead
  )
  let toolActivity = workTurnToolActivityIndex(from: snapshot.timeline, leadTurns: snapshot.leadTurns)
  let presentation = makeWorkTimelinePresentation(
    timeline: isLead ? snapshot.timeline : workPresentedTimelineEntries(snapshot.timeline, provider: provider, toolActivity: toolActivity),
    visibleCount: workTimelinePageSize,
    assistantPreviewCache: WorkAssistantPreviewCache(),
    streamingAssistantMessageId: nil,
    lead: isLead ? WorkLeadConversation(snapshot: snapshot, isStreaming: isStreaming) : nil,
    toolActivity: toolActivity
  )
  let pending = snapshot.pendingInputQueue.resolved(hostPendingInputItemId: nil)
  model.receive(ChatThreadFrame(
    revision: 1,
    snapshot: snapshot,
    presentation: presentation,
    turnToolActivity: toolActivity,
    rowRevisions: Dictionary(
      presentation.renderEntries.map { ($0.id, workChatTranscriptRowRevision($0)) },
      uniquingKeysWith: { first, _ in first }
    ),
    changedRowIds: [],
    canonicalPendingInputs: pending,
    pendingInputs: pending,
    pendingSteers: snapshot.pendingSteers,
    isStreamingTurn: isStreaming,
    streamingAssistantMessageId: nil,
    activityPresentation: nil,
    claudeGoal: nil,
    chatGoal: chatGoal,
    latestReasoningCardId: nil,
    isReasoningLive: false,
    transcriptIndicatesActiveTurn: snapshot.transcriptIndicatesActiveTurn,
    hostTurnActiveHint: nil,
    hasOlderHistory: hasOlderHistory,
    olderHistoryState: hasOlderHistory ? .idle : .exhausted,
    loadState: .idle,
    cacheOrigin: .host,
    sessionDeleted: false,
    visibleTimelineCount: workTimelinePageSize,
    didResetHistory: false,
    isUrgent: true,
    resumePoint: nil,
    cardExpansionSignature: 0,
    viewportWidth: 0,
    usageRevision: 0,
    transcript: transcript
  ))
  return model
}

/// A deliberately oversized AskUserQuestion payload: four paged questions, long
/// prompts, and eight options each. This is the shape that used to push the
/// composer off the bottom of the screen — the card must stay inside
/// `maxCardHeight` with Send/Decline visible, scrolling the options internally.
private func workPreviewOversizedQuestion() -> WorkPendingQuestionModel {
  func options(_ prefix: String) -> [WorkPendingQuestionOption] {
    (1...8).map { index in
      WorkPendingQuestionOption(
        label: "\(prefix) option \(index)",
        value: "\(prefix.lowercased())-\(index)",
        description: "A per-option description long enough to wrap onto a second line on a phone-width card.",
        recommended: index == 2,
        preview: index == 3 ? "┌────────────┐\n│  wireframe │\n└────────────┘" : nil,
        previewFormat: index == 3 ? "html" : nil
      )
    }
  }
  return WorkPendingQuestionModel(
    id: "preview-question-oversized",
    questions: [
      WorkPendingQuestion(
        questionId: "approach",
        question: "Which approach should the refactor take, given that the existing service already owns retry and backoff and we do not want to duplicate that logic in the new call path?",
        options: options("Approach"),
        allowsFreeform: true,
        header: "Approach",
        defaultAssumption: "Extend the existing service rather than adding a parallel one.",
        impact: "Changes the public surface of the sync layer.",
        multiSelect: false
      ),
      WorkPendingQuestion(
        questionId: "scope",
        question: "Which surfaces should ship in the first pass?",
        options: options("Scope"),
        allowsFreeform: true,
        header: "Scope",
        multiSelect: true
      ),
      WorkPendingQuestion(
        questionId: "rollout",
        question: "How should this roll out?",
        options: options("Rollout"),
        allowsFreeform: false,
        header: "Rollout"
      ),
      WorkPendingQuestion(
        questionId: "notes",
        question: "Anything else worth capturing before I start?",
        options: [],
        allowsFreeform: true,
        header: "Notes"
      )
    ],
    title: "Plan round 1",
    body: "Four questions before I start on the plan.",
    source: "claude"
  )
}

#Preview("Question card - oversized, phone budget") {
  // 720pt ≈ an iPhone chat surface with no keyboard; the card is capped at the
  // same fraction `pendingInputMaxHeight` uses so the preview matches the app.
  VStack {
    Spacer()
    WorkStructuredQuestionCard(
      question: workPreviewOversizedQuestion(),
      busy: false,
      onSelectOption: { _, _ in true },
      onSubmitAll: { _, _ in true },
      onDecline: { true },
      fallbackProvider: "claude",
      maxCardHeight: workPendingInputMaxHeight(chatSurfaceHeight: 720)
    )
    .padding(16)
  }
  .frame(maxWidth: .infinity, maxHeight: .infinity)
  .background(ADEColor.pageBackground)
  .preferredColorScheme(.dark)
}

#Preview("Question card - oversized, keyboard up") {
  // ~340pt of surface left once the keyboard is showing. Send must still be
  // on screen; the option list absorbs the loss.
  VStack {
    Spacer()
    WorkStructuredQuestionCard(
      question: workPreviewOversizedQuestion(),
      busy: false,
      onSelectOption: { _, _ in true },
      onSubmitAll: { _, _ in true },
      onDecline: { true },
      fallbackProvider: "claude",
      maxCardHeight: workPendingInputMaxHeight(chatSurfaceHeight: 340)
    )
    .padding(16)
  }
  .frame(maxWidth: .infinity, maxHeight: .infinity)
  .background(ADEColor.pageBackground)
  .preferredColorScheme(.dark)
}

#Preview("Question card - short, natural height") {
  // Regression guard for the other direction: a two-option question must not
  // grow to fill the budget or gain a scroll indicator.
  VStack {
    Spacer()
    WorkStructuredQuestionCard(
      question: WorkPendingQuestionModel(
        id: "preview-question-short",
        questions: [
          WorkPendingQuestion(
            questionId: "confirm",
            question: "Rebase onto main before opening the PR?",
            options: [
              WorkPendingQuestionOption(label: "Rebase", value: "rebase", description: nil, recommended: true),
              WorkPendingQuestionOption(label: "Leave it", value: "skip", description: nil)
            ],
            allowsFreeform: false
          )
        ],
        source: "claude"
      ),
      busy: false,
      onSelectOption: { _, _ in true },
      onSubmitAll: { _, _ in true },
      onDecline: { true },
      fallbackProvider: "claude",
      maxCardHeight: workPendingInputMaxHeight(chatSurfaceHeight: 720)
    )
    .padding(16)
  }
  .frame(maxWidth: .infinity, maxHeight: .infinity)
  .background(ADEColor.pageBackground)
  .preferredColorScheme(.dark)
}

#Preview("New chat") {
  NavigationStack {
    WorkNewChatScreen(
      lanes: [WorkPreviewData.lane],
      preferredLaneId: WorkPreviewData.lane.id,
      activeProjectId: nil,
      activeProjectRootPath: nil,
      onStarted: { _, _, _, _, _ in },
      onCliStarted: { _ in },
      onRefreshLanes: {},
      onCloudLaunchStarted: { _ in }
    )
    .environmentObject(WorkPreviewData.syncService)
    .environmentObject(WorkPreviewData.dictationController)
  }
}

#Preview("Lane picker sheet") {
  WorkLanePickerMenuPreviewHost()
    .preferredColorScheme(.dark)
}

private struct WorkLanePickerMenuPreviewHost: View {
  @State private var searchQuery = ""

  var body: some View {
    WorkLanePickerMenu(
      lanes: [WorkPreviewData.lane],
      allLanesEmpty: false,
      selectedLaneId: WorkPreviewData.lane.id,
      showsAutoCreateOption: true,
      searchQuery: $searchQuery,
      onSelect: { _ in }
    )
  }
}

#Preview("Model picker") {
  WorkModelPickerSheet(
    currentModelId: WorkPreviewData.chatSummary.model,
    currentProvider: WorkPreviewData.chatSummary.provider,
    currentReasoningEffort: WorkPreviewData.chatSummary.reasoningEffort ?? "",
    currentCodexFastMode: WorkPreviewData.chatSummary.effectiveFastMode,
    isBusy: false,
    onSelect: { _, _, _, _ in }
  )
  .environmentObject(WorkPreviewData.syncService)
}

#Preview("Session settings") {
  WorkSessionSettingsSheet(
    sessionId: WorkPreviewData.chatSummary.sessionId,
    laneName: WorkPreviewData.lane.name,
    summary: WorkPreviewData.chatSummary,
    onSaved: {}
  )
  .environmentObject(WorkPreviewData.syncService)
}

/// Two chats a person took over from a parent chat. Long-press each row: the
/// one on a DAEX Free Model shows "Report back to …" grey, with its reason.
private struct WorkReportBackMenuPreviewHost: View {
  @State private var selectedSessionId: String?

  private static func takenOverChat(id: String, title: String, provider: String, modelId: String) -> (TerminalSessionSummary, AgentChatSessionSummary) {
    var summary = WorkPreviewData.chatSummary
    summary.sessionId = id
    summary.title = title
    summary.provider = provider
    summary.model = modelId
    summary.modelId = modelId
    summary.spawnKind = .peer
    summary.orchestrationParentSessionId = "preview-parent-chat"
    var session = WorkPreviewData.terminalSession
    session.id = id
    session.title = title
    return (session, summary)
  }

  var body: some View {
    let chats = [
      Self.takenOverChat(id: "preview-free-chat", title: "Write the tests", provider: "opencode", modelId: "opencode/ade-free/deepseek-v4.1-flash"),
      Self.takenOverChat(id: "preview-paid-chat", title: "Review the app", provider: "claude", modelId: "anthropic/claude-sonnet-5"),
    ]
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        ForEach(chats, id: \.0.id) { session, summary in
          WorkSessionListRow(
            session: session,
            place: SyncPlace(machineKey: nil, projectId: nil, rootPath: nil),
            lane: WorkPreviewData.lane,
            chatSummary: summary,
            isArchived: false,
            selectedSessionId: selectedSessionId,
            isSelecting: false,
            isChecked: false,
            onLongPressSelect: { _ in },
            onToggleSelect: { _ in },
            onOpen: { _ in },
            onPin: { _ in },
            onRename: { _ in },
            onStopRuntime: { _ in },
            onDelete: { _ in },
            onCopyId: { _ in },
            onCopyDeepLink: { _ in },
            onGoToLane: { _ in },
            parentChatTitle: "Fix checkout and write tests",
            spawnKindUpdateAvailable: true
          )
        }
      }
      .padding(20)
    }
    .background(ADEColor.pageBackground)
  }
}

private struct WorkPreviewSessionListScreen: View {
  @State private var selectedSessionId: String?

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          VStack(alignment: .leading, spacing: 6) {
            Text("Work")
              .font(.largeTitle.weight(.bold))
              .foregroundStyle(ADEColor.textPrimary)
            Text("Primary lane - ade/mobile-droid-attempt-bbdcd095")
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
          }

          WorkSessionListRow(
            session: WorkPreviewData.terminalSession,
            place: SyncPlace(machineKey: nil, projectId: nil, rootPath: nil),
            lane: WorkPreviewData.lane,
            chatSummary: WorkPreviewData.chatSummary,
            isArchived: false,
            selectedSessionId: selectedSessionId,
            isSelecting: false,
            isChecked: false,
            onLongPressSelect: { _ in },
            onToggleSelect: { _ in },
            onOpen: { selectedSessionId = $0.id },
            onPin: { _ in },
            onRename: { _ in },
            onStopRuntime: { _ in },
            onDelete: { _ in },
            onCopyId: { _ in },
            onCopyDeepLink: { _ in },
            onGoToLane: { _ in }
          )
        }
        .padding(20)
      }
      .background(ADEColor.pageBackground)
    }
  }
}

private struct WorkRootPreviewHarness: View {
  @State private var searchText = ""
  @State private var selectedLaneId = "all"
  @State private var selectedStatus: WorkSessionStatusFilter = .all
  @State private var organization: WorkSessionOrganization = .byLane
  @State private var filterOpen = false
  @State private var selectedSessionId: String?
  @State private var collapsedSectionIds: Set<String> = ["lane:\(WorkPreviewData.iosSimLane.id)"]

  private var presentation: WorkRootSessionPresentation {
    buildWorkRootSessionPresentation(
      sessions: WorkPreviewData.rootSessions,
      optimisticSessions: [:],
      chatSummaries: WorkPreviewData.rootChatSummaries,
      archivedSessionIds: [],
      selectedStatus: selectedStatus,
      selectedLaneId: selectedLaneId,
      searchText: searchText,
      organization: organization,
      orderedLanes: WorkPreviewData.rootLanes,
      pullRequests: WorkPreviewData.rootPullRequests
    )
  }

  var body: some View {
    NavigationStack {
      ScrollViewReader { proxy in
        List {
          WorkFiltersSection(
            searchText: $searchText,
            selectedLaneId: $selectedLaneId,
            selectedStatus: $selectedStatus,
            organization: $organization,
            filterOpen: filterOpen,
            activeFilterCount: (selectedStatus != .all ? 1 : 0) + (selectedLaneId != "all" ? 1 : 0),
            lanes: WorkPreviewData.rootLanes,
            onClear: clearFilters
          )
          .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 8, trailing: 16))
          .listRowBackground(Color.clear)
          .listRowSeparator(.hidden)

          ForEach(presentation.sessionGroups) { group in
            WorkSidebarSectionHeader(
              group: group,
              collapsed: collapsedSectionIds.contains(group.id),
              onToggle: { toggleCollapsed(group.id) }
            )
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 2, trailing: 16))

            if !collapsedSectionIds.contains(group.id) {
              ForEach(group.sessions) { session in
                WorkSessionListRow(
                  session: session,
                  place: SyncPlace(machineKey: nil, projectId: nil, rootPath: nil),
                  lane: WorkPreviewData.rootLanes.first(where: { $0.id == session.laneId }),
                  chatSummary: WorkPreviewData.rootChatSummaries[session.id],
                  isArchived: false,
                  selectedSessionId: selectedSessionId,
                  isSelecting: false,
                  isChecked: false,
                  onLongPressSelect: { _ in },
                  onToggleSelect: { _ in },
                  onOpen: { selectedSessionId = $0.id },
                  onPin: { _ in },
                  onRename: { _ in },
                  onStopRuntime: { _ in },
                  onDelete: { _ in },
                  onCopyId: { _ in },
                  onCopyDeepLink: { _ in },
                  onGoToLane: { _ in }
                )
                .id(session.id)
                .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
              }
            }
          }
        }
        .listStyle(.plain)
        .listSectionSpacing(.compact)
        .scrollContentBackground(.hidden)
        .scrollIndicators(.hidden)
        .contentMargins(.bottom, 72, for: .scrollContent)
        .adeScreenBackground()
        .adeNavigationGlass()
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .navigationBar)
        .safeAreaInset(edge: .top, spacing: 0) {
          // No count pill: the attention rollup is the bell, once, and nowhere
          // else. See the note where `WorkLiveCountPill` used to be defined.
          ADERootTopBar(title: "Work") {
            EmptyView()
          }
        }
      }
    }
    .environmentObject(WorkPreviewData.syncService)
  }

  private func clearFilters() {
    searchText = ""
    selectedLaneId = "all"
    selectedStatus = .all
  }

  private func toggleCollapsed(_ id: String) {
    if collapsedSectionIds.contains(id) {
      collapsedSectionIds.remove(id)
    } else {
      collapsedSectionIds.insert(id)
    }
  }
}

/// `-adePreviewScreen work-list-groups`: the real by-lane Work presentation
/// with two Workstream Groups on top, the desktop sidebar's grouping carried to
/// the phone. Uses the same builder and header the live screen uses.
private struct WorkStreamGroupsPreviewHost: View {
  @State private var selectedSessionId: String?
  @State private var collapsedSectionIds: Set<String> = []
  @State private var editorTarget: WorkStreamGroupEditorTarget?

  private var presentation: WorkRootSessionPresentation {
    buildWorkRootSessionPresentation(
      sessions: WorkPreviewData.groupedRootSessions,
      optimisticSessions: [:],
      chatSummaries: WorkPreviewData.rootChatSummaries,
      archivedSessionIds: [],
      selectedStatus: .all,
      selectedLaneId: "all",
      searchText: "",
      organization: .byLane,
      orderedLanes: WorkPreviewData.rootLanes,
      pullRequests: WorkPreviewData.rootPullRequests,
      foldBusyLanes: true
    )
  }

  /// The phone's grouped-cell insets (the live screen's `workGroupedRowInsets`).
  private let rowInsets = EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16)

  private func toggleCollapsed(_ marker: String) {
    if collapsedSectionIds.contains(marker) {
      collapsedSectionIds.remove(marker)
    } else {
      collapsedSectionIds.insert(marker)
    }
  }

  private func collapsed(_ bucket: WorkStreamGroupBucket) -> Bool {
    bucket.isCollapsed(markers: collapsedSectionIds)
  }

  private func collapsed(_ group: WorkSessionGroup) -> Bool {
    if group.isHeaderless { return false }
    return group.isQuiet
      ? !collapsedSectionIds.contains(group.quietOpenSectionId)
      : collapsedSectionIds.contains(group.id)
  }

  private func buckets(on shelf: WorkStreamGroupShelf) -> [WorkStreamGroupBucket] {
    presentation.workStreamGroups.filter { $0.shelf == shelf }
  }

  private var visibleSessionGroups: [WorkSessionGroup] {
    let groups = presentation.sessionGroups
    guard let shelf = groups.first(where: { $0.id == workWorkingSectionId }),
          collapsed(shelf) else { return groups }
    return groups.filter { !$0.inWorkingShelf }
  }

  @ViewBuilder
  private func bucketSection(_ bucket: WorkStreamGroupBucket) -> some View {
    let rail = WorkGroupAppearance.color(for: bucket.group.color)
      .opacity(WorkRootListScreen.workLaneRailOpacity)
    let items = buildWorkStreamGroupItems(
      bucket,
      shownSessionIds: presentation.topLevelDisplaySessionIds,
      openMarkers: collapsedSectionIds,
      lanesById: Dictionary(uniqueKeysWithValues: WorkPreviewData.rootLanes.map { ($0.id, $0) })
    )
    Section {
      if !collapsed(bucket) {
        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
          ListCell {
            WorkStreamGroupItemCell(
              item: item,
              groupKey: bucket.canonicalKey,
              railColor: rail,
              isFirst: index == 0,
              isLast: index == items.count - 1,
              nextIsRow: index + 1 < items.count && items[index + 1].isRow,
              wide: false,
              onToggleMarker: toggleCollapsed
            ) { session, layout in
              row(
                session,
                compact: layout.compact,
                showsLaneIdentity: layout.showsLane,
                railColor: rail,
                isFirst: layout.isFirst,
                isLast: layout.isLast,
                showsDivider: layout.showsDivider,
                cluster: layout.cluster
              )
            }
          }
          .workListCellTraits(insets: rowInsets)
        }
      }
    } header: {
      WorkStreamGroupSectionHeader(
        bucket: bucket,
        collapsed: collapsed(bucket),
        canEdit: true,
        canDissolve: true,
        onToggle: { toggleCollapsed(bucket.collapseMarker) },
        onEdit: { editorTarget = bucket.editorTarget },
        onDissolve: {}
      )
      .opacity(bucket.isQuiet && collapsed(bucket) ? 0.72 : 1)
      .listRowBackground(ADEColor.pageBackground)
      .listRowSeparator(.hidden)
      .listRowInsets(rowInsets)
    }
    .id(bucket.canonicalKey)
  }

  private func row(
    _ session: TerminalSessionSummary,
    compact: Bool = false,
    showsLaneIdentity: Bool = true,
    railColor: Color?,
    isFirst: Bool,
    isLast: Bool,
    showsDivider: Bool? = nil,
    cluster: WorkStreamClusterPosition? = nil
  ) -> some View {
    WorkSessionListRow(
      session: session,
      place: SyncPlace(machineKey: nil, projectId: nil, rootPath: nil),
      lane: WorkPreviewData.rootLanes.first(where: { $0.id == session.laneId }),
      chatSummary: WorkPreviewData.rootChatSummaries[session.id],
      isArchived: false,
      compact: compact,
      showsLaneIdentity: showsLaneIdentity,
      selectedSessionId: selectedSessionId,
      isSelecting: false,
      isChecked: false,
      onLongPressSelect: { _ in },
      onToggleSelect: { _ in },
      onOpen: { selectedSessionId = $0.id },
      onPin: { _ in },
      onRename: { _ in },
      onStopRuntime: { _ in },
      onDelete: { _ in },
      onCopyId: { _ in },
      onCopyDeepLink: { _ in },
      onGoToLane: { _ in }
    )
    .workRowHairline(showsDivider ?? !isLast)
    .workStreamClusterSurface(cluster)
    .workLaneAccentRail(
      railColor,
      gutter: WorkRootListScreen.workLaneRailGutter,
      isFirst: isFirst,
      isLast: isLast
    )
  }

  var body: some View {
    NavigationStack {
      List {
        ForEach(buckets(on: .active)) { bucket in
          bucketSection(bucket)
        }
        ForEach(visibleSessionGroups) { group in
          let rows = group.sessions.filter {
            presentation.topLevelDisplaySessionIds.contains($0.id)
          }
          let shelfBuckets: [WorkStreamGroupBucket] = {
            if group.id == workWorkingSectionId { return buckets(on: .working) }
            if group.id == workSnoozedSectionId { return buckets(on: .snoozed) }
            if group.id == workSettledSectionId { return buckets(on: .settled) }
            return []
          }()
          let isCollapsed = collapsed(group)
          if group.isHeaderless {
            Section {
              ForEach(rows) { session in
                row(
                  session,
                  showsLaneIdentity: true,
                  railColor: nil,
                  isFirst: session.id == rows.first?.id,
                  isLast: session.id == rows.last?.id
                )
                .listRowInsets(rowInsets)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
              }
            }
            .id(group.id)
          } else if !shelfBuckets.isEmpty {
            Section {
            } header: {
              WorkSidebarSectionHeader(
                group: group,
                collapsed: isCollapsed,
                onToggle: { toggleCollapsed(group.isQuiet ? group.quietOpenSectionId : group.id) }
              )
              .listRowBackground(ADEColor.pageBackground)
              .listRowSeparator(.hidden)
              .listRowInsets(rowInsets)
            }
            .id(group.id)
            if !isCollapsed {
              ForEach(shelfBuckets) { bucket in
                bucketSection(bucket)
              }
              if !rows.isEmpty {
                Section {
                  ForEach(rows) { session in
                    row(
                      session,
                      showsLaneIdentity: true,
                      railColor: nil,
                      isFirst: session.id == rows.first?.id,
                      isLast: session.id == rows.last?.id
                    )
                    .listRowInsets(rowInsets)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                  }
                } header: {
                  WorkShelfUngroupedHeader(count: rows.count, wide: false)
                    .listRowBackground(ADEColor.pageBackground)
                    .listRowSeparator(.hidden)
                    .listRowInsets(rowInsets)
                }
                .id("\(group.id):ungrouped")
              }
            }
          } else {
            Section {
              if !isCollapsed {
                ForEach(rows) { session in
                  row(
                    session,
                    showsLaneIdentity: group.laneId == nil,
                    railColor: group.laneId == nil ? nil : group.laneColor.map {
                      LaneColorPalette.displayColor(forHex: $0)
                        .opacity(WorkRootListScreen.workLaneRailOpacity)
                    },
                    isFirst: session.id == rows.first?.id,
                    isLast: session.id == rows.last?.id
                  )
                  .listRowInsets(rowInsets)
                  .listRowBackground(Color.clear)
                  .listRowSeparator(.hidden)
                }
              }
            } header: {
              WorkSidebarSectionHeader(
                group: group,
                collapsed: isCollapsed,
                onToggle: { toggleCollapsed(group.isQuiet ? group.quietOpenSectionId : group.id) }
              )
              .listRowBackground(ADEColor.pageBackground)
              .listRowSeparator(.hidden)
              .listRowInsets(rowInsets)
            }
            .id(group.id)
          }
        }
      }
      .listStyle(.plain)
      .listSectionSpacing(.custom(16))
      .environment(\.defaultMinListRowHeight, 1)
      .scrollContentBackground(.hidden)
      .scrollIndicators(.hidden)
      .contentMargins(.bottom, 72, for: .scrollContent)
      .adeScreenBackground()
      .adeNavigationGlass()
      .navigationTitle("Work")
      .navigationBarTitleDisplayMode(.large)
      .onAppear {
        // `-adePreviewOpenGroupTails`: the first group's Settled tail starts
        // open, so one capture shows a nested lane and an opened tail.
        if ProcessInfo.processInfo.arguments.contains("-adePreviewOpenGroupTails"),
           let bucket = presentation.workStreamGroups.first {
          collapsedSectionIds.insert(workStreamTailOpenMarker(.settled, groupKey: bucket.canonicalKey))
        }
        if ProcessInfo.processInfo.arguments.contains("-adePreviewOpenGroupEditor"),
           editorTarget == nil,
           let bucket = presentation.workStreamGroups.first {
          editorTarget = bucket.editorTarget
        }
      }
      .sheet(item: $editorTarget) { target in
        WorkStreamGroupEditorSheet(
          target: target,
          memberLabels: target.sessionIds.compactMap { id in
            presentation.mergedSessions.first { $0.id == id }?.title
          }
        ) { _ in }
      }
    }
  }
}

// MARK: - Proof + Tools fixtures

extension WorkTeamBoardPreviewData {
  /// A chat whose agent started a swarm: the start card with its board button.
  @MainActor static let chatTranscript: [WorkChatEnvelope] = {
    let sessionId = WorkPreviewData.chatSummary.sessionId
    let stamp = ISO8601DateFormatter().string(from: Date())
    let args = #"{"action":"add","title":"Ship the pricing page","members":["designer","writer","reviewer"]}"#
    return [
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 1, event: .userMessage(text: "/swarm Build the new pricing page with a designer, a writer and a reviewer.", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 2, event: .toolCall(tool: "swarm", argsText: args, itemId: "swarm-1", parentItemId: nil, turnId: "turn-1")),
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 3, event: .toolResult(tool: "swarm", resultText: "Swarm started with 3 members.", itemId: "swarm-1", parentItemId: nil, turnId: "turn-1", status: .completed, sources: nil, sourceRefsOmittedForMobile: nil)),
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 4, event: .assistantText(text: "The swarm is working. The designer drafts the layout, the writer the copy, and the reviewer checks both.", turnId: "turn-1", itemId: "a1")),
    ]
  }()
}

/// Fixture data for the Proof sheet, its full-screen viewer, and the Work Tools
/// sheet. Everything here is synthesised in-process: no sync socket, no brain,
/// no network, no files on disk. That is what makes these screens renderable in
/// an Xcode preview and on a bare simulator (see `ADEPreviewScreenHost`).
@MainActor
enum WorkProofPreviewData {
  static let laneId = WorkPreviewData.lane.id

  /// A plausible captured page, drawn rather than bundled so the fixture adds
  /// no binary assets to the app.
  static func pageImage(
    host: String,
    heading: String,
    accent: UIColor,
    dark: Bool = false
  ) -> UIImage {
    let size = CGSize(width: 1_180, height: 820)
    let renderer = UIGraphicsImageRenderer(size: size)
    return renderer.image { context in
      let cg = context.cgContext
      let page = dark ? UIColor(white: 0.09, alpha: 1) : UIColor.white
      page.setFill()
      cg.fill(CGRect(origin: .zero, size: size))

      // Browser chrome.
      let chromeHeight: CGFloat = 92
      (dark ? UIColor(white: 0.16, alpha: 1) : UIColor(white: 0.94, alpha: 1)).setFill()
      cg.fill(CGRect(x: 0, y: 0, width: size.width, height: chromeHeight))
      for (index, dotColor) in [UIColor.systemRed, .systemOrange, .systemGreen].enumerated() {
        dotColor.setFill()
        cg.fillEllipse(in: CGRect(x: 26 + CGFloat(index) * 26, y: 34, width: 16, height: 16))
      }
      let field = CGRect(x: 120, y: 26, width: size.width - 176, height: 40)
      (dark ? UIColor(white: 0.24, alpha: 1) : UIColor.white).setFill()
      UIBezierPath(roundedRect: field, cornerRadius: 12).fill()
      draw(
        host,
        at: CGPoint(x: field.minX + 16, y: field.minY + 10),
        font: .systemFont(ofSize: 19, weight: .regular),
        color: dark ? UIColor(white: 0.75, alpha: 1) : UIColor(white: 0.35, alpha: 1)
      )

      // Page body: a heading, a rule, and a couple of content blocks.
      draw(
        heading,
        at: CGPoint(x: 64, y: chromeHeight + 60),
        font: .systemFont(ofSize: 46, weight: .bold),
        color: dark ? .white : UIColor(white: 0.1, alpha: 1)
      )
      accent.setFill()
      UIBezierPath(
        roundedRect: CGRect(x: 64, y: chromeHeight + 132, width: 150, height: 8),
        cornerRadius: 4
      ).fill()

      let line = dark ? UIColor(white: 0.22, alpha: 1) : UIColor(white: 0.9, alpha: 1)
      for row in 0..<5 {
        line.setFill()
        let width = [820.0, 700.0, 780.0, 540.0, 660.0][row]
        UIBezierPath(
          roundedRect: CGRect(x: 64, y: chromeHeight + 190 + CGFloat(row) * 34, width: width, height: 14),
          cornerRadius: 7
        ).fill()
      }

      accent.withAlphaComponent(0.16).setFill()
      UIBezierPath(
        roundedRect: CGRect(x: 64, y: chromeHeight + 400, width: size.width - 128, height: 220),
        cornerRadius: 20
      ).fill()
      accent.setFill()
      UIBezierPath(
        roundedRect: CGRect(x: 96, y: chromeHeight + 440, width: 232, height: 52),
        cornerRadius: 14
      ).fill()
      draw(
        "Continue",
        at: CGPoint(x: 148, y: chromeHeight + 454),
        font: .systemFont(ofSize: 21, weight: .semibold),
        color: .white
      )
    }
  }

  private static func draw(_ text: String, at point: CGPoint, font: UIFont, color: UIColor) {
    (text as NSString).draw(
      at: point,
      withAttributes: [.font: font, .foregroundColor: color]
    )
  }

  static func artifact(
    id: String,
    kind: String,
    title: String,
    minutesAgo: Int,
    mimeType: String
  ) -> ComputerUseArtifactSummary {
    ComputerUseArtifactSummary(
      id: id,
      artifactKind: kind,
      backendStyle: "local",
      backendName: "ade-browser",
      sourceToolName: "browser",
      originalType: kind == "video_recording" ? "video" : "image",
      title: title,
      description: nil,
      uri: "ade://artifact/\(id)",
      storageKind: "file",
      mimeType: mimeType,
      metadataJson: nil,
      laneId: laneId,
      createdAt: WorkPreviewData.iso(minutesAgo: minutesAgo),
      ownerKind: "chat_session",
      ownerId: WorkPreviewData.chatSummary.sessionId,
      relation: "evidence",
      reviewState: nil,
      workflowState: nil,
      reviewNote: nil
    )
  }

  /// Oldest first — the host appends, and the sheet reverses for display.
  static let artifacts: [ComputerUseArtifactSummary] = [
    artifact(
      id: "proof-6",
      kind: "screenshot",
      title: "Browser tool · example.com",
      minutesAgo: 61 * 24 * 3,
      mimeType: "image/png"
    ),
    artifact(
      id: "proof-5",
      kind: "screenshot",
      title: "Checkout total updates after promo code",
      minutesAgo: 260,
      mimeType: "image/png"
    ),
    artifact(
      id: "proof-4",
      kind: "video_recording",
      title: "Sign-in flow · docs.example.com",
      minutesAgo: 47,
      mimeType: "video/mp4"
    ),
    artifact(
      id: "proof-3",
      kind: "screenshot",
      title: "Browser tool · settings.example.com",
      minutesAgo: 18,
      mimeType: "image/png"
    ),
    artifact(
      id: "proof-2",
      kind: "screenshot",
      title: "Empty state after clearing every filter",
      minutesAgo: 4,
      mimeType: "image/png"
    ),
    artifact(
      id: "proof-1",
      kind: "screenshot",
      title: "Browser tool · app.example.com",
      minutesAgo: 0,
      mimeType: "image/png"
    ),
  ]

  static let content: [String: WorkLoadedArtifactContent] = [
    "proof-1": .image(
      pageImage(host: "app.example.com/dashboard", heading: "Dashboard", accent: .systemIndigo)
    ),
    "proof-2": .image(
      pageImage(host: "app.example.com/inbox?q=", heading: "Nothing here yet", accent: .systemTeal)
    ),
    "proof-3": .image(
      pageImage(host: "settings.example.com/profile", heading: "Profile", accent: .systemPink, dark: true)
    ),
    // A capture whose bytes never arrived. The row falls back to the warning
    // glyph and the viewer prints the reason instead of a blank page.
    "proof-4": .video(URL(fileURLWithPath: "/tmp/ade-preview-recording.mp4")),
    "proof-5": .error("Couldn't load this artifact."),
    "proof-6": .image(
      pageImage(host: "example.com", heading: "Example Domain", accent: .systemBlue)
    ),
  ]

  /// Proof tagged with the turn that filed it, for the grouped sheet and the
  /// answer fixture.
  static let turnArtifacts: [ComputerUseArtifactSummary] = artifacts.map { artifact in
    var tagged = artifact
    let turn = ["proof-1", "proof-2", "proof-3"].contains(artifact.id) ? "turn-2" : "turn-1"
    tagged.metadataJson = "{\"turnId\":\"\(turn)\",\"proofSource\":\"ade-capture\"}"
    return tagged
  }

  /// The second turn's answer, citing proof the way an agent writes it.
  static let answerMarkdown = """
  The dashboard loads, and the empty inbox now explains itself.

  ![The dashboard after sign-in](ade-proof://proof-1)

  ![Signing in, start to finish](ade-proof://proof-4)

  ```proof-compare
  before: proof-3 Profile page before the change
  after: proof-2 Inbox with every filter cleared
  caption: The empty state now names the filters to clear. The preview data has no messages.
  ```

  The export screen did not come through this time:

  ![The export screen](ade-proof://proof-5)
  """

  /// `chat-links`: an answer with a web link, an ADE chat link and a skill
  /// chip, for the long-press link menu and the skill sheet.
  static let linksMarkdown = """
  Fixed it. The root cause is described in [Apple's TabView notes](https://developer.apple.com/documentation/swiftui/tabview), and the follow-up lives in [the phone perf chat](ade://session/preview-chat-2).

  Run `/quality` next to review the change.
  """

  @MainActor static let linksTranscript: [WorkChatEnvelope] = {
    let sessionId = WorkPreviewData.chatSummary.sessionId
    let stamp = ISO8601DateFormatter().string(from: Date())
    return [
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 1, event: .userMessage(text: "Why does the Work tab lag?", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 2, event: .assistantText(text: linksMarkdown, turnId: "turn-1", itemId: "a1")),
    ]
  }()

  static let commentsMarkdown = """
  ## What changed

  The Work tab lagged because every transcript row re-parsed its markdown on each refresh. Rows now keep their parsed blocks and only the streaming tail is parsed again.

  Three things moved:

  - The block cache is keyed by the message digest, not the text.
  - A long reply is split into one cell per block, so a cell stays small.
  - Inline code keeps its own font run instead of a pill.

  ```swift
  let blocks = parseMarkdownBlocks(preview.text, digest: message.markdownDigest)
  ```

  | Surface | Before | After |
  | --- | --- | --- |
  | Scroll | 41 fps | 60 fps |
  | Open | 380 ms | 120 ms |

  Next I would measure the Lanes tab the same way, since it shares the row cache.
  """

  @MainActor static let commentsTranscript: [WorkChatEnvelope] = {
    let sessionId = WorkPreviewData.chatSummary.sessionId
    let stamp = ISO8601DateFormatter().string(from: Date())
    var reply = WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 2, event: .assistantText(text: commentsMarkdown, turnId: "turn-1", itemId: "a1"))
    reply.threadCommentMessageKey = "item:turn-1:a1"
    return [
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 1, event: .userMessage(text: "Why does the Work tab lag?", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      reply,
    ]
  }()

  static let skillInstructions = WorkSkillInstructions(
    status: "ready",
    name: "quality",
    description: "Make the code correct, clean, and current before it ships.",
    source: "project",
    path: "/Users/you/Projects/ADE/.claude/skills/quality/SKILL.md",
    body: """
    # Quality

    Run once the change works.

    1. **Review** the branch for correctness and security.
    2. **Fix** every verified finding.
    3. **Check** typecheck and the touched tests once, at the end.
    """,
    truncated: false
  )

  @MainActor static let transcript: [WorkChatEnvelope] = {
    let sessionId = WorkPreviewData.chatSummary.sessionId
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    func at(_ minutesAgo: Int, _ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkChatEnvelope(
        sessionId: sessionId,
        timestamp: formatter.string(from: Date().addingTimeInterval(TimeInterval(-minutesAgo * 60))),
        sequence: sequence,
        event: event
      )
    }
    return [
      at(50, 1, .userMessage(text: "Record the sign-in flow on docs.example.com", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      at(46, 2, .assistantText(text: "I recorded the sign-in flow.", turnId: "turn-1", itemId: "a1")),
      at(20, 3, .userMessage(text: "Check the dashboard and the empty inbox", attachments: nil, turnId: "turn-2", steerId: nil, deliveryState: nil, processed: true)),
      at(1, 4, .assistantText(text: answerMarkdown, turnId: "turn-2", itemId: "a2")),
    ]
  }()

  static let toolsFrame = pageImage(
    host: "app.example.com/dashboard",
    heading: "Dashboard",
    accent: .systemIndigo
  )

  static let toolsState = WorkToolsLaneState(
    laneId: laneId,
    activeTool: "browser",
    openTools: ["terminal", "browser", "git"],
    browser: WorkToolsBrowserState(
      tabs: [
        WorkToolsBrowserTab(
          id: "tab-1",
          title: "Dashboard · Example",
          url: "https://app.example.com/dashboard",
          ownerChatSessionId: nil,
          recording: false,
          active: true,
          handoffReason: nil
        ),
        WorkToolsBrowserTab(
          id: "tab-2",
          title: "Sign in to Example",
          url: "https://accounts.example.com/sign-in?redirect=/dashboard",
          ownerChatSessionId: WorkPreviewData.chatSummary.sessionId,
          recording: true,
          active: false,
          handoffReason: nil
        ),
        WorkToolsBrowserTab(
          id: "tab-3",
          title: "Settings",
          url: "https://settings.example.com/profile",
          ownerChatSessionId: nil,
          recording: false,
          active: false,
          handoffReason: nil
        ),
      ],
      latestObservation: WorkToolsObservation(
        path: "/preview/observation.png",
        caption: "app.example.com/dashboard"
      )
    ),
    browserUnavailable: nil,
    agentBrowserPresence: [
      WorkToolsAgentBrowserPresence(
        chatSessionId: WorkPreviewData.chatSummary.sessionId,
        tabId: "tab-2"
      )
    ],
    appControl: nil
  )

  /// The badge row's lane tool chips: the lane's simulator is up, the desktop
  /// browser has two tabs (one driven by an agent), and App Control is attached.
  static let toolChipsState = WorkToolsLaneState(
    laneId: laneId,
    activeTool: "ios",
    browser: WorkToolsBrowserState(tabs: Array(toolsState.browser?.tabs.prefix(2) ?? [])),
    agentBrowserPresence: toolsState.agentBrowserPresence,
    appControl: WorkToolsAppControlState(appName: "Ghost", status: "attached", driver: "cdp")
  )

  static let toolChipsAppleStatus = AppleDeviceStatus(
    laneId: laneId,
    device: AppleDeviceStatusDevice(
      udid: "preview-udid",
      name: "iPhone 16 Pro",
      family: "iphone",
      runtime: "iOS 26.0",
      state: "Booted"
    ),
    stream: AppleDeviceStatusStream(running: true),
    laneDevice: AppleDeviceStatusLaneDevice(udid: "preview-udid")
  )
}

/// A fixture screen selectable from the command line, so a screenshot of a
/// design change needs a simulator and nothing else:
///
///     xcrun simctl launch <udid> com.ade.ios -adePreviewScreen proof
///
/// DEBUG-only on both sides — the launch argument is ignored by a release
/// build because `ADEApp` never reads it there.
enum ADEPreviewScreen: String, CaseIterable {
  case proofList = "proof"
  case proofEmpty = "proof-empty"
  case proofRetry = "proof-retry"
  case proofOffline = "proof-offline"
  case proofOfflineCached = "proof-offline-cached"
  case proofChatInfo = "proof-chat-info"
  case machinesGeneral = "machines-general"
  case proofViewer = "proof-viewer"
  case tools = "tools"
  /// A reply with links and a skill chip (long-press for the link menu, tap
  /// the chip for its instructions).
  case chatLinks = "chat-links"
  /// A long reply to select, copy and comment on (long-press a part, then
  /// Select text or Comment on this part). Comments are kept on the phone.
  case chatComments = "chat-comments"
  /// A sent turn that waits while its machine gets Codex for the first time:
  /// "Initializing Codex…" with the percentage.
  case chatAgentSetup = "chat-agent-setup"
  /// A chat whose agent started a swarm: the start card with its board button.
  case chatTeamStart = "chat-team-start"
  /// The team board over a made-up swarm: its Board, Members and Plan tabs.
  case teamBoard = "team-board"
  case teamBoardMembers = "team-board-members"
  case teamBoardPlan = "team-board-plan"
  /// The skill instructions sheet on its own.
  case skillInstructions = "skill-instructions"
  /// The browser card with each tab's × (close with undo).
  case toolsClose = "tools-close"
  /// The same, opened with one tab's close waiting on Undo.
  case toolsClosePending = "tools-close-pending"
  case toolsLive = "tools-live"
  /// The live card when the tab's page did not load (a stopped dev server).
  case toolsLiveLoadError = "tools-live-load-error"
  /// The real chat with the lane tool chips (simulator, browser, App Control)
  /// in its floating badge row.
  case toolChips = "tool-chips"
  /// The simulator viewer, watching and controlling, over a drawn stand-in
  /// picture. See `AppleDeviceViewerPreview`.
  case deviceComparison = "device-comparison"
  case androidViewer = "android-viewer"
  case appleViewer = "apple-viewer"
  case appleViewerControl = "apple-viewer-control"
  /// The boot screen (`DeviceBootView`): a simulator, and a cloud iPhone an app builds for.
  case appleViewerBooting = "apple-viewer-booting"
  case cloudIphoneBooting = "cloud-iphone-booting"
  /// The simulator drawer's phone row: a running preview with no link yet,
  /// one opening, and one whose Expo SDK App Store Expo Go can't run.
  case expoPhone = "expo-phone"
  /// The lane's screen and App Control on the live stage, full screen, over
  /// drawn stand-ins. See `MacDesktopViewerPreview`, `AppControlViewerPreview`.
  case linuxDesktopCard = "linux-desktop-card"
  case macDesktopViewer = "mac-desktop-viewer"
  case macDesktopViewerControl = "mac-desktop-viewer-control"
  case appControlViewerControl = "app-control-viewer-control"
  case appControlLog = "app-control-log"
  case appControlViewer = "app-control-viewer"
  /// The real chat, idle past its prompt cache, with the Compact first chip
  /// floating above the composer.
  case compactFirst = "compact-first"
  /// The real chat with an effort change held until background work ends: the
  /// "Effort pending" chip floating above the composer.
  case pendingSettings = "pending-settings"
  /// Scroll benchmark over a real transcript file. See `WorkChatScrollBench.swift`.
  case chatScroll = "chat-scroll"
  case queuedSteerDetail = "queued-steer"
  /// The real Work root with one offline machine seeded into the activity model,
  /// to screenshot that the list does NOT banner it. See
  /// `WorkConnectivityBannerPreviewHost`.
  case connectivityBanner = "connectivity-banner"
  /// The real chat with a seeded draft: image, pasted-file, PR, machine and
  /// link pills in the composer, and a sent bubble naming `[Image #1]`. See
  /// `WorkComposerPillsPreviewHost`.
  case composerPills = "composer-pills"
  /// The real chat with a model tag in the draft and a seeded model catalog,
  /// so the `@` menu's Models section and the tag's part editor can be driven.
  case composerModelChips = "composer-model-chips"
  /// The real chat routed to an ADE Cloud computer with no live link, with its
  /// saved chats and lanes and the account's machines seeded, so the `@` menu
  /// built with no computer to ask can be driven.
  case composerCloudRestingMentions = "composer-cloud-resting-mentions"
  /// An answer that cites proof inline and as a before/after pair.
  case proofAnswer = "proof-answer"
  /// MCP agent cards (`providerMetadata.agentCard`): a sign-in link before and
  /// after Open, a link that can't be opened, and an approval with its subject.
  case agentCards = "agent-cards"
  /// The agent card's buttons in light and dark for the palest (Codex) and
  /// darkest (Grok Build) provider accents beside Claude's.
  case agentCardsContrast = "agent-cards-contrast"
  /// Turn-health cards: quiet (Grok Build, Codex), restarting, failed, "Still
  /// waiting on you", and Grok Build's Resume.
  case turnHealth = "turn-health"
  /// The real Work tab list seeded with lanes, subagents, CLI rows and PR
  /// badges. See `WorkListPreviewHost`.
  case workList = "work-list"
  /// The real Work tab list with two Workstream Groups above the lane folders.
  /// See `WorkStreamGroupsPreviewHost`.
  case workListGroups = "work-list-groups"
  /// The Work list's row states from the provider work: Stopped, Ready, Sign
  /// in needed, a CLI's own failure, and a goal on an OpenCode row. See
  /// `WorkListPreviewData.statesFixture`.
  case workListStates = "work-list-states"
  /// Two DAEX Leads on the shelf, one with three managed chats. See
  /// `WorkListPreviewData.leadsFixture`.
  case workListLeads = "work-list-leads"
  /// The same Leads shelf with one Lead's avatar drawing in the background,
  /// so the regenerating ring can be checked without a host.
  case workListLeadsGenerating = "work-list-leads-generating"
  /// A chat reporting to its parent, with the takeover card above the composer.
  case workTakeover = "work-takeover"
  /// An OpenCode chat with a goal (the shared `ChatGoal` record) in the
  /// composer's goal chip. `-adePreviewOpenGoal` opens its sheet.
  case chatGoal = "chat-goal"
  /// A Codex chat with a live `thread/goal` and a compact that had nothing to
  /// compact yet; `-adePreviewOpenGoal` opens the goal sheet with Pause, Mark
  /// blocked, Mark reached and Clear.
  case chatGoalCodex = "chat-goal-codex"
  /// A Copilot chat with a failed, a cancelled and an empty compaction: only
  /// the failure is amber.
  case chatCompactionEnds = "chat-compaction-ends"
  /// A Claude chat in a turn: two finished reads and a running `npm test` in
  /// one cluster: Run in background on its folded header, and on the row
  /// once the cluster is open.
  case chatRunInBackground = "chat-run-in-background"
  /// A Codex chat with auto-review rows: blocked with "Approve anyway" and
  /// "Why" open (`-adePreviewOpenWhy`), approved, and still checking.
  case chatAutoReview = "chat-auto-review"
  /// Every What's new page, as Settings opens them; `-adePreviewPage <id>`
  /// starts on one.
  case whatsNew = "whats-new"
  /// The New Chat page with fixture lanes and Claude/Codex limits. See
  /// `WorkNewChatPreviewHost` in `WorkNewChatScreen.swift`.
  case newChat = "new-chat"
  /// Banked limit resets: a usable Fable reset and a blocked weekly reset.
  /// See `ADEResetCreditRowsPreviewHost` in `ADEResetCreditRows.swift`.
  case limitResets = "limit-resets"
  /// The New Chat page started on a gateway-routed model
  /// (`opencode/opencode-go/deepseek-v4.1-flash`) and the long-branch lane, so
  /// the model chip's name/mark and the lane-selector layout are screenshotable
  /// with no pairing.
  case newChatDeepSeek = "new-chat-deepseek"
  case newChatDevin = "new-chat-devin"
  /// The New Chat page remembered on Fable 5.1 on a machine that lists 5.2:
  /// it opens on 5.2 with the "newer version" notice (ADE-300).
  case newChatModelUpgrade = "new-chat-model-upgrade"
  /// The real New Chat page with a Pro DAEX Cloud account seeded (its sizes,
  /// the Mac offered, credits, the cloud model list): pick DAEX Cloud in the
  /// machine menu for the joined pill and the computer sheet.
  case newChatCloud = "new-chat-cloud"
  /// The real Work tab whose New chat sends to a fake, slow machine
  /// (`WorkPhoneLaunchPreviewMachine`): Send opens the start's page at once,
  /// its steps move about once a second, then the chat shows in place.
  /// `-fail` fails the agent step once (Retry then works); `-cli` starts a
  /// CLI on this phone's own machine. `-lost-retry` loses the chat create's
  /// answer once, and its Retry's repeat answers the chat; `-lost-unclear`
  /// loses the first message's answer, and its Retry's check can't tell
  /// whether it arrived (no Retry after that).
  case newChatLaunch = "new-chat-launch"
  case newChatLaunchFail = "new-chat-launch-fail"
  case newChatLaunchCli = "new-chat-launch-cli"
  case newChatLaunchLostUnclear = "new-chat-launch-lost-unclear"
  case newChatLaunchLostRetry = "new-chat-launch-lost-retry"
  /// The real chat on Sonnet 5 on a machine that lists Sonnet 5.5: the
  /// composer offers the switch (ADE-300).
  case chatModelUpgrade = "chat-model-upgrade"
  /// A chat on Opus 5.5 with Fast on, on a machine that lists Opus 5.6: the
  /// strip says the switch turns Fast off.
  case chatModelUpgradeOpus = "chat-model-upgrade-opus"
  /// That chat after Opus 5.6 failed over to 5.5 (data retention off): the
  /// warning in the transcript and no strip (`WorkModelFallbackPreviewData`).
  case chatModelFallback = "chat-model-fallback"
  /// The real model picker with fixture Custom harnesses. See
  /// `WorkModelPickerPreviewHost`.
  case modelPicker = "model-picker"
  case modelPickerApiKeys = "model-picker-api-keys"
  /// The picker from a Claude chat: its footer's actions control, Workflow on.
  case modelPickerActions = "model-picker-actions"
  /// A Copilot chat on Auto with the account's reported tiers (`copilotAutoTiers`).
  case modelPickerCopilot = "model-picker-copilot"
  /// The picker on a machine with nothing signed in: it opens on the Free
  /// page listing OpenCode Zen's free models. See `WorkFreeModelsPreviewHost`.
  case modelPickerFree = "model-picker-free"
  /// Real `WorkModelPickerSheet` seeded with all 10 DAEX Free Models (3 Unlimited,
  /// 4 metered Free, 3 Included with Plus) and the daily allowance bar.
  case modelPickerDaexFree = "model-picker-daex-free"
  /// The Free page on a machine without OpenCode: "Get free models".
  case modelPickerFreeSetup = "model-picker-free-setup"
  /// The Free page while OpenCode downloads: "Getting free models…".
  case modelPickerFreeDownloading = "model-picker-free-downloading"
  /// Two chats taken over from a parent chat. Long-press a row for "Report
  /// back to …": grey with its reason on the DAEX Free Model one.
  case workReportBack = "work-report-back"
  /// New Chat on a machine with nothing signed in: it starts on the free
  /// default.
  case newChatFree = "new-chat-free"
  /// A new person's sign-in card before a send, with "Use a free model".
  case chatSignInFree = "chat-signin-free"
  /// A paid OpenCode chat that needs a key. See `WorkOpenCodeKeyPreviewHost`.
  case chatOpenCodeKey = "chat-opencode-key"
  /// The Hub's glass composer over a scrolling list; `-adePreviewFocusComposer`
  /// opens it. See `HubComposerPreviewHost` in `WorkNewChatScreen.swift`.
  case hubComposer = "hub-composer"
  /// The real new personal chat page (its machine pill and model button in
  /// the shared prompt box), with no machine behind it.
  case personalNewChat = "personal-new-chat"
  /// The real "Schedule send" sheet over a blank page, with its machine pill.
  case draftSchedule = "draft-schedule"
  /// The Chat Info sheet built from a real transcript file
  /// (`-adeBenchTranscript <path>`). See `WorkChatInfoPreviewHost`.
  case chatInfo = "chat-info"
  /// The Lanes list across machines. See `LanesAcrossMachinesPreviewHost`.
  case lanesMachines = "lanes-machines"
  /// The Lanes tab grouped by State (desktop's Needs you / Active / Behind /
  /// Done / Stale / Quiet cuts), primary pinned on top. See
  /// `LanesStatePreviewHost`.
  case lanesState = "lanes-state"
  /// The Archived filter's Recently deleted rows and the kept-work notice.
  /// See `LanesRecentlyDeletedPreviewHost`.
  case lanesRecentlyDeleted = "lanes-recently-deleted"
  /// The connected-machines card and MACHINES rows. See
  /// `SettingsMachinesPreviewHost`.
  case settingsMachines = "settings-machines"
  case hubMachinePicker = "hub-machine-picker"
  /// Settings › Integrations ("Connect apps") with fixture connected apps.
  case settingsIntegrations = "settings-integrations"
  case settingsApiConnections = "settings-api-connections"
  /// Settings › Providers › GitHub Copilot with fixture accounts (active default, second account, off, expired).
  case settingsCopilotAccounts = "settings-copilot-accounts"
  /// One machine's page. See `SettingsMachinesPreviewHost`.
  case settingsMachinePage = "settings-machine-page"
  /// A machine page whose last connect failed: one status, one action.
  case settingsMachinePageFailing = "settings-machine-page-failing"
  /// Machines behind on their track: Update on each row, "Update all", and
  /// the ask before a restart. See `SettingsMachinesPreviewHost`.
  case settingsMachineUpdates = "settings-machine-updates"
  /// The Mac Studio's page with its ADE card and Update & restart.
  case settingsMachineUpdatePage = "settings-machine-update-page"
  /// After Update all → confirm: held on its canary (Verifying health), the other row waiting with Cancel.
  case settingsMachineUpdatesCanary = "settings-machine-updates-canary"
  /// After Update all → confirm: stopped by its canary (Try again or Update remaining anyway).
  case settingsMachineUpdatesCanaryStopped = "settings-machine-updates-canary-stopped"
  /// Settings › Agents with three spend caps and spend so far. See
  /// `SpendCapPreviewHost` (`SettingsSpendCapPage.swift`).
  case settingsSpendCap = "settings-spend-cap"
  /// Settings › Chat with no machine.
  /// See `SettingsChatPreviewHost`.
  case settingsAppearance = "settings-appearance"
  case settingsChat = "settings-chat"
  /// Settings › Voice, signed in. See `SettingsVoicePreviewHost`.
  case settingsVoice = "settings-voice"
  /// A voice call: the page talking, dialing and on a project chat, and the
  /// pill. See `VoiceCallPreviewHost`.
  case voiceCall = "voice-call"
  case voiceCallDialing = "voice-call-dialing"
  case voiceCallChat = "voice-call-chat"
  case voiceCallPill = "voice-call-pill"
  /// The Work list's slim "Couldn't load your chats" notice. See
  /// `WorkLoadNoticePreviewHost`.
  case workLoadNotice = "work-load-notice"
  /// Every kind of toast pill. See `ADEToastPreviewHost`.
  case toasts = "toasts"
  /// The Files workspace sheet. See `FilesWorkspacePickerPreviewHost`.
  case filesPicker = "files-picker"
  /// The flat PR list, detail tabs and diff page. See `PrFlatPreviews.swift`.
  case prsList = "prs-list"
  case prDetail = "pr-detail"
  /// Open PR with reactions and an editable own comment.
  case prConversation = "pr-conversation"
  case prFiles = "pr-files"
  case prDiff = "pr-diff"
  /// A PR description with a before/after pair, a picture and a video.
  case prMedia = "pr-media"
  case prChecks = "pr-checks"
  /// A PR that DAEX Verify reviewed, and every state of its card.
  case prVerify = "pr-verify"
  case prVerifyChecks = "pr-verify-checks"
  case prVerifyCards = "pr-verify-cards"
  /// The list and the detail while GitHub is rate limited (`githubRateLimitNoticeText`).
  case prsListRateLimited = "prs-list-rate-limited"
  case prDetailRateLimited = "pr-detail-rate-limited"
  /// The Activity surfaces on the four board columns. See
  /// `ActivityDrawerSheet.swift` (fixture screens).
  case activityHub = "activity-hub"
  case activityDrawer = "activity-drawer"
  case chatConnecting = "chat-connecting"
  case liveActivity = "live-activity"
  /// AI accounts. See `SettingsProviderAccountsPreviews.swift`.
  case accounts = "accounts"
  case accountsOtherMachine = "accounts-other-machine"
  case accountDetail = "account-detail"
  case accountRemoveLogin = "account-remove-login"
  case accountsRemovedLogin = "accounts-removed-login"
  case openCodeAccounts = "opencode-accounts"
  /// "Continue on another machine" with fixture machines and blockers. See
  /// `WorkCrossMachineHandoffPreviewHost`.
  case handoffSheet = "handoff-sheet"
  /// Every in-chat handoff card state stacked, plus the send gate's prompt
  /// (where new messages go).
  case handoffCard = "handoff-card"
  /// Take over and hand back: an agent's ask, the person holding a tool, and
  /// the receipts (handed back with a note, timed out, the tool closed).
  /// See `WorkToolHandoffCardsPreviewHost`.
  case toolHandoffCard = "tool-handoff-card"
  /// The main chat with its Side chat chip and a message from its side chat,
  /// under the side-chat panel slid up over it. See `WorkSideChatPreviewHost`.
  case sideChat = "side-chat"
  /// The same main chat with the panel down: the chip and the label.
  case sideChatMain = "side-chat-main"
  /// The panel holding a question for a side chat that is behind its main
  /// chat: Start fresh from latest, or Continue.
  case sideChatChoice = "side-chat-choice"
  /// A chat ADE continued after a restart: one restart line with its time;
  /// no "Woke at" line and no resume message. A later ordinary wake keeps
  /// its look. Read through the saved-transcript parser. See
  /// `WorkRestartResumePreviewData`.
  case chatRestart = "chat-restart"
  /// The same events read through the live event decoder.
  case chatRestartLive = "chat-restart-live"
  /// A Muse chat whose turn stopped because Muse is signed out on its
  /// machine: the sign-in card in the composer's place. See
  /// `WorkProviderSignInPreviewMachine`.
  case chatSignIn = "chat-signin"
  /// The same chat after the sign-in: the message went again and was answered.
  case chatSignInRecovered = "chat-signin-recovered"
  /// A Muse chat before anything is sent: the machine says Muse has no login,
  /// so the card shows before a send.
  case chatSignInBeforeSend = "chat-signin-before-send"
  /// A Claude chat after sign-in expires on its cloud computer.
  case chatSignInCloudTerminal = "chat-signin-cloud-terminal"
  case chatClaudeCloudChild = "chat-claude-cloud-child"
  /// The same chat before anything is sent.
  case chatSignInCloudTerminalBeforeSend = "chat-signin-cloud-terminal-before-send"
  /// Settings › Account signed in, with three account machines. See
  /// `SettingsAccountPreviewHost`.
  case settingsAccount = "settings-account"
  /// The real Hub over a seeded account project list
  /// (`-adeHubAccountState <state>`). See `HubAccountPreviews.swift`.
  case hubAccount = "hub-account"
  /// Every Hub status line and empty grid of the account project list.
  case hubAccountStates = "hub-account-states"
  /// Settings › Account › Passwords over fixture items. See `PasswordsPreviewHost`.
  case passwords = "passwords"
  /// One fixture login's detail, with its live authenticator code.
  case passwordDetail = "password-detail"
  /// The CTO v2 surfaces. See `CtoPreviews.swift`.
  case ctoAvatar = "cto-avatar"
  case ctoWelcome = "cto-welcome"
  case ctoThread = "cto-thread"
  /// The CTO thread after it started work: task rows and the background tasks row.
  case ctoSpawns = "cto-spawns"
  /// The CTO thread after a night of quiet checks: each run is one line.
  case ctoQuietChecks = "cto-quiet-checks"
  case ctoProfile = "cto-profile"
  case ctoProfileLibrary = "cto-profile-library"
  case ctoSettingsLook = "cto-settings-look"
  case ctoSettingsBrain = "cto-settings-brain"
  case ctoSettingsMemory = "cto-settings-memory"
  case ctoSettingsRoutines = "cto-settings-routines"
  case ctoOffline = "cto-offline"
  /// A scout's avatar: the twelve animals at 24, 40 and 120 pt, and one playing each clip. See `BotAvatarView.swift`.
  case botAvatar = "bot-avatar"
  /// The Scouts tab and a scout's screens over fixture rows. See `BotsPreviews.swift`.
  case botsList = "bots-list"
  case botsListEmpty = "bots-list-empty"
  /// The Scouts tab while the person's own computer (the workspace owner) is off.
  case botsListOwnOff = "bots-list-own-off"
  case botsNew = "bots-new"
  case botsNewLook = "bots-new-look"
  /// "Make this a scout" on a plain chat, and the machine's refusal.
  case botsMakeScout = "bots-make-scout"
  case botsMakeScoutRefused = "bots-make-scout-refused"
  case botScreen = "bot-screen"
  case botScreenOffline = "bot-screen-offline"
  case botScreenFirst = "bot-screen-first"
  /// A new cloud scout with two waiting messages: its computer starts, and
  /// the start of both failed.
  case botScreenStarting = "bot-screen-starting"
  case botScreenStartFailed = "bot-screen-start-failed"
  case botScreenAsk = "bot-screen-ask"
  case botProfileComputer = "bot-profile-computer"
  case botProfileComputerResting = "bot-profile-computer-resting"
  case botProfileApps = "bot-profile-apps"
  case botProfileActivity = "bot-profile-activity"
  case botSettings = "bot-settings"
  case botSettingsLook = "bot-settings-look"
  case botSettingsBrain = "bot-settings-brain"
  case botSettingsMemory = "bot-settings-memory"
  case botSettingsComputer = "bot-settings-computer"
  case botSettingsOffline = "bot-settings-offline"
  case botSettingsTexting = "bot-settings-texting"
  /// The launch update gate: the phone's cover (App Store, TestFlight) and a
  /// machine's card (from the phone, too old, ADE Cloud). See `UpdateGateViews.swift`.
  case updateGatePhone = "update-gate-phone"
  case updateGatePhoneTestFlight = "update-gate-phone-testflight"
  case updateGatePhoneBeta = "update-gate-phone-beta"
  case updateGateMachine = "update-gate-machine"
  case updateGateMachineOld = "update-gate-machine-old"
  case updateGateCloud = "update-gate-cloud"
  case activityIndicators = "activity-indicators"
  /// A refused answer on an MCP app's tool card: open with the error, then
  /// closed, where the destination's rule (`workCardIsOpen`) drops the error.
  case cardAnswerErrorOpen = "card-answer-error-open"
  case cardAnswerErrorClosed = "card-answer-error-closed"
  case settingsIntegrationsMcp = "settings-integrations-mcp"
  case settingsIntegrationsOffline = "settings-integrations-offline"
  case settingsJiraConnect = "settings-jira-connect"
  case settingsJiraConnected = "settings-jira-connected"
  case settingsJiraBroken = "settings-jira-broken"
  case settingsLinearUnchecked = "settings-linear-unchecked"
  case settingsMcpDetail = "settings-mcp-detail"
  case settingsMcpProject = "settings-mcp-project"
  case settingsMcpAdd = "settings-mcp-add"
  /// Settings › Integrations › App Store Connect: a connected key, and no key.
  case settingsAppStore = "settings-appstore"
  case settingsAppStoreOff = "settings-appstore-off"
  /// Settings › Usage › Top sessions rows, the first one opened.
  case settingsUsageTopSessions = "settings-usage-top-sessions"
  /// The cloud lane status sheet's four state cards (`CloudLaneStateCard`):
  /// a failed wake, a refusal, a deleted computer, no answer from DAEX Cloud.
  case cloudLaneStates = "cloud-lane-states"
  /// The cloud iPhone sheet over a seeded phone: a ready NoMac phone (2-minute
  /// idle stop), a ready Revyl phone (5 minutes), and a Revyl phone that
  /// ended idle.
  case cloudIphoneIdleNoMac = "cloud-iphone-idle-nomac"
  case cloudIphoneIdleRevyl = "cloud-iphone-idle-revyl"
  case cloudIphoneIdleEnded = "cloud-iphone-idle-ended"
  /// A scout's texting setup card; `-scoutTexts` picks the step (`BotsPreviews`).
  case scoutTextingCard = "scout-texting-card"
  /// The Apple plan card (`daex apple plan <intent> --ask`) in the real chat,
  /// one per intent, plus an older brain's card. See `WorkApplePlanCard.swift`.
  case applePlanPreview = "apple-plan-preview"
  case applePlanTest = "apple-plan-test"
  case applePlanNamed = "apple-plan-named"
  case applePlanNamedLong = "apple-plan-named-long"
  case applePlanMyIphone = "apple-plan-my-iphone"
  case applePlanShare = "apple-plan-share"
  case applePlanShip = "apple-plan-ship"
  case applePlanShipTeams = "apple-plan-ship-teams"
  case applePlanSetup = "apple-plan-setup"
  case applePlanLegacy = "apple-plan-legacy"
  /// The simulator model line: a model already chosen, and none chosen yet.
  case applePlanSimModel = "apple-plan-sim-model"
  case applePlanSimModelChoose = "apple-plan-sim-model-choose"
  /// The preview card after the brain refused an answer: its options expired.
  case applePlanExpired = "apple-plan-expired"
  case applePlanLink = "apple-plan-link"
  /// "Where should iPhone work run?": asked by the chat and by a helper, for
  /// Android and a Mac app; the small line, its Change sheet, and a closed card.
  case applePlanWhere = "apple-plan-where"
  /// Five places with the paid cloud iPhone picked; and the same where only this chat can keep the pick.
  case applePlanWhereCrowded = "apple-plan-where-crowded"
  case applePlanWhereChatOnly = "apple-plan-where-chat-only"
  case applePlanWhereHelper = "apple-plan-where-helper"
  case applePlanWhereAndroid = "apple-plan-where-android"
  case applePlanWhereMac = "apple-plan-where-mac"
  case devicePickLine = "device-pick-line"
  case devicePickChange = "device-pick-change"
  case devicePickClosed = "device-pick-closed"
  /// Side-by-side connected/reconnecting top nav pill + merged turn-error blocks.
  case turnErrorReconnecting = "turn-error-reconnecting"
  /// The offer to make a chat a Lead. Make Lead stays busy, to see the ring.
  case leadPromotion = "lead-promotion"
  /// A Lead's thread at rest: the line above the composer says what it waits for.
  case leadAtRest = "lead-at-rest"
  /// A chat of the Lead needs the person: the line says what it asks.
  case leadNeedsYou = "lead-needs-you"
  /// A Lead at work with one floating pill (one row), with several (its status
  /// goes above them), and its Chat Info with an old helper failure under Done.
  case leadOnePill = "lead-one-pill"
  case leadManyPills = "lead-many-pills"
  case leadChatInfo = "lead-chat-info"
  /// Delete Lead: closed, one lane open, while it checks, after a failure, one
  /// chat of the main checkout unticked, chats that are not the Lead's, and 12 lanes.
  case leadDelete = "lead-delete"
  case leadDeleteOpen = "lead-delete-open"
  case leadDeleteChecking = "lead-delete-checking"
  case leadDeleteFailed = "lead-delete-failed"
  case leadDeleteMain = "lead-delete-main"
  case leadDeleteStrangers = "lead-delete-strangers"
  case leadDeleteNew = "lead-delete-new"
  case leadDeleteMany = "lead-delete-many"
  case leadDeleteOff = "lead-delete-off"
  case leadDeleteAsleep = "lead-delete-asleep"
  case leadDeleteChatsOnly = "lead-delete-chats-only"
  /// The fallback chain of an ordinary chat.
  case chatFallbackChain = "chat-fallback-chain"
  /// The cards for a free model that can't answer: no ads, no GitHub, the day used up.
  case turnErrorFreeModels = "turn-error-free-models"
  /// The "why" sheet of a sponsored card in a DAEX Free Models chat.
  case sponsoredWhyFreeModels = "sponsored-why-free-models"
  /// A running DAEX Free Models chat with an immediate Send ad docked above the composer.
  case sponsoredCli = "sponsored-cli"
  case sponsoredCliRouted = "sponsored-cli-routed"
  case sponsoredDockRunning = "sponsored-dock-running"
  /// Import session on a lane, and an ended shell that ran two agent sessions.
  case importSession = "import-session"
  case endedShellSessions = "ended-shell-sessions"
  /// Live terminal chrome with an offline stream fixture.
  case cliActive = "cli-active"
  case cliIdle = "cli-idle"
  case cliApproval = "cli-approval"
  case cliDuo = "cli-duo"
  /// Grok Build fixture screens for PR #4306 validation.
  case grokProviderSetup = "grok-provider-setup"
  case grokApiKeySheet = "grok-api-key-sheet"
  case grokSignInCard = "grok-signin-card"
  case grokModelRecovery = "grok-model-recovery"
  case grokArchivedCursor = "grok-archived-cursor"
  case grokCloudRejectedKey = "grok-cloud-rejected-key"
  case grokNewChat = "grok-new-chat"
  case grokModelPicker = "grok-model-picker"
  case grokSessionSettings = "grok-session-settings"

  /// `-adePreviewScreen <value>`. Matches the shape `simctl launch` and the
  /// Xcode scheme editor both use for launch arguments.
  static var requested: ADEPreviewScreen? {
    let arguments = ProcessInfo.processInfo.arguments
    guard let flagIndex = arguments.firstIndex(of: "-adePreviewScreen"),
          arguments.index(after: flagIndex) < arguments.endIndex else {
      return nil
    }
    return ADEPreviewScreen(rawValue: arguments[arguments.index(after: flagIndex)])
  }
}

/// Hosts one fixture screen full-bleed so it can be screenshotted on a
/// simulator with no brain, no pairing, and no network. Selected by a launch
/// argument in `ADEApp`; DEBUG-only, so it cannot exist in a release build.
struct ADEPreviewScreenHost: View {
  let screen: ADEPreviewScreen
  @EnvironmentObject private var previewSync: SyncService

  @State private var content = WorkProofPreviewData.content

  var body: some View {
    switch screen {
    case .machinesGeneral:
      NavigationStack {
        SettingsGeneralPage(
          syncService: previewSync,
          machines: SettingsMachinesPreviewHost.machines,
          onSignIn: {},
          accountPage: { AnyView(EmptyView()) },
          usagePage: { AnyView(EmptyView()) },
          providersPage: { AnyView(EmptyView()) },
          machinesPage: { AnyView(SettingsMachinesPreviewHost()) },
          advancedPage: { AnyView(EmptyView()) },
          connection: { _ in AnyView(EmptyView()) }
        )
        .environmentObject(AppUpdateAdvisor())
      }
    case .proofRetry:
      WorkPreviewTranscriptList(rows: [AnyView(
        WorkMarkdownRenderer(markdown: "The dashboard loads. I checked the export screen too.\n\n![The dashboard](ade-proof://proof-1)\n\n![The export screen](ade-proof://pending-export)")
          .environment(\.workProofCitations, WorkProofCitationContext(
            artifactsById: Dictionary(uniqueKeysWithValues: WorkProofPreviewData.turnArtifacts.map { ($0.id, $0) }),
            content: content,
            load: { _, _ in },
            resolveMissing: { _ in },
            metadataError: "Can’t reach MacBook right now."
          ))
      )])
      .background(ADEColor.pageBackground.ignoresSafeArea())
    case .proofChatInfo:
      WorkChatInfoDetailsSheet(
        sessionId: "preview", subagentSnapshots: [], scheduledWorkSnapshots: [],
        scheduledWorkPaused: false, nextWakeAt: nil, provider: "claude",
        expandedTaskIds: .constant([]), onSelect: { _ in },
        hasProofCitations: true, onShowProof: {}
      )
    case .proofList, .proofOfflineCached:
      WorkProofSheet(
        artifacts: WorkProofPreviewData.turnArtifacts,
        transcript: WorkProofPreviewData.transcript,
        artifactContent: $content,
        isRefreshing: false,
        refreshError: screen == .proofOfflineCached ? "Can’t reach MacBook right now." : nil,
        onRefresh: {},
        onLoadArtifact: { _, _ in }
      )
    case .proofEmpty, .proofOffline:
      WorkProofSheet(
        artifacts: [],
        artifactContent: .constant([:]),
        isRefreshing: false,
        refreshError: screen == .proofOffline ? "Can’t reach MacBook right now." : nil,
        onRefresh: {},
        onLoadArtifact: { _, _ in }
      )
    case .agentCards:
      WorkAgentCardPreviewGallery()
    case .agentCardsContrast:
      WorkAgentCardContrastGallery()
    case .turnHealth:
      WorkTurnHealthPreviewGallery()
    case .proofAnswer:
      // Hosted the way the transcript hosts a row, so anything a
      // `UIHostingConfiguration` cell cannot draw shows up here too.
      WorkPreviewTranscriptList(rows: [AnyView(
        WorkMarkdownRenderer(markdown: WorkProofPreviewData.answerMarkdown)
          .environment(\.workProofCitations, WorkProofCitationContext(
            artifactsById: Dictionary(uniqueKeysWithValues: WorkProofPreviewData.turnArtifacts.map { ($0.id, $0) }),
            content: content,
            load: { _, _ in }
          ))
      )])
      .background(ADEColor.pageBackground.ignoresSafeArea())
    case .proofViewer:
      WorkProofViewer(
        artifacts: WorkProofPreviewData.artifacts.reversed(),
        artifactContent: WorkProofPreviewData.content,
        initialArtifactId: "proof-1",
        onLoadArtifact: { _, _ in }
      )
    case .expoPhone:
      WorkIosPhonePreviewActionsGallery()
    case .deviceComparison:
      Color.black
        .onAppear {
          let status = WorkProofPreviewData.toolChipsAppleStatus
          LiveStage.shared.open(
            .simulator(status), laneId: WorkProofPreviewData.laneId,
            chatSessionId: nil, fromPane: false, onClose: nil,
            preview: .simulator(AppleDeviceViewerPreview(status: status, mode: .watching))
          )
        }
    case .androidViewer:
      AndroidDeviceViewer(laneId: WorkProofPreviewData.laneId, preview: .running)
    case .cloudIphoneBooting:
      CloudIphoneBootPreviewHost()
    case .appleViewer, .appleViewerControl, .appleViewerBooting:
      AppleDeviceViewer(
        laneId: WorkProofPreviewData.laneId,
        preview: AppleDeviceViewerPreview(
          status: WorkProofPreviewData.toolChipsAppleStatus,
          mode: screen == .appleViewerControl ? .controlling : .watching,
          starting: screen == .appleViewerBooting
        )
      )
    case .linuxDesktopCard:
      ScrollView {
        MacDesktopCard(
          laneId: WorkProofPreviewData.laneId,
          macDesktop: {
            var state = MacDesktopViewerPreview.watching.desktop
            state.linuxDesktop = LinuxDesktopHostFacts(missing: [], encoder: "x264", installCommand: nil)
            state.windows = [WorkToolsMacDesktopWindow(id: 1, appName: "Terminal", title: "Linux lane")]
            return state
          }(),
          refreshTick: 0, refreshLane: {},
          macDesktopViewerPresented: .constant(false), macDesktopFrame: .constant(nil),
          loadedMacDesktopFramePath: .constant(nil), isLiveMacDesktopMounted: .constant(false)
        ).padding()
      }.background(ADEColor.pageBackground.ignoresSafeArea())
    case .macDesktopViewer, .macDesktopViewerControl:
      MacDesktopViewer(
        laneId: WorkProofPreviewData.laneId,
        initialState: nil,
        preview: {
          var preview = MacDesktopViewerPreview.watching
          preview.controlling = screen == .macDesktopViewerControl
          return preview
        }()
      )
    case .appControlLog:
      AppControlLogSheet(read: nil, preview: .preview)
    case .appControlViewer, .appControlViewerControl:
      AppControlViewer(
        laneId: WorkProofPreviewData.laneId,
        initialState: nil,
        preview: AppControlViewerPreview(controlling: screen == .appControlViewerControl)
      )
    case .lanesMachines:
      LanesAcrossMachinesPreviewHost()
    case .lanesState:
      LanesStatePreviewHost()
    case .workListGroups:
      WorkStreamGroupsPreviewHost()
    case .lanesRecentlyDeleted:
      LanesRecentlyDeletedPreviewHost()
    case .hubMachinePicker:
      HubMachinePickerPreview()
    case .settingsMachines:
      SettingsMachinesPreviewHost()
    case .settingsIntegrations:
      SettingsIntegrationsPreviewHost()
    case .settingsApiConnections:
      ConnectionSettingsView(syncService: WorkPreviewData.syncService)
        .onAppear {
          AccountService.shared.seedPreviewSignedIn(SettingsAccountPreviewData.identity)
          AccountCloudLaunchStore.shared.seedPreview(catalog: CloudNoComputerFixtureData.freeCatalog, catalogError: nil, entries: [])
        }
    case .settingsCopilotAccounts:
      CopilotAccountsPreviewHost()
    case .settingsSpendCap:
      SpendCapPreviewHost()
    case .settingsAppearance:
      NavigationStack {
        ADESettingsPage(route: .appearance) { SettingsAppearanceSection() }
      }
    case .settingsChat:
      SettingsChatPreviewHost()
    case .settingsVoice:
      SettingsVoicePreviewHost()
    case .voiceCall:
      VoiceCallPreviewHost(scene: .talking)
    case .voiceCallDialing:
      VoiceCallPreviewHost(scene: .dialing)
    case .voiceCallChat:
      VoiceCallPreviewHost(scene: .chat)
    case .voiceCallPill:
      VoiceCallPreviewHost(scene: .pill)
    case .settingsMachinePage:
      SettingsMachinesPreviewHost(showsPage: true)
    case .settingsMachinePageFailing:
      SettingsMachinesPreviewHost(showsFailingPage: true)
    case .settingsMachineUpdates:
      SettingsMachinesPreviewHost(showsUpdates: true)
    case .settingsMachineUpdatePage:
      SettingsMachinesPreviewHost(showsPage: true, showsUpdates: true)
    case .settingsMachineUpdatesCanary:
      SettingsMachinesPreviewHost(showsUpdates: true, canaryVerdict: nil)
    case .settingsMachineUpdatesCanaryStopped:
      SettingsMachinesPreviewHost(
        showsUpdates: true,
        canaryVerdict: .failed("Still on 1.2.128-beta.1 — the update to 1.2.128-beta.2 didn’t install on that machine.")
      )
    case .workLoadNotice:
      WorkLoadNoticePreviewHost()
    case .toasts:
      ADEToastPreviewHost()
    case .filesPicker:
      FilesWorkspacePickerPreviewHost()
    case .prsList:
      PrsListPreviewHost()
    case .prDetail:
      PrDetailPreviewHost(tab: .overview)
    case .prConversation:
      PrDetailPreviewHost(tab: .overview, state: "open", conversation: true)
    case .prFiles:
      PrDetailPreviewHost(tab: .files)
    case .prMedia:
      PrDescriptionMediaPreviewHost()
    case .prDiff:
      PrDiffPreviewHost()
    case .prChecks:
      PrDetailPreviewHost(tab: .checks, state: "open")
    case .prVerify:
      PrDetailPreviewHost(tab: .overview, state: "open", verify: true)
    case .prVerifyChecks:
      PrDetailPreviewHost(tab: .checks, state: "open", verify: true)
    case .prVerifyCards:
      PrVerifyCardsPreviewHost()
    case .prsListRateLimited:
      PrsListPreviewHost(rateLimitNotice: PrFlatPreviewData.rateLimitNotice)
    case .prDetailRateLimited:
      PrDetailPreviewHost(tab: .overview, state: "open", rateLimitNotice: PrFlatPreviewData.rateLimitNotice)
    case .activityHub:
      ActivityHubPreviewHost()
    case .activityDrawer:
      ActivityDrawerPreviewHost()
    case .chatConnecting:
      ChatConnectingPreviewHost()
    case .liveActivity:
      LiveActivityPreviewHost()
    case .accounts:
      ProviderAccountsPreviewHost(screen: .list)
    case .accountsOtherMachine:
      ProviderAccountsPreviewHost(screen: .otherMachine)
    case .accountDetail:
      ProviderAccountsPreviewHost(screen: .detail)
    case .accountRemoveLogin:
      ProviderAccountsPreviewHost(screen: .removeLogin)
    case .accountsRemovedLogin:
      ProviderAccountsPreviewHost(screen: .removedLogin)
    case .openCodeAccounts:
      OpenCodeAccountsPreviewHost()
    case .chatScroll:
      WorkChatScrollBenchScreen(options: .fromLaunchArguments())
    case .chatInfo:
      WorkChatInfoPreviewHost()
    case .tools:
      WorkToolsSheet(
        laneId: WorkProofPreviewData.laneId,
        tool: .browser,
        previewState: WorkProofPreviewData.toolsState,
        previewFrame: WorkProofPreviewData.toolsFrame
      )
    case .toolsClose:
      WorkToolsSheet(
        laneId: WorkProofPreviewData.laneId,
        tool: .browser,
        previewState: WorkProofPreviewData.toolsState,
        previewFrame: WorkProofPreviewData.toolsFrame,
        previewAllowsTabClose: true
      )
    case .toolsClosePending:
      WorkToolsSheet(
        laneId: WorkProofPreviewData.laneId,
        tool: .browser,
        previewState: WorkProofPreviewData.toolsState,
        previewFrame: WorkProofPreviewData.toolsFrame,
        previewAllowsTabClose: true,
        previewPendingCloseTabId: WorkProofPreviewData.toolsState.browser?.tabs.last?.id
      )
    case .toolsLive:
      WorkToolsSheet(
        laneId: WorkProofPreviewData.laneId,
        tool: .browser,
        stage: WorkToolsBrowserStageHost(),
        previewState: WorkProofPreviewData.toolsState,
        previewFrame: WorkProofPreviewData.toolsFrame,
        previewLiveBrowser: true
      )
    case .toolsLiveLoadError:
      WorkToolsSheet(
        laneId: WorkProofPreviewData.laneId,
        tool: .browser,
        stage: WorkToolsBrowserStageHost(),
        previewState: WorkProofPreviewData.toolsState,
        previewFrame: WorkProofPreviewData.toolsFrame,
        previewLiveBrowser: true,
        previewLiveLoadError: "ERR_CONNECTION_REFUSED"
      )
    case .chatLinks:
      NavigationStack {
        workPreviewChatSessionView(transcript: WorkProofPreviewData.linksTranscript)
      }
      .task {
        WorkSkillInstructionsModel.previewSkill = WorkProofPreviewData.skillInstructions
        // After the composer's own reset, which clears the chat's skills.
        try? await Task.sleep(for: .seconds(1))
        WorkThreadEntityDirectory.shared.record(skillNames: ["quality"])
      }
    case .chatComments:
      WorkThreadCommentsPreviewHost()
    case .chatAgentSetup:
      NavigationStack {
        workPreviewChatSessionView(
          transcript: WorkFreeModelsPreviewData.agentSetupTranscript,
          provider: "codex",
          providerSignInHost: WorkFreeModelsPreviewData.agentSetupMachine,
          isStreaming: true
        )
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .chatTeamStart:
      let _ = { WorkTeamBoardPreviewData.servedInPreview = true }()
      NavigationStack {
        workPreviewChatSessionView(transcript: WorkTeamBoardPreviewData.chatTranscript, provider: "antigravity")
      }
    case .teamBoard:
      WorkTeamBoardView(sessionId: "preview", syncService: nil, fixture: WorkTeamBoardPreviewData.swarm)
    case .teamBoardMembers:
      WorkTeamBoardView(sessionId: "preview", syncService: nil, fixture: WorkTeamBoardPreviewData.swarm, initialTab: .members)
    case .teamBoardPlan:
      WorkTeamBoardView(sessionId: "preview", syncService: nil, fixture: WorkTeamBoardPreviewData.swarm, initialTab: .plan)
    case .skillInstructions:
      WorkSkillInstructionsSheet(
        sessionId: WorkPreviewData.chatSummary.sessionId,
        name: "quality",
        service: nil,
        previewState: .ready(WorkProofPreviewData.skillInstructions)
      )
    case .compactFirst:
      NavigationStack {
        workPreviewChatSessionView(compactFirst: true)
      }
    case .cardAnswerErrorOpen:
      WorkCardAnswerErrorPreview(closed: false)
    case .cardAnswerErrorClosed:
      WorkCardAnswerErrorPreview(closed: true)
    case .pendingSettings:
      NavigationStack {
        workPreviewChatSessionView(
          pendingSettingsAfterBackground: ["reasoningEffort"],
          reasoningEffortChange: AgentChatReasoningEffortChange(current: "high", next: "medium", appliesAfter: "turn")
        )
      }
    case .toolChips:
      NavigationStack {
        workPreviewChatSessionView(
          laneTools: WorkLaneToolsPreview(
            state: WorkProofPreviewData.toolChipsState,
            appleStatus: WorkProofPreviewData.toolChipsAppleStatus
          )
        )
      }
    case .queuedSteerDetail:
      // Presented as a real sheet rather than rendered full-bleed, so the
      // detents and drag indicator the sheet declares are the ones in the
      // screenshot.
      WorkQueuedSteerPreviewHost()
    case .connectivityBanner:
      WorkConnectivityBannerPreviewHost()
    case .composerPills:
      WorkComposerPillsPreviewHost()
    case .composerModelChips:
      WorkComposerModelChipsPreviewHost()
    case .composerCloudRestingMentions:
      WorkComposerCloudRestingMentionsPreviewHost()
    case .workList:
      WorkListPreviewHost()
    case .workListStates:
      WorkListPreviewHost(states: true)
    case .workListLeads:
      WorkListPreviewHost(leads: true)
    case .workListLeadsGenerating:
      WorkListPreviewHost(leads: true, leadsGenerating: true)
    case .workTakeover:
      NavigationStack {
        workTakeoverPreviewChat()
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .chatGoal:
      NavigationStack {
        workPreviewChatSessionView(
          transcript: WorkProviderRowsPreviewData.goalTranscript,
          provider: "opencode",
          chatGoal: WorkProviderRowsPreviewData.goal
        )
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .chatRunInBackground:
      NavigationStack {
        workPreviewChatSessionView(
          transcript: WorkProviderRowsPreviewData.runInBackgroundTranscript,
          provider: "claude",
          isStreaming: true,
          onBackgroundCommand: { _ in }
        )
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .chatGoalCodex:
      NavigationStack {
        workPreviewChatSessionView(
          transcript: WorkProviderRowsPreviewData.codexGoalTranscript,
          provider: "codex",
          codexGoal: AgentChatCodexGoal(
            objective: "Every Work row reads the same state on the phone and the desktop",
            status: "active",
            tokensUsed: 182_000
          )
        )
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .chatCompactionEnds:
      NavigationStack {
        workPreviewChatSessionView(
          transcript: WorkProviderRowsPreviewData.compactionEndsTranscript,
          provider: "copilot"
        )
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .whatsNew:
      WhatsNewSheet(pages: WhatsNewPage.all, startPage: UserDefaults.standard.string(forKey: "adePreviewPage"))
    case .chatAutoReview:
      NavigationStack {
        workPreviewChatSessionView(
          transcript: WorkProviderRowsPreviewData.autoReviewTranscript,
          provider: "codex"
        )
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .newChat:
      WorkNewChatPreviewHost()
    case .newChatDeepSeek:
      WorkNewChatPreviewHost(usesGatewayModelFixture: true)
    case .newChatDevin:
      WorkNewChatPreviewHost(devinFixture: true)
    case .newChatModelUpgrade:
      WorkNewChatPreviewHost(modelUpgradeFixture: true)
    case .newChatCloud:
      WorkNewChatPreviewHost(cloudAccountFixture: true)
    case .newChatLaunch:
      WorkPhoneLaunchPreviewHost(onAnotherMachine: true, failsAt: nil)
    case .newChatLaunchFail:
      WorkPhoneLaunchPreviewHost(onAnotherMachine: true, failsAt: .agent)
    case .newChatLaunchCli:
      WorkPhoneLaunchPreviewHost(onAnotherMachine: false, failsAt: nil)
    case .newChatLaunchLostUnclear:
      WorkPhoneLaunchPreviewHost(onAnotherMachine: true, failsAt: nil, lostAnswer: .openerUnclear)
    case .newChatLaunchLostRetry:
      WorkPhoneLaunchPreviewHost(onAnotherMachine: true, failsAt: nil, lostAnswer: .chatCreate)
    case .chatModelUpgrade:
      NavigationStack {
        workPreviewChatSessionView(
          modelUpgradeCandidates: ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5"]
        )
      }
    case .chatModelUpgradeOpus:
      NavigationStack {
        workPreviewChatSessionView(
          modelUpgradeCandidates: WorkModelFallbackPreviewData.candidates,
          editSummary: WorkModelFallbackPreviewData.onOpus55
        )
      }
    case .chatModelFallback:
      NavigationStack {
        workPreviewChatSessionView(
          transcript: WorkModelFallbackPreviewData.transcript,
          modelUpgradeCandidates: WorkModelFallbackPreviewData.candidates,
          editSummary: WorkModelFallbackPreviewData.fellBack
        )
      }
    case .modelPicker:
      WorkModelPickerPreviewHost()
    case .modelPickerApiKeys:
      WorkApiKeysPickerPreview()
    case .modelPickerActions:
      WorkModelPickerActionsPreviewHost()
    case .modelPickerCopilot:
      WorkCopilotAutoPickerPreviewHost()
    case .modelPickerFree:
      WorkFreeModelsPickerPreviewHost(opencode: .ready)
    case .modelPickerDaexFree:
      WorkDaexFreeModelsPickerPreviewHost()
    case .modelPickerFreeSetup:
      WorkFreeModelsPickerPreviewHost(opencode: .missing)
    case .modelPickerFreeDownloading:
      WorkFreeModelsPickerPreviewHost(opencode: .downloading)
    case .workReportBack:
      WorkReportBackMenuPreviewHost()
    case .newChatFree:
      WorkNewChatPreviewHost(freeModelsFixture: true)
    case .chatSignInFree:
      WorkFreeModelsSignInPreviewHost()
    case .chatOpenCodeKey:
      WorkOpenCodeKeyPreviewHost()
    case .hubComposer:
      HubComposerPreviewHost()
    case .personalNewChat:
      NavigationStack { PersonalChatNewScreen(draft: PersonalChatDraft()) }
    case .draftSchedule:
      WorkDraftSchedulePreviewHost()
    case .importSession:
      WorkImportSessionPreviewHost(endedShell: false)
    case .cliActive, .cliDuo:
      WorkCliPreviewHost(state: .active, duo: screen == .cliDuo)
    case .cliIdle:
      WorkCliPreviewHost(state: .idle)
    case .cliApproval:
      WorkCliPreviewHost(state: .approval)
    case .grokProviderSetup:
      GrokBuildProviderSetupPreviewHost()
    case .grokApiKeySheet:
      GrokBuildApiKeySheetPreviewHost()
    case .grokSignInCard:
      GrokBuildSignInCardPreviewHost()
    case .grokModelRecovery:
      GrokBuildModelRecoveryPreviewHost()
    case .grokArchivedCursor:
      GrokBuildArchivedCursorPreviewHost()
    case .grokCloudRejectedKey:
      GrokBuildCloudRejectedKeyPreviewHost()
    case .grokNewChat:
      WorkNewChatPreviewHost(grokFixture: true)
    case .grokModelPicker:
      GrokBuildModelPickerPreviewHost()
    case .grokSessionSettings:
      GrokBuildSessionSettingsPreviewHost()
    case .endedShellSessions:
      WorkImportSessionPreviewHost(endedShell: true)
    case .handoffSheet:
      WorkCrossMachineHandoffSheet(
        target: WorkCrossMachineHandoffPreviewData.target,
        previewOptions: WorkCrossMachineHandoffPreviewData.options
      )
      .environmentObject(WorkPreviewData.syncService)
    case .handoffCard:
      WorkCrossMachineHandoffCardsPreviewHost()
    case .toolHandoffCard:
      WorkToolHandoffCardsPreviewHost()
    case .sideChat:
      WorkSideChatPreviewHost(panelPresented: true)
    case .sideChatMain:
      WorkSideChatPreviewHost(panelPresented: false)
    case .sideChatChoice:
      WorkSideChatPreviewHost(
        panelPresented: true,
        panelState: .choice(sideSessionId: "preview-side-chat", prompt: "Why did we pick Redis over Postgres?", turnsBehind: 3)
      )
    case .chatRestart:
      NavigationStack {
        workPreviewChatSessionView(transcript: WorkRestartResumePreviewData.savedTranscript)
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .chatRestartLive:
      NavigationStack {
        workPreviewChatSessionView(transcript: WorkRestartResumePreviewData.liveTranscript)
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .chatSignIn:
      WorkProviderSignInPreviewHost()
    case .chatSignInRecovered:
      WorkProviderSignInPreviewHost(recovered: true)
    case .chatSignInBeforeSend:
      WorkProviderSignInPreviewHost(beforeSend: true)
    case .chatSignInCloudTerminal:
      WorkCloudClaudeLoginPreviewHost(beforeSend: false)
    case .chatClaudeCloudChild:
      WorkCloudClaudeLoginPreviewHost(beforeSend: false, mirrored: true)
    case .chatSignInCloudTerminalBeforeSend:
      WorkCloudClaudeLoginPreviewHost(beforeSend: true)
    case .settingsAccount:
      SettingsAccountPreviewHost()
    case .hubAccount:
      HubAccountPreviewHost()
    case .hubAccountStates:
      HubAccountStatesPreviewHost()
    case .passwords:
      PasswordsPreviewHost(detail: false)
    case .passwordDetail:
      PasswordsPreviewHost(detail: true)
    case .ctoAvatar, .ctoWelcome, .ctoThread, .ctoSpawns, .ctoQuietChecks, .ctoProfile, .ctoProfileLibrary,
         .ctoSettingsLook, .ctoSettingsBrain, .ctoSettingsMemory, .ctoSettingsRoutines, .ctoOffline:
      CtoPreviewHost(screen: screen)
    case .botAvatar:
      BotAvatarPreviewScreen()
    case .botsList:
      BotsListPreviewScreen()
    case .botsListEmpty:
      BotsListPreviewScreen(empty: true)
    case .botsListOwnOff:
      BotsListPreviewScreen(ownComputerOff: true)
    case .botsNew:
      NewBotPreviewScreen()
    case .botsNewLook:
      NewBotPreviewScreen(lookOpen: true)
    case .botsMakeScout:
      MakeScoutPreviewScreen()
    case .botsMakeScoutRefused:
      MakeScoutPreviewScreen(refusal: "That chat is working. Wait for its turn to end, then make it a \(Brand.botNoun).")
    case .botScreen:
      BotScreenPreviewScreen(variant: .chat)
    case .botScreenOffline:
      BotScreenPreviewScreen(variant: .offline)
    case .botScreenAsk:
      BotScreenPreviewScreen(variant: .ask)
    case .botScreenFirst:
      BotScreenPreviewScreen(variant: .firstMessage)
    case .botScreenStarting:
      BotScreenPreviewScreen(variant: .starting)
    case .botScreenStartFailed:
      BotScreenPreviewScreen(variant: .startFailed)
    case .botProfileComputer:
      BotScreenPreviewScreen(variant: .profileComputer)
    case .botProfileComputerResting:
      BotScreenPreviewScreen(variant: .profileComputerResting)
    case .botProfileApps:
      BotScreenPreviewScreen(variant: .profileApps)
    case .botProfileActivity:
      BotScreenPreviewScreen(variant: .profileActivity)
    case .botSettings:
      BotSettingsPreviewScreen()
    case .botSettingsLook:
      BotSettingsPreviewScreen(route: .look)
    case .botSettingsBrain:
      BotSettingsPreviewScreen(route: .brain)
    case .botSettingsMemory:
      BotSettingsPreviewScreen(route: .memory)
    case .botSettingsComputer:
      BotSettingsPreviewScreen(route: .home)
    case .botSettingsOffline:
      BotSettingsPreviewScreen(route: .memory, offline: true)
    case .botSettingsTexting:
      BotSettingsPreviewScreen(route: ProcessInfo.processInfo.arguments.contains("-scoutTextsHome") ? nil : .texting, texts: BotsPreviewData.texts)
    case .updateGatePhone:
      PhoneUpdateGatePreviewHost()
    case .updateGatePhoneTestFlight:
      PhoneUpdateGatePreviewHost(source: .testFlight)
    case .updateGatePhoneBeta:
      PhoneUpdateGatePreviewHost(source: .betaApp)
    case .updateGateMachine:
      MachineVersionGatePreviewHost()
    case .updateGateMachineOld:
      MachineVersionGatePreviewHost(variant: .tooOld)
    case .updateGateCloud:
      MachineVersionGatePreviewHost(variant: .cloud)
    case .limitResets:
      ADEResetCreditRowsPreviewHost()
    case .activityIndicators:
      let iso = ISO8601DateFormatter()
      let t0 = iso.string(from: Date().addingTimeInterval(-12))
      let t1 = iso.string(from: Date().addingTimeInterval(-8))
      let t2 = iso.string(from: Date().addingTimeInterval(-4))
      NavigationStack {
        workPreviewChatSessionView(
          transcript: [
            WorkChatEnvelope(
              sessionId: WorkPreviewData.chatSummary.sessionId,
              timestamp: t0,
              sequence: 1,
              event: .userMessage(
                text: "Verify the æ-morph activity indicators across thinking, compacting, and live turns.",
                attachments: nil,
                turnId: "turn-live",
                steerId: nil,
                deliveryState: nil,
                processed: nil
              )
            ),
            WorkChatEnvelope(
              sessionId: WorkPreviewData.chatSummary.sessionId,
              timestamp: t1,
              sequence: 2,
              event: .contextCompact(
                summary: "Pre-compact tokens: 128000",
                isInProgress: true,
                postTokens: nil,
                turnId: "turn-live",
                compactionId: "cmp-live"
              )
            ),
            WorkChatEnvelope(
              sessionId: WorkPreviewData.chatSummary.sessionId,
              timestamp: t2,
              sequence: 3,
              event: .reasoning(
                text: "Checking the shared 20 fps cadence and optical alignment across desktop, web, and iOS.",
                turnId: "turn-live",
                itemId: "reason-live",
                summaryIndex: 0
              )
            ),
          ],
          isStreaming: true
        )
      }
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    case .settingsIntegrationsMcp:
      SettingsMcpPreviewHost(kind: .integrations)
    case .settingsIntegrationsOffline:
      SettingsMcpPreviewHost(kind: .integrationsOffline)
    case .settingsJiraConnect:
      SettingsMcpPreviewHost(kind: .jira(SettingsJiraStatus(connected: false)))
    case .settingsJiraConnected:
      SettingsMcpPreviewHost(kind: .jira(SettingsJiraStatus(
        connected: true, siteUrl: "https://acme.atlassian.net", email: "sam@example.com",
        account: .init(displayName: "Sam Rivera"), credentialStorage: .init(storage: "account")
      )))
    case .settingsJiraBroken:
      SettingsMcpPreviewHost(kind: .jira(SettingsJiraStatus(
        connected: false, siteUrl: "https://acme.atlassian.net", email: "sam@example.com",
        error: .init(message: "Jira rejected the saved email or API token."), credentialStorage: .init(storage: "account")
      )))
    case .settingsLinearUnchecked:
      SettingsMcpPreviewHost(kind: .linear(LinearConnectionStatus(connected: false, checkFailed: true)))
    case .settingsMcpProject:
      SettingsMcpPreviewHost(kind: .projectDetail)
    case .settingsMcpDetail:
      SettingsMcpPreviewHost(kind: .detail)
    case .settingsMcpAdd:
      SettingsMcpPreviewHost(kind: .addSheet)
    case .settingsAppStore:
      SettingsAppStoreConnectPreviewHost(connected: true)
    case .settingsAppStoreOff:
      SettingsAppStoreConnectPreviewHost(connected: false)
    case .settingsUsageTopSessions:
      SettingsUsageTopSessionsPreviewHost()
    case .cloudLaneStates:
      CloudLaneStatesPreviewHost()
    case .cloudIphoneIdleNoMac:
      // Up 14 minutes, a person opened its controls 40 s ago; the newer brain's builds, abilities and recent runs.
      CloudIphoneIdlePreviewHost(
        phone: #"{"id":"preview-phone-nomac","state":"ready","device":"iphone","readyAt":@UP,"idleSeconds":120,"personAt":@PERSON}"#,
        extra: #","lastActivityAt":@PERSON,"abilities":["tests","uninstall","storekit","locale","timezone","statusBar","launchEnv","foldBook"],"lacks":["perf","shake","orientation","pinch"],"toolchains":[{"xcode":"27.2","sdk":"iOS 27.2","buildsBeforePhone":false,"lacks":[]}],"chatUse":{"minutes":14.2,"seconds":852,"phones":1},"recent":[{"id":"preview-phone-nomac","startedAt":@UP,"endedAt":null,"minutes":14,"device":"iphone"},{"id":"p0","startedAt":@EARLIER,"endedAt":@EARLIER_END,"minutes":22,"device":"iphone-pro-max","ended":"idle"}]"#
      )
    case .cloudIphoneIdleRevyl:
      CloudIphoneIdlePreviewHost(phone: #"{"id":"preview-phone-revyl","state":"ready","device":"iphone","readyAt":@UP,"idleSeconds":300}"#)
    case .cloudIphoneIdleEnded:
      CloudIphoneIdlePreviewHost(phone: #"{"id":"preview-phone-revyl","state":"ended","device":"iphone","endReason":"idle","idleSeconds":300}"#)
    case .applePlanPreview: WorkApplePlanCardPreview(variant: "preview")
    case .applePlanTest: WorkApplePlanCardPreview(variant: "test")
    case .applePlanNamed: WorkApplePlanCardPreview(variant: "named")
    case .applePlanNamedLong: WorkApplePlanCardPreview(variant: "named-long")
    case .applePlanMyIphone: WorkApplePlanCardPreview(variant: "my-iphone")
    case .scoutTextingCard: ScoutTextingCardPreview()
    case .applePlanShare: WorkApplePlanCardPreview(variant: "share")
    case .applePlanShip: WorkApplePlanCardPreview(variant: "ship")
    case .applePlanShipTeams: WorkApplePlanCardPreview(variant: "ship-teams")
    case .applePlanSetup: WorkApplePlanCardPreview(variant: "setup")
    case .applePlanLegacy: WorkApplePlanCardPreview(variant: "legacy")
    case .applePlanSimModel: WorkApplePlanCardPreview(variant: "sim-model")
    case .applePlanSimModelChoose: WorkApplePlanCardPreview(variant: "sim-model-choose")
    case .applePlanExpired: WorkApplePlanCardPreview(variant: "preview", expired: true)
    case .applePlanLink: WorkApplePhoneLinkPreview()
    case .applePlanWhere: WorkApplePlanCardPreview(variant: "where")
    case .applePlanWhereCrowded: WorkApplePlanCardPreview(variant: "where-crowded", picked: "cloud-iphone")
    case .applePlanWhereChatOnly: WorkApplePlanCardPreview(variant: "where-chat-only", picked: "cloud-iphone")
    case .applePlanWhereHelper: WorkApplePlanCardPreview(variant: "where-helper")
    case .applePlanWhereAndroid: WorkApplePlanCardPreview(variant: "where-android")
    case .applePlanWhereMac: WorkApplePlanCardPreview(variant: "where-mac")
    case .devicePickLine: WorkDevicePickPreview()
    case .devicePickChange: WorkDevicePickPreview(change: true)
    case .devicePickClosed: WorkDevicePickPreview(closed: true)
    case .turnErrorReconnecting: WorkChatErrorAndReconnectingPreviewHarness()
    case .leadPromotion: WorkLeadPromotionPreview()
    case .leadAtRest: NavigationStack { workLeadPreview(WorkListPreviewData.restingLeadId, status: "idle") }
    case .leadNeedsYou: NavigationStack { workLeadPreview("wl-lead-release", status: "active") }
    case .leadOnePill: NavigationStack { workLeadPillsPreview(prBadge: nil) }
    case .leadManyPills:
      NavigationStack {
        workLeadPillsPreview(prBadge: WorkChatPrBadgeModel(
          label: "#412", title: "Ship the 2.0 release", state: "open", checksStatus: "passing",
          checksReason: nil, reviewStatus: nil, updatedAt: WorkPreviewData.iso(minutesAgo: 4), stack: nil
        ))
      }
    case .leadChatInfo: WorkLeadChatInfoPreview()
    case .leadDelete, .leadDeleteOpen, .leadDeleteChecking, .leadDeleteFailed, .leadDeleteMain, .leadDeleteStrangers, .leadDeleteNew, .leadDeleteMany, .leadDeleteOff, .leadDeleteAsleep, .leadDeleteChatsOnly:
      ADEColor.pageBackground.ignoresSafeArea()
        .sheet(isPresented: .constant(true)) { WorkLeadDeleteSheet(model: WorkListPreviewData.leadDeleteModel(screen)) }
    case .chatFallbackChain:
      CtoFallbackChainEditor(
        view: WorkListPreviewData.chatFallbackChain, accent: ADEColor.accent, isFixture: true, owner: .chat("preview"), onSave: { _ in nil }
      )
    case .turnErrorFreeModels: WorkFreeModelErrorPreviewHarness()
    case .sponsoredWhyFreeModels:
      WorkSponsoredWhyPreviewHost()
    case .sponsoredCli, .sponsoredCliRouted:
      WorkSponsoredCliPreviewHost(routed: screen == .sponsoredCliRouted)
    case .sponsoredDockRunning:
      WorkSponsoredDockRunningPreviewHost()
    }
  }
}

/// `settings-account`: seeds a signed-in account and three account machines
/// (online, asleep, offline), then mounts the real Account page. The GitHub
/// notice does not show: it needs a live machine with an open project.
private struct SettingsAccountPreviewHost: View {
  @EnvironmentObject private var fleet: MachineFleet
  @StateObject private var machineController = SettingsMachineController()
  @State private var seeded = false

  var body: some View {
    Group {
      if seeded {
        NavigationStack {
          SettingsAccountPage(
            syncService: WorkPreviewData.syncService,
            machineController: machineController,
            onSignIn: {},
            machinesPage: { AnyView(Text("Machines")) },
            integrationsPage: { AnyView(Text("Integrations")) }
          )
        }
        .environmentObject(WorkPreviewData.syncService)
      } else {
        ADEColor.surfaceBackground.ignoresSafeArea()
      }
    }
    .task {
      SettingsAccountPreviewData.seed()
      machineController.bind(syncService: WorkPreviewData.syncService, fleet: fleet)
      seeded = true
    }
  }
}

private enum SettingsAccountPreviewData {
  static let identity = AccountIdentity(
    userId: "user_2pQx7Lm9RkVa4TfB8cZy1HnE",
    displayName: "Sam Rivera",
    email: "sam.rivera@example.com",
    imageURL: nil,
    providerLabel: "GitHub",
    providerId: "github"
  )

  static var machines: [AccountMachine] {
    let now = Date().timeIntervalSince1970 * 1000
    let rows = [
      #"{"machineKey":"preview-studio","deviceId":"preview-studio-device","name":"Mac Studio","channel":"stable","platform":"darwin","deviceType":"desktop","online":true,"lastSeenAt":\#(now),"power":{"onExternalPower":true}}"#,
      #"{"machineKey":"preview-macbook","deviceId":"preview-macbook-device","name":"MacBook Pro","channel":"beta","platform":"darwin","deviceType":"laptop","online":false,"sleepState":"asleep","sleepStateAt":\#(now - 1_800_000),"lastSeenAt":\#(now - 1_800_000),"power":{"batteryPercent":64,"charging":false}}"#,
      #"{"machineKey":"preview-linux","deviceId":"preview-linux-device","name":"build-box","platform":"linux","deviceType":"server","online":false,"lastSeenAt":\#(now - 259_200_000)}"#,
    ]
    return rows.map { try! JSONDecoder().decode(AccountMachine.self, from: Data($0.utf8)) }
  }

  @MainActor
  static func seed() {
    AccountService.shared.seedPreviewSignedIn(identity)
    AccountService.shared.seedPreviewMachines(machines)
  }
}

/// Seeds the fixture chat's persisted draft — text with grammar tokens, plus an
/// image and a big-paste file in the offline attachment cache — then mounts the
/// real chat, so the composer restores both through its own draft path.
private struct WorkComposerPillsPreviewHost: View {
  @State private var seeded = false

  var body: some View {
    Group {
      if seeded {
        NavigationStack {
          workPreviewChatSessionView(transcript: WorkComposerPillsPreviewData.transcript)
        }
        .environmentObject(WorkPreviewData.syncService)
        .environmentObject(WorkPreviewData.dictationController)
      } else {
        ADEColor.surfaceBackground.ignoresSafeArea()
      }
    }
    .task {
      WorkComposerPillsPreviewData.seedDraft()
      seeded = true
    }
  }
}

/// The fixture chat on an ADE Cloud computer with no live link (the account
/// lists it, this phone holds no connection), seeded with that computer's
/// saved chats and lanes and the account's machines. Typing `@` in the real
/// composer lists them with no host to ask.
private struct WorkComposerCloudRestingMentionsPreviewHost: View {
  @State private var seeded = false

  var body: some View {
    Group {
      if seeded {
        NavigationStack {
          workPreviewChatSessionView()
        }
        .environmentObject(WorkPreviewData.syncService)
        .environmentObject(WorkPreviewData.dictationController)
      } else {
        ADEColor.surfaceBackground.ignoresSafeArea()
      }
    }
    .task {
      let sync = WorkPreviewData.syncService
      let now = Date().timeIntervalSince1970 * 1000
      // The computer's saved key (a deleted computer's): it needs no fleet,
      // and it takes the same menu path as an asleep one (no live link).
      sync.setRemoteMachineChatScope(
        sessionId: WorkPreviewData.chatSummary.sessionId,
        machineKey: ADECloudMachine.savedFleetKeyPrefix + "mk-cloud",
        projectId: "proj-cloud",
        projectRootPath: nil
      )
      let saved = [
        (WorkPreviewData.chatSummary.sessionId, "Fix iOS Work tab lag", "lane-upload", "Upload retries", "claude", now - 60_000),
        ("chat-upload-tests", "Fix flaky upload test", "lane-upload", "Upload retries", "codex", now - 600_000),
        ("chat-sync-banner", "Tidy the reconnect banner", "lane-banner", "Reconnect banner", "claude", now - 7_200_000),
      ]
      sync.cloudSavedChats = saved.map { id, title, laneId, laneName, provider, at in
        let json = #"{"machineKey":"mk-cloud","chatId":"\#(id)","title":"\#(title)","laneId":"\#(laneId)","laneName":"\#(laneName)","status":"idle","toolType":"\#(provider)-chat","provider":"\#(provider)","projectKey":"github.com/ade-dev/ade","projectId":"proj-cloud","lastSeq":1,"updatedAt":\#(at)}"#
        return try! JSONDecoder().decode(CloudSavedChatRow.self, from: Data(json.utf8))
      }
      let machines = [
        #"{"machineKey":"mk-cloud","name":"ADE Cloud","platform":"linux","deviceType":"server","online":false,"sleepState":"asleep","lastSeenAt":\#(now - 3_600_000)}"#,
        #"{"machineKey":"preview-studio","deviceId":"preview-studio-device","name":"Mac Studio","platform":"darwin","deviceType":"desktop","online":true,"lastSeenAt":\#(now)}"#,
      ]
      AccountService.shared.seedPreviewMachines(machines.map { try! JSONDecoder().decode(AccountMachine.self, from: Data($0.utf8)) })
      seeded = true
    }
  }
}

@MainActor
enum WorkCrossMachineHandoffPreviewData {
  static let target = WorkCrossMachineHandoffTarget(
    sessionId: "preview-chat",
    laneId: "preview-lane",
    title: "Fix the sync reconnect",
    provider: "claude",
    modelId: "anthropic/claude-sonnet-5",
    reasoningEffort: "high",
    runtimeMode: "edit",
    busy: true
  )

  static let options = AgentChatCrossMachineHandoffOptions(
    machines: [
      AgentChatCrossMachineHandoffMachineOption(machineKey: "studio", name: "Mac Studio", online: true, unavailableReason: nil, hasRepository: true),
      AgentChatCrossMachineHandoffMachineOption(machineKey: "air", name: "MacBook Air", online: true, unavailableReason: nil, hasRepository: false),
      AgentChatCrossMachineHandoffMachineOption(machineKey: "mini", name: "Mac mini", online: false, unavailableReason: "Offline since yesterday", hasRepository: true),
    ],
    blockers: [
      AgentChatCrossMachineHandoffBlocker(id: "dirty", title: "Uncommitted changes", detail: "4 files changed in this lane are not committed.", clearedByIncludeChanges: true, fixHint: nil),
      AgentChatCrossMachineHandoffBlocker(id: "no_upstream", title: "Branch not published", detail: "ade/sync-reconnect has no upstream on origin.", clearedByIncludeChanges: true, fixHint: "ade git push --lane preview-lane"),
      AgentChatCrossMachineHandoffBlocker(id: "merging", title: "A merge is in progress", detail: "Finish or abort it before moving this chat.", clearedByIncludeChanges: false, fixHint: nil),
    ],
    changes: AgentChatCrossMachineHandoffChanges(unpushedCommits: 2, changedFiles: 4)
  )

  static func record(_ state: AgentChatCrossMachineHandoffState, checkpoint: String? = nil, reason: String? = nil) -> AgentChatCrossMachineHandoffRecord {
    AgentChatCrossMachineHandoffRecord(
      handoffId: "h-\(state.wire)",
      state: state,
      checkpoint: checkpoint,
      targetMachineKey: "studio",
      targetMachineName: "Mac Studio",
      mode: "brief",
      reason: reason,
      targetSessionId: state == .continued || state == .unknown ? "remote-chat" : nil
    )
  }

  static let records: [AgentChatCrossMachineHandoffRecord] = [
    record(.pending),
    record(.awaitingApproval, reason: "The agent asked to move to the machine with the GPU."),
    record(.sending, checkpoint: "destination_ready"),
    record(.continued),
    record(.failed, reason: "Mac Studio does not have Claude signed in."),
    record(.unknown, reason: "The connection dropped after Mac Studio accepted."),
  ]
}

private struct WorkCrossMachineHandoffCardsPreviewHost: View {
  @StateObject private var gate = WorkHandoffSendGate()

  private var actions: WorkCrossMachineHandoffActions {
    WorkCrossMachineHandoffActions(
      keepHere: {},
      dismiss: {},
      resolveApproval: { _ in },
      acknowledge: { true },
      retry: {},
      open: {}
    )
  }

  var body: some View {
    ScrollView {
      VStack(spacing: 10) {
        ForEach(WorkCrossMachineHandoffPreviewData.records, id: \.handoffId) { record in
          if let model = workCrossMachineHandoffCardModel(record) {
            WorkCrossMachineHandoffCard(record: record, model: model, actions: actions)
          }
        }
        Button("Send on a continued chat") {
          Task { _ = await gate.ask(machine: "Mac Studio", branch: "ade/sync-reconnect") }
        }
        .padding(.top, 12)
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .workHandoffSendAlert(gate)
  }
}

/// The real model picker with fixture Custom harnesses, presented as the sheet
/// the phone shows. The host has no catalog, so the Custom rail and pane are
/// what this fixture proves.
/// `model-picker-copilot`: a Copilot chat on Auto, with the machine's
/// account tiers on the Auto row (`copilotAutoTiers`): Standard, High (the
/// pick, several passes), Max refused for the plan, and Intelligence. The
/// model rows carry Copilot's group, price band, an organization's custom
/// model and a retiring model.
private struct WorkCopilotAutoPickerPreviewHost: View {
  init() {
    let tiers: [[String: Any]] = [
      ["tier": "standard", "label": "Standard", "enabled": true, "multiPass": false],
      ["tier": "high", "label": "High", "enabled": true, "multiPass": true],
      ["tier": "max", "label": "Max", "enabled": false, "multiPass": true, "reason": "Not on this Copilot plan"],
      ["tier": "intelligence", "label": "Intelligence", "enabled": true, "multiPass": false],
    ]
    func model(_ id: String, _ name: String, extra: [String: Any] = [:]) -> [String: Any] {
      [
        "id": id, "runtimeModelId": id.split(separator: "/").last.map(String.init) ?? id,
        "provider": "copilot", "providerKey": "github-copilot", "groupKey": "copilot",
        "displayName": name, "isDefault": id.hasSuffix("/auto"), "family": "github-copilot",
        "supportsTools": true, "isAvailable": true, "connected": true,
      ].merging(extra) { _, new in new }
    }
    let json: [String: Any] = [
      "fetchedAt": "2026-11-30T00:00:00.000Z",
      "groups": [[
        "key": "copilot", "displayName": "GitHub Copilot", "providers": [[
          "key": "github-copilot", "displayName": "GitHub Copilot", "badgeColor": "#8250DF", "modelCount": 6,
          // Copilot's own order (Fusion, Powerful, Versatile, Lightweight,
          // retiring last), not alphabetical: the picker keeps it.
          "subsections": [["key": "github-copilot", "label": "GitHub Copilot", "models": [
            model("github-copilot/auto", "Copilot Fusion", extra: ["copilotAutoTiers": tiers]),
            model("github-copilot/claude-opus-5.5", "Claude Opus 5.5", extra: ["copilotCategory": "powerful", "costTier": "very_high"]),
            model("github-copilot/gpt-6.1-terra", "GPT-6.1 Terra", extra: ["copilotCategory": "versatile", "costTier": "medium"]),
            model("github-copilot/mai-code-2-flash", "MAI Code 2 Flash", extra: ["copilotCategory": "lightweight", "costTier": "low"]),
            model("github-copilot/contoso-gpt-5.5", "GPT-5.5", extra: ["copilotCategory": "versatile", "copilotCustomSource": "Contoso · Azure OpenAI"]),
            model("github-copilot/gpt-5.5", "GPT-5.5", extra: ["copilotCategory": "versatile", "costTier": "high", "retiringNote": "GPT-5.5 retires on 2027-01-15."]),
          ]]],
        ]],
      ]],
    ]
    if let data = try? JSONSerialization.data(withJSONObject: json),
       let catalog = try? JSONDecoder().decode(AgentChatModelCatalog.self, from: data) {
      // The picker reads the environment's service, the fixture one here.
      WorkPreviewData.syncService.seedPreviewChatModelCatalog(catalog)
      SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
    } else {
      assertionFailure("The Copilot Auto preview catalog does not decode")
    }
  }

  var body: some View {
    NavigationStack {
      WorkModelPickerSheet(
        currentModelId: "github-copilot/auto",
        currentProvider: "copilot",
        isBusy: false,
        currentCopilotAutoTier: "high",
        onSelectCopilotTiers: { _, _ in },
        onSelect: { _, _, _, _ in }
      )
      .environmentObject(WorkPreviewData.syncService)
    }
  }
}

/// The same catalog used by a Cloud composer, with a tested account key.
private struct WorkApiKeysPickerPreview: View {
  private let gemini = CloudCatalogModel(
    id: "opencode/daex-8b733daa-f260-4778-98a9-58848b693bd1/gemini-3.1-flash-lite",
    displayName: "Flash Lite", reasoningTiers: [], defaultReasoningEffort: nil, fast: false, free: nil,
    apiConnectionName: "Google Gemini", apiKeyTested: true
  )
  private let copilot = CloudCatalogModel(
    id: "github-copilot/auto", displayName: "Copilot Fusion", reasoningTiers: [],
    defaultReasoningEffort: nil, fast: false, free: nil
  )

  var body: some View {
    NavigationStack {
      WorkModelPickerSheet(
        currentModelId: copilot.id, currentProvider: "copilot", isBusy: false,
        cloudCatalog: CloudModelCatalog(version: "preview", providers: [
          CloudCatalogProvider(provider: "copilot", label: "GitHub Copilot", remoteSignIn: "device", defaultModelId: copilot.id, models: [copilot]),
          CloudCatalogProvider(provider: "opencode", label: "OpenCode", remoteSignIn: "api_key", defaultModelId: gemini.id, models: [gemini]),
        ]),
        onSelect: { _, _, _, _ in }
      ).environmentObject(WorkPreviewData.syncService)
    }
  }
}

private struct WorkModelPickerPreviewHost: View {
  var body: some View {
    NavigationStack {
      WorkModelPickerSheet(
        currentModelId: WorkModelPickerPreviewData.currentModelId,
        currentProvider: "opencode",
        launchAvailabilityMode: .chat,
        harnessPresets: WorkModelPickerPreviewData.presets,
        isBusy: false,
        onSelectPreset: { _ in },
        onSelect: { _, _, _, _ in }
      )
      .environmentObject(WorkPreviewData.syncService)
    }
  }
}

private struct WorkModelPickerActionsPreviewHost: View {
  @StateObject private var draft: WorkChatComposerDraftState = {
    let state = WorkChatComposerDraftState()
    state.text = "ultracode Build the pricing page"
    return state
  }()

  var body: some View {
    NavigationStack {
      WorkModelPickerSheet(
        currentModelId: "",
        currentProvider: "claude",
        messageActions: AnyView(WorkMessageActionsMenuButton(provider: "claude", effort: "high", draftState: draft)),
        currentReasoningEffort: "high",
        isBusy: false,
        onSelect: { _, _, _, _ in }
      )
      .environmentObject(WorkPreviewData.syncService)
    }
  }
}

/// Seeds the model catalog the `@` menu and model tags read, plus a draft
/// holding one model tag, then mounts the real chat.
private struct WorkComposerModelChipsPreviewHost: View {
  @State private var seeded = false

  var body: some View {
    Group {
      if seeded {
        NavigationStack {
          workPreviewChatSessionView(transcript: WorkComposerModelChipsPreviewData.transcript)
        }
        .environmentObject(WorkPreviewData.syncService)
        .environmentObject(WorkPreviewData.dictationController)
      } else {
        ADEColor.surfaceBackground.ignoresSafeArea()
      }
    }
    .task {
      WorkComposerModelChipsPreviewData.seed()
      seeded = true
    }
  }
}

@MainActor
private enum WorkComposerModelChipsPreviewData {
  private static func model(
    _ id: String,
    _ name: String,
    group: String,
    provider: String,
    family: String,
    efforts: [String],
    defaultEffort: String?
  ) -> AgentChatModelCatalogModel {
    AgentChatModelCatalogModel(
      id: id,
      runtimeModelId: id,
      provider: group,
      providerKey: provider,
      groupKey: group,
      displayName: name,
      description: nil,
      isDefault: false,
      reasoningEfforts: efforts.map { AgentChatModelReasoningEffort(effort: $0, description: $0) },
      defaultReasoningEffort: defaultEffort,
      serviceTiers: nil,
      maxThinkingTokens: nil,
      modelId: id,
      family: family,
      supportsReasoning: !efforts.isEmpty,
      supportsTools: true,
      color: nil,
      isAvailable: true,
      connected: true,
      requiresConfiguration: false,
      sourceRuntime: nil,
      providerId: provider,
      providerName: nil,
      stale: false
    )
  }

  private static func group(_ key: String, _ name: String, provider: String, _ models: [AgentChatModelCatalogModel]) -> AgentChatModelCatalogGroup {
    AgentChatModelCatalogGroup(
      key: key,
      displayName: name,
      providers: [
        AgentChatModelCatalogProvider(
          key: provider,
          displayName: name,
          badgeColor: "#888888",
          modelCount: models.count,
          subsections: [AgentChatModelCatalogSubsection(key: provider, label: name, models: models)]
        )
      ]
    )
  }

  /// `-adePreviewTeam YES`: one task handed to two models with `@`, both
  /// reported back. The What's New picture for agents that work together.
  static var isTeam: Bool { UserDefaults.standard.bool(forKey: "adePreviewTeam") }

  static var transcript: [WorkChatEnvelope] {
    guard isTeam else { return WorkPreviewData.transcript }
    func at(_ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkPreviewData.envelope(sequence: sequence, event: event)
    }
    func started(_ id: String, _ label: String, _ model: String, _ task: String) -> WorkChatEvent {
      .subagentStarted(
        taskId: id, agentId: id, agentType: "general-purpose", parentToolUseId: "tool-\(id)",
        description: task, background: false, label: label, model: model, reasoningEffort: nil, turnId: "turn-1"
      )
    }
    func reported(_ id: String, _ label: String, _ model: String, _ summary: String) -> WorkChatEvent {
      .subagentResult(
        taskId: id, agentId: id, agentType: "general-purpose", parentToolUseId: "tool-\(id)",
        status: "completed", summary: summary, label: label, model: model, reasoningEffort: nil, turnId: "turn-1"
      )
    }
    return [
      at(1, .userMessage(
        text: "Build the checkout page. Give the API to @model:claude-opus-5-5?effort=medium and the design to @model:gpt-5.5-codex?effort=high ",
        attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: "delivered", processed: true
      )),
      at(2, .assistantText(text: "On it. Each one has its own part, and I'll put them together.", turnId: "turn-1", itemId: "msg-1")),
      at(3, started("team-1", "Checkout API", "claude-opus-5-5", "Build the checkout API")),
      at(4, started("team-2", "Checkout design", "gpt-5.5-codex", "Design the checkout page")),
      at(5, reported("team-1", "Checkout API", "claude-opus-5-5", "Orders and payments work, and all 18 tests pass.")),
      at(6, reported("team-2", "Checkout design", "gpt-5.5-codex", "The page is built for phones and computers.")),
      at(7, .assistantText(text: "Both reported back. The API and the page are joined up, and a test order went through from start to finish.", turnId: "turn-1", itemId: "msg-2")),
    ]
  }

  static func seed() {
    let claudeTiers = ["low", "medium", "high", "xhigh", "max", "ultracode"]
    let catalog = AgentChatModelCatalog(
      groups: [
        group("claude", "Claude", provider: "anthropic", [
          model("claude-opus-5-5", "Claude Opus 5.5", group: "claude", provider: "anthropic", family: "anthropic", efforts: claudeTiers, defaultEffort: "medium"),
          model("claude-sonnet-5-5", "Claude Sonnet 5.5", group: "claude", provider: "anthropic", family: "anthropic", efforts: claudeTiers, defaultEffort: "medium"),
          model("claude-fable-5-1", "Claude Fable 5.1", group: "claude", provider: "anthropic", family: "anthropic", efforts: claudeTiers, defaultEffort: "high"),
          model("claude-haiku-5-5", "Claude Haiku 5.5", group: "claude", provider: "anthropic", family: "anthropic", efforts: ["low", "medium", "high"], defaultEffort: "low"),
          model("claude-opus-5", "Claude Opus 5", group: "claude", provider: "anthropic", family: "anthropic", efforts: claudeTiers, defaultEffort: "medium"),
        ]),
        group("codex", "Codex", provider: "openai", [
          model("gpt-5.5-codex", "GPT-5.5 Codex", group: "codex", provider: "openai", family: "openai", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium"),
        ]),
        group("antigravity", "Antigravity", provider: "antigravity", [
          model("antigravity/gemini-4-neon", "Gemini 4 Neon", group: "antigravity", provider: "antigravity", family: "google", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium"),
        ]),
        group("opencode", "OpenCode", provider: "opencode-go", [
          model("opencode/opencode-go/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", group: "opencode", provider: "opencode-go", family: "deepseek", efforts: [], defaultEffort: nil),
        ]),
      ],
      fetchedAt: "2026-11-06T00:00:00.000Z",
      stale: false
    )
    WorkModelMentionDirectory.shared.record(catalog: catalog)
    WorkPreviewData.syncService.seedPreviewChatModelCatalog(catalog)
    SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
    let key = WorkComposerDraftStore.chatKey(sessionId: WorkPreviewData.terminalSession.id)
    WorkComposerDraftStore.save(
      isTeam ? "" : "Let's do just 1 for now, including group c. U can use @model:claude-opus-5-5?effort=medium&perm=default ",
      for: key
    )
  }
}

@MainActor
private enum WorkComposerPillsPreviewData {
  static let machineKey = "0123456789abcdef0123456789abcdef"
  static let machine: AccountMachine = {
    let json = """
      {"machineKey":"\(machineKey)","name":"Mac Studio","channel":"stable","online":true}
      """
    return try! JSONDecoder().decode(AccountMachine.self, from: Data(json.utf8))
  }()

  static let image: UIImage = {
    let size = CGSize(width: 240, height: 160)
    return UIGraphicsImageRenderer(size: size).image { context in
      let colors = [UIColor.systemTeal.cgColor, UIColor.systemIndigo.cgColor] as CFArray
      let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1])!
      context.cgContext.drawLinearGradient(
        gradient,
        start: .zero,
        end: CGPoint(x: size.width, y: size.height),
        options: []
      )
      UIColor.white.withAlphaComponent(0.85).setFill()
      UIBezierPath(roundedRect: CGRect(x: 24, y: 24, width: 120, height: 18), cornerRadius: 9).fill()
      UIBezierPath(roundedRect: CGRect(x: 24, y: 56, width: 190, height: 70), cornerRadius: 12).fill()
    }
  }()

  static let pastedText = (1...212).map { "line \($0): GET /api/lanes 200 in \($0 % 40)ms" }.joined(separator: "\n")

  static func seedDraft() {
    AccountService.shared.seedPreviewMachines([machine])
    let key = WorkComposerDraftStore.chatKey(sessionId: WorkPreviewData.terminalSession.id)
    guard let imageAttachment = workChatInputAttachment(from: image, filename: "screenshot.jpg") else { return }
    var pasted = WorkComposerBigPaste.attachment(for: pastedText, at: Date(timeIntervalSince1970: 1_760_000_000))
    pasted.state = .ready
    workChatPersistComposerAttachments([imageAttachment, pasted], for: key)
    // Left on the clipboard so a Paste in the fixture exercises the real
    // image-paste path (pill at the caret).
    UIPasteboard.general.image = image
    WorkComposerMentionTitleCache.remember(token: "@pr:pr-1318", title: "#1318 Configure a new lane")
    WorkComposerMentionTitleCache.remember(token: "@mac:\(machineKey)", title: "Mac Studio")
    WorkComposerDraftStore.save(
      "Fix [Image #1] like @pr:pr-1318 on @mac:\(machineKey), see [File #1: \(pasted.filename)] and https://linear.app/ade/issue/ADE-42 ",
      for: key
    )
  }

  static let transcript: [WorkChatEnvelope] = {
    let sentImage = WorkPendingUploadPreviewStore.shared.register([
      WorkChatInputAttachment(image: image, filename: "screenshot.jpg", state: .ready)
    ])
    return [
      WorkPreviewData.envelope(
        sequence: 1,
        event: .userMessage(
          text: "Make the header match [Image #1] and check @lane:3f2a9c1e-0000-4000-8000-000000000001 with @mac:\(machineKey) and @mcp:github against [File #1: notes.txt]",
          attachments: sentImage + [AgentChatFileRef(path: "/tmp/notes.txt", type: "file")],
          turnId: "turn-1",
          steerId: nil,
          deliveryState: "delivered",
          processed: true
        )
      ),
    ] + Array(WorkPreviewData.transcript.dropFirst())
  }()
}

@MainActor
private enum WorkModelPickerPreviewData {
  static let currentModelId = "opencode/opencode-go/deepseek-v4.1-flash"

  static let presets: [SyncMachineInventoryPreset] = [
    SyncMachineInventoryPreset(
      id: "hp_deepseek_flash",
      name: "DeepSeek Flash",
      harness: "opencode",
      model: "opencode/opencode-go/deepseek-v4.1-flash",
      logo: SyncMachineInventoryPresetLogo(kind: "provider", providerId: "deepseek"),
      accentColor: "#4d6bfe",
      bound: true
    ),
    SyncMachineInventoryPreset(
      id: "hp_opus_work",
      name: "Opus on work",
      harness: "claude",
      model: "claude-opus-5-5",
      logo: SyncMachineInventoryPresetLogo(kind: "ade", providerId: nil),
      accentColor: "#7c5ce0",
      bound: true
    ),
    SyncMachineInventoryPreset(
      id: "hp_haiku_sweeps",
      name: "Haiku sweeps",
      harness: "claude",
      model: "claude-haiku-5-5",
      logo: SyncMachineInventoryPresetLogo(kind: "provider", providerId: "claude"),
      accentColor: nil,
      bound: false
    ),
  ]
}

/// Import session, or an ended shell, on made-up sessions with no machine behind them.
private struct WorkImportSessionPreviewHost: View {
  let endedShell: Bool
  @EnvironmentObject private var syncService: SyncService
  @State private var seeded = false

  private static let lane = WorkPreviewData.iosSimLane
  private static let now = Date().timeIntervalSince1970 * 1000

  private static func session(
    _ provider: String,
    _ title: String,
    minutesAgo: Double,
    prompts: Int,
    ranInTerminal: String? = nil,
    importedBefore: Bool = false
  ) -> ExternalSessionSummary {
    var row = ExternalSessionSummary(
      provider: provider,
      id: "preview-\(provider)-\(Int(minutesAgo))",
      cwd: lane.worktreePath,
      title: title,
      preview: title,
      messages: [
        ExternalSessionMessage(role: "user", text: title),
        ExternalSessionMessage(role: "assistant", text: "Done. The tests pass."),
      ],
      updatedAt: now - minutesAgo * 60_000,
      messageCount: prompts,
      importedBefore: importedBefore,
      capabilities: ExternalSessionCapabilities(resumeInPlace: true, fork: true, importToChat: true),
      home: ExternalSessionHome(
        kind: "lane",
        laneId: lane.id,
        laneName: lane.name,
        branchRef: lane.branchRef,
        color: lane.color,
        laneType: lane.laneType,
        atLaneRoot: true
      ),
      sizeBytes: 820_000
    )
    row.ranInTerminal = ranInTerminal
    return row
  }

  private static let sessions = [
    session("claude", "Fix the flaky checkout test", minutesAgo: 25, prompts: 2, ranInTerminal: "output"),
    session("codex", "Add an order history page", minutesAgo: 60, prompts: 14, ranInTerminal: "time", importedBefore: true),
    session("grok", "Find unused API routes", minutesAgo: 1_500, prompts: 3),
    session("kimi", "Tidy the product card styles", minutesAgo: 1_620, prompts: 5),
    session("qwen", "Draft the release notes", minutesAgo: 4_300, prompts: 4),
  ]

  private static let shell = TerminalSessionSummary(
    id: "preview-ended-shell",
    laneId: lane.id,
    laneName: lane.name,
    ptyId: nil,
    tracked: true,
    pinned: false,
    manuallyNamed: false,
    goal: nil,
    toolType: "shell",
    title: "Terminal",
    status: "exited",
    startedAt: WorkPreviewData.threeHoursAgo,
    endedAt: WorkPreviewData.timestamp,
    exitCode: 0,
    transcriptPath: "",
    headShaStart: nil,
    headShaEnd: nil,
    lastOutputPreview: nil,
    summary: nil,
    runtimeState: "exited",
    resumeCommand: nil,
    resumeMetadata: nil,
    chatIdleSinceAt: nil
  )

  var body: some View {
    NavigationStack {
      if !seeded {
        Color.clear
      } else if endedShell {
        WorkSessionDestinationView(
          sessionId: Self.shell.id, initialOpeningPrompt: nil, initialSession: Self.shell,
          initialChatSummary: nil, isLive: false, navigationChrome: .pushedDetail, lanes: [Self.lane]
        )
      } else {
        WorkImportSessionScreen(
          lane: Self.lane,
          lanes: WorkPreviewData.rootLanes,
          onCliImported: { _ in },
          onChatImported: { _ in }
        )
      }
    }
    .onAppear {
      syncService.seedPreviewExternalSessions(Self.sessions)
      // Without the detail command the phone takes the host for an old one, and hides the ACP agents.
      syncService.seedRemoteCommandActionsForPreview([
        "work.listExternalSessions", "work.getExternalSessionDetail", "work.importExternalSession",
      ])
      seeded = true
    }
  }
}

/// Backdrop that opens `WorkQueuedSteerDetailSheet` on appear, so the fixture
/// screenshot shows the sheet as the phone presents it.
private struct WorkDraftSchedulePreviewHost: View {
  @State private var presented = false

  var body: some View {
    ADEColor.surfaceBackground
      .ignoresSafeArea()
      .onAppear { presented = true }
      .sheet(isPresented: $presented) {
        WorkDraftScheduleSheet(
          scope: WorkDraftScope(),
          text: "Check the release notes before Friday",
          attachments: [],
          provider: "claude",
          modelId: "claude-sonnet-5",
          runtimeMode: "default",
          onScheduled: { _ in }
        )
        .presentationDetents([.large])
      }
  }
}

private struct WorkQueuedSteerPreviewHost: View {
  @State private var presented = false

  var body: some View {
    ADEColor.surfaceBackground
      .ignoresSafeArea()
      .onAppear { presented = true }
      .sheet(isPresented: $presented) {
        WorkQueuedSteerDetailSheet(
          steer: WorkQueuedSteerPreviewData.steer,
          capability: WorkQueuedSteerPreviewData.capability,
          turnActive: true,
          isLive: true,
          busy: false,
          onDispatchInline: {},
          onDispatchInterrupt: {},
          onBeginEdit: {},
          onCancel: {}
        )
        // The sheet offers [.medium, .large]; the fixture pins the large
        // detent so one screenshot shows every delivery option.
        .presentationDetents([.large])
      }
  }
}

@MainActor
private enum WorkQueuedSteerPreviewData {
  static let reviewBlock = workFormatThreadReviewBlock([
    ("The block cache is keyed by the message digest", "Does this survive an edit?"),
    ("A long reply is split into one cell per block", "Say how big a cell gets."),
  ].map { quote, body in
    ChatThreadComment(
      id: quote,
      sessionId: WorkPreviewData.chatSummary.sessionId,
      messageKey: "item:turn-1:a1",
      messageExcerpt: "The Work tab lagged",
      anchor: .text(quote: quote, prefix: "", suffix: ""),
      body: body,
      includeInNextSend: true,
      createdAt: WorkPreviewData.timestamp,
      updatedAt: WorkPreviewData.timestamp
    )
  })

  /// Leads with two sent comments: the sheet shows them above the typed words.
  static let steer = WorkPendingSteerModel(
    id: "preview-steer-1",
    text: workPrependThreadReview("""
    Before you touch the transcript merge, re-read how the host writes a steered \
    message twice — `deliveryState: "queued"` when it is staged and non-queued \
    once the provider consumes it. Both rows reach the phone, so the prune has to \
    run before the idle filter, not after it.

    Then add the regression test for a still-pending steer: it has no graduating \
    row and must survive both prunes untouched.
    """, block: reviewBlock),
    attachments: [
      AgentChatFileRef(path: "apps/ios/ADE/Views/Work/WorkErrorAndMessageHelpers.swift", type: "file"),
      AgentChatFileRef(path: "docs/features/chat/README.md", type: "file"),
    ],
    turnId: "preview-turn-1",
    timestamp: WorkPreviewData.timestamp
  )

  static let capability = workChatActiveSendCapability(
    provider: "claude",
    liveRedirectOnly: false,
    hostSupportsOpenCodeSteer: true
  )
}

#Preview("Proof sheet") {
  ADEPreviewScreenHost(screen: .proofList)
    .environmentObject(WorkPreviewData.syncService)
    .preferredColorScheme(.dark)
}

#Preview("Proof sheet - empty") {
  ADEPreviewScreenHost(screen: .proofEmpty)
    .environmentObject(WorkPreviewData.syncService)
    .preferredColorScheme(.dark)
}

#Preview("Proof viewer") {
  ADEPreviewScreenHost(screen: .proofViewer)
    .environmentObject(WorkPreviewData.syncService)
    .preferredColorScheme(.dark)
}

#Preview("Queued steer detail") {
  ADEPreviewScreenHost(screen: .queuedSteerDetail)
    .environmentObject(WorkPreviewData.syncService)
    .preferredColorScheme(.dark)
}

#Preview("Work tools sheet") {
  ADEPreviewScreenHost(screen: .tools)
    .environmentObject(WorkPreviewData.syncService)
    .preferredColorScheme(.dark)
}

#Preview("Work chat - lane tool chips") {
  ADEPreviewScreenHost(screen: .toolChips)
    .environmentObject(WorkPreviewData.syncService)
    .preferredColorScheme(.dark)
}

/// Fixture-only render of the real Work tab root with one offline machine in the
/// activity model. It exists so a simulator screenshot can show that the Work
/// list does NOT banner that machine — presence is surfaced per-row in the
/// Activity drawer, not as a list-level banner — without needing a second Mac to
/// actually go offline. Reached with `-adePreviewScreen connectivity-banner`.
///
/// It deliberately mounts `WorkRootScreen` — not a hand-built lookalike — so the
/// screenshot exercises the real list, the real filter row, and the real
/// placement of anything that sits above the lane groups.
struct WorkConnectivityBannerPreviewHost: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @StateObject private var drawer = ActivityDrawerModel()
  @State private var seeded = false

  var body: some View {
    WorkRootScreen()
      .environmentObject(drawer)
      .onAppear(perform: seed)
  }

  private func seed() {
    guard !seeded else { return }
    seeded = true

    let projectId = "ade-connectivity-preview"
    syncService.pinActiveProjectForPreview(projectId: projectId)

    let now = Date()
    let offline = AccountAttentionMachine(
      machineKey: "studio-preview",
      name: "Arul’s Mac Studio",
      online: false,
      lastSeenAt: now.addingTimeInterval(-4 * 24 * 60 * 60)
    )
    let item = AccountAttentionItem(
      id: "preview-offline",
      revision: 1,
      fingerprint: "preview-offline:1",
      kind: .agent,
      eventKind: .agentRunning,
      phase: .running,
      activityTier: nil,
      machine: offline,
      project: AccountAttentionProject(projectId: projectId, name: "ADE"),
      title: "Offline preview session",
      preview: "Working",
      privacyPreview: "Agent working",
      destination: .session(sessionId: "preview-offline", itemId: nil, eventId: nil),
      occurredAt: now,
      updatedAt: now,
      seenAt: nil,
      dismissedAt: nil,
      expiresAt: nil
    )
    drawer.rebuild(from: AccountAttentionSnapshot(
      revision: 1,
      generatedAt: now,
      machines: nil,
      items: [item],
      tombstones: nil,
      itemsTruncated: false
    ))
  }
}

#Preview("Connectivity banner") {
  ADEPreviewScreenHost(screen: .connectivityBanner)
    .environmentObject(WorkPreviewData.syncService)
    .environmentObject(WorkPreviewData.dictationController)
    .preferredColorScheme(.light)
}
// MARK: - Work list fixture (`-adePreviewScreen work-list`)

/// DEBUG-only rows for the Work list, installed by `WorkRootScreen` in place of
/// the replicated database (see `installPreviewFixtureIfActive`). A simulator
/// has no machine to replicate from, so without this the list is empty.
@MainActor
final class WorkRootPreviewFixture {
  static var active: WorkRootPreviewFixture?

  let sessions: [TerminalSessionSummary]
  let lanes: [LaneSummary]
  let pullRequests: [PullRequestListItem]
  let chatSummaries: [String: AgentChatSessionSummary]
  /// Shows the list as attached to a live machine, so the header's create
  /// affordance renders enabled.
  let forcesLive = true
  /// `-adeWorkFixturePushChatAfter <s>`: opens the first chat after a delay,
  /// to measure the list while it is hidden behind a thread.
  var pushChatSessionId: String?
  var pushChatAfter: TimeInterval?

  init(
    sessions: [TerminalSessionSummary],
    lanes: [LaneSummary],
    pullRequests: [PullRequestListItem],
    chatSummaries: [String: AgentChatSessionSummary]
  ) {
    self.sessions = sessions
    self.lanes = lanes
    self.pullRequests = pullRequests
    self.chatSummaries = chatSummaries
  }
}

/// `work-takeover`: the real chat view with a subagent snapshot and the
/// takeover card above its composer, no host needed.
@MainActor
private func workTakeoverPreviewChat() -> some View {
  var view = workPreviewChatSessionView(
    provider: "claude",
    editSummary: { summary in
      summary.spawnKind = .subagent
      summary.orchestrationParentSessionId = "preview-takeover-parent"
      summary.subagentTakeoverPromptShownAt = nil
    },
    parentTitle: "Ship the 2.0 release"
  )
  view.onTakeOverSubagent = {}
  view.onKeepReportingSubagent = {}
  return view
}

/// Mounts the real `WorkRootScreen` over `WorkListPreviewData`. Launch flags:
///
///     -adeWorkFixtureBurst <hz>          fake SyncService publishes (objectWillChange)
///     -adeWorkFixturePushChatAfter <s>   push the first chat after <s> seconds
///     -adeWorkFixtureUnread 0            no unread Activity item (badge off)
struct WorkListPreviewHost: View {
  /// `work-list-states`: the provider-work row states instead of the usual list.
  var states = false
  /// `work-list-leads`: the DAEX Leads shelf.
  var leads = false
  /// The first Lead is drawing a fresh avatar (ring), after the sheet closed.
  var leadsGenerating = false
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @StateObject private var drawer = ActivityDrawerModel()
  @State private var seeded = false
  @State private var burstTimer: Timer?

  var body: some View {
    Group {
      if seeded {
        WorkRootScreen()
      } else {
        Color.clear
      }
    }
    .environmentObject(drawer)
    .onAppear(perform: seed)
    // The simulator has no machine, so the connection code clears the project
    // catalog, and with it this fixture's project, which is in no catalog.
    // Keep the fixture's project active, or the list behind an open chat
    // empties and the chat is popped.
    .onReceive(syncService.$activeProjectId) { projectId in
      guard seeded, projectId != WorkListPreviewData.projectId else { return }
      syncService.setActiveProjectForTesting(projectId: WorkListPreviewData.projectId, rootPath: nil)
    }
  }

  private func seed() {
    guard !seeded else { return }
    let defaults = UserDefaults.standard
    syncService.pinActiveProjectForPreview(projectId: WorkListPreviewData.projectId)
    let fixture = leads ? WorkListPreviewData.leadsFixture(generating: leadsGenerating)
      : states ? WorkListPreviewData.statesFixture() : WorkListPreviewData.fixture()
    let pushAfter = defaults.double(forKey: "adeWorkFixturePushChatAfter")
    if pushAfter > 0 {
      fixture.pushChatSessionId = WorkListPreviewData.parentChatId
      fixture.pushChatAfter = pushAfter
    }
    WorkRootPreviewFixture.active = fixture
    // `-adeWorkFixtureMenuActions 1`: advertise every session-menu command, so
    // the long-press menu renders whole (desktop parity screenshots).
    if defaults.string(forKey: "adeWorkFixtureMenuActions") == "1" {
      syncService.seedRemoteCommandActionsForPreview(WorkListPreviewData.sessionMenuActions)
    }
    WorkSeenStore.stamp(WorkListPreviewData.seenSessionIds)
    if defaults.object(forKey: "adeWorkFixtureUnread") as? String != "0" {
      seedUnreadActivity()
    }
    seeded = true
    let hz = defaults.double(forKey: "adeWorkFixtureBurst")
    if hz > 0 {
      let service = syncService
      burstTimer = Timer.scheduledTimer(withTimeInterval: 1 / hz, repeats: true) { _ in
        MainActor.assumeIsolated { service.objectWillChange.send() }
      }
    }
  }

  private func seedUnreadActivity() {
    let now = Date()
    let machine = AccountAttentionMachine(
      machineKey: "preview-mac",
      name: "Arul’s MacBook Pro",
      online: true,
      lastSeenAt: now
    )
    let item = AccountAttentionItem(
      id: "preview-needs-you",
      revision: 1,
      fingerprint: "preview-needs-you:1",
      kind: .agent,
      eventKind: .agentNeedsYou,
      phase: .needsYou,
      activityTier: nil,
      machine: machine,
      project: AccountAttentionProject(projectId: WorkListPreviewData.projectId, name: "ADE"),
      title: "Approve the migration plan",
      preview: "Waiting for your answer",
      privacyPreview: "Agent needs you",
      destination: .session(sessionId: WorkListPreviewData.needsYouChatId, itemId: nil, eventId: nil),
      occurredAt: now,
      updatedAt: now,
      seenAt: nil,
      dismissedAt: nil,
      expiresAt: nil
    )
    drawer.rebuild(from: AccountAttentionSnapshot(
      revision: 1,
      generatedAt: now,
      machines: nil,
      items: [item],
      tombstones: nil,
      itemsTruncated: false
    ))
  }
}

@MainActor
enum WorkListPreviewData {
  /// Every command the session menu checks for: lifecycle, hand-off, tags and
  /// the lane items. A fixture that advertises these renders the whole menu,
  /// and the sheets it opens can be shown.
  static let sessionMenuActions = [
    "chat.updateSession", "chat.regenerateSessionMetadata", "chat.restartSession", "chat.setSpawnKind",
    "chat.handoff", "chat.getCrossMachineHandoffOptions", "chat.startCrossMachineHandoff",
    "chat.cancelCrossMachineHandoff", "chat.retryCrossMachineHandoff", "automations.list", "automations.saveDraft", "automations.deleteRule",
    "session.settleSessions", "session.unsettleSessions", "session.setSettleOverride",
    "session.snoozeSession", "session.wakeSession", "work.deleteSession", "lanes.rename", "lanes.updateAppearance",
    "work.setLead", "work.generateLeadAvatar", "lanes.renameBranch", "chat.getFallbackChain", "chat.setFallbackChain",
  ]

  static let projectId = "ade-work-list-preview"
  static let parentChatId = "wl-parent-chat"
  static let needsYouChatId = "wl-needs-you"
  static let restingLeadId = "wl-lead-bugs"

  private static func iso(_ minutesAgo: Int) -> String { WorkPreviewData.iso(minutesAgo: minutesAgo) }

  private static func lane(
    id: String,
    name: String,
    type: String = "worktree",
    branch: String,
    color: String?,
    icon: LaneIcon? = nil,
    dirty: Bool = false,
    ahead: Int = 0
  ) -> LaneSummary {
    LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: type,
      baseRef: "main",
      branchRef: branch,
      worktreePath: "/Users/admin/Projects/ADE/.ade/worktrees/\(branch)",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: dirty, ahead: ahead, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: color,
      icon: icon,
      tags: [],
      folder: nil,
      createdAt: iso(60 * 24 * 3),
      archivedAt: nil,
      devicesOpen: nil
    )
  }

  static let primary = lane(id: "wl-lane-primary", name: "Primary", type: "primary", branch: "main", color: "#60a5fa", icon: .star, dirty: true, ahead: 2)
  static let hub = lane(id: "wl-lane-hub", name: "mobile work hub", branch: "ade/mobile-work-hub", color: "#a78bfa")
  static let perf = lane(id: "wl-lane-perf", name: "sync perf", branch: "ade/sync-perf", color: "#34d399", icon: .bolt)
  static let sim = lane(id: "wl-lane-sim", name: "ios sim editor", branch: "ade/ios-sim-editor", color: "#fb923c")
  static let docs = lane(id: "wl-lane-docs", name: "docs refresh", branch: "ade/docs-refresh", color: "#f472b6")

  private struct Row {
    var id: String
    var lane: LaneSummary
    var title: String
    var provider: String = "claude"
    var model: String = "claude-opus-5"
    /// "running" | "needs-you" | "done" | "snoozed" | "cli-running" | "cli-done"
    var state: String
    var minutesAgo: Int
    var preview: String
    var parentId: String? = nil
    /// The shared goal record on the chat's summary (`chatGoal`).
    var goal: ChatGoal? = nil
    var lead: SessionLeadConfig? = nil
    var statusNote: String? = nil
    /// A peer that nobody took over: it stays with the Lead that started it.
    var isCrewPeer = false
    /// The settle and snooze an older host still sends.
    var isQuietOnHost = false
  }

  /// `work-list-leads`: a working Lead with a running, a waiting and a finished
  /// managed chat and a peer, two Leads at rest (an older host settled one and
  /// snoozed it), and a plain chat below the shelf.
  static func leadsFixture(generating: Bool = false) -> WorkRootPreviewFixture {
    var rows: [Row] = [
      Row(id: "wl-lead-release", lane: primary, title: "Ship the 2.0 release", state: "running", minutesAgo: 1,
          preview: "Two chats are running; one waits for you.", lead: createDefaultLeadConfig(seed: "rocket release", color: "#4C8DFF")),
      Row(id: "wl-lead-1", lane: hub, title: "Retry failed payments", state: "running", minutesAgo: 1,
          preview: "Writing the retry queue.", parentId: "wl-lead-release"),
      Row(id: "wl-lead-2", lane: sim, title: "Receipt screen on iPhone", state: "needs-you", minutesAgo: 3,
          preview: "Which empty state do you want?", parentId: "wl-lead-release"),
      Row(id: "wl-lead-3", lane: perf, title: "Speed up search", state: "done", minutesAgo: 30,
          preview: "Search answers in 80 ms.", parentId: "wl-lead-release"),
      Row(id: restingLeadId, lane: primary, title: "Clear the bug backlog", state: "done", minutesAgo: 20,
          preview: "All four fixes are merged.", lead: createDefaultLeadConfig(seed: "bug backlog", color: "#F0566B"), statusNote: "All four fixes are merged"),
      Row(id: "wl-lead-5", lane: perf, title: "Fix the login loop", state: "done", minutesAgo: 25,
          preview: "The fix is merged.", parentId: restingLeadId),
      Row(id: "wl-lead-docs", lane: docs, title: "Keep the guides current", state: "done", minutesAgo: 90,
          preview: "The guides match the last release.", lead: createDefaultLeadConfig(seed: "guides", color: "#3ecf8e"),
          statusNote: "The guides match the last release", isQuietOnHost: true),
      Row(id: "wl-lead-4", lane: docs, title: "Check the store listing", state: "running", minutesAgo: 2,
          preview: "Comparing the screenshots.", parentId: "wl-lead-1", isCrewPeer: true),
      Row(id: "wl-lead-plain", lane: docs, title: "Rewrite the lanes guide", state: "running", minutesAgo: 3,
          preview: "Updating the screenshots for the new lane header."),
    ]
    if generating, let index = rows.firstIndex(where: { $0.lead != nil }) {
      rows[index].lead?.avatar.generating = true
    }
    return fixture(rows: rows, lanes: [primary, hub, perf, sim, docs])
  }

  static let chatFallbackChain = AgentChatFallbackChainView(
    sessionId: "preview",
    provider: "claude",
    modelId: "anthropic/claude-opus-5",
    fallbackChain: AgentChatFallbackChain(
      steps: [
        AgentChatFallbackStep(modelId: "openai/gpt-5.5", provider: "codex", reasoningEffort: "high"),
        AgentChatFallbackStep(modelId: "xai/grok-4-6", provider: "grok"),
      ],
      end: "wait",
      returnWhenReset: true,
      triggers: [.usageLimit, .overloaded]
    ),
    supportedTriggers: AgentChatFallbackTrigger.allCases,
    detectableTriggers: [.usageLimit, .overloaded, .modelUnavailable, .access]
  )

  /// Delete Lead over mock lanes, with the words of the desktop's demo.
  @MainActor
  static func leadDeleteModel(_ screen: ADEPreviewScreen) -> WorkLeadDeleteModel {
    let leadId = "wl-del-lead"
    let place = SyncPlace(machineKey: nil, projectId: projectId, rootPath: nil)
    var rows: [WorkLeadDeleteRow] = []
    var listed: [String: [TerminalSessionSummary]] = [:]
    var work: [String: WorkLeadWorkCheck] = [:]

    /// `chats`: "name", or "name|running", "|settled", "|archived", "|other" (not the Lead's).
    func add(
      _ name: String, kind: WorkLeadDeleteRow.Kind = .lane, own: Bool = false, branch: String? = nil,
      color: String? = nil, emoji: String? = nil, computer: String = "Mac Studio", off: Bool = false,
      dirty: Bool = false, changedFiles: [String] = [], branchMismatch: Bool = false, checkedOutBranch: String? = nil,
      relatedBranches: [LaneDeleteBranchInfo]? = nil,
      commits: Int = 0, ignored: [String] = [], unpushed: Bool = false, resting: Bool = false, asleep: Bool = false, _ chats: [String]
    ) {
      let laneBranch = branch ?? name
      let lane = Self.lane(id: "wl-del-\(name)", name: name, type: kind == .chats ? "primary" : "worktree", branch: laneBranch, color: nil)
      var sessions = chats.enumerated().map { index, text -> TerminalSessionSummary in
        let parts = text.split(separator: "|").map(String.init)
        let state = parts.count > 1 ? parts[1] : ""
        var chat = fixture(rows: [Row(
          id: "\(lane.id)-\(index)", lane: lane, title: parts[0], provider: ["claude", "codex", "grok"][(name.count + index) % 3], state: state == "running" ? "running" : "done",
          minutesAgo: 60 - index, preview: "", parentId: state == "other" ? nil : leadId
        )], lanes: [lane]).sessions[0]
        if state == "settled" { chat.settledAt = iso(5) }
        if state == "archived" { chat.archivedAt = iso(5) }
        return chat
      }
      if own { sessions.insert(leadDeleteLead, at: 0) }
      rows.append(WorkLeadDeleteRow(
        id: name, kind: kind, own: own, name: name, branch: laneBranch, computer: computer,
        place: place, laneId: lane.id, listedLaneId: lane.id, target: nil,
        cloud: kind == .cloud
          ? CloudLaneDeleteTarget(instanceId: "wl-del-cloud", accountMachineKey: nil, laneId: lane.id, laneName: name, unpushed: unpushed)
          : nil,
        resting: resting || asleep, asleep: asleep, off: off, color: color, icon: nil, emoji: emoji,
        machine: kind == .cloud ? .init(facts: "Linux, standard computer, Medium") : nil,
        crew: sessions.filter { $0.orchestrationParentSessionId == leadId }
      ))
      listed[name] = sessions
      let repoUrl = "https://github.com/acme/checkout"
      work[name] = kind == .cloud
        ? .cloud(unpushed: unpushed, restedAt: nil)
        : .lane(LaneDeleteRisk(
          branchRef: "refs/heads/\(laneBranch)",
          dirty: dirty,
          changedFileCount: changedFiles.isEmpty ? nil : changedFiles.count,
          changedFiles: changedFiles.isEmpty ? nil : changedFiles,
          checkedOutBranchRef: checkedOutBranch,
          branchMismatch: branchMismatch ? true : nil,
          unpushedCommitCount: commits,
          remoteBranchExists: true,
          ignoredFiles: ignored.isEmpty ? nil : .init(names: ignored),
          relatedBranches: relatedBranches,
          repoGithubUrl: repoUrl,
          remoteHostKind: .github
        ))
    }

    add(
      "checkout-page",
      own: true,
      branch: "ade/relaunch-checkout",
      color: "#8b5cf6",
      dirty: true,
      changedFiles: ["src/checkout/SummaryCard.tsx", "src/checkout/totals.ts"],
      commits: 3,
      ignored: [".env", "dev.db"],
      ["Review spacing tokens", "Audit cart summary|settled"]
    )
    add(
      "ios-receipt",
      branch: "feat/ios-receipt",
      color: "#3b82f6",
      commits: 2,
      ["Cache the receipt|running", "Read the old code|settled", "Debug quick test|other"]
    )
    let taxBranches: [LaneDeleteBranchInfo] = [
      LaneDeleteBranchInfo(
        name: "feat/hotfix-vat",
        isLaneBranch: false,
        isCheckedOut: true,
        existsLocal: true,
        existsRemote: true,
        otherLaneNames: [],
        githubUrl: "https://github.com/acme/checkout/tree/feat/hotfix-vat"
      ),
      LaneDeleteBranchInfo(
        name: "feat/tax-rules",
        isLaneBranch: true,
        isCheckedOut: false,
        existsLocal: true,
        existsRemote: true,
        otherLaneNames: [],
        githubUrl: "https://github.com/acme/checkout/tree/feat/tax-rules"
      ),
      LaneDeleteBranchInfo(
        name: "feat/shared-tax",
        isLaneBranch: false,
        isCheckedOut: false,
        existsLocal: true,
        existsRemote: true,
        otherLaneNames: ["iphone-leads"],
        githubUrl: "https://github.com/acme/checkout/tree/feat/shared-tax"
      ),
    ]
    add(
      "tax-rules",
      branch: "feat/tax-rules",
      color: "#22c55e",
      dirty: true,
      changedFiles: ["src/tax/euVat.ts", "src/tax/euVat.test.ts"],
      branchMismatch: true,
      checkedOutBranch: "feat/hotfix-vat",
      relatedBranches: taxBranches,
      ["Build the tax rules"]
    )
    if screen == .leadDeleteStrangers || screen == .leadDeleteMany {
      add("address-form", color: "#f59e0b", dirty: true, commits: 1, [
        "Build the address form|running", "Write the tests", "Try a new cart icon|other", "Compare two map services|other",
        "Read the old code|settled", "Check the texts|settled", "First sketch|archived",
      ])
      add("checkout-fix", color: "#ec4899", ["New checkout page|running", "Why does the button jump?|other"])
    } else {
      let asleep = [.leadDeleteOff, .leadDeleteAsleep, .leadDeleteChatsOnly].contains(screen)
      add("checkout-fix", kind: .cloud, color: "#ec4899", asleep: asleep, [asleep ? "New checkout page" : "New checkout page|running"])
    }
    if screen == .leadDeleteMany {
      for (index, name) in ["product-search", "gift-cards", "refund-page", "load-time", "order-emails", "guest-login", "price-labels"].enumerated() {
        let title = name.replacingOccurrences(of: "-", with: " ")
        add(name, commits: index % 3, [
          "Build the \(title)\(index % 2 == 0 ? "|running" : "")", "Review the \(title)", "Update the docs|settled",
        ] + (index < 2 ? ["Check the texts|archived"] : []))
      }
    }
    if screen == .leadDeleteAsleep {
      add("android-push", kind: .cloud, color: "#06b6d4", unpushed: true, asleep: true, ["Send the order updates", "Read the old code|settled"])
      add("gift-cards", kind: .cloud, color: "#f59e0b", resting: true, ["Build the gift cards"])
      add("load-time", kind: .cloud, color: "#22c55e", asleep: true, ["Measure the first page"])
    }
    if screen == .leadDeleteOff {
      add("gift-cards", color: "#06b6d4", computer: "MacBook Pro", off: true, ["Build the gift cards", "Review the gift cards|settled"])
      add("order-emails", color: "#f59e0b", computer: "MacBook Pro", off: true, ["Write the order emails"])
    }
    add("Main checkout", kind: .chats, [
      "Speed up the product search", "Tax label follows the store currency", "List the pages that link to the checkout|archived",
    ])

    let plan = WorkLeadDeletePlan(lead: leadDeleteLead, place: place, threads: [], threadPlaces: [:], threadCount: 0)
    let firstChatOnMain = "wl-del-Main checkout-1"
    switch screen {
    case .leadDeleteOpen:
      return WorkLeadDeleteModel(previewPlan: plan, rows: rows, work: work, listed: listed, opened: ["tax-rules"])
    case .leadDeleteChecking:
      work["ios-receipt"] = .checking
      work["tax-rules"] = .checking
      return WorkLeadDeleteModel(previewPlan: plan, rows: rows, work: work, listed: listed, reads: true)
    case .leadDeleteFailed:
      return WorkLeadDeleteModel(
        previewPlan: plan, rows: rows, work: work, listed: listed,
        states: ["ios-receipt": .done, "checkout-fix": .done, "tax-rules": .failed],
        failures: [WorkLeadDeleteFailure(id: "tax-rules", name: "tax-rules", reason: "A terminal in this lane did not stop.")]
      )
    case .leadDeleteOff:
      return WorkLeadDeleteModel(previewPlan: plan, rows: rows, work: work, listed: listed, partial: ["checkout-fix"])
    case .leadDeleteAsleep:
      return WorkLeadDeleteModel(
        previewPlan: plan, rows: rows, work: work, listed: listed,
        partial: ["checkout-fix", "android-push", "gift-cards", "load-time"], ticks: ["load-time": false]
      )
    case .leadDeleteChatsOnly:
      return WorkLeadDeleteModel(
        previewPlan: plan, rows: rows, work: work, listed: listed, partial: ["checkout-fix", "Main checkout"],
        ticks: Dictionary(uniqueKeysWithValues: rows.filter { $0.kind != .chats }.map { ($0.id, false) })
      )
    case .leadDeleteNew:
      return WorkLeadDeleteModel(
        previewPlan: plan, rows: rows, work: work, listed: listed, newChats: ["wl-del-tax-rules-0"],
        stopped: "1 new chat. Check it, then try again."
      )
    case .leadDeleteMain:
      return WorkLeadDeleteModel(
        previewPlan: plan, rows: rows, work: work, listed: listed, chatTicks: [firstChatOnMain: false], ticks: ["tax-rules": false]
      )
    default:
      return WorkLeadDeleteModel(previewPlan: plan, rows: rows, work: work, listed: listed)
    }
  }

  private static let leadDeleteLead: TerminalSessionSummary = fixture(rows: [
    Row(id: "wl-del-lead", lane: hub, title: "Relaunch the checkout", state: "done", minutesAgo: 90, preview: "",
        lead: createDefaultLeadConfig(seed: "relaunch checkout", color: "#8b5cf6")),
  ], lanes: [hub]).sessions[0]

  /// `work-list-states`: one lane per new row state from the provider work:
  /// a chat the person stopped ("Stopped"), a chat and a CLI that have run no
  /// turn ("Ready"), a CLI waiting on its sign-in ("Sign in needed"), a CLI
  /// whose turn ended on its own error ("Failed"), and an OpenCode chat with
  /// a goal on its row.
  static func statesFixture() -> WorkRootPreviewFixture {
    let rows: [Row] = [
      Row(id: "wl-state-goal", lane: hub, title: "Ship the Work header redesign", provider: "opencode", model: "opencode/claude-sonnet-5",
          state: "running", minutesAgo: 1, preview: "Moving the overflow menu into the header row.",
          goal: ChatGoal(objective: "The Work header fits on one row on every phone size", status: "active", checks: 2)),
      Row(id: "wl-state-stopped", lane: hub, title: "Rename the lane picker", provider: "droid", model: "droid/claude-sonnet-5",
          state: "stopped", minutesAgo: 6, preview: "Renamed 4 of 9 call sites."),
      Row(id: "wl-state-ready", lane: perf, title: "New chat", provider: "qwen", model: "qwen/qwen3-coder",
          state: "ready", minutesAgo: 2, preview: ""),
      Row(id: "wl-state-cli-ready", lane: perf, title: "devin", provider: "devin", model: "devin",
          state: "cli-ready", minutesAgo: 3, preview: ""),
      Row(id: "wl-state-cli-signin", lane: sim, title: "kimi", provider: "kimi", model: "kimi",
          state: "cli-signin", minutesAgo: 1, preview: "Model: not set"),
      Row(id: "wl-state-cli-failed", lane: sim, title: "pi", provider: "pi", model: "pi",
          state: "cli-failed", minutesAgo: 4, preview: "Error: the model refused the request."),
    ]
    return fixture(rows: rows, lanes: [hub, perf, sim])
  }

  private static let rows: [Row] = [
    Row(id: needsYouChatId, lane: primary, title: "Approve the migration plan", state: "needs-you", minutesAgo: 2,
        preview: "Should I drop the legacy lane_events table or keep it read-only?"),
    Row(id: "wl-primary-running", lane: primary, title: "Bump mobile build and publish TestFlight", provider: "codex", model: "gpt-6",
        state: "running", minutesAgo: 1, preview: "Archiving ADE and waiting for App Store Connect processing."),
    Row(id: "wl-primary-cli", lane: primary, title: "npm run test:desktop", state: "cli-done", minutesAgo: 95,
        preview: "Test Files  412 passed (412) · Duration 3m 41s"),
    Row(id: parentChatId, lane: hub, title: "Condense the Work header into one row", state: "running", minutesAgo: 1,
        preview: "Moving Linear, Cloud and Settings into the overflow menu."),
    Row(id: "wl-sub-1", lane: hub, title: "Find the desktop Grok Build logo", state: "done", minutesAgo: 6,
        preview: "Desktop uses the lobehub Grok Build mono glyph.", parentId: parentChatId),
    Row(id: "wl-sub-2", lane: hub, title: "Audit Work list observation", provider: "codex", model: "gpt-6", state: "running", minutesAgo: 1,
        preview: "WorkRootScreen reads 14 SyncService values in body.", parentId: parentChatId),
    Row(id: "wl-sub-3", lane: hub, title: "Screenshot light and dark headers", state: "needs-you", minutesAgo: 3,
        preview: "Which simulator should I boot?", parentId: parentChatId),
    Row(id: "wl-hub-cli", lane: hub, title: "codex", provider: "codex", model: "gpt-6", state: "cli-running", minutesAgo: 4,
        preview: "Running xcodebuild test-without-building…"),
    Row(id: "wl-perf-chat", lane: perf, title: "Coalesce roster publishes", state: "done", minutesAgo: 40,
        preview: "Roster deltas now batch at 60 ms; p95 publish 16 ms."),
    Row(id: "wl-sim-1", lane: sim, title: "Simulator inspector polish", provider: "grok", model: "xai/grok-4-6", state: "running", minutesAgo: 8,
        preview: "Tightening the element outline hit test."),
    Row(id: "wl-sim-2", lane: sim, title: "Preview target wiring", state: "done", minutesAgo: 180,
        preview: "Preview targets now resolve per lane."),
    // Only running work: folds into the Working shelf when "Fold busy lanes" is on.
    Row(id: "wl-docs-1", lane: docs, title: "Rewrite the lanes guide", state: "running", minutesAgo: 3,
        preview: "Updating the screenshots for the new lane header."),
    Row(id: "wl-docs-2", lane: docs, title: "Check every docs link", provider: "codex", model: "gpt-6", state: "running", minutesAgo: 5,
        preview: "41 of 120 links checked."),
    // Snoozed for three hours: lands on the Snoozed shelf with "back <time>".
    Row(id: "wl-perf-snoozed", lane: perf, title: "Flaky sync test triage", state: "snoozed", minutesAgo: 30,
        preview: "Parked until the CI runner is upgraded."),
  ]

  /// Rows the fixture marks as left since they finished, so a lane
  /// whose only finished row was read still folds (`workIsRowSeen`).
  static let seenSessionIds = ["wl-sim-2"]

  static func fixture() -> WorkRootPreviewFixture {
    fixture(rows: rows, lanes: [primary, hub, perf, sim, docs])
  }

  // The Duo fixtures' extra volume: the same five lanes plus four more, about
  // three dozen chats, with the long titles real chats get.
  static let release = lane(id: "wl-lane-release", name: "release 1.4 hardening", branch: "ade/release-1-4-hardening", color: "#f87171", dirty: true, ahead: 5)
  static let relay = lane(id: "wl-lane-relay", name: "pairing relay v2", branch: "ade/pairing-relay-v2", color: "#22d3ee")
  static let linear = lane(id: "wl-lane-linear", name: "linear sync", branch: "ade/linear-sync", color: "#818cf8")
  static let windows = lane(id: "wl-lane-windows", name: "windows desktop", branch: "ade/windows-desktop", color: "#facc15")

  private static let duoExtraRows: [Row] = [
    Row(id: "wl-rel-1", lane: release, title: "Investigate the crash when a lane is archived while its chat is still streaming output", state: "needs-you", minutesAgo: 4,
        preview: "Two fixes are possible; which one do you want me to ship in 1.4.2?"),
    Row(id: "wl-rel-2", lane: release, title: "Write release notes for 1.4.2 and the TestFlight changelog", provider: "codex", model: "gpt-6", state: "running", minutesAgo: 2,
        preview: "Drafting the Work tab section from the merged PR titles."),
    Row(id: "wl-rel-3", lane: release, title: "Bisect the sync regression between 1.4.0 and 1.4.1", state: "done", minutesAgo: 75,
        preview: "First bad commit: 3df23fc (coalesce roster deltas)."),
    Row(id: "wl-rel-4", lane: release, title: "pnpm -r test", state: "cli-done", minutesAgo: 120,
        preview: "Test Files  1288 passed (1288) · Duration 6m 02s"),
    Row(id: "wl-relay-1", lane: relay, title: "Move the pairing relay to Durable Objects with hibernation and per-machine rooms", state: "running", minutesAgo: 1,
        preview: "Porting the websocket fan-out; 14 of 22 handlers moved."),
    Row(id: "wl-relay-2", lane: relay, title: "Load test the relay with 500 concurrent phones", provider: "codex", model: "gpt-6", state: "running", minutesAgo: 6,
        preview: "p99 frame latency 41 ms at 350 phones; ramping to 500."),
    Row(id: "wl-relay-3", lane: relay, title: "Audit relay auth token refresh order", state: "needs-you", minutesAgo: 9,
        preview: "The refresh races the reconnect on a cold start. Should I serialize them?"),
    Row(id: "wl-relay-4", lane: relay, title: "Document the relay wire format", state: "done", minutesAgo: 300,
        preview: "docs/relay/wire-format.md is up to date."),
    Row(id: "wl-linear-1", lane: linear, title: "Map Linear workflow states onto ADE lane phases for every team", state: "running", minutesAgo: 3,
        preview: "Engineering and Design teams mapped; Support has a custom Triage state."),
    Row(id: "wl-linear-2", lane: linear, title: "Attach issues to chats from the composer", provider: "grok", model: "xai/grok-4-6", state: "done", minutesAgo: 50,
        preview: "Attach issue now lives in the chat menu and the rail."),
    Row(id: "wl-linear-3", lane: linear, title: "Backfill issue links for chats created before the sync existed", state: "snoozed", minutesAgo: 90,
        preview: "Waiting on the migration window."),
    Row(id: "wl-win-1", lane: windows, title: "Port the desktop app's tray menu and global shortcuts to Windows 11", state: "running", minutesAgo: 2,
        preview: "Tray icon renders; the global shortcut conflicts with PowerToys."),
    Row(id: "wl-win-2", lane: windows, title: "Fix ConPTY resize flicker in the Work terminal", provider: "codex", model: "gpt-6", state: "needs-you", minutesAgo: 12,
        preview: "Can you run the repro on the Surface and tell me if the flicker is gone?"),
    Row(id: "wl-win-3", lane: windows, title: "MSVC build of the native SQLite driver", state: "done", minutesAgo: 240,
        preview: "Builds clean with /permissive-; tests pass."),
    Row(id: "wl-win-4", lane: windows, title: "npm run build:win", state: "cli-running", minutesAgo: 5,
        preview: "electron-builder: packaging ADE-1.4.2-x64.exe"),
    Row(id: "wl-hub-2", lane: hub, title: "Make the sessions column fill its width and give titles two lines", state: "done", minutesAgo: 22,
        preview: "Rows now run edge to edge with 16 pt margins."),
    Row(id: "wl-hub-3", lane: hub, title: "Move chat actions into the rail and drop the floating pills on the inner display", provider: "codex", model: "gpt-6", state: "running", minutesAgo: 1,
        preview: "Chat Info, Proof and Pull Request now open in the tools pane."),
    Row(id: "wl-perf-2", lane: perf, title: "Profile the Work tab's tab-switch path and cut body evaluations in half", state: "running", minutesAgo: 7,
        preview: "WorkRootScreen body count down from 38 to 17 per switch."),
    Row(id: "wl-perf-3", lane: perf, title: "Measure cold launch on the iPhone Duo", provider: "codex", model: "gpt-6", state: "done", minutesAgo: 130,
        preview: "Cold launch 1.18 s; warm 0.41 s."),
    Row(id: "wl-sim-3", lane: sim, title: "Inspect mode: let the user draw a box and send the markup to the agent", state: "needs-you", minutesAgo: 15,
        preview: "Should the box snap to the element under it, or stay freehand?"),
    Row(id: "wl-docs-3", lane: docs, title: "Screenshot every Duo posture for the docs site", state: "done", minutesAgo: 400,
        preview: "Open, book, laptop and closed captured for all six tabs."),
    Row(id: "wl-primary-2", lane: primary, title: "Triage the overnight crash reports from TestFlight", provider: "grok", model: "xai/grok-4-6", state: "done", minutesAgo: 600,
        preview: "Three crashes, all in the same keyboard dismissal path."),
  ]

  /// The `duo-work*` fixtures' data: every row above plus the extra volume.
  static func duoFixture() -> WorkRootPreviewFixture {
    fixture(
      rows: rows + duoExtraRows,
      lanes: [primary, hub, release, relay, perf, sim, linear, windows, docs]
    )
  }

  private static func fixture(rows: [Row], lanes: [LaneSummary]) -> WorkRootPreviewFixture {
    var sessions: [TerminalSessionSummary] = []
    var summaries: [String: AgentChatSessionSummary] = [:]
    for row in rows {
      let isCli = row.state.hasPrefix("cli")
      let running = row.state == "running" || row.state == "cli-running"
      let needsYou = row.state == "needs-you"
      let snoozed = row.state == "snoozed"
      // A CLI at its prompt: its process runs, its turn does not.
      let cliAtPrompt = row.state == "cli-ready" || row.state == "cli-failed" || row.state == "cli-signin"
      let at = iso(row.minutesAgo)
      let preview: String? = row.preview.isEmpty ? nil : row.preview
      var session = WorkPreviewData.sessionFixture(
        id: row.id,
        lane: row.lane,
        title: row.title,
        toolType: isCli ? row.provider : "\(row.provider)-chat",
        status: running || needsYou || cliAtPrompt ? "running" : "ended",
        runtimeState: needsYou ? "waiting-input" : (running ? "active" : (cliAtPrompt ? "idle" : "exited")),
        startedAt: at,
        endedAt: running || needsYou || cliAtPrompt ? nil : at,
        preview: preview,
        summary: preview
      )
      session.lastActivityAt = at
      session.lead = row.lead
      session.statusNote = row.statusNote
      if needsYou { session.attentionMessage = preview }
      if row.isQuietOnHost { session.settledAt = at }
      if snoozed || row.isQuietOnHost {
        session.snoozedAt = at
        session.snoozedUntil = iso(-180)
      }
      switch row.state {
      case "stopped": session.lastTurnInterrupted = true
      case "ready", "cli-ready": session.awaitingFirstPrompt = true
      case "cli-failed": session.lastTurnFailedAt = at
      case "cli-signin":
        session.attentionRequestedAt = at
        session.signInNeeded = TerminalSignInNeed(provider: row.provider, reason: "signed-out-screen")
      default: break
      }
      if let parentId = row.parentId {
        session.spawnKind = row.isCrewPeer ? .peer : .subagent
        session.reportingTakenOver = row.isCrewPeer ? false : nil
        session.orchestrationParentSessionId = parentId
      }
      sessions.append(session)
      guard !isCli else { continue }
      var summary = WorkPreviewData.chatSummaryFixture(
        sessionId: row.id,
        lane: row.lane,
        title: row.title,
        goal: row.title,
        status: running || needsYou ? "active" : "ended",
        startedAt: at,
        endedAt: running || needsYou ? nil : at,
        lastActivityAt: at,
        preview: row.preview
      )
      summary.provider = row.provider
      summary.model = row.model
      summary.awaitingInput = needsYou
      summary.chatGoal = row.goal
      if row.state == "stopped" { summary.lastTurnInterrupted = true }
      if row.state == "ready" {
        summary.status = "idle"
        summary.lastOutputPreview = nil
      }
      if let parentId = row.parentId {
        summary.spawnKind = row.isCrewPeer ? .peer : .subagent
        summary.reportingTakenOver = row.isCrewPeer ? false : nil
        summary.orchestrationParentSessionId = parentId
      }
      summaries[row.id] = summary
    }
    return WorkRootPreviewFixture(
      sessions: sessions,
      lanes: lanes,
      pullRequests: [
        pullRequest(id: "wl-pr-hub", lane: hub, number: 1304, title: "Work tab header in one row", state: "open", checks: "success"),
        pullRequest(id: "wl-pr-perf", lane: perf, number: 1298, title: "Coalesce roster publishes", state: "merged", checks: "success"),
        pullRequest(id: "wl-pr-sim", lane: sim, number: 1240, title: "iOS sim editor polish", state: "open", checks: "pending"),
        pullRequest(id: "wl-pr-release", lane: release, number: 1311, title: "1.4.2 hardening", state: "open", checks: "failure"),
        pullRequest(id: "wl-pr-relay", lane: relay, number: 1302, title: "Pairing relay v2", state: "draft", checks: "pending"),
      ].filter { pr in lanes.contains { $0.id == pr.laneId } },
      chatSummaries: summaries
    )
  }

  private static func pullRequest(
    id: String,
    lane: LaneSummary,
    number: Int,
    title: String,
    state: String,
    checks: String
  ) -> PullRequestListItem {
    PullRequestListItem(
      id: id,
      laneId: lane.id,
      laneName: lane.name,
      projectId: projectId,
      repoOwner: "arul",
      repoName: "ade",
      githubPrNumber: number,
      githubUrl: "https://github.com/arul/ade/pull/\(number)",
      title: title,
      state: state,
      baseBranch: lane.baseRef,
      headBranch: lane.branchRef,
      checksStatus: checks,
      reviewStatus: "none",
      additions: 212,
      deletions: 64,
      lastSyncedAt: nil,
      createdAt: iso(60 * 24),
      updatedAt: iso(10),
      adeKind: "single",
      linkedGroupId: nil,
      linkedGroupType: nil,
      linkedGroupName: nil,
      linkedGroupPosition: nil,
      linkedGroupCount: 0,
      workflowDisplayState: nil,
      cleanupState: nil
    )
  }
}

/// Chat Info over a real transcript, derived with the app's own builders, so a
/// simulator screenshot shows the sheet as a real chat fills it.
struct WorkChatInfoPreviewHost: View {
  @State private var expanded: Set<String> = []
  /// The fixture chat's bound account; the footer's switch moves it.
  @State private var instanceId = "claude"

  private struct Derived {
    var sessionId = "preview"
    var subagents: [WorkSubagentSnapshot] = []
    var scheduled: [WorkScheduledWorkSnapshot] = []
    var taskList: WorkChatTaskListSnapshot?
    var sources: WorkChatSourceList?
  }

  private static let eventWaits: WorkEventWaitSource = {
    func at(_ hours: Double) -> String { Date().addingTimeInterval(hours * 3600).ISO8601Format() }
    let json = """
    [{"id":"w1","title":"Release PRs merged","event":"github.pr_merged","status":"waiting","match":"all",
      "numbers":[1204,1207],"matched":[1204],"repo":"example/checkout","targetBranch":"main",
      "prompt":"Tag the release and post the notes.","createdAt":"\(at(-2))","expiresAt":"\(at(70))"},
     {"id":"w2","title":"CI on main","event":"github.workflow_run_completed","status":"failed","match":"all",
      "workflow":"CI","branch":"main","error":"Check GitHub access and retry.",
      "createdAt":"\(at(-1))","expiresAt":"\(at(20))"}]
    """
    return WorkEventWaitSource(
      sessionId: "preview",
      read: { try JSONDecoder().decode([AgentChatEventWait].self, from: Data(json.utf8)) },
      cancel: { _ in }
    )
  }()

  private static let derived: Derived = {
    let options = WorkChatScrollBenchOptions.fromLaunchArguments()
    guard let path = options.transcriptPath else { return Derived() }
    let events = WorkChatScrollBenchLoader.load(path: path, limit: options.limit)
    var filter = WorkSubagentTranscriptFilter()
    let admitted = filter.admit(events.map(\.envelope)) ?? []
    let transcript = admitted.map(makeWorkChatEnvelope(from:)).sorted(by: workChatEnvelopeOrderedBefore)
    return Derived(
      sessionId: transcript.first?.sessionId ?? "preview",
      subagents: buildWorkSubagentSnapshots(from: transcript),
      scheduled: buildWorkScheduledWorkSnapshots(from: transcript),
      taskList: buildWorkChatTaskListSnapshot(from: transcript),
      sources: buildWorkChatSourceList(from: transcript)
    )
  }()

  var body: some View {
    let data = Self.derived
    WorkChatInfoDetailsSheet(
      sessionId: data.sessionId,
      subagentSnapshots: data.subagents,
      scheduledWorkSnapshots: data.scheduled,
      scheduledWorkPaused: false,
      nextWakeAt: nil,
      provider: "claude",
      expandedTaskIds: $expanded,
      sessionModel: "claude-opus-5",
      sourceRefs: data.sources?.refs ?? [],
      omittedSourceRefCount: data.sources?.omittedCount ?? 0,
      taskList: data.taskList,
      onSelect: { _ in },
      onCancelScheduledWork: { _ in },
      onSetScheduledWorkPaused: { _ in },
      eventWaitSource: Self.eventWaits,
      onStopTask: { _ in },
      proof: WorkProofPreviewData.turnArtifacts,
      onShowProof: {},
      accountFooter: AnyView(
        WorkChatAccountNote(
          provider: "claude",
          instanceId: instanceId,
          presetId: nil,
          credentialId: nil,
          cacheKey: "preview|claude",
          loadAccounts: {
            WorkChatAccountRegistry(
              accounts: ProviderAccountsPreviewData.accounts,
              quota: ProviderAccountsPreviewData.snapshot()
            )
          },
          onSwitch: { id in
            try? await Task.sleep(for: .milliseconds(600))
            instanceId = id
            return nil
          }
        )
      ),
      // No goal yet, and the machine takes `chat.setGoal`.
      onSetGoal: { _ in }
    )
  }
}

/// `-adePreviewScreen side-chat | side-chat-main`: the main chat with its Side
/// chat chip and a message its side chat sent it, and (for `side-chat`) the
/// side-chat panel slid up over it with a sent and a still-sending block.
private struct WorkSideChatPreviewHost: View {
  /// The seeded borrowed computer arrives after the first draw (`CloudBorrowedPreviewSeed`).
  @ObservedObject var sync = SyncMenuSafePublisher.shared
  @State var panelPresented: Bool
  var panelState: WorkSideChatPanelState = .open(sideSessionId: "preview-side-chat", created: nil)

  var body: some View {
    NavigationStack {
      workPreviewChatSessionView(
        transcript: WorkSideChatPreviewData.mainTranscript,
        onOpenSideChat: { panelPresented = true }
      )
    }
    .environmentObject(WorkPreviewData.syncService)
    .environmentObject(WorkPreviewData.dictationController)
    .sheet(isPresented: $panelPresented) {
      WorkSideChatPanel(
        state: panelState,
        mainSessionId: WorkPreviewData.chatSummary.sessionId,
        mainSession: WorkPreviewData.terminalSession,
        mainSummary: WorkPreviewData.chatSummary,
        crossProjectContext: nil,
        lanes: [WorkPreviewData.lane],
        isLive: true,
        borrowedComputers: { sync.service.cloudBorrowedInstances(deletingChats: ["preview-side-chat"]) },
        onEnd: {},
        onChoose: { _ in },
        onCancelChoice: {},
        previewContent: AnyView(
          workPreviewChatSessionView(
            transcript: WorkSideChatPreviewData.sideTranscript,
            isSideChat: true
          )
        )
      )
      .environmentObject(WorkPreviewData.syncService)
      .environmentObject(WorkPreviewData.dictationController)
    }
  }
}

@MainActor
private enum WorkSideChatPreviewData {
  static var mainTranscript: [WorkChatEnvelope] {
    var fromSide = WorkPreviewData.envelope(
      sequence: 40,
      event: .userMessage(
        text: "Before you ship, also gate the Files tab reload: it does the same work on every revision.",
        attachments: nil,
        turnId: "turn-side-1",
        steerId: nil,
        deliveryState: "delivered",
        processed: true
      )
    )
    fromSide.userMessageFromSideChat = true
    return WorkPreviewData.transcript + [fromSide]
  }

  static var sideTranscript: [WorkChatEnvelope] {
    func envelope(_ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkChatEnvelope(
        sessionId: "preview-side-chat",
        timestamp: WorkPreviewData.timestamp,
        sequence: sequence,
        event: event
      )
    }
    return [
      envelope(1, .userMessage(
        text: "Does the Files tab have the same reload problem?",
        attachments: nil, turnId: "s-1", steerId: nil, deliveryState: "delivered", processed: true
      )),
      envelope(2, .assistantText(
        text: "Yes. `FilesRootScreen` reloads on every `localStateRevision`, even while the tab is hidden, so it pays the same cost the Work tab did.",
        turnId: "s-1", itemId: "s-a1"
      )),
      envelope(3, .userMessage(
        text: "Tell the main chat to fix that too.",
        attachments: nil, turnId: "s-2", steerId: nil, deliveryState: "delivered", processed: true
      )),
      envelope(4, .assistantText(
        text: "Sending it over.\n\n<send_to_main>\nBefore you ship, also gate the Files tab reload: it does the same work on every revision.\n</send_to_main>",
        turnId: "s-2", itemId: "s-a2"
      )),
      envelope(5, .userMessage(
        text: "And the Lanes tab?",
        attachments: nil, turnId: "s-3", steerId: nil, deliveryState: "delivered", processed: true
      )),
      envelope(6, .assistantText(
        text: "Lanes is fine. Sending a note anyway:\n\n<send_to_main>\nLanes already gates its reload; no change needed",
        turnId: "s-3", itemId: "s-a3"
      )),
    ]
  }
}

/// `chat-model-upgrade-opus` and `chat-model-fallback`: an Opus 5.5 chat with
/// Fast on, before and after Opus 5.6 failed over to it.
@MainActor
enum WorkModelFallbackPreviewData {
  static let candidates = ["anthropic/claude-opus-5-6", "anthropic/claude-opus-5-5"]

  nonisolated static func onOpus55(_ summary: inout AgentChatSessionSummary) {
    summary.model = "claude-opus-5-5"
    summary.modelId = "anthropic/claude-opus-5-5"
    summary.fastMode = true
  }

  nonisolated static func fellBack(_ summary: inout AgentChatSessionSummary) {
    onOpus55(&summary)
    summary.fastMode = false
    summary.fellBackToModelId = "anthropic/claude-opus-5-5"
  }

  /// The host's warning (desktop `handleClaudeModelFallback`), then the answer.
  static var transcript: [WorkChatEnvelope] {
    let session = WorkPreviewData.chatSummary.sessionId
    let events: [(Int, String)] = [
      (3, #"{"type":"user_message","text":"Shorten the onboarding headings.","turnId":"t-1"}"#),
      (3, #"{"type":"system_notice","noticeKind":"warning","severity":"warning","status":"model_fallback","message":"Opus 5.6 needs data retention turned on, so this chat switched to Opus 5.5.","detail":"Once data retention is on for your organization, pick Opus 5.6 again from the model menu.","turnId":"t-1"}"#),
      (2, #"{"type":"text","text":"Done: the three onboarding screens now use shorter headings.","turnId":"t-1","itemId":"a-1"}"#),
      (2, #"{"type":"done","turnId":"t-1","status":"completed"}"#),
    ]
    let lines = events.enumerated().map { index, entry in
      #"{"sessionId":"\#(session)","timestamp":"\#(WorkPreviewData.iso(minutesAgo: entry.0))","sequence":\#(index + 1),"event":\#(entry.1)}"#
    }
    return parseWorkChatTranscript(lines.joined(separator: "\n"))
  }
}

/// `chat-restart`: the events a host writes when ADE restarts during a turn
/// and continues the chat (desktop `restartInterruptedNotice`, the
/// `update-resume:` wake), then an ordinary wake-up later.
@MainActor
enum WorkRestartResumePreviewData {
  static var lines: [String] {
    let session = WorkPreviewData.chatSummary.sessionId
    func at(_ minutesAgo: Int) -> String { WorkPreviewData.iso(minutesAgo: minutesAgo) }
    let events: [(Int, String)] = [
      (40, #"{"type":"user_message","text":"Make the Hub list come from the account only.","turnId":"t-1"}"#),
      (39, #"{"type":"text","text":"Reading `HubScreen.swift` and the account store first.","turnId":"t-1","itemId":"a-1"}"#),
      (31, #"{"type":"system_notice","noticeKind":"info","message":"ADE restarted while this response was running. The agent picks up where it stopped.","turnId":"t-1"}"#),
      (31, #"{"type":"scheduled_work_update","id":"update-resume:\#(session)","kind":"wakeup","status":"fired","reason":"Resume after ADE restart","prompt":"ADE restarted, so your last turn ended early. Continue the task from where it stopped; do not restart work that already completed.","firedAt":"\#(at(31))","late":true,"durable":true,"turnId":"t-2"}"#),
      (31, #"{"type":"user_message","text":"ADE restarted, so your last turn ended early. Continue the task from where it stopped; do not restart work that already completed.","metadata":{"scheduledWake":{"scheduleId":"update-resume:\#(session)","kind":"wakeup","firedAt":"\#(at(31))","reason":"Resume after ADE restart","late":true}},"turnId":"t-2"}"#),
      (30, #"{"type":"text","text":"Continuing: the main list now reads the account projects only.","turnId":"t-2","itemId":"a-2"}"#),
      (30, #"{"type":"done","turnId":"t-2","status":"completed"}"#),
      (12, #"{"type":"scheduled_work_update","id":"wake-ci","kind":"wakeup","status":"fired","reason":"Check CI","prompt":"Check whether CI passed.","firedAt":"\#(at(12))","turnId":"t-3"}"#),
      (12, #"{"type":"user_message","text":"Check whether CI passed.","metadata":{"scheduledWake":{"scheduleId":"wake-ci","kind":"wakeup","firedAt":"\#(at(12))","reason":"Check CI"}},"turnId":"t-3"}"#),
      (11, #"{"type":"text","text":"CI passed on all shards.","turnId":"t-3","itemId":"a-3"}"#),
      // An older brain's "Still waiting on you": both paths skip it.
      (11, #"{"type":"turn_health","provider":"claude","turnId":"t-3","state":"stalled","reason":"waiting_on_input","message":"Still waiting on you. Claude is paused until you answer the open card.","turnStartedAt":"\#(at(12))","lastProgressAt":"\#(at(12))","detectedAt":"\#(at(11))","recoveryCount":0,"supportedActions":[],"automaticRecoveryAttempted":false,"pendingItemId":"q-1"}"#),
      (11, #"{"type":"done","turnId":"t-3","status":"completed"}"#),
    ]
    return events.enumerated().map { index, entry in
      #"{"sessionId":"\#(session)","timestamp":"\#(at(entry.0))","sequence":\#(index + 1),"event":\#(entry.1)}"#
    }
  }

  /// Through `parseWorkChatTranscript`, as a chat opened from history.
  static var savedTranscript: [WorkChatEnvelope] {
    parseWorkChatTranscript(lines.joined(separator: "\n"))
  }

  /// Through the wire decoder, as a live chat.
  static var liveTranscript: [WorkChatEnvelope] {
    let decoder = JSONDecoder()
    let entries = lines.compactMap { try? decoder.decode(AgentChatEventEnvelope.self, from: Data($0.utf8)) }
    return makeWorkChatTranscript(from: entries)
  }
}

/// Rows hosted the way `WorkChatTranscriptCollectionView` hosts them: a
/// collection view whose cells carry a `UIHostingConfiguration`.
struct WorkPreviewTranscriptList: UIViewRepresentable {
  let rows: [AnyView]

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIView(context: Context) -> UICollectionView {
    var list = UICollectionLayoutListConfiguration(appearance: .plain)
    list.showsSeparators = false
    list.backgroundColor = .clear
    let view = UICollectionView(frame: .zero, collectionViewLayout: UICollectionViewCompositionalLayout.list(using: list))
    view.backgroundColor = .clear
    view.register(UICollectionViewCell.self, forCellWithReuseIdentifier: "row")
    view.dataSource = context.coordinator
    return view
  }

  func updateUIView(_ view: UICollectionView, context: Context) {
    context.coordinator.rows = rows
    view.reloadData()
  }

  final class Coordinator: NSObject, UICollectionViewDataSource {
    var rows: [AnyView] = []

    func collectionView(_ view: UICollectionView, numberOfItemsInSection section: Int) -> Int { rows.count }

    func collectionView(_ view: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
      let cell = view.dequeueReusableCell(withReuseIdentifier: "row", for: indexPath)
      let row = rows[indexPath.item]
      cell.backgroundConfiguration = .clear()
      cell.contentConfiguration = UIHostingConfiguration { row }.margins(.horizontal, 16)
      return cell
    }
  }
}
/// `chat-signin`: the turn stopped on Muse's sign-in, so the card stands in
/// for the composer. Continue runs the sign-in on a stand-in machine that
/// hands out a device code and reads the login back after a while.
private struct WorkProviderSignInPreviewHost: View {
  let recovered: Bool
  let beforeSend: Bool
  @StateObject private var machine: WorkProviderSignInPreviewMachine

  init(recovered: Bool = false, beforeSend: Bool = false) {
    self.recovered = recovered
    self.beforeSend = beforeSend
    _machine = StateObject(wrappedValue: WorkProviderSignInPreviewMachine(signedIn: recovered))
  }

  private static let recoveredTranscript: [WorkChatEnvelope] = {
    let sessionId = WorkPreviewData.chatSummary.sessionId
    let stamp = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-60))
    return transcript + [
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 3, event: .userMessage(text: "Tidy up the onboarding copy on the welcome screen", attachments: nil, turnId: "turn-2", steerId: nil, deliveryState: nil, processed: true)),
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 4, event: .assistantText(text: "I shortened the welcome headline and cut the second paragraph.", turnId: "turn-2", itemId: "a2")),
    ]
  }()

  private static let transcript: [WorkChatEnvelope] = {
    let sessionId = WorkPreviewData.chatSummary.sessionId
    let stamp = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-180))
    var failure = WorkChatEnvelope(
      sessionId: sessionId,
      timestamp: stamp,
      sequence: 2,
      event: .error(
        message: "Muse is not signed in. Run `muse login` to sign in.",
        detail: nil,
        category: "auth",
        turnId: "turn-1",
        title: "Authentication issue",
        nextAction: ""
      )
    )
    failure.signedOutAgent = "muse"
    return [
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 1, event: .userMessage(text: "Tidy up the onboarding copy on the welcome screen", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      failure,
    ]
  }()

  var body: some View {
    NavigationStack {
      workPreviewChatSessionView(
        transcript: beforeSend ? [] : recovered ? Self.recoveredTranscript : Self.transcript,
        provider: "muse",
        providerSignInHost: machine,
        providerSignInMachineName: "Studio Mac"
      )
    }
  }
}

private struct WorkCloudClaudeLoginPreviewHost: View {
  let beforeSend: Bool
  var mirrored = false

  private static let childTranscript: [WorkChatEnvelope] = [
    WorkPreviewData.envelope(sequence: 1, event: .userMessage(text: "Review the new settings screen on DAEX Cloud.", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
    WorkPreviewData.envelope(sequence: 2, event: .assistantText(text: "I started a Claude review on a cloud computer.", turnId: "turn-1", itemId: "a1")),
    WorkPreviewData.envelope(sequence: 3, event: .approvalRequest(
      description: "Sign in to Claude",
      detail: #"{"request":{"kind":"question","providerMetadata":{"claude_cloud_sign_in":{"instanceId":"i_sign_in","launchId":"l_sign_in"}}}}"#,
      itemId: "claude-child", turnId: "turn-1"
    )),
  ]

  @StateObject private var machine = WorkCloudClaudeLoginPreviewMachine()

  private static let transcript: [WorkChatEnvelope] = {
    let sessionId = WorkPreviewData.chatSummary.sessionId
    let stamp = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-120))
    let rejected = ProcessInfo.processInfo.arguments.contains("-adePreviewRejectedCloudKey")
    var failure = WorkChatEnvelope(
      sessionId: sessionId,
      timestamp: stamp,
      sequence: 2,
      event: .error(
        message: rejected ? "The provider rejected the API key." : "Claude Code is not signed in.",
        detail: nil,
        category: rejected ? WorkBillingFailure.rejectedKey.rawValue : "auth",
        turnId: "turn-1",
        title: rejected ? "API key rejected" : "Authentication issue",
        nextAction: ""
      )
    )
    if !rejected { failure.signedOutAgent = "claude" }
    return [
      WorkChatEnvelope(sessionId: sessionId, timestamp: stamp, sequence: 1, event: .userMessage(text: "Add a dark mode switch to the settings screen", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      failure,
    ]
  }()

  var body: some View {
    NavigationStack {
      cloudChat
    }
  }

  private var cloudChat: WorkChatSessionView {
    workPreviewChatSessionView(
      transcript: mirrored ? Self.childTranscript : beforeSend ? [] : Self.transcript,
      provider: mirrored ? "codex" : "claude",
      providerSignInHost: machine,
      providerSignInMachineName: Brand.cloudName,
      billingHold: beforeSend || mirrored ? nil : WorkCloudBillingHold.latest(
        in: Self.transcript, sessionId: WorkPreviewData.chatSummary.sessionId, provider: "claude", onKey: true
      ),
      isStreaming: mirrored,
      artifacts: []
    )
  }
}

@MainActor
private final class WorkCloudClaudeLoginPreviewMachine: ObservableObject, ProviderAccountsHost {
  var supportsProviderAccounts: Bool { true }
  var canChangeProviderAccounts: Bool { true }
  var providerAccountsConnected: Bool { true }

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    switch action {
    case "pty.createAuthTerminal":
      return ["ptyId": "preview-claude"]
    case "pty.authTerminal":
      guard args["offset"] as? Int == 0 else { return ["offset": 1] }
      // Feed the actual SwiftTerm view and URL parser, without opening a real login.
      let output = [
        "\u{1b}[38;5;173m✳ Claude Code\u{1b}[0m", "",
        "Browser didn't open? Use the URL below", "to sign in:", "",
        "\u{1b}[36mhttps://claude.ai/oauth/authorize?",
        "code=true&client_id=demo&redirect_uri=",
        "https%3A%2F%2Fconsole.anthropic.com%2F",
        "oauth%2Fcode%2Fcallback&state=demo\u{1b}[0m", "",
        "Paste code here if prompted > ",
      ].joined(separator: "\r\n")
      return ["offset": 1, "output": output] as [String: Any]
    default:
      throw URLError(.notConnectedToInternet)
    }
  }
}

/// A machine that answers the CLI sign-in commands the way `muse login` does:
/// a device code at once, then signed in about 25 seconds after the start.
@MainActor
private final class WorkProviderSignInPreviewMachine: ObservableObject, ProviderAccountsHost {
  private var startedAt: Date?
  private let signedInAtStart: Bool

  init(signedIn: Bool) { signedInAtStart = signedIn }

  var supportsProviderAccounts: Bool { true }
  var canChangeProviderAccounts: Bool { true }
  var providerAccountsConnected: Bool { true }

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    switch action {
    case "ai.cliLoginStart":
      startedAt = Date()
      return login(state: "running")
    case "ai.cliLoginStatus":
      let elapsed = startedAt.map { Date().timeIntervalSince($0) } ?? 0
      return login(state: elapsed > 25 ? "succeeded" : "running")
    case "ai.cliLoginCancel":
      startedAt = nil
      return login(state: "cancelled")
    case "ai.getStatus":
      // Muse is installed with no login until a sign-in here finishes.
      let signedIn = signedInAtStart || (startedAt.map { Date().timeIntervalSince($0) > 25 } ?? false)
      return ["providerConnections": ["muse": ["runtimeDetected": true, "authAvailable": signedIn, "runtimeAvailable": signedIn]]]
    default:
      return [String: Any]()
    }
  }

  private func login(state: String) -> [String: Any] {
    [
      "loginId": "preview-muse-login",
      "state": state,
      "url": "https://auth.meta.com/oauth/device/?code=JGGQ-JHCT",
      "deviceCode": "JGGQ-JHCT",
      "awaitingCode": false,
    ]
  }
}

// MARK: - Free models fixtures

/// A machine with nothing signed in, as a new person's first computer:
/// `ai.getStatus` carries the free-models block, the catalog lists OpenCode
/// Zen's free models, and OpenCode is ready, missing or downloading.
@MainActor
final class WorkFreeModelsPreviewMachine: ObservableObject, ProviderAccountsHost {
  enum OpenCode { case ready, missing, downloading }

  private var opencode: OpenCode
  private var received: Double = 18_400_000
  private let total: Double = 52_600_000

  init(opencode: OpenCode) { self.opencode = opencode }

  var supportsProviderAccounts: Bool { true }
  var canChangeProviderAccounts: Bool { true }
  var providerAccountsConnected: Bool { true }

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    switch action {
    case "ai.getStatus":
      return [
        "providerConnections": [
          "claude": ["runtimeDetected": true, "authAvailable": false, "runtimeAvailable": false],
          "muse": ["runtimeDetected": true, "authAvailable": false, "runtimeAvailable": false],
        ],
        "freeModels": WorkFreeModelsPreviewData.statusBlock,
      ]
    case "ai.pinnedToolDownload":
      if opencode == .missing { opencode = .downloading }
      return pinnedStatus()
    case "ai.pinnedToolStatus":
      if opencode == .downloading { received = min(received + 1_900_000, total - 1) }
      return pinnedStatus()
    case "personalChats.modelCatalog":
      // As the seed: free models only once OpenCode is on the machine.
      return WorkFreeModelsPreviewData.catalogJSON(includeFree: opencode == .ready)
    default:
      return [String: Any]()
    }
  }

  private func pinnedStatus() -> [String: Any] {
    var status: [String: Any] = [
      "provider": "opencode", "tool": "opencode", "label": "OpenCode",
      "version": "1.4.2", "fetchAllowed": true,
    ]
    switch opencode {
    case .ready:
      status["state"] = "ready"
      status["downloading"] = false
    case .missing:
      status["state"] = "missing"
      status["downloading"] = false
    case .downloading:
      status["state"] = "downloading"
      status["downloading"] = true
      status["receivedBytes"] = received
      status["totalBytes"] = total
    }
    return status
  }
}

@MainActor
enum WorkFreeModelsPreviewData {
  static let defaultFreeModelId = "opencode/opencode/big-pickle"

  /// `chat-agent-setup`: any agent's download reads like OpenCode's here.
  static let agentSetupMachine = WorkFreeModelsPreviewMachine(opencode: .downloading)

  static let agentSetupTranscript: [WorkChatEnvelope] = {
    func at(_ secondsAgo: TimeInterval, _ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkChatEnvelope(
        sessionId: "preview-chat-session",
        timestamp: ISO8601DateFormatter().string(from: Date().addingTimeInterval(-secondsAgo)),
        sequence: sequence,
        event: event
      )
    }
    return [
      at(4, 1, .userMessage(text: "Add a test for empty search terms", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      at(3, 2, .status(turnStatus: "started", message: nil, turnId: "turn-1")),
      at(3, 3, .systemNotice(kind: AgentChatNoticeKind.agentDownload.rawValue, message: "Initializing Codex", detail: nil, turnId: "turn-1", steerId: nil)),
    ]
  }()

  static var statusBlock: [String: Any] {
    ["nothingSignedIn": true, "everSignedIn": false, "preferredDefaultModelIds": [defaultFreeModelId]]
  }

  static let status = WorkFreeModelsStatus(
    nothingSignedIn: true,
    everSignedIn: false,
    preferredDefaultModelIds: [defaultFreeModelId]
  )

  static let freeModelIds = [
    "opencode/opencode/big-pickle",
    "opencode/opencode/nemotron-3-ultra-free",
    "opencode/opencode/minimax-m3-free",
    "opencode/opencode/grok-code-fast-free",
  ]

  /// The host's `chat.modelCatalog` for that machine, in the wire's JSON
  /// shape: Claude and Codex not signed in, OpenCode's Zen and Go providers.
  static func catalogJSON(includeFree: Bool) -> Any {
    func model(_ id: String, _ name: String, provider: String, providerKey: String, group: String, available: Bool) -> [String: Any] {
      [
        "id": id, "runtimeModelId": id.split(separator: "/").last.map(String.init) ?? id,
        "provider": provider, "providerKey": providerKey, "groupKey": group,
        "displayName": name, "isDefault": false, "family": provider,
        "supportsTools": true, "isAvailable": available,
      ]
    }
    let free: [[String: Any]] = includeFree ? [
      model("opencode/opencode/big-pickle", "Big Pickle", provider: "opencode", providerKey: "opencode", group: "opencode", available: true),
      model("opencode/opencode/nemotron-3-ultra-free", "Nemotron 3 Ultra", provider: "opencode", providerKey: "opencode", group: "opencode", available: true),
      model("opencode/opencode/minimax-m3-free", "MiniMax M3", provider: "opencode", providerKey: "opencode", group: "opencode", available: true),
      model("opencode/opencode/grok-code-fast-free", "Grok Code Fast", provider: "opencode", providerKey: "opencode", group: "opencode", available: true),
    ] : []
    var opencodeProviders: [[String: Any]] = []
    if !free.isEmpty {
      opencodeProviders.append([
        "key": "opencode", "displayName": "OpenCode Zen", "badgeColor": "#22C55E", "modelCount": free.count,
        "subsections": [["key": "opencode", "label": "OpenCode Zen", "models": free]],
      ])
    }
    opencodeProviders.append([
      "key": "opencode-go", "displayName": "OpenCode Go", "badgeColor": "#4D6BFE", "modelCount": 1,
      "subsections": [["key": "opencode-go", "label": "OpenCode Go", "models": [
        model("opencode/opencode-go/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", provider: "opencode", providerKey: "opencode-go", group: "opencode", available: false),
      ]]],
    ])
    return [
      "fetchedAt": "2026-11-20T00:00:00.000Z",
      "groups": [
        ["key": "claude", "displayName": "Claude", "providers": [[
          "key": "anthropic", "displayName": "Anthropic", "badgeColor": "#D97757", "modelCount": 2,
          "subsections": [["key": "anthropic", "label": "Anthropic", "models": [
            model("claude-sonnet-5", "Claude Sonnet 5", provider: "claude", providerKey: "anthropic", group: "claude", available: false),
            model("claude-opus-5-5", "Claude Opus 5.5", provider: "claude", providerKey: "anthropic", group: "claude", available: false),
          ]]],
        ]]],
        ["key": "opencode", "displayName": "OpenCode", "providers": opencodeProviders],
      ],
    ]
  }

  static func catalog(includeFree: Bool) -> AgentChatModelCatalog? {
    do {
      let data = try JSONSerialization.data(withJSONObject: catalogJSON(includeFree: includeFree))
      return try JSONDecoder().decode(AgentChatModelCatalog.self, from: data)
    } catch {
      // A fixture that no longer decodes would show empty previews.
      assertionFailure("The free-models preview catalog does not decode: \(error)")
      return nil
    }
  }
}

/// The real picker on the fixture machine. `.ready` lists the free models;
/// `.missing` and `.downloading` list none, so the Free page shows its setup.
private struct WorkFreeModelsPickerPreviewHost: View {
  @StateObject private var machine: WorkFreeModelsPreviewMachine

  init(opencode: WorkFreeModelsPreviewMachine.OpenCode) {
    _machine = StateObject(wrappedValue: WorkFreeModelsPreviewMachine(opencode: opencode))
    if let catalog = WorkFreeModelsPreviewData.catalog(includeFree: opencode == .ready) {
      SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
    }
  }

  var body: some View {
    NavigationStack {
      WorkModelPickerSheet(
        currentModelId: "claude-sonnet-5",
        currentProvider: "claude",
        isBusy: false,
        freeModelsMachine: .host(machine),
        onSelect: { _, _, _, _ in }
      )
      .environmentObject(WorkPreviewData.syncService)
    }
  }
}

/// A Claude chat on a new person's machine before anything is sent: Claude
/// has no login there, so the sign-in card shows, with the free model offer.
private struct WorkFreeModelsSignInPreviewHost: View {
  @StateObject private var machine = WorkFreeModelsPreviewMachine(opencode: .ready)

  var body: some View {
    NavigationStack {
      workPreviewChatSessionView(
        transcript: [],
        provider: "muse",
        providerSignInHost: machine,
        providerSignInMachineName: "MacBook Air"
      )
    }
  }
}

/// `-adePreviewScreen chat-comments`: the real chat over a long reply, with
/// thread comments kept in memory so select, copy and comment can be driven
/// with no computer. `-adePreviewCommentStates` starts with one comment in each
/// save state, and two sent comments as their card under the reply.
struct WorkThreadCommentsPreviewHost: View {
  private static let showsStates = ProcessInfo.processInfo.arguments.contains("-adePreviewCommentStates")

  @State private var comments: [ChatThreadComment] = showsStates ? [
    ("saved", "The block cache is keyed by the message digest", "Does this survive an edit?"),
    ("syncing", "A long reply is split into one cell per block", "Say how big a cell gets."),
    ("failed", "Inline code keeps its own font run", "Check this in light mode too."),
    ("refused", "measure the Lanes tab the same way", "Do that in a second PR."),
  ].map { id, quote, body in
    ChatThreadComment(
      id: id,
      sessionId: WorkPreviewData.chatSummary.sessionId,
      messageKey: "item:turn-1:a1",
      messageExcerpt: "The Work tab lagged because every transcript row re-parsed its markdown",
      anchor: .text(quote: quote, prefix: "", suffix: ""),
      body: body,
      includeInNextSend: true,
      createdAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T10:00:00Z"
    )
  } : []

  var body: some View {
    var transcript = WorkProofPreviewData.commentsTranscript
    if Self.showsStates {
      let sent = workPrependThreadReview("Fix both, then run the tests.", block: WorkQueuedSteerPreviewData.reviewBlock)
      transcript.append(WorkChatEnvelope(
        sessionId: WorkPreviewData.chatSummary.sessionId,
        timestamp: ISO8601DateFormatter().string(from: Date()),
        sequence: 3,
        event: .userMessage(text: sent, attachments: nil, turnId: "turn-2", steerId: nil, deliveryState: nil, processed: true)
      ))
    }
    var view = workPreviewChatSessionView(transcript: transcript)
    view.threadComments = comments
    if Self.showsStates {
      view.threadCommentSaveStates = [
        "syncing": .syncing,
        "failed": .failed("This chat already has 200 comments."),
        "refused": .changeRefused("The computer could not save the change."),
      ]
    }
    view.onUpdateThreadComment = { id, body, include in
      guard let index = comments.firstIndex(where: { $0.id == id }) else { return }
      if let body { comments[index].body = body }
      if let include { comments[index].includeInNextSend = include }
    }
    view.onDeleteThreadComment = { id in comments.removeAll { $0.id == id } }
    view.onCreateThreadComment = { draft in
      let stamp = ISO8601DateFormatter().string(from: Date())
      comments.append(ChatThreadComment(
        id: "preview-comment-\(comments.count + 1)",
        sessionId: WorkPreviewData.chatSummary.sessionId,
        messageKey: draft.messageKey,
        messageExcerpt: draft.messageExcerpt,
        anchor: .text(quote: draft.anchor.quote, prefix: draft.anchor.prefix, suffix: draft.anchor.suffix),
        body: draft.body,
        includeInNextSend: true,
        createdAt: stamp,
        updatedAt: stamp
      ))
    }
    return NavigationStack { view }
  }
}

// MARK: - Phone-run launch fixture (`-adePreviewScreen new-chat-launch[-fail|-cli]`)

/// A slow machine that answers each step of a start after about a second,
/// with made-up lanes, chats and terminals. `failsAt` fails that step once;
/// a Retry then goes through. `lostAnswer` loses one answer once instead.
@MainActor
final class WorkPhoneLaunchPreviewMachine {
  /// Which answer the machine loses once.
  enum LostAnswer {
    /// The chat create's: the Retry's repeat answers the chat.
    case chatCreate
    /// The first message's: the Retry's check can't tell whether it arrived.
    case openerUnclear
  }

  let remoteRepo: WorkRemoteMachineRepo?
  let failsAt: ChatLaunchStageId?
  let lostAnswer: LostAnswer?
  private var failed = false
  private var answerLost = false

  init(remoteRepo: WorkRemoteMachineRepo?, failsAt: ChatLaunchStageId?, lostAnswer: LostAnswer? = nil) {
    self.remoteRepo = remoteRepo
    self.failsAt = failsAt
    self.lostAnswer = lostAnswer
  }

  /// The fixture's `workPhoneLaunchSource`: every start runs on this machine.
  var source: WorkPhoneLaunchSource {
    let repo = remoteRepo
    return WorkPhoneLaunchSource(
      checkout: { picked in repo ?? picked },
      machineMayOwnStart: { _ in false },
      answers: { _ in true }
    ) { [self] plan, _, _, _, _, refreshLanes in
      machine(plan, refreshLanes: refreshLanes)
    }
  }

  func machine(_ plan: WorkPhoneLaunchPlan, refreshLanes: @escaping @MainActor () async -> Void) -> WorkPhoneLaunchMachine {
    let now = ISO8601DateFormatter().string(from: Date())
    func chat(_ run: WorkPhoneLaunchRun) -> AgentChatSessionSummary {
      var chat = WorkPreviewData.chatSummary
      chat.sessionId = "phone-preview-chat-\(run.launchId.prefix(8))"
      chat.laneId = run.laneId ?? ""
      chat.provider = run.plan.provider
      chat.model = run.plan.modelId
      chat.modelId = run.plan.modelId
      chat.title = String(run.plan.displayText.prefix(60))
      chat.startedAt = now
      chat.lastActivityAt = now
      chat.lastOutputPreview = nil
      chat.summary = nil
      return chat
    }
    return WorkPhoneLaunchMachine(
      wake: nil,
      createLane: { [self] run in
        try await step(.lane)
        var lane = WorkListPreviewData.hub
        lane.id = "phone-preview-lane-\(run.launchId.prefix(8))"
        lane.name = run.plan.newLaneName
        lane.branchRef = "ade/\(run.plan.newLaneName.lowercased().replacingOccurrences(of: " ", with: "-"))"
        return lane
      },
      deleteLane: { _, _ in },
      findLateLane: { run in
        var lane = WorkListPreviewData.hub
        lane.id = "phone-preview-lane-\(run.launchId.prefix(8))"
        lane.name = run.plan.newLaneName
        return lane
      },
      deleteLaneIfUnused: { _, _ in true },
      saveFiles: { [self] run in
        try await step(.files)
        return workCloudLaunchShownFiles(run.plan.files)
      },
      createChat: { [self] run in
        try await step(.agent)
        if lostAnswer == .chatCreate, !answerLost {
          answerLost = true
          throw AmbiguousChatCreationError(underlyingError: URLError(.timedOut))
        }
        return chat(run)
      },
      linkIssues: { _, _ in true },
      send: { [self] _, _ in
        try await step(.send)
        if lostAnswer == .openerUnclear, !answerLost {
          answerLost = true
          throw NSError(domain: "ADE", code: 23, userInfo: [NSLocalizedDescriptionKey: "The machine didn't answer in time."])
        }
        return nil
      },
      openerCheck: { [self] _, _ in
        try await Task.sleep(nanoseconds: 1_100_000_000)
        return lostAnswer == .openerUnclear ? .unclear("a message has no send id") : .notDelivered
      },
      openerArrived: { _, _ in },
      startCli: { [self] run in
        try await step(.agent)
        var session = WorkPreviewData.terminalSession
        session.id = "phone-preview-cli-\(run.launchId.prefix(8))"
        session.laneId = run.laneId ?? ""
        session.laneName = run.laneName
        session.toolType = workCliToolType(provider: run.plan.provider)
        session.title = run.plan.displayText
        session.status = "running"
        session.startedAt = now
        session.lastOutputPreview = nil
        session.summary = nil
        return session
      },
      holdSession: { _ in nil },
      afterStart: { run in
        // The list lists what the start made, as a machine's would.
        guard let fixture = WorkRootPreviewFixture.active, let chat = run.chat else { return }
        var row = WorkPreviewData.terminalSession
        row.id = chat.sessionId
        row.laneId = chat.laneId
        row.laneName = run.laneName
        row.toolType = toolTypeForProvider(chat.provider)
        row.title = chat.title ?? ""
        row.status = "running"
        row.startedAt = now
        row.lastOutputPreview = nil
        row.summary = nil
        var summaries = fixture.chatSummaries
        summaries[chat.sessionId] = chat
        WorkRootPreviewFixture.active = WorkRootPreviewFixture(
          sessions: [row] + fixture.sessions,
          lanes: fixture.lanes + (run.createdLane.map { [$0] } ?? []),
          pullRequests: fixture.pullRequests,
          chatSummaries: summaries
        )
        await refreshLanes()
      }
    )
  }

  private func step(_ stage: ChatLaunchStageId) async throws {
    try await Task.sleep(nanoseconds: 1_100_000_000)
    if stage == failsAt, !failed {
      failed = true
      throw NSError(domain: "ADE", code: 1, userInfo: [NSLocalizedDescriptionKey: "Claude didn't start on Arul’s Mac Studio."])
    }
  }
}

/// Mounts the real `WorkRootScreen` over the Work list fixture with the fake
/// machine in its environment, so New chat → Send runs the real page, the
/// real setup card and the real chat or terminal destination.
struct WorkPhoneLaunchPreviewHost: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @StateObject private var drawer = ActivityDrawerModel()
  @State private var seeded = false
  @State private var machine: WorkPhoneLaunchPreviewMachine

  init(onAnotherMachine: Bool, failsAt: ChatLaunchStageId?, lostAnswer: WorkPhoneLaunchPreviewMachine.LostAnswer? = nil) {
    let repo = onAnotherMachine
      ? WorkRemoteMachineRepo(
          machineKey: "studio-preview",
          machineName: "Arul’s Mac Studio",
          projectId: WorkListPreviewData.projectId,
          rootPath: "/Users/arul/Projects/ADE",
          lanes: [],
          chats: []
        )
      : nil
    _machine = State(initialValue: WorkPhoneLaunchPreviewMachine(remoteRepo: repo, failsAt: failsAt, lostAnswer: lostAnswer))
  }

  var body: some View {
    Group {
      if seeded {
        WorkRootScreen()
      } else {
        Color.clear
      }
    }
    .environment(\.workPhoneLaunchSource, machine.source)
    .environmentObject(drawer)
    .onAppear(perform: seed)
    .onReceive(syncService.$activeProjectId) { projectId in
      guard seeded, projectId != WorkListPreviewData.projectId else { return }
      syncService.setActiveProjectForTesting(projectId: WorkListPreviewData.projectId, rootPath: nil)
    }
  }

  private func seed() {
    guard !seeded else { return }
    syncService.pinActiveProjectForPreview(projectId: WorkListPreviewData.projectId)
    WorkRootPreviewFixture.active = WorkListPreviewData.fixture()
    WorkSeenStore.stamp(WorkListPreviewData.seenSessionIds)
    seeded = true
  }
}
#endif

#if DEBUG
/// Fixture render of the real New Chat page — two lanes, Claude + Codex limits
/// across several accounts, and a month of activity — so a simulator can
/// screenshot it with no pairing. Reached with `-adePreviewScreen new-chat`.
/// `-adePreviewFocusComposer` opens it with the composer expanded.
struct WorkNewChatPreviewHost: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  /// `new-chat-deepseek`: start the composer on a gateway-routed model
  /// (`opencode/opencode-go/deepseek-v4.1-flash`), seed the live catalog that
  /// names it, and open on the long-branch lane — the inputs the model-chip and
  /// layout fixes are about, provable with no pairing.
  let usesGatewayModelFixture: Bool

  init(usesGatewayModelFixture: Bool = false, freeModelsFixture: Bool = false, modelUpgradeFixture: Bool = false, cloudAccountFixture: Bool = false, devinFixture: Bool = false, grokFixture: Bool = false) {
    self.usesGatewayModelFixture = usesGatewayModelFixture
    if grokFixture {
      // `grok-new-chat`: signed-in Grok Build 2.0.31 catalog (Grok 4.6, Grok 4.7 with
      // low/medium/high/xhigh effort, Grok 4.5 — no unlisted beta).
      WorkComposerPreferences.save(
        provider: "grok",
        modelId: "xai/grok-4.7",
        runtimeMode: "auto",
        reasoningEffort: "xhigh",
        codexFastMode: false
      )
      if let catalog = WorkNewChatPreviewFixtures.grokCatalog() {
        SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
        WorkModelMentionDirectory.shared.record(catalog: catalog)
      }
    }
    if devinFixture {
      // `new-chat-devin`: a machine that lists a Devin model, picked, so the
      // access picker shows Devin's chat and CLI modes.
      WorkComposerPreferences.save(
        provider: "devin",
        modelId: WorkNewChatPreviewFixtures.devinModelId,
        runtimeMode: "bypass",
        reasoningEffort: "",
        codexFastMode: false
      )
      if let catalog = WorkNewChatPreviewFixtures.devinCatalog() {
        SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
        WorkModelMentionDirectory.shared.record(catalog: catalog)
      }
    }
    if cloudAccountFixture {
      // `new-chat-cloud`: a Pro account offered the Mac, with ads on (both
      // prices), and the server's cloud model list, read from no server.
      _ = CloudPreviews.view("duo-cloud-v3-pro-on-sizes-mac")
      AccountCloudLaunchStore.shared.seedPreview(catalog: CloudNoComputerFixtureData.catalog, catalogError: nil, entries: [])
    }
    if modelUpgradeFixture {
      // `new-chat-model-upgrade`: remembered on Fable 5.1 while the machine
      // also lists Fable 5.2, so the page suggests 5.2.
      WorkComposerPreferences.save(
        provider: "claude",
        modelId: "anthropic/claude-fable-5-1",
        runtimeMode: "default",
        reasoningEffort: "high",
        codexFastMode: false
      )
      if let catalog = WorkNewChatPreviewFixtures.fableCatalog() {
        SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
        WorkModelMentionDirectory.shared.record(catalog: catalog)
      }
    }
    if freeModelsFixture {
      // A new person's computer: nothing signed in, so the page starts on the
      // free default and never saves it as the remembered model.
      WorkFreeModelsStatusStore.shared.pinPreview(
        status: WorkFreeModelsPreviewData.status,
        freeModelIds: WorkFreeModelsPreviewData.freeModelIds
      )
      if let catalog = WorkFreeModelsPreviewData.catalog(includeFree: true) {
        SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
        WorkModelMentionDirectory.shared.record(catalog: catalog)
      }
    }
    MobileUsageQuotaStore.shared.pinPreviewSnapshot(WorkNewChatPreviewFixtures.quotaSnapshot())
    WorkUsageActivityCarousel.previewStats = WorkNewChatPreviewFixtures.stats()
    if usesGatewayModelFixture {
      WorkComposerPreferences.save(
        provider: "opencode",
        modelId: WorkNewChatPreviewFixtures.gatewayModelId,
        runtimeMode: "default",
        reasoningEffort: "",
        codexFastMode: false
      )
      if let catalog = WorkNewChatPreviewFixtures.gatewayCatalog() {
        WorkModelMentionDirectory.shared.record(catalog: catalog)
      }
    }
  }

  var body: some View {
    NavigationStack {
      WorkNewChatScreen(
        lanes: WorkNewChatPreviewFixtures.lanes,
        preferredLaneId: usesGatewayModelFixture
          ? WorkNewChatPreviewFixtures.lanes[1].id
          : WorkNewChatPreviewFixtures.lanes.first?.id,
        activeProjectId: "preview-project",
        activeProjectRootPath: "/Users/preview/Projects/ADE",
        onStarted: { _, _, _, _, _ in },
        onCliStarted: { _ in },
        onRefreshLanes: {},
        onCloudLaunchStarted: { _ in }
      )
    }
  }
}

@MainActor
enum WorkNewChatPreviewFixtures {
  static let lanes: [LaneSummary] = [
    lane(id: "preview-lane-primary", name: "Primary", type: "primary", branch: "main", color: "blue"),
    lane(id: "preview-lane-glass", name: "Glass composer", type: "worktree", branch: "ade/glass-composer-4c06a9a3", color: "purple"),
    lane(id: "preview-lane-usage", name: "Usage panel", type: "worktree", branch: "ade/usage-panel-19ab22", color: "green"),
  ]

  /// The gateway-routed model the chip fixture starts on: OpenCode Go fronts
  /// DeepSeek, so the route names the gateway and the maker is the model.
  static let gatewayModelId = "opencode/opencode-go/deepseek-v4.1-flash"

  /// The host's `chat.modelCatalog` row for `gatewayModelId`, decoded from the
  /// same JSON shape the wire carries so the fixture cannot drift from the
  /// contract.
  static func gatewayCatalog() -> AgentChatModelCatalog? {
    let raw = """
    {"fetchedAt":"2026-10-02T00:00:00.000Z","groups":[{"key":"opencode","displayName":"OpenCode","providers":[{"key":"opencode-go","displayName":"OpenCode Go","badgeColor":"#4D6BFE","modelCount":1,"subsections":[{"key":"opencode-go","label":"OpenCode Go","models":[{"id":"opencode/opencode-go/deepseek-v4.1-flash","runtimeModelId":"deepseek-v4.1-flash","provider":"opencode","providerKey":"opencode-go","groupKey":"opencode","displayName":"DeepSeek V4.1 Flash","description":"DeepSeek V4.1 Flash (OpenCode)","isDefault":false,"family":"opencode","supportsReasoning":true,"supportsTools":true,"isAvailable":true}]}]}]}]}
    """
    return try? JSONDecoder().decode(AgentChatModelCatalog.self, from: Data(raw.utf8))
  }

  /// A machine listing Fable 5.1 and Fable 5.2, in the wire's JSON shape.
  static let devinModelId = "devin/swe-1.6"

  /// Signed-in Grok Build 2.0.31 catalog: Grok 4.6, Grok 4.7 with dynamic effort
  /// (`low`, `medium`, `high`, `xhigh`), and Grok 4.5 (Grok 5 Beta is pre-auth only).
  static func grokCatalog() -> AgentChatModelCatalog? {
    let rows = [
      #"{"id":"xai/grok-4-6","runtimeModelId":"grok-4.6","provider":"grok","providerKey":"grok","groupKey":"grok","displayName":"Grok 4.6","isDefault":true,"family":"xai","reasoningEfforts":[],"isAvailable":true}"#,
      #"{"id":"xai/grok-4.7","runtimeModelId":"grok-4.7","provider":"grok","providerKey":"grok","groupKey":"grok","displayName":"Grok 4.7","isDefault":false,"family":"xai","reasoningEfforts":[{"effort":"low","description":""},{"effort":"medium","description":""},{"effort":"high","description":""},{"effort":"xhigh","description":""}],"defaultReasoningEffort":"medium","supportsReasoning":true,"isAvailable":true}"#,
      #"{"id":"xai/grok-4-5","runtimeModelId":"grok-4.5","provider":"grok","providerKey":"grok","groupKey":"grok","displayName":"Grok 4.5","isDefault":false,"family":"xai","reasoningEfforts":[],"isAvailable":true}"#,
    ].joined(separator: ",")
    let raw = ##"{"fetchedAt":"2026-12-01T00:00:00.000Z","groups":[{"key":"grok","displayName":"Grok Build","providers":[{"key":"grok","displayName":"Grok Build","badgeColor":"#DC2626","modelCount":3,"subsections":[{"key":"grok","label":"Grok Build","models":["##
      + rows + "]}]}]}]}"
    return try? JSONDecoder().decode(AgentChatModelCatalog.self, from: Data(raw.utf8))
  }

  static func devinCatalog() -> AgentChatModelCatalog? {
    let row = #"{"id":"devin/swe-1.6","runtimeModelId":"swe-1.6","provider":"devin","providerKey":"devin","groupKey":"devin","displayName":"Devin SWE-1.6","isDefault":true,"family":"devin","reasoningEfforts":[],"isAvailable":true}"#
    let raw = ##"{"fetchedAt":"2026-12-01T00:00:00.000Z","groups":[{"key":"devin","displayName":"Devin","providers":[{"key":"devin","displayName":"Devin","badgeColor":"#3B82F6","modelCount":1,"subsections":[{"key":"devin","label":"Devin","models":["##
      + row + "]}]}]}]}"
    return try? JSONDecoder().decode(AgentChatModelCatalog.self, from: Data(raw.utf8))
  }

  static func fableCatalog() -> AgentChatModelCatalog? {
    func row(_ id: String, _ name: String) -> String {
      #"{"id":"anthropic/\#(id)","runtimeModelId":"\#(id)","provider":"claude","providerKey":"anthropic","groupKey":"claude","displayName":"\#(name)","isDefault":false,"family":"anthropic","reasoningEfforts":[{"effort":"low","description":""},{"effort":"medium","description":""},{"effort":"high","description":""}],"isAvailable":true}"#
    }
    let raw = ##"{"fetchedAt":"2026-11-28T00:00:00.000Z","groups":[{"key":"claude","displayName":"Claude","providers":[{"key":"anthropic","displayName":"Anthropic","badgeColor":"#D97757","modelCount":2,"subsections":[{"key":"anthropic","label":"Anthropic","models":["##
      + row("claude-fable-5-2", "Claude Fable 5.2") + "," + row("claude-fable-5-1", "Claude Fable 5.1")
      + "]}]}]}]}"
    return try? JSONDecoder().decode(AgentChatModelCatalog.self, from: Data(raw.utf8))
  }

  private static func lane(id: String, name: String, type: String, branch: String, color: String) -> LaneSummary {
    LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: type,
      baseRef: "main",
      branchRef: branch,
      worktreePath: "/Users/preview/Projects/ADE/.ade/worktrees/\(id)",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: color,
      icon: .bolt,
      tags: [],
      folder: nil,
      createdAt: iso(Date().addingTimeInterval(-86_400)),
      archivedAt: nil,
      devicesOpen: []
    )
  }

  private static func iso(_ date: Date) -> String {
    ISO8601DateFormatter().string(from: date)
  }

  private static func window(
    _ provider: String,
    _ type: String,
    used: Double,
    resetsIn seconds: TimeInterval,
    duration: TimeInterval,
    account: String,
    label: String? = nil
  ) -> MobileUsageQuotaWindow {
    MobileUsageQuotaWindow(
      provider: provider,
      windowType: type,
      label: label,
      percentUsed: used,
      resetsAt: iso(Date().addingTimeInterval(seconds)),
      resetsInMs: seconds * 1000,
      windowDurationMs: duration * 1000,
      accountId: account
    )
  }

  static func quotaSnapshot() -> MobileUsageQuotaSnapshot {
    let fiveHours: TimeInterval = 5 * 3_600
    let week: TimeInterval = 7 * 86_400
    let machine = [MobileUsageAccountMachine(machineKey: "mac", label: "Arul's MacBook Pro", checkedAt: iso(Date()))]
    return MobileUsageQuotaSnapshot(
      windows: [
        window("claude", "five_hour", used: 54, resetsIn: 1 * 3_600 + 49 * 60, duration: fiveHours, account: "claude-personal"),
        window("claude", "weekly", used: 31, resetsIn: 3 * 86_400 + 5 * 3_600, duration: week, account: "claude-personal"),
        window("claude", "five_hour", used: 12, resetsIn: 3 * 3_600 + 10 * 60, duration: fiveHours, account: "claude-work"),
        window("claude", "weekly", used: 78, resetsIn: 1 * 86_400 + 2 * 3_600, duration: week, account: "claude-work"),
        window("codex", "five_hour", used: 22, resetsIn: 4 * 3_600 + 2 * 60, duration: fiveHours, account: "codex-personal"),
        window("codex", "weekly", used: 93, resetsIn: 2 * 86_400 + 7 * 3_600, duration: week, account: "codex-personal"),
        // Antigravity meters Gemini and Claude/GPT separately: four windows,
        // each named by its bucket (`UsageWindow.label`).
        window("antigravity", "weekly", used: 90.1, resetsIn: 1 * 86_400 + 14 * 3_600, duration: week, account: "antigravity-local", label: "Weekly · Gemini"),
        window("antigravity", "five_hour", used: 2.7, resetsIn: 3 * 3_600 + 56 * 60, duration: fiveHours, account: "antigravity-local", label: "5-hour · Gemini"),
        window("antigravity", "weekly", used: 0, resetsIn: week, duration: week, account: "antigravity-local", label: "Weekly · Claude & GPT"),
        window("antigravity", "five_hour", used: 0, resetsIn: fiveHours, duration: fiveHours, account: "antigravity-local", label: "5-hour · Claude & GPT"),
        window("grok", "weekly", used: 17.640581279898907, resetsIn: 4 * 86_400 + 17 * 3_600, duration: week, account: "grok-local"),
      ],
      accounts: [
        MobileUsageAccount(id: "claude-personal", provider: "claude", email: "arul@example.com", plan: "Claude Max", machines: machine, url: "https://claude.ai/settings/usage"),
        MobileUsageAccount(id: "claude-work", provider: "claude", email: "ada@work.example", plan: "Claude Team", machines: machine, url: "https://claude.ai/settings/usage"),
        MobileUsageAccount(id: "codex-personal", provider: "codex", email: "arul@example.com", plan: "ChatGPT Pro", machines: machine, url: "https://chatgpt.com/codex/settings/usage"),
        MobileUsageAccount(id: "antigravity-local", provider: "antigravity", email: "arul@example.com", plan: "Antigravity Starter Quota", machines: machine, url: "https://one.google.com/ai/credits"),
        MobileUsageAccount(id: "grok-local", provider: "grok", email: "ada.lovelace@example.com", plan: "Ultra", machines: machine, url: "https://grok.com?_s=usage"),
      ],
      providerStatus: [
        "claude": MobileUsageProviderStatus(state: "ok", lastSuccessAt: iso(Date()), source: "oauth", updatedAt: iso(Date()), accountUrl: "https://claude.ai/settings/usage"),
        "codex": MobileUsageProviderStatus(state: "ok", lastSuccessAt: iso(Date()), source: "oauth", updatedAt: iso(Date()), accountUrl: "https://chatgpt.com/codex/settings/usage"),
        "antigravity": MobileUsageProviderStatus(state: "ok", lastSuccessAt: iso(Date()), source: "cli", updatedAt: iso(Date()), accountUrl: "https://one.google.com/ai/credits"),
        "grok": MobileUsageProviderStatus(state: "ok", lastSuccessAt: iso(Date()), source: "cli", updatedAt: iso(Date()), accountUrl: "https://grok.com?_s=usage"),
      ],
      lastPolledAt: iso(Date().addingTimeInterval(-40)),
      errors: [],
      spendControlReached: false,
      providerMessages: [MobileUsageProviderMessage(provider: "grok", id: "grok-pay-as-you-go", message: "$4.20 pay-as-you-go used")]
    )
  }

  /// `-adeUsageFixtureDays <n>`: a short history (a new install), one client.
  static func stats() -> MobileAdeUsageStats? {
    let calendar = Calendar(identifier: .gregorian)
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyy-MM-dd"
    let fixtureDays = UserDefaults.standard.integer(forKey: "adeUsageFixtureDays")
    let sparse = fixtureDays > 0
    var daily: [[String: Any]] = []
    for offset in stride(from: (sparse ? fixtureDays : 70) - 1, through: 0, by: -1) {
      guard let day = calendar.date(byAdding: .day, value: -offset, to: Date()) else { continue }
      let seed = (offset * 37 + 11) % 100
      let quiet = seed < 18
      let input = quiet ? 0 : 40_000 + seed * 5_200
      let output = quiet ? 0 : 12_000 + seed * 1_700
      let cached = quiet ? 0 : 180_000 + seed * 21_000
      daily.append([
        "date": formatter.string(from: day),
        "inputTokens": input,
        "outputTokens": output,
        "cachedTokens": cached,
        "totalTokens": input + output + cached,
        "sessions": quiet ? 0 : 1 + seed % 6,
        "interactions": quiet ? 0 : 4 + seed % 30,
        "commits": quiet ? 0 : seed % 5,
        "insertions": quiet ? 0 : 60 + seed * 9,
        "deletions": quiet ? 0 : 20 + seed * 4,
        "filesChanged": quiet ? 0 : 2 + seed % 12,
      ])
    }
    let activeDaily = daily.filter { ($0["totalTokens"] as? Int ?? 0) > 0 }
    let summary: [String: Any] = sparse
      ? [
        "totalTokens": activeDaily.reduce(0) { $0 + ($1["totalTokens"] as? Int ?? 0) },
        "chatSessions": activeDaily.reduce(0) { $0 + ($1["sessions"] as? Int ?? 0) },
        "terminalSessions": 0,
        "activeDays": activeDaily.count,
        "totalInteractions": activeDaily.reduce(0) { $0 + ($1["interactions"] as? Int ?? 0) },
      ]
      : [
        "totalTokens": 48_200_000,
        "chatSessions": 212,
        "terminalSessions": 41,
        "activeDays": 57,
        "totalInteractions": 1_930,
      ]
    let payload: [String: Any] = [
      "generatedAt": iso(Date()),
      "summary": summary,
      "clients": sparse
        ? [["client": "desktop", "interactions": 46, "activeDays": activeDaily.count, "sessions": 5]]
        : [
          ["client": "desktop", "interactions": 1_240, "activeDays": 55, "sessions": 180],
          ["client": "mobile", "interactions": 410, "activeDays": 31, "sessions": 52],
          ["client": "cli", "interactions": 280, "activeDays": 18, "sessions": 21],
        ],
      "daily": daily,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
    return try? JSONDecoder().decode(MobileAdeUsageStats.self, from: data)
  }
}

/// The Hub composer floating over a list, for `-adePreviewScreen hub-composer`.
struct HubComposerPreviewHost: View {
  @State private var expanded = ProcessInfo.processInfo.arguments.contains("-adePreviewFocusComposer")

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          ForEach(0..<14, id: \.self) { index in
            VStack(alignment: .leading, spacing: 4) {
              Text(["Glass composer", "Usage panel port", "Lane picker bubble", "Hub drawer"][index % 4])
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
              Text("Claude Opus 5 · \(index + 2)m ago")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ADEColor.cardBackground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
          }
        }
        .padding(16)
      }
      .adeScreenBackground()
      .navigationTitle("Hub")
      .safeAreaInset(edge: .bottom, spacing: 0) {
        HubInlineComposer(expanded: $expanded, onCreated: { _ in })
      }
    }
  }
}
#endif

#if DEBUG
/// `apple-plan-*`: the real chat with an Apple plan card open
/// (`WorkApplePlanCardFixtures`), through the real parser and strip.
struct WorkApplePlanCardPreview: View {
  let variant: String
  let expired: Bool

  /// `picked`: the place the person has already tapped.
  init(variant: String, expired: Bool = false, picked: String? = nil) {
    self.variant = variant
    self.expired = expired
    guard let picked, let planId = WorkApplePlanCardFixtures.card(variant)["planId"] as? String else { return }
    let key = WorkApplePlanPicks.key(requestId: "apple-plan-1", planId: planId)
    if WorkApplePlanPicks.kept[key] == nil { WorkApplePlanPicks.kept[key] = .init(optionId: picked, remember: nil) }
  }

  var body: some View {
    let (question, detail) = WorkApplePlanCardFixtures.detailText(variant)
    let transcript = [
      WorkPreviewData.envelope(sequence: 1, event: .userMessage(text: "Let me try the app.", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      WorkPreviewData.envelope(sequence: 2, event: .assistantText(text: "It builds. Pick where you want it.", turnId: "turn-1", itemId: "a1")),
      WorkPreviewData.envelope(sequence: 3, event: .approvalRequest(description: question, detail: detail, itemId: "apple-plan-1", turnId: "turn-1")),
    ]
    let error = expired ? "These options have expired. That choice isn't available any more." : nil
    var chatView = workPreviewChatSessionView(transcript: transcript, provider: "claude", artifacts: [], errorMessage: error)
    if error != nil { chatView.errorNoticeTitle = workCardAnswerErrorTitle }
    chatView.onSteerPlainText = { _ in true }
    return NavigationStack { chatView }
  }
}

#Preview("Apple plan - simulator model") {
  WorkApplePlanCardPreview(variant: "sim-model")
}

#Preview("Apple plan - choose a simulator model") {
  WorkApplePlanCardPreview(variant: "sim-model-choose")
}
#endif

#if DEBUG
/// `device-pick-*`: the small line in the real chat, its Change sheet, and
/// what a closed card leaves.
struct WorkDevicePickPreview: View {
  let transcript: [WorkChatEnvelope]

  /// Each row a minute after the last: a card's place in the chat is its time.
  private static func row(_ sequence: Int, event: WorkChatEvent) -> WorkChatEnvelope {
    WorkChatEnvelope(sessionId: WorkPreviewData.chatSummary.sessionId, timestamp: WorkPreviewData.iso(minutesAgo: 10 - sequence), sequence: sequence, event: event)
  }

  init(change: Bool = false, closed: Bool = false) {
    WorkDevicePickFixtures.panel = WorkDevicePickFixtures.samplePanel()
    WorkDevicePickFixtures.opensChange = change
    let (question, detail) = WorkApplePlanCardFixtures.detailText("where")
    let ask = Self.row(1, event: .userMessage(text: "Show me the sign-in screen.", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true))
    transcript = closed ? [
      ask,
      Self.row(2, event: .approvalRequest(description: question, detail: detail, itemId: "where-1", turnId: "turn-1")),
      Self.row(3, event: .pendingInputResolved(itemId: "where-1", resolution: "cancelled", turnId: "turn-1")),
      Self.row(4, event: .assistantText(text: "The code is done. I'll open it on an iPhone once you pick a place.", turnId: "turn-1", itemId: "a1")),
    ] : [
      ask,
      Self.row(2, event: .adeCard(WorkDevicePickFixtures.movedLine)),
      Self.row(3, event: .assistantText(text: "It's up on the cloud iPhone.", turnId: "turn-1", itemId: "a1")),
      Self.row(4, event: .userMessage(text: "Use my Mac Studio from now on.", attachments: nil, turnId: "turn-2", steerId: nil, deliveryState: nil, processed: true)),
      Self.row(5, event: .adeCard(WorkDevicePickFixtures.currentLine)),
      Self.row(6, event: .assistantText(text: "Moved over. The sign-in screen is open on your Mac Studio.", turnId: "turn-2", itemId: "a2")),
    ]
  }

  var body: some View {
    NavigationStack { workPreviewChatSessionView(transcript: transcript, artifacts: [], errorMessage: nil) }
  }
}
#endif

#if DEBUG
/// `apple-plan-link`: the links a computer posts back after a plan card was
/// answered on this iPhone, decoded through the real `ade_card` path.
struct WorkApplePhoneLinkPreview: View {
  private static func card(_ json: String) -> WorkAdeCardModel {
    let payload = (try? JSONDecoder().decode(AgentChatAdeCardPayload.self, from: Data(json.utf8))) ?? .empty
    return makeWorkAdeCardModel(from: payload)
  }

  var body: some View {
    let install = Self.card(#"{"cardId":"apple-phone-link:install_link:mock-1","variant":"apple_phone_link","state":"terminal","title":"Pulse is ready","subtitle":"Opens in your browser to install.","phoneLink":{"kind":"install_link","url":"https://appdrop.app/d/pulse42","version":"1.2"},"actions":[{"id":"open_on_phone","label":"Open install link","kind":"primary"}],"fallbackText":"Pulse is ready to install: https://appdrop.app/d/pulse42"}"#)
    let expo = Self.card(#"{"cardId":"apple-phone-link:expo_go:mock-2","variant":"apple_phone_link","state":"terminal","title":"Pulse is ready","subtitle":"Tap to open it in Expo Go.","phoneLink":{"kind":"expo_go","laneId":"lane-preview-1","expiresAt":"2099-01-01T00:00:00Z"},"actions":[{"id":"open_on_phone","label":"Open on this iPhone","kind":"primary"}],"fallbackText":"Your preview is ready in Expo Go. Open it from DAEX on your iPhone."}"#)
    let watch = Self.card(#"{"cardId":"apple-phone-link:simulator:mock-3","variant":"apple_phone_link","state":"terminal","title":"Pulse is running","subtitle":"Live from your Mac. Nothing to install.","phoneLink":{"kind":"simulator","laneId":"lane-preview-1"},"actions":[{"id":"open_on_phone","label":"Watch on this iPhone","kind":"primary"}],"fallbackText":"Pulse is running on this Mac's simulator. Watch it live in DAEX on your iPhone."}"#)
    let transcript = [
      WorkPreviewData.envelope(sequence: 1, event: .userMessage(text: "Put it on my phone.", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      WorkPreviewData.envelope(sequence: 2, event: .assistantText(text: "Building the install link now.", turnId: "turn-1", itemId: "a1")),
      WorkPreviewData.envelope(sequence: 3, event: .adeCard(install)),
      WorkPreviewData.envelope(sequence: 4, event: .assistantText(text: "The Expo preview is up too.", turnId: "turn-1", itemId: "a2")),
      WorkPreviewData.envelope(sequence: 5, event: .adeCard(expo)),
      WorkPreviewData.envelope(sequence: 6, event: .assistantText(text: "It’s running on your Mac’s simulator.", turnId: "turn-1", itemId: "a3")),
      WorkPreviewData.envelope(sequence: 7, event: .adeCard(watch)),
    ]
    return NavigationStack { workPreviewChatSessionView(transcript: transcript, artifacts: [], errorMessage: nil) }
      .environment(\.workWatchSimulator, { _ in })
  }
}
#endif

#if DEBUG
/// `card-answer-error-*`: the real chat with an MCP app's tool card and the
/// error a refused answer raised. The error shown is the one the destination
/// keeps (`workCardIsOpen`), so the closed card shows no error.
struct WorkCardAnswerErrorPreview: View {
  let closed: Bool

  private static let itemId = "mcp-app-tool-1"

  private var transcript: [WorkChatEnvelope] {
    var rows = [
      WorkPreviewData.envelope(sequence: 1, event: .userMessage(text: "Put the new tagline on the launch.", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: true)),
      WorkPreviewData.envelope(sequence: 2, event: .assistantText(text: "Here is the preview. Press Apply change in it to put it on the launch.", turnId: "turn-1", itemId: "a1")),
      WorkPreviewData.envelope(sequence: 3, event: .structuredQuestion(
        question: "The producthunt app wants to run update_launch. The server does not mark this tool as read-only, so it may change something.",
        options: [
          WorkPendingQuestionOption(label: "Allow once", value: "allow", description: nil),
          WorkPendingQuestionOption(label: "Always allow", value: "always", description: nil),
          WorkPendingQuestionOption(label: "Don't allow", value: "deny", description: nil),
        ],
        itemId: Self.itemId,
        turnId: nil
      )),
    ]
    if closed {
      rows.append(WorkPreviewData.envelope(sequence: 4, event: .pendingInputResolved(itemId: Self.itemId, resolution: "cancelled", turnId: nil)))
    }
    return rows
  }

  var body: some View {
    let transcript = transcript
    let error = WorkCardAnswerError(
      itemId: Self.itemId,
      message: "\(Brand.name) on that computer is too old to take your answer to this card. Update it, then answer again."
    )
    let shown = workCardIsOpen(error.itemId, transcript: transcript, hostPendingInputItemId: nil) ? error.message : nil
    var chatView = workPreviewChatSessionView(transcript: transcript, artifacts: [], errorMessage: shown)
    if shown != nil { chatView.errorNoticeTitle = workCardAnswerErrorTitle }
    return NavigationStack { chatView }
  }
}
#endif


#if DEBUG
/// `-adePreviewScreen agent-cards`: the MCP agent cards over fixtures.
private struct WorkAgentCardPreviewGallery: View {
  private let link = WorkAgentCardModel(
    kind: .link,
    headline: "linear wants you to sign in",
    detail: "Sign in to Linear so the agent can read your issues.",
    serverName: "linear",
    linkURL: "https://linear.app/oauth/authorize?client_id=abc&state=xyz",
    linkHost: "linear.app",
    linkOpenable: true,
    retriesOnAccept: true
  )
  private let blocked = WorkAgentCardModel(
    kind: .link,
    headline: "files wants you to sign in",
    detail: nil,
    serverName: "files",
    linkURL: "file:///etc/passwd",
    linkHost: "file",
    linkOpenable: false
  )
  private let approve = WorkAgentCardModel(
    kind: .approve,
    headline: "Codex wants to use create_issue in Linear",
    detail: "The agent wants to file an issue in Linear.",
    serverName: "linear",
    subjectVerbatim: "create_issue {\"title\": \"Fix login\", \"team\": \"ENG\"}",
    allowForChatLabel: "Allow for this chat",
    about: WorkApprovalAbout(kind: .app)
  )

  private let command = WorkAgentCardModel(
    kind: .approve,
    headline: "Claude wants to run a command that deletes files",
    detail: nil,
    serverName: nil,
    subjectVerbatim: "npm test -- --watch=false\rrm -rf build",
    allowForChatLabel: "Allow this command for this chat",
    subjectLabel: "npm test -- --watch=false rm -rf build",
    about: WorkApprovalAbout(kind: .delete)
  )

  /// An Antigravity subagent waits 60 s (`WorkAgentCardTimeLimit`).
  private func timed(elapsed: TimeInterval) -> WorkAgentCardModel {
    WorkAgentCardModel(
      kind: .approve,
      headline: "Antigravity wants to run a command",
      detail: nil,
      serverName: nil,
      subjectVerbatim: "npm run test -- --coverage",
      allowForChatLabel: "Allow this command for this chat",
      subjectLabel: "npm run test -- --coverage",
      timeLimit: WorkAgentCardTimeLimit(askedAt: Date().addingTimeInterval(-elapsed), waits: 60, runsCommand: true),
      about: WorkApprovalAbout(kind: .command, label: "npm")
    )
  }

  /// Copilot explains a long command itself (`commandSummary`).
  private let copilotSummary = WorkAgentCardModel(
    kind: .approve,
    headline: "Copilot wants to run a command that deletes files",
    detail: nil,
    serverName: nil,
    subjectVerbatim: "rm -rf dist coverage .turbo && npm ci --prefer-offline --no-audit && NODE_ENV=production npm run build -- --mode staging && find dist -name '*.map' -delete && aws s3 sync dist s3://acme-staging-web --delete",
    allowForChatLabel: "Allow these commands for this chat",
    choices: [],
    denyNote: true,
    summary: WorkAgentCardCommandSummary(
      label: "Copilot's summary",
      text: "Deletes the build and coverage folders, installs the packages again, then builds the app and uploads it to the staging bucket."
    ),
    about: WorkApprovalAbout(kind: .delete)
  )

  /// Claude's approval: Deny takes a typed reason.
  private let claudeDeny = WorkAgentCardModel(
    kind: .approve,
    headline: "Claude wants to run a command that deletes files",
    detail: nil,
    serverName: nil,
    subjectVerbatim: "rm -rf build",
    allowForChatLabel: "Allow this command for this chat",
    subjectLabel: "rm -rf build",
    choices: [],
    denyNote: true,
    about: WorkApprovalAbout(kind: .delete)
  )

  /// An ACP agent's own extra choice (Reject always) beside the plain answers.
  private let acpChoices = WorkAgentCardModel(
    kind: .approve,
    headline: "Grok wants to change a file",
    detail: nil,
    serverName: nil,
    subjectVerbatim: "src/index.ts",
    allowForChatLabel: "Allow edit for this chat",
    subjectLabel: "src/index.ts",
    choices: [WorkAgentCardChoice(label: "Reject always", value: "reject-always", decision: .decline)],
    choiceQuestionId: "decision",
    about: WorkApprovalAbout(kind: .edit, label: "index.ts")
  )

  /// The other drawings, one short card each.
  private static func short(_ headline: String, _ kind: WorkApprovalAbout.Kind, _ label: String? = nil, server: String? = nil, subject: String? = nil) -> WorkAgentCardModel {
    WorkAgentCardModel(kind: .approve, headline: headline, detail: nil, serverName: server, subjectVerbatim: subject, about: WorkApprovalAbout(kind: kind, label: label))
  }
  private let shorts: [(provider: String, card: WorkAgentCardModel)] = [
    ("copilot", short("Copilot wants to run a command", .command, "npm", subject: "npm test")),
    ("claude", short("Claude wants to use create_issue in Linear", .app, server: "linear", subject: "Checkout fails on Safari")),
    ("opencode", short("OpenCode wants to work in another folder", .folder, "Designs", subject: "/Users/sam/Designs")),
    ("claude", short("Claude wants to open a web page", .web, "docs.stripe.com", subject: "https://docs.stripe.com/payments/checkout")),
    ("grok", short("Grok Build wants to delete a file", .delete, "old-cart.ts", subject: "src/checkout/old-cart.ts")),
    ("copilot", short("Copilot wants to read a file", .read, "notes.md", subject: "/Users/sam/notes.md")),
    ("codex", short("Codex wants to control your computer", .screen, server: "computer_use", subject: "Click Save in Figma.")),
    ("devin", short("Devin needs your OK", .agent, subject: "Restart the preview server")),
  ]

  var body: some View {
    ScrollView {
      VStack(spacing: 14) {
        WorkAgentCardStrip(itemId: "time-waits", card: timed(elapsed: 5), subagentName: "Test Runner", busy: false, fallbackProvider: "antigravity") { _ in }
        WorkAgentCardStrip(itemId: "time-ending", card: timed(elapsed: 46), subagentName: "Test Runner", busy: false, fallbackProvider: "antigravity") { _ in }
        WorkAgentCardStrip(
          itemId: "timed-out",
          card: timed(elapsed: 60),
          subagentName: "Test Runner",
          busy: false,
          fallbackProvider: "antigravity",
          timedOut: WorkAgentCardStrip.TimedOutActions(retry: {}, dismiss: {})
        ) { _ in }
        ForEach(Array(shorts.enumerated()), id: \.offset) { index, entry in
          WorkAgentCardStrip(itemId: "short-\(index)", card: entry.card, busy: false, fallbackProvider: entry.provider) { _ in }
        }
        WorkAgentCardStrip(
          itemId: "copilot-summary",
          card: copilotSummary,
          prose: "Allow Copilot to run:\n\(copilotSummary.subjectVerbatim ?? "")",
          busy: false,
          fallbackProvider: "copilot",
          onAnswer: { _, _, _ in }
        ) { _ in }
        WorkAgentCardStrip(
          itemId: "claude-deny",
          card: claudeDeny,
          busy: false,
          fallbackProvider: "claude",
          onAnswer: { _, _, _ in }
        ) { _ in }
        WorkAgentCardStrip(
          itemId: "acp-choices",
          card: acpChoices,
          busy: false,
          fallbackProvider: "grok",
          onAnswer: { _, _, _ in }
        ) { _ in }
        WorkAgentCardStrip(itemId: "link", card: link, busy: false, fallbackProvider: "claude") { _ in }
        WorkAgentCardStrip(itemId: "blocked", card: blocked, busy: false, fallbackProvider: "codex") { _ in }
        WorkAgentCardStrip(itemId: "approve", card: approve, busy: false, fallbackProvider: "codex") { _ in }
        WorkAgentCardStrip(
          itemId: "command",
          card: command,
          prose: "Run the test suite once.",
          subagentName: "Reviewer",
          busy: false,
          fallbackProvider: "claude"
        ) { _ in }
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
  }
}
#endif

#if DEBUG
/// `-adePreviewScreen agent-cards-contrast`: one approve card per provider
/// accent, in light then dark, so a pale or near-black accent's buttons are
/// checked in both (`WorkAgentCardColor`).
private struct WorkAgentCardContrastGallery: View {
  private let card = WorkAgentCardModel(
    kind: .approve,
    headline: "Codex wants to run a command",
    detail: nil,
    serverName: nil,
    subjectVerbatim: "npm test",
    allowForChatLabel: "Allow this command for this chat",
    subjectLabel: "npm test",
    about: WorkApprovalAbout(kind: .command, label: "npm")
  )

  private func cards(_ scheme: ColorScheme) -> some View {
    VStack(spacing: 8) {
      ForEach(["codex", "grok", "claude"], id: \.self) { provider in
        WorkAgentCardStrip(itemId: provider, card: card, busy: false, fallbackProvider: provider) { _ in }
      }
    }
    .padding(10)
    .background(ADEColor.pageBackground)
    .environment(\.colorScheme, scheme)
  }

  var body: some View {
    ScrollView {
      VStack(spacing: 0) {
        cards(.light)
        cards(.dark)
      }
    }
    .ignoresSafeArea(edges: .bottom)
  }
}
#endif

#if DEBUG
/// `-adePreviewScreen turn-health`: the turn-health card's states over fixtures.
private struct WorkTurnHealthPreviewGallery: View {
  private static func quiet(
    _ id: String,
    provider: String,
    reason: String = "no_progress",
    options: [String],
    body: String,
    receipt: WorkCodexRecoveryReceipt? = nil
  ) -> WorkEventCardModel {
    WorkEventCardModel(
      id: id,
      kind: "codexRecovery",
      title: "Recovery",
      icon: "hourglass",
      tint: .warning,
      timestamp: "2026-12-07T12:10:00.000Z",
      body: body,
      bullets: [],
      metadata: [],
      recoveryOptions: options,
      recoveryTurnId: "turn-\(id)",
      recoverySessionId: "chat-1",
      recoveryContext: WorkCodexStallContext(
        reason: reason,
        detectedAt: "2026-12-07T12:10:00.000Z",
        turnStartedAt: "2026-12-07T12:00:00.000Z",
        lastProgressAt: "2026-12-07T12:05:00.000Z",
        automaticRecoveryAttempted: false,
        provider: provider,
        providerNeutral: true
      ),
      recoveryReceipt: receipt
    )
  }

  private static func resume(_ id: String, reason: String, receipt: WorkCodexRecoveryReceipt? = nil) -> WorkEventCardModel {
    WorkEventCardModel(
      id: id,
      kind: "codexRecovery",
      title: "Recovery",
      icon: "arrow.clockwise",
      tint: .accent,
      timestamp: "2026-12-07T12:10:00.000Z",
      body: WorkAgentCardLabels.resumeDetail,
      bullets: [],
      metadata: [],
      recoveryOptions: ["resume_turn"],
      recoveryTurnId: "turn-\(id)",
      recoverySessionId: "chat-1",
      recoveryContext: WorkCodexStallContext(
        reason: "resumable",
        detectedAt: "2026-12-07T12:10:00.000Z",
        turnStartedAt: nil,
        lastProgressAt: nil,
        automaticRecoveryAttempted: false,
        provider: "grok",
        providerNeutral: true,
        resumableReason: reason
      ),
      recoveryReceipt: receipt
    )
  }

  private static let modelLabels = ["grok": "Grok 4.6.5", "codex": "GPT-5.6 Sol", "claude": "Claude Haiku 5.5"]

  private let cards: [WorkEventCardModel] = [
    Self.resume("resume", reason: "stopped"),
    Self.resume("resuming", reason: "worker_exit", receipt: WorkCodexRecoveryReceipt(
      action: "resume_turn", state: "recovering", automatic: false, at: "2026-12-07T12:11:00.000Z", provider: "grok", providerNeutral: true
    )),
    Self.quiet("grok", provider: "grok", options: ["wait", "restart_resume_thread"],
          body: "Grok Build hasn't answered in 5 minutes. Restart Grok Build, or keep waiting."),
    Self.quiet("codex", provider: "codex", reason: "no_output", options: ["wait", "restart_resume_thread", "steer", "interrupt_retry_same_thread"],
          body: "Codex hasn't answered in 2 minutes. Restart Codex, or keep waiting."),
    Self.quiet("failed", provider: "claude", options: ["wait", "restart_resume_thread"],
          body: "Claude hasn't answered in 10 minutes. Restart Claude, or keep waiting.",
          receipt: WorkCodexRecoveryReceipt(
            action: "restart_resume", state: "failed", automatic: false, at: "2026-12-07T12:11:00.000Z",
            provider: "claude", providerNeutral: true, message: "Claude couldn't start: the CLI exited."
          )),
  ]

  var body: some View {
    ScrollView {
      VStack(spacing: 14) {
        ForEach(cards, id: \.id) { card in
          WorkTurnHealthCardView(
            card: card,
            sessionId: "chat-1",
            enabled: true,
            modelLabel: Self.modelLabels[card.recoveryContext?.provider ?? ""]
          ) { _, _, _ in "" }
        }
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
  }
}
#endif

#if DEBUG
/// `-adePreviewScreen tool-handoff-card`: the `tool_handoff` card in each
/// state, decoded from the wire shape the brain sends (`buildToolHoldCard`).
private struct WorkToolHandoffCardsPreviewHost: View {
  private static func iso(minutesAgo: Double) -> String {
    ISO8601DateFormatter().string(from: Date().addingTimeInterval(-minutesAgo * 60))
  }

  private static func card(_ id: String, state: String, title: String, hold: [String: Any]) -> WorkAdeCardModel? {
    let payload: [String: Any] = [
      "cardId": "tool-hold:\(id)",
      "variant": "tool_handoff",
      "state": state,
      "title": title,
      "fallbackText": title,
      "toolHold": hold,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let decoded = try? JSONDecoder().decode(AgentChatAdeCardPayload.self, from: data) else { return nil }
    return makeWorkAdeCardModel(from: decoded)
  }

  private let cards: [WorkAdeCardModel] = [
    Self.card("waiting", state: "live", title: "The agent handed you the screen", hold: [
      "holdId": "hold-waiting", "kind": "screen", "origin": "agent", "phase": "waiting",
      "reason": "Sign in to the App Store Connect account, then hand it back.",
      "laneId": "preview-lane-glass", "startedAt": Self.iso(minutesAgo: 1), "expiresAt": Self.iso(minutesAgo: -14),
    ]),
    // A long address must wrap at its "/", and never push the button aside.
    Self.card("waiting-url", state: "live", title: "The agent handed you the browser", hold: [
      "holdId": "hold-waiting-url", "kind": "browser", "origin": "agent", "phase": "waiting",
      "reason": "Sign in at https://the-internet.herokuapp.com/login so I can continue",
      "laneId": "preview-lane-glass", "startedAt": Self.iso(minutesAgo: 0.2), "expiresAt": Self.iso(minutesAgo: -14),
    ]),
    Self.card("held-reason", state: "live", title: "You have the browser", hold: [
      "holdId": "hold-held-reason", "kind": "browser", "origin": "agent", "phase": "held",
      "reason": "Sign in at https://the-internet.herokuapp.com/login so I can continue",
      "laneId": "preview-lane-glass", "startedAt": Self.iso(minutesAgo: 2), "takenAt": Self.iso(minutesAgo: 1),
      "expiresAt": Self.iso(minutesAgo: -27),
    ]),
    Self.card("held", state: "live", title: "You have the iOS Simulator", hold: [
      "holdId": "hold-held", "kind": "ios", "origin": "person", "phase": "held",
      "laneId": "preview-lane-glass", "startedAt": Self.iso(minutesAgo: 3), "takenAt": Self.iso(minutesAgo: 3),
      "expiresAt": Self.iso(minutesAgo: -27),
    ]),
    Self.card("back", state: "terminal", title: "Browser handed back", hold: [
      "holdId": "hold-back", "kind": "browser", "origin": "agent", "phase": "ended",
      "reason": "Approve the OAuth consent screen.", "startedAt": Self.iso(minutesAgo: 9),
      "takenAt": Self.iso(minutesAgo: 8), "endedBy": "hand-back", "note": "Approved, and I picked the work account.",
    ]),
    Self.card("timeout", state: "terminal", title: "Android emulator went back to the agent", hold: [
      "holdId": "hold-timeout", "kind": "android", "origin": "agent", "phase": "ended",
      "startedAt": Self.iso(minutesAgo: 20), "endedBy": "timeout",
    ]),
    Self.card("released", state: "terminal", title: "Screen is the agent's again", hold: [
      "holdId": "hold-released", "kind": "screen", "origin": "person", "phase": "ended",
      "startedAt": Self.iso(minutesAgo: 6), "takenAt": Self.iso(minutesAgo: 6), "endedBy": "released",
    ]),
  ].compactMap { $0 }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        ForEach(cards) { card in
          WorkToolHandoffCard(card: card, sessionId: workPreviewChatSessionId)
        }
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    // The phone can open these tools, so the held cards show both buttons.
    .environment(\.workHeldTools, WorkHeldTools(kinds: ["browser", "screen", "ios", "android"]))
    .environment(\.ctoBotAvatar, CtoBotAvatarContext(name: "Release Scout", look: BotLook(animal: .fox, color: .orange, skin: .natural), cloudHome: false, homeOffline: false))
  }
}
#endif

#if DEBUG
/// `cloud-lane-states`: the real `CloudLaneStateCard`s `CloudLaneStatusSheet`
/// shows when it can't show the computer's card, in the sheet's own frame
/// (title, padding, width). Their actions do nothing here.
private struct CloudLaneStatesPreviewHost: View {
  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          CloudLaneStateCard(kind: .wakeFailed(SyncService.cloudWakeTimeoutMessage(name: "cloud-lane-1", wait: .seconds(150)))) {}
          CloudLaneStateCard(kind: .refused("Too many of your computers are awake at once. Put one you aren't using to sleep, then try again.")) {}
          CloudLaneStateCard(kind: .deleted) {}
          CloudLaneStateCard(kind: .offline) {}
        }
        .padding(16)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("\(Brand.cloudName) computer")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) {}
            .accessibilityLabel("Close")
        }
      }
    }
  }
}

/// `cloud-iphone-booting`: the real live viewer over a decoded `cloudPhone.status`
/// of a phone that starts while an app builds for it.
private struct CloudIphoneBootPreviewHost: View {
  private static let answer = #"{"access":"on","supported":true,"phone":{"id":"preview-boot","state":"starting","device":"iphone"},"toolchains":[{"xcode":"27.2","sdk":"iOS 27.2","buildsBeforePhone":true}],"build":{"tool":"app_run","seconds":42,"line":"Compiling Swift source files (18/24): ContentView.swift","logLink":null}}"#

  var body: some View {
    if let status = try? JSONDecoder().decode(CloudIphoneStatus.self, from: Data(Self.answer.utf8)) {
      CloudIphoneLiveViewer(
        laneId: WorkProofPreviewData.laneId,
        sessionId: "preview-cloud-iphone",
        initialStatus: status,
        syncService: WorkPreviewData.syncService,
        previewStatus: status
      )
    }
  }
}

/// `cloud-iphone-idle-*`: the real `CloudIphoneSheet`, presented as the chat
/// presents it, over a model seeded with one decoded `cloudPhone.status`
/// answer. No machine or account is read.
private struct CloudIphoneIdlePreviewHost: View {
  /// The status answer's `phone`, as the brain sends it. `@UP`, `@PERSON`,
  /// `@EARLIER` and `@EARLIER_END` become times relative to now.
  let phone: String
  /// More of the status answer's fields, each after a leading comma.
  var extra = ""

  @State private var model: CloudIphoneModel?

  var body: some View {
    ADEColor.pageBackground
      .ignoresSafeArea()
      .sheet(isPresented: Binding(get: { model != nil }, set: { _ in })) {
        if let model {
          CloudIphoneSheet(previewModel: model, syncService: WorkPreviewData.syncService)
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
      }
      .task {
        let now = Date().timeIntervalSince1970 * 1000
        let json = #"{"access":"on","supported":true,"capabilities":["screenshot","tap","type"],"minutes":{"included":300,"used":42,"left":258},"phone":\#(phone)\#(extra)}"#
          .replacingOccurrences(of: "@UP", with: String(Int(now - 840_000)))
          .replacingOccurrences(of: "@PERSON", with: String(Int(now - 40_000)))
          .replacingOccurrences(of: "@EARLIER_END", with: String(Int(now - 7_200_000)))
          .replacingOccurrences(of: "@EARLIER", with: String(Int(now - 8_520_000)))
        guard let status = try? JSONDecoder().decode(CloudIphoneStatus.self, from: Data(json.utf8)) else { return }
        let seeded = CloudIphoneModel(sessionId: "preview-cloud-iphone", syncService: WorkPreviewData.syncService)
        seeded.seedPreview(status)
        model = seeded
      }
  }
}

/// Helper that seeds `AccountCloudStore.shared` with the full 10-model DAEX Free Models
/// catalog (7 Free-plan including 3 Unlimited + 3 Plus upgrades) for DEBUG preview harnesses.
@MainActor
private func seedDaexFreeModelsPreviewAccount(leftPercent: Int = 78) -> CloudFreeModelsState {
  let resetMs = workAdeFreeNextReset(after: Date()).timeIntervalSince1970 * 1000
  let noBarIds = [
    "opencode/ade-free/glm-5.3-flash",
    "opencode/ade-free/deepseek-v4.1-flash-1214",
    "opencode/ade-free/deepseek-v4.1-flash",
  ]
  let freeIds = noBarIds + [
    "opencode/ade-free/muse-ember-1.1",
    "opencode/ade-free/minimax-m3.1-flash",
    "opencode/ade-free/gpt-6-luna",
    "opencode/ade-free/claude-haiku-5-5",
  ]
  let upgradeIds = [
    "opencode/ade-free/particle-1",
    "opencode/ade-free/gpt-6.1-terra",
    "opencode/ade-free/gpt-6.2-sol",
  ]
  let freeState = CloudFreeModelsState(
    modelIds: freeIds,
    available: true,
    consent: "granted",
    format: .abovePrompt,
    test: false,
    usage: CloudFreeModelsUsage(leftPercent: leftPercent, resetsAt: resetMs),
    noBarModelIds: noBarIds,
    upgradeModelIds: upgradeIds
  )
  let baseJSON = #"{"plan":"free","planId":"free","hours":{"includedMilli":60000,"leftMilli":45000,"state":"none"}}"#
  if var account = try? JSONDecoder().decode(CloudPhoneAccount.self, from: Data(baseJSON.utf8)) {
    account.freeModels = freeState
    AccountCloudStore.shared.seedPreview(access: nil, account: account)
  }
  return freeState
}

/// `-adePreviewScreen model-picker-daex-free` (+ `-adePreviewFreeBarZero`):
/// real `WorkModelPickerSheet` seeded with all 10 DAEX Free Models (3 Unlimited,
/// 4 metered Free, 3 Included with Plus) and the daily allowance bar.
private struct WorkDaexFreeModelsPickerPreviewHost: View {
  @StateObject private var machine = WorkFreeModelsPreviewMachine(opencode: .ready)
  // The same seeded daily usage is visible before and after switching to Chat.
  @State private var cli = ProcessInfo.processInfo.arguments.contains("-adePreviewFreeCLI")

  init() {
    let zero = ProcessInfo.processInfo.arguments.contains("-adePreviewFreeBarZero")
    _ = seedDaexFreeModelsPreviewAccount(leftPercent: zero ? 0 : 78)
    if let catalog = WorkFreeModelsPreviewData.catalog(includeFree: true) {
      SyncMenuSafePublisher.shared.service.seedPreviewChatModelCatalog(catalog)
    }
  }

  var body: some View {
    NavigationStack {
      WorkModelPickerSheet(
        currentModelId: cli ? WorkFreeModelsPreviewData.defaultFreeModelId : "opencode/ade-free/deepseek-v4.1-flash-1214",
        currentProvider: "opencode",
        launchAvailabilityMode: cli ? .cli : .chat,
        onSwitchToChat: { cli = false },
        isBusy: false,
        freeModelsMachine: .host(machine),
        onSelect: { _, _, _, _ in }
      )
      .environmentObject(WorkPreviewData.syncService)
    }
  }
}

/// `-adePreviewScreen sponsored-why-free-models`: presents the fitted
/// `WorkSponsoredWhySheet` over a realistic chat screen so its real sheet
/// height, detents, and surface hierarchy are visible on simulator.
private struct WorkSponsoredWhyPreviewHost: View {
  @State private var open = true

  var body: some View {
    WorkSponsoredDockRunningPreviewHost()
      .sheet(isPresented: $open) {
        WorkSponsoredWhySheet(
          context: .init(kind: .freeModels, chatId: "session-preview-1234", chatTitle: "Review the latest changes", isCurrentChat: false)
        ) { _ in }
      }
  }
}

/// `-adePreviewScreen sponsored-dock-running`: a running DAEX Free Models chat
/// with an immediate Send ad docked cleanly above the composer.
/// Tap the header to toggle the real terminal overlay. Its accessibility value reports grid and focus.
private struct WorkSponsoredCliPreviewHost: View {
  @StateObject private var controller = TerminalSessionController()
  @State private var visible = true
  private let ad = CloudSponsoredAd(id: "cli-preview", brand: "Vercel", title: "Ship faster with Fluid Compute",
    text: "Scale TypeScript backends and streaming routes.", cta: "Learn more",
    clickUrl: "https://trygravity.ai/c/preview", impUrl: nil, test: true)

  init(routed: Bool) {
    CloudPreviews.seedPaidAccount()
    var account = AccountCloudStore.shared.account
    account?.sponsored = CloudSponsoredState(ads: true, consent: CloudSponsoredState.granted, test: true, format: .abovePrompt)
    account?.sponsoredCards = routed ? CloudSponsoredCardRules(routed: .init(gapMinutes: 15, parentChats: ["preview-cli"])) : nil
    AccountCloudStore.shared.seedPreview(access: nil, account: account)
    if !routed {
      let key = CloudSponsoredStore.turnKey(chatId: "preview-cli", turnId: "cli-running")
      CloudSponsoredStore.shared.noteAsked(turnKey: key, format: .abovePrompt)
      CloudSponsoredStore.shared.seedPreview(turnKey: key, ad: ad)
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      TimelineView(.periodic(from: .now, by: 1)) { _ in
        HStack {
          Label("Codex", systemImage: "terminal").font(.headline)
          Spacer()
          Label("Cloud", systemImage: "cloud").font(.subheadline)
        }
        .padding()
        .accessibilityElement(children: .combine)
        .accessibilityValue(controller.previewGrid)
        .onTapGesture { visible.toggle() }
      }
      SwiftTermSessionView(controller: controller)
        .padding(.horizontal, 6)
        .overlay(alignment: .top) {
          if visible {
            TerminalCliSponsoredOverlay(instanceId: nil, sessionId: "preview-cli", controller: controller)
              .environment(\.previewCliAd, ad)
          }
        }
    }
    .background(Color.black.ignoresSafeArea())
    .preferredColorScheme(.dark)
    .onAppear {
      controller.handleStreamEventForTesting(.cliTurn(TerminalCliTurn(
        turnId: "cli-running", submittedAt: Date().timeIntervalSince1970 * 1000,
        active: true, endedAt: nil, stopped: nil, submit: false
      )))
      let lines = [
        "",
        "  >_ OpenAI Codex",
        "  Model       GPT-5.4",
        "  Directory   ~/checkout",
        "",
        "",
        "",
        "› Check payment retries before release",
        "",
        "• Exploring checkout",
        "  └ Read payments.ts, retry.ts",
        "    Search for idempotencyKey",
        "",
        "• A retry after a timeout can send a",
        "  second charge. I’ll reuse the original",
        "  key until the payment is confirmed.",
        "",
        "• Edited src/checkout/retry.ts (+2 -1)",
        "  \u{1b}[31m- const key = randomUUID()\u{1b}[0m",
        "  \u{1b}[32m+ const key = payment.id\u{1b}[0m",
        "",
        "• Ran npm test -- checkout",
        "  └ \u{1b}[32m✓\u{1b}[0m retries use the same key",
        "    \u{1b}[32m✓\u{1b}[0m refunds keep a separate key",
        "    \u{1b}[32m✓\u{1b}[0m expired sessions stop retrying",
        "",
        "• Checking the timeout path",
        "  └ Read src/checkout/confirm.ts",
        "    Read tests/checkout.spec.ts",
        "",
        "• The gateway sometimes confirms a payment",
        "  after the browser has timed out. I’ll",
        "  cover that case before the release.",
        "",
        "• Running checkout integration tests…"
      ].joined(separator: "\r\n")
      controller.handleStreamEventForTesting(.hydrate(text: lines, replacing: true, startOffset: 0, endOffset: nil, paintFromScreen: false))
    }
  }
}

private struct WorkSponsoredDockRunningPreviewHost: View {
  @StateObject private var slot = WorkSponsoredSlotModel()
  private let sessionId = "preview-dock-chat"
  private let turnId = "turn-running-1"
  private let freeState: CloudFreeModelsState

  init() {
    let state = seedDaexFreeModelsPreviewAccount(leftPercent: 78)
    self.freeState = state
    let turnKey = CloudSponsoredStore.turnKey(chatId: "preview-dock-chat", turnId: "turn-running-1")
    let ad = CloudSponsoredAd(
      id: "ad-preview-1",
      brand: "Vercel",
      title: "Ship faster with Fluid Compute",
      text: "Zero-config scaling for TypeScript backends and streaming AI routes.",
      cta: "Learn more",
      clickUrl: "https://trygravity.ai/c/preview",
      impUrl: nil,
      test: false
    )
    CloudSponsoredStore.shared.seedPreview(turnKey: turnKey, ad: ad)
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            Text("Refactor the billing webhook handler to retry transient 502s cleanly.")
              .font(.system(size: 15))
              .foregroundStyle(ADEColor.textPrimary)
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
              .background(ADEColor.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
              .frame(maxWidth: .infinity, alignment: .trailing)

            VStack(alignment: .leading, spacing: 8) {
              HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("Working · DeepSeek V4.1 Flash 1214")
                  .font(.caption.weight(.medium))
                  .foregroundStyle(ADEColor.textSecondary)
              }
              Text("Checking `apps/account-directory/src/cloud/billing.ts` and the webhook idempotency tests before applying the retry backoff...")
                .font(.system(size: 15))
                .foregroundStyle(ADEColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
          .padding(16)
        }
        .background(ADEColor.pageBackground)

        VStack(spacing: 0) {
          WorkSponsoredDockSlot(
            instanceId: nil,
            sessionId: sessionId,
            turnActive: true,
            waitingOnPerson: false,
            turn: nil,
            slot: slot,
            freeModels: freeState,
            holdsPhone: false,
            chatTitle: "Refactor billing webhook retries",
            sentTurn: CloudSponsoredSentTurn(
              turnId: turnId,
              startedAt: Date().addingTimeInterval(-34),
              messages: [CloudSponsoredMessage(role: "user", content: "Refactor the billing webhook handler to retry transient 502s cleanly.")]
            )
          )
          HStack(spacing: 10) {
            Text("Steer the active turn…")
              .font(.system(size: 15))
              .foregroundStyle(ADEColor.textMuted)
            Spacer()
            Image(systemName: "stop.circle.fill")
              .font(.system(size: 24))
              .foregroundStyle(ADEColor.textSecondary)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 11)
          .workChatGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 10)
        .background(ADEColor.pageBackground)
      }
      .navigationTitle("Refactor billing webhook")
      .navigationBarTitleDisplayMode(.inline)
      .onAppear {
        slot.seedPreviewOnScreen()
      }
    }
  }
}

/// A free model that can't answer, as the transcript draws it: daily limit with
/// Unlimited DeepSeek/GLM quick-switches + provider chips, Plus upgrade, GitHub hold and
/// ads off, after the ads-off card a stopped send shows above the prompt box.
struct WorkFreeModelErrorPreviewHarness: View {
  init() {
    _ = seedDaexFreeModelsPreviewAccount(leftPercent: 0)
  }

  /// The card the chat draws for this refusal of a free model turn.
  private func card(_ code: String, _ message: String, modelId: String = "opencode/ade-free/gpt-6-luna") -> WorkEventCardModel? {
    var card = eventCard(for: WorkChatEnvelope(
      sessionId: "preview", timestamp: "2026-12-18T18:02:00Z", sequence: nil,
      event: .error(message: message, detail: code, category: "rate_limit", turnId: "turn-3", title: "", nextAction: "")
    ))
    card?.turnModelLabel = prettyWorkChatModelName(modelId)
    card?.turnDurationLabel = "1.2s"
    return card
  }

  private var cards: [WorkEventCardModel] {
    [
      card(WorkAdeFreeHeldRefusal.consent.rawValue, "Turn on \(Brand.name) Free Models first."),
      card(WorkAdeFreeHeldRefusal.modelDayOver.rawValue, "You've used today's allowance for this model. It resets at midnight UTC. Keep coding right now with DeepSeek or GLM, or switch to your own provider."),
      card(WorkAdeFreeHeldRefusal.planRequired.rawValue, "This free model is included with \(Brand.name) Plus and above, along with 2× daily allowance.", modelId: "opencode/ade-free/gpt-6.2-sol"),
      card(WorkAdeFreeHeldRefusal.connectGitHub.rawValue, "You've used the smaller daily limit for this model. It resets at midnight UTC. Connect a GitHub account at least 30 days old in Settings to raise it, or switch to another free model or a provider you already have an account for."),
    ].compactMap { $0 }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        WorkFreeModelsAdsOffCard(modelId: "opencode/ade-free/deepseek-v4.1-flash-1214", onTurnAdsOn: {}, onUseZen: {}, onOtherModels: {})
        ForEach(Array(cards.enumerated()), id: \.offset) { _, card in
          WorkTurnErrorBlockView(
            card: card,
            onRetry: {},
            onSwitchModel: {},
            onPickProvider: { _ in },
            onSelectFreeModel: { _ in },
            onTurnAdsOn: {},
            onUseZen: {},
            onConnectGitHub: {}
          )
        }
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
  }
}

/// Standalone preview harness showcasing BOTH the flush top-nav
/// `Reconnecting…` / `Connected` pill transitions (plus matching cloud status
/// dot) and the merged compact `WorkTurnErrorBlockView` states (collapsed raw
/// CLI error, expanded `Details`, and GitHub auth action).
@MainActor
private func workLeadPreview(_ leadId: String, status: String) -> some View {
  workLeadPreviewSession(leadId, status: status)
}

@MainActor
private func workLeadPreviewSession(_ leadId: String, status: String) -> WorkChatSessionView {
  let fixture = WorkListPreviewData.leadsFixture()
  let now = Date()
  // Run the same raw wake, diagnostics and reply through the Lead thread as
  // a synced chat. The active preview ends mid-check, the resting one quietly.
  var events = [
    // A saved exchange without turn IDs, followed by live, tagged wakes.
    #"{"type":"user_message","text":"Keep an eye on the release. Let me know when it ships."}"#,
    #"{"type":"text","text":"I’ll watch the build and check for new issues after publication.","itemId":"ack"}"#,
    #"{"type":"text","text":"Checking the build log.","itemId":"log"}"#,
    #"{"type":"text","text":"Looking up the release notes.","itemId":"notes"}"#,
    #"{"type":"text","text":"Waiting for the last CI check.","itemId":"ci"}"#,
    #"{"type":"text","text":"The beta passed. The release notes are ready to merge.","itemId":"ready"}"#,
    #"{"type":"done","status":"completed","turnId":""}"#,
    #"{"type":"user_message","text":"PR merged","metadata":{"prWatchWake":{"card":{"variant":"pr_watch_wake","cardId":"watch"}}},"turnId":"b"}"#,
    #"{"type":"text","text":"The release notes merged after CI passed. I started the stable release at 6:58 p.m., 27 minutes early.","turnId":"b","metadata":{"leadUserUpdate":true}}"#,
    #"{"type":"turn_diagnostics","moderationChecks":1,"turnId":"b"}"#,
    #"{"type":"done","status":"completed","turnId":"b"}"#,
    #"{"type":"user_message","text":"Check for new issues","metadata":{"scheduledWake":{"kind":"cron","scheduleId":"watch"}},"turnId":"c"}"#,
    #"{"type":"status","turnStatus":"started","turnId":"c"}"#,
    #"{"type":"text","text":"Checking five projects.","turnId":"c"}"#,
    #"{"type":"turn_diagnostics","moderationChecks":1,"turnId":"c"}"#,
  ]
  if status == "idle" {
    events.append(#"{"type":"text","text":"The release is live. No new issues came in.","turnId":"c","metadata":{"leadUserUpdate":true}}"#)
    events.append(#"{"type":"done","status":"completed","quiet":true,"turnId":"c"}"#)
  }
  let jsonl = events.enumerated().map { index, event in
    let time = ISO8601DateFormatter().string(from: now.addingTimeInterval(Double(index - events.count)))
    return #"{"sessionId":"\#(workPreviewChatSessionId)","timestamp":"\#(time)","sequence":\#(index + 1),"event":\#(event)}"#
  }.joined(separator: "\n")
  var view = workPreviewChatSessionView(
    transcript: parseWorkChatTranscript(jsonl), isLead: true, isStreaming: status == "active", artifacts: []
  )
  view.leadConfig = fixture.sessions.first { $0.id == leadId }?.lead
  view.resolvedSessionStatus = status
  view.subagentSnapshots = workChatInfoSubagentsWithChildChats(
    [],
    roster: workChatChildRoster(
      parentId: leadId,
      sessions: fixture.sessions,
      chatSummaries: fixture.chatSummaries,
      workspaceMachineKey: nil,
      now: now
    ),
    summary: { fixture.chatSummaries[$0] },
    now: now
  )
  return view
}

/// A Lead whose helper failed hours ago, with another one at work since.
@MainActor
private enum WorkLeadFailurePreviewData {
  static let leadId = "wl-lead-release"
  static let now = Date()

  static let summaries: [String: AgentChatSessionSummary] = {
    var summaries = WorkListPreviewData.leadsFixture().chatSummaries
    summaries["wl-lead-3"]?.title = "Read the store rules"
    summaries["wl-lead-3"]?.provider = "antigravity"
    summaries["wl-lead-3"]?.model = "antigravity/claude-opus-5-5"
    summaries["wl-lead-3"]?.modelId = nil
    summaries["wl-lead-3"]?.idleSinceAt = nil
    return summaries
  }()

  static let sessions: [TerminalSessionSummary] = WorkListPreviewData.leadsFixture().sessions.compactMap { row in
    var row = row
    switch row.id {
    case leadId: row.currentTurnStartedAt = iso(4)
    case "wl-lead-1": row.startedAt = iso(6)
    case "wl-lead-2", "wl-lead-4": return nil
    case "wl-lead-3":
      row.title = "Read the store rules"
      row.status = "failed"
      row.runtimeState = "failed"
      row.startedAt = iso(185)
      row.lastTurnFailedAt = iso(182)
      row.chatIdleSinceAt = nil
    default: break
    }
    return row
  }

  static let roster = workChatChildRoster(
    parentId: leadId, sessions: sessions, chatSummaries: summaries, workspaceMachineKey: nil, now: now
  )
  static let snapshots = workChatInfoSubagentsWithChildChats(
    [], roster: roster, summary: { summaries[$0] }, now: now
  )
  static var settledAt: Date? {
    guard let lead = sessions.first(where: { $0.id == leadId }) else { return nil }
    return workLeadFailuresSettledAt(
      session: lead, summary: nil, state: CanonicalSessionState(phase: .running),
      latestOwnChildStartedAt: workLatestOwnChildStart(of: leadId, in: roster.childrenById.values, summaries: summaries)
    )
  }

  private static func iso(_ minutesAgo: Double) -> String {
    ISO8601DateFormatter().string(from: now.addingTimeInterval(-minutesAgo * 60))
  }
}

@MainActor
private func workLeadPillsPreview(prBadge: WorkChatPrBadgeModel?) -> some View {
  var view = workLeadPreviewSession(WorkLeadFailurePreviewData.leadId, status: "active")
  view.subagentSnapshots = WorkLeadFailurePreviewData.snapshots
  let unresolved = WorkLeadFailurePreviewData.snapshots.filter {
    $0.status == .failed && !workSubagentFailureIsSettled($0, settledAt: WorkLeadFailurePreviewData.settledAt)
  }
  view.leadFailureShortTag = unresolved.isEmpty ? nil : "\(unresolved.count) failed"
  view.chatInfoPill = WorkChatInfoPillModel(running: 1, proof: 0)
  view.onOpenChatInfo = {}
  if let prBadge {
    view.prBadge = prBadge
    view.onOpenPrDetails = {}
    view.onOpenSideChat = {}
  }
  return view
}

private struct WorkLeadChatInfoPreview: View {
  @State private var expanded: Set<String> = []

  var body: some View {
    WorkChatInfoDetailsSheet(
      sessionId: "preview-lead-chat-info",
      subagentSnapshots: WorkLeadFailurePreviewData.snapshots,
      managedChildIds: WorkLeadFailurePreviewData.roster.managedIds,
      leadConfig: WorkLeadFailurePreviewData.sessions.first { $0.id == WorkLeadFailurePreviewData.leadId }?.lead,
      failuresSettledAt: WorkLeadFailurePreviewData.settledAt,
      scheduledWorkSnapshots: [],
      scheduledWorkPaused: false,
      nextWakeAt: nil,
      provider: "antigravity",
      expandedTaskIds: $expanded,
      sessionModel: "antigravity/gemini-4-neon",
      onSelect: { _ in }
    )
  }
}

private struct WorkLeadPromotionPreview: View {
  private let titles = ["Fix checkout and write tests", "Speed up product search", "Plan the 1.4 release"]
  /// New on each launch, so a saved "Not now" never hides a card here.
  @State private var launchId = UUID().uuidString

  var body: some View {
    ScrollView {
      VStack(spacing: 20) {
        ForEach(Array(titles.enumerated()), id: \.offset) { index, title in
          WorkLeadPromotionCard(
            sessionId: "preview-lead-promotion-\(launchId)-\(index)",
            offer: WorkLeadPromotionOffer(title: title, threadCount: index + 3),
            enabled: true,
            onMakeLead: { try? await Task.sleep(for: .seconds(600)) }
          )
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 20)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(ADEColor.pageBackground)
  }
}

struct WorkChatErrorAndReconnectingPreviewHarness: View {
  @State private var liveConnectionState: WorkChatHeaderConnectionState = .reconnecting
  @State private var hasDraft = true

  private var rawCliErrorCard: WorkEventCardModel {
    var card = WorkEventCardModel(
      id: "preview-cli-error",
      kind: "error",
      title: "This turn stopped",
      icon: "exclamationmark.triangle.fill",
      tint: .warning,
      timestamp: "2026-12-18T18:00:00Z",
      turnId: "turn-1",
      body: "Error: --permission-mode acceptEdits is only supported when the session runs on the daemon",
      bullets: [],
      metadata: ["configuration"],
      technicalDetail: nil,
      nextAction: ""
    )
    card.errorCategory = "configuration"
    card.turnModelLabel = "Grok 4.5"
    card.turnDurationLabel = "2.7s"
    return card
  }

  private var githubAuthErrorCard: WorkEventCardModel {
    var card = WorkEventCardModel(
      id: "preview-github-auth-error",
      kind: "error",
      title: "Authentication issue",
      icon: "lock.trianglebadge.exclamationmark",
      tint: .danger,
      timestamp: "2026-12-18T18:01:00Z",
      turnId: "turn-2",
      body: "Your GitHub token expired. Reconnect GitHub to keep pushing changes.",
      bullets: [],
      metadata: ["auth"],
      technicalDetail: "HTTP 401 Bad credentials (gh auth token expired)",
      nextAction: ""
    )
    card.errorCategory = "auth"
    card.turnModelLabel = "Claude Sonnet 4.5"
    card.turnDurationLabel = "1.4s"
    return card
  }

  private func previewCloudBadge(state: WorkChatHeaderConnectionState) -> some View {
    let dotColor: Color = state == .connected ? ADEColor.success : ADEColor.warning
    return CloudLogo(size: 14)
      .frame(width: 44, height: 44)
      .workChatGlass(in: Circle(), interactive: true)
      .overlay(alignment: .bottomTrailing) {
        WorkPulsingStatusDot(
          color: dotColor,
          size: 7,
          pulsing: state == .reconnecting
        )
        .offset(x: -7, y: -7)
        .animation(.easeInOut(duration: 0.25), value: state)
      }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 8) {
          Text("Interactive Header Transition")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
            .padding(.horizontal, 16)

          Picker("Connection", selection: $liveConnectionState) {
            Text("Connected").tag(WorkChatHeaderConnectionState.connected)
            Text("Reconnecting").tag(WorkChatHeaderConnectionState.reconnecting)
            Text("Offline").tag(WorkChatHeaderConnectionState.offline)
          }
          .pickerStyle(.segmented)
          .padding(.horizontal, 16)

          WorkChatGlassHeader(
            title: "Try now",
            subtitle: Brand.cloudName,
            connectionState: liveConnectionState,
            onBack: {},
            trailingControls: {
              HStack(spacing: 8) {
                previewCloudBadge(state: liveConnectionState)
                WorkChatGlassCircleLabel(systemName: DuoToolTab.chatInfo.symbolName, glyphSize: 16)
              }
            }
          )
        }

        VStack(alignment: .leading, spacing: 8) {
          Text("Side-by-Side Header Comparison")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
            .padding(.horizontal, 16)

          WorkChatGlassHeader(
            title: "Try now",
            subtitle: Brand.cloudName,
            connectionState: .connected,
            onBack: {},
            trailingControls: { previewCloudBadge(state: .connected) }
          )

          WorkChatGlassHeader(
            title: "Try now",
            subtitle: Brand.cloudName,
            connectionState: .reconnecting,
            onBack: {},
            trailingControls: { previewCloudBadge(state: .reconnecting) }
          )
        }

        VStack(alignment: .leading, spacing: 12) {
          Text("Merged Turn Error Blocks")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)

          Text("1 · Collapsed CLI error")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
          WorkTurnErrorBlockView(
            card: rawCliErrorCard,
            detailsExpanded: false,
            onRetry: {},
            onSwitchModel: {}
          )

          Text("2 · Expanded details")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
          WorkTurnErrorBlockView(
            card: rawCliErrorCard,
            detailsExpanded: true,
            onRetry: {},
            onSwitchModel: {}
          )

          Text("3 · GitHub sign-in expired")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
          WorkTurnErrorBlockView(
            card: githubAuthErrorCard,
            detailsExpanded: false,
            onRetry: {},
            onSwitchModel: {},
            onConnectGitHub: {}
          )
        }
        .padding(.horizontal, 16)

        VStack(alignment: .leading, spacing: 8) {
          Toggle("Has unsent draft while reconnecting", isOn: $hasDraft)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)

          if liveConnectionState != .connected && hasDraft {
            Text("Draft stays here · send once reconnected")
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .padding(.horizontal, 6)
              .transition(.opacity)
          }
        }
        .padding(.horizontal, 16)
      }
      .padding(.vertical, 16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
  }
}

private struct CopilotAccountsPreviewHost: View {
  private let store: CopilotAccountsStore

  init() {
    let seeded = CopilotAccountsStore()
    seeded.seedPreview(
      accounts: [
        CopilotGithubAccountSummary(
          githubUserId: 101,
          login: "maya-dev",
          source: "github_app",
          state: "active",
          reason: nil,
          whereScope: IntegrationWhereScope(whereMode: .everywhere, machines: []),
          availableHere: true,
          availableOnCloud: true,
          createdAt: "2026-12-20T00:00:00Z",
          updatedAt: "2026-12-29T00:00:00Z"
        ),
        CopilotGithubAccountSummary(
          githubUserId: 102,
          login: "enterprise-platform-engineering-bot-2026",
          source: "copilot_app",
          state: "active",
          reason: nil,
          whereScope: IntegrationWhereScope(whereMode: .everywhere, machines: []),
          availableHere: true,
          availableOnCloud: true,
          createdAt: "2026-12-21T00:00:00Z",
          updatedAt: "2026-12-29T00:00:00Z"
        ),
        CopilotGithubAccountSummary(
          githubUserId: 103,
          login: "sandbox-ci-user",
          source: "copilot_app",
          state: "active",
          reason: nil,
          whereScope: IntegrationWhereScope(whereMode: .except, machines: [IntegrationWhereScope.cloudKey]),
          availableHere: true,
          availableOnCloud: false,
          createdAt: "2026-12-22T00:00:00Z",
          updatedAt: "2026-12-29T00:00:00Z"
        ),
        CopilotGithubAccountSummary(
          githubUserId: 104,
          login: "legacy-team-account",
          source: "copilot_app",
          state: "needs_reauth",
          reason: "token_revoked",
          whereScope: IntegrationWhereScope(whereMode: .everywhere, machines: []),
          availableHere: true,
          availableOnCloud: true,
          createdAt: "2026-12-10T00:00:00Z",
          updatedAt: "2026-12-29T00:00:00Z"
        )
      ],
      defaultCloudGithubUserId: 101,
      machineDefaultGithubUserId: 101,
      machineDefaultKnown: true,
      copilotAppConfigured: true
    )
    self.store = seeded
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
          SettingsProviderHeroBanner(
            providerId: "copilot",
            title: "GitHub Copilot",
            subtitle: Brand.cloudName
          )
          CopilotAccountsSection(
            machineName: Brand.cloudName,
            machineKey: nil,
            isCloudOverview: true,
            isCloudComputer: false,
            host: nil,
            machineOptions: [],
            previewStore: store
          )
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 32)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("GitHub Copilot")
      .navigationBarTitleDisplayMode(.inline)
    }
  }
}

#Preview("Turn Error & Reconnecting") {
  WorkChatErrorAndReconnectingPreviewHarness()
    .preferredColorScheme(.dark)
}

// MARK: - Grok Build PR #4306 fixture screens

@MainActor
private final class GrokBuildPreviewHost: ProviderAccountsHost {
  let supportsProviderAccounts = true
  let canChangeProviderAccounts = true
  let providerAccountsConnected = true
  func supportsProviderAccountsAction(_ action: String) -> Bool { true }

  private var xaiSummary: AccountProviderKeySummary?

  init(savedKey: Bool = true) {
    if savedKey {
      xaiSummary = AccountProviderKeySummary(
        provider: NativeApiKeyProvider.xai.rawValue,
        credentialId: "default",
        label: "xAI API key",
        maskedTail: "9f2a",
        whereScope: IntegrationWhereScope(whereMode: .only, machines: ["machine:studio", IntegrationWhereScope.cloudKey]),
        availableHere: true,
        availableOnCloud: true,
        useWhenSignedOut: true,
        useForCloudChats: false,
        keyVersion: "v1-fixture"
      )
    }
  }

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    switch action {
    case "ai.listAccountProviderApiKeys":
      guard let summary = xaiSummary else { return [] }
      return [encodeSummary(summary)]
    case "ai.saveAccountProviderApiKey":
      let whereDict = args["where"] as? [String: Any]
      let mode = IntegrationWhereMode(rawValue: whereDict?["mode"] as? String ?? "everywhere") ?? .everywhere
      let machines = whereDict?["machines"] as? [String] ?? []
      let scope = IntegrationWhereScope(whereMode: mode, machines: machines)
      let label = (args["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let next = AccountProviderKeySummary(
        provider: NativeApiKeyProvider.xai.rawValue,
        credentialId: "default",
        label: (label?.isEmpty == false ? label! : "xAI API key"),
        maskedTail: "7c4e",
        whereScope: scope,
        availableHere: Self.scopeIncludes(scope, "machine:studio"),
        availableOnCloud: Self.scopeIncludes(scope, IntegrationWhereScope.cloudKey),
        useWhenSignedOut: args["useWhenSignedOut"] as? Bool ?? true,
        useForCloudChats: args["useForCloudChats"] as? Bool ?? false,
        keyVersion: "v2-fixture"
      )
      xaiSummary = next
      return encodeSummary(next)
    case "ai.setProviderApiKeyWhere":
      guard var current = xaiSummary else { return [:] }
      if let whereDict = args["where"] as? [String: Any] {
        let mode = IntegrationWhereMode(rawValue: whereDict["mode"] as? String ?? "everywhere") ?? .everywhere
        let machines = whereDict["machines"] as? [String] ?? []
        let scope = IntegrationWhereScope(whereMode: mode, machines: machines)
        current.whereScope = scope
        current.availableHere = Self.scopeIncludes(scope, "machine:studio")
        current.availableOnCloud = Self.scopeIncludes(scope, IntegrationWhereScope.cloudKey)
      }
      if let signedOut = args["useWhenSignedOut"] as? Bool { current.useWhenSignedOut = signedOut }
      if let cloudChats = args["useForCloudChats"] as? Bool { current.useForCloudChats = cloudChats }
      xaiSummary = current
      return encodeSummary(current)
    case "ai.testProviderApiKey":
      return ["ok": true, "kind": "ok", "message": "Connected to xAI API (fixture)."]
    case "ai.removeProviderApiKey":
      xaiSummary = nil
      return ["removed": true]
    case "personalChats.modelCatalog":
      guard let catalog = WorkNewChatPreviewFixtures.grokCatalog(),
            let data = try? JSONEncoder().encode(catalog),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return [:]
      }
      return object
    case "ai.getBundledAiStatus":
      return [
        "providerConnections": [
          "grok": ["connected": true, "authMethod": "subscription", "available": true]
        ]
      ]
    default:
      return ["ok": true]
    }
  }

  private static func scopeIncludes(_ scope: IntegrationWhereScope, _ key: String) -> Bool {
    switch scope.whereMode {
    case .everywhere: return true
    case .only: return scope.machines.contains(key)
    case .except: return !scope.machines.contains(key)
    }
  }

  private func encodeSummary(_ summary: AccountProviderKeySummary) -> [String: Any] {
    guard let data = try? JSONEncoder().encode(summary),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return [:]
    }
    return object
  }
}

private enum GrokBuildPreviewFixtures {
  static let machineOptions: [IntegrationMachineOption] = [
    IntegrationMachineOption(key: "machine:studio", name: "Mac Studio", subtitle: "Mac · Online", symbol: "macstudio", isCloud: false, online: true),
    IntegrationMachineOption(key: "machine:mbp", name: "MacBook Pro", subtitle: "Mac · Online", symbol: "laptopcomputer", isCloud: false, online: true),
    IntegrationMachineOption(key: IntegrationWhereScope.cloudKey, name: Brand.cloudName, subtitle: "All cloud computers", symbol: ADECloudMachine.symbol, isCloud: true, online: true),
  ]

  static let savedXaiKey = AccountProviderKeySummary(
    provider: NativeApiKeyProvider.xai.rawValue,
    credentialId: "default",
    label: "xAI API key",
    maskedTail: "9f2a",
    whereScope: IntegrationWhereScope(whereMode: .only, machines: ["machine:studio", IntegrationWhereScope.cloudKey]),
    availableHere: true,
    availableOnCloud: true,
    useWhenSignedOut: true,
    useForCloudChats: false,
    keyVersion: "v1-fixture"
  )
}

private struct GrokBuildProviderSetupPreviewHost: View {
  @State private var host = GrokBuildPreviewHost(savedKey: true)
  @StateObject private var logins = ProviderLoginsModel(host: WorkPreviewData.syncService)
  @StateObject private var model = SettingsEverywhereProvidersModel()

  private var provider: SettingsEverywhereProvider {
    let studio = SettingsProviderComputer(id: "machine:studio", name: "Mac Studio", symbol: "macstudio", kind: .projectLink, fleetKey: "machine:studio")
    let cloud = SettingsProviderComputer(id: SettingsProvidersPage.cloudScopeId, name: Brand.cloudName, symbol: ADECloudMachine.symbol, kind: .cloud)
    return SettingsEverywhereProvider(
      id: "grok",
      label: "Grok Build",
      preview: false,
      places: [
        SettingsEverywhereProvider.Place(computer: studio, state: .connected, fact: "Signed in on Mac Studio", account: "arul@example.com", lastKnown: false),
        SettingsEverywhereProvider.Place(computer: cloud, state: .signIn, fact: "Signs in at your first chat", account: nil, lastKnown: false),
      ],
      checking: [],
      unchecked: [],
      answeredLive: 1,
      cloud: ProviderCloudTile(provider: "grok", label: "Grok Build", state: .notSignedIn, account: nil, source: "Sign in on the cloud computer, or use a key", signIn: nil),
      models: [
        SettingsAiStatus.ModelDescriptor(id: "xai/grok-4-6", label: "Grok 4.6", isDefault: true),
        SettingsAiStatus.ModelDescriptor(id: "xai/grok-4.7", label: "Grok 4.7", isDefault: false),
        SettingsAiStatus.ModelDescriptor(id: "xai/grok-4-5", label: "Grok 4.5", isDefault: false),
      ],
      runtimeVersion: "2.0.31",
      catalog: CloudCatalogProvider(provider: "grok", label: "Grok Build", remoteSignIn: "device", defaultModelId: "xai/grok-4-6", models: [])
    )
  }

  var body: some View {
    NavigationStack {
      SettingsProviderDetailPage(
        syncService: WorkPreviewData.syncService,
        provider: provider,
        logins: logins,
        model: model,
        computers: provider.places.map(\.computer),
        cloudOffered: true,
        onChanged: {},
        previewAccountKeyHost: host,
        previewMachineOptions: GrokBuildPreviewFixtures.machineOptions
      )
    }
  }
}

private struct GrokBuildApiKeySheetPreviewHost: View {
  @State private var host = GrokBuildPreviewHost(savedKey: true)
  @StateObject private var store = AccountProviderKeysStore()

  var body: some View {
    AccountProviderApiKeySheet(
      provider: .xai,
      host: host,
      place: .init(name: "Mac Studio", scopeKey: "machine:studio", isCloud: false),
      machineOptions: GrokBuildPreviewFixtures.machineOptions,
      store: store,
      existing: GrokBuildPreviewFixtures.savedXaiKey
    )
  }
}

private struct GrokBuildSignInCardPreviewHost: View {
  @State private var host = GrokBuildPreviewHost(savedKey: true)

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          Text("Chat sign-in card (Grok Build)")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
          WorkProviderSignInCard(
            provider: "grok",
            machineName: "Mac Studio",
            host: host,
            instanceId: nil,
            keyPlace: .init(name: "Mac Studio", scopeKey: "machine:studio", isCloud: false),
            reason: .failedTurn,
            onSignedIn: {},
            onDismiss: {}
          )
        }
        .padding(16)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Grok Build Sign-in")
      .navigationBarTitleDisplayMode(.inline)
    }
  }
}

private struct GrokBuildModelRecoveryPreviewHost: View {
  @State private var host = GrokBuildPreviewHost(savedKey: true)
  @State private var seeded = false
  @State private var currentProvider = "grok"
  @State private var currentModelId = "xai/grok-5-beta"
  @State private var currentEffort = ""
  @State private var currentCredentialId: String? = nil
  @State private var currentKeyVersion: String? = nil
  @State private var transcript: [WorkChatEnvelope] = Self.initialTranscript

  /// Exact wire JSONL emitted by `agentChatService.ts` when a signed-in Grok Build
  /// 2.0.31 account (offering 4.6, 4.7, 4.5) rejects pre-auth `grok-5-beta`.
  private static let initialTranscript: [WorkChatEnvelope] = parseWorkChatTranscript("""
  {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:00:00.000Z","sequence":1,"event":{"type":"user_message","text":"Find unused API routes in apps/api","turnId":"turn-1"}}
  {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:00:02.000Z","sequence":2,"event":{"type":"error","turnId":"turn-1","message":"Your message is saved and hasn’t been sent.","detail":"Grok Build did not confirm the model 'grok-5-beta', so your message was not sent. Pick another model for this chat and send it again. Grok Build offers: grok-4.6, grok-4.7, grok-4.5.","errorInfo":{"category":"unknown","modelUnavailable":true,"provider":"Grok Build","presentation":{"title":"Grok 5 Beta isn’t available for this account","body":"Your message is saved and hasn’t been sent.","nextAction":"Choose another model, then retry.","technicalDetail":"Grok Build did not confirm the model 'grok-5-beta', so your message was not sent. Pick another model for this chat and send it again. Grok Build offers: grok-4.6, grok-4.7, grok-4.5."}}}}
  {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:00:02.000Z","sequence":3,"event":{"type":"status","turnStatus":"failed","turnId":"turn-1"}}
  {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:00:02.000Z","sequence":4,"event":{"type":"done","turnId":"turn-1","status":"failed","provider":"grok","model":"xai/grok-5-beta"}}
  """)

  private func syncCachedSummary(
    provider: String,
    modelId: String,
    effort: String,
    credentialId: String?,
    keyVersion: String?
  ) {
    var summary = WorkPreviewData.chatSummary
    summary.sessionId = WorkPreviewData.terminalSession.id
    summary.surface = "work"
    summary.title = "Find unused API routes"
    summary.provider = provider
    summary.model = modelId
    summary.modelId = modelId
    summary.credentialId = credentialId
    summary.connectionKeyVersion = keyVersion
    summary.reasoningEffort = effort.isEmpty ? nil : effort
    summary.permissionMode = "auto"
    summary.status = "idle"
    WorkPreviewData.syncService.cacheChatSummary(summary)
  }

  var body: some View {
    Group {
      if seeded {
        NavigationStack {
          workPreviewChatSessionView(
            transcript: transcript,
            provider: currentProvider,
            providerSignInHost: host,
            providerSignInMachineName: "Mac Studio",
            editSummary: { summary in
              summary.surface = "work"
              summary.title = "Find unused API routes"
              summary.provider = currentProvider
              summary.model = currentModelId
              summary.modelId = currentModelId
              summary.credentialId = currentCredentialId
              summary.connectionKeyVersion = currentKeyVersion
              summary.reasoningEffort = currentEffort.isEmpty ? nil : currentEffort
              summary.permissionMode = "auto"
              summary.status = "idle"
            },
            artifacts: [],
            onSend: { text, _, _ in
              let nextSeq = (transcript.last?.sequence ?? 0) + 1
              let effortSuffix = currentEffort.isEmpty ? "" : " (\(currentEffort))"
              let billingSuffix = currentCredentialId == "default" ? " · xAI API key" : ""
              let retried = parseWorkChatTranscript("""
              {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:01:00.000Z","sequence":\(nextSeq),"event":{"type":"user_message","text":"\(text.replacingOccurrences(of: "\"", with: "\\\""))","turnId":"turn-2"}}
              {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:01:02.000Z","sequence":\(nextSeq + 1),"event":{"type":"text","text":"Retried on \(workKnownModelDisplayName(currentModelId) ?? currentModelId)\(effortSuffix)\(billingSuffix).","turnId":"turn-2"}}
              {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:01:02.000Z","sequence":\(nextSeq + 2),"event":{"type":"done","turnId":"turn-2","status":"completed","provider":"\(currentProvider)","model":"\(currentModelId)"}}
              """)
              transcript.append(contentsOf: retried)
              return true
            },
            onSelectModel: { modelId, provider in
              let nextProvider = provider ?? currentProvider
              currentModelId = modelId
              currentProvider = nextProvider
              syncCachedSummary(
                provider: nextProvider, modelId: modelId, effort: currentEffort,
                credentialId: currentCredentialId, keyVersion: currentKeyVersion
              )
              return true
            },
            onSelectPayer: { modelId, provider, change in
              guard case .grokConnection(let connection) = change, (provider ?? currentProvider) == "grok" else {
                return false
              }
              let request = AgentChatUpdateSessionRequest(
                sessionId: WorkPreviewData.terminalSession.id,
                modelId: modelId,
                presetId: .some(nil),
                connection: connection
              )
              do {
                try request.validateConnection(isCloud: false, target: nil, currentCloudVersion: nil)
                let nextCred = connection.id == "account:grok" ? nil : "default"
                let nextVersion = connection.id == "account:grok" ? nil : connection.keyVersion
                let credJson = nextCred.map { #""\#($0)""# } ?? "null"
                let verJson = nextVersion.map { #""\#($0)""# } ?? "null"
                let sessionJson = """
                {"sessionId":"\(WorkPreviewData.terminalSession.id)","laneId":"\(WorkPreviewData.lane.id)","provider":"grok","model":"\(modelId)","modelId":"\(modelId)","credentialId":\(credJson),"connectionKeyVersion":\(verJson),"status":"idle","createdAt":"2026-12-31T10:00:00Z"}
                """
                let applied = try JSONDecoder().decode(AgentChatSession.self, from: Data(sessionJson.utf8))
                try request.confirmAppliedConnection(in: applied, registryVersion: nil, target: nil)
                currentProvider = "grok"
                currentModelId = modelId
                currentCredentialId = nextCred
                currentKeyVersion = nextVersion
                syncCachedSummary(
                  provider: "grok", modelId: modelId, effort: currentEffort,
                  credentialId: nextCred, keyVersion: nextVersion
                )
                return true
              } catch {
                return false
              }
            },
            onSelectEffort: { effort in
              currentEffort = effort
              syncCachedSummary(
                provider: currentProvider, modelId: currentModelId, effort: effort,
                credentialId: currentCredentialId, keyVersion: currentKeyVersion
              )
            }
          )
        }
        .environmentObject(WorkPreviewData.syncService)
        .environmentObject(WorkPreviewData.dictationController)
      } else {
        ADEColor.pageBackground.ignoresSafeArea()
      }
    }
    .task {
      syncCachedSummary(
        provider: currentProvider, modelId: currentModelId, effort: currentEffort,
        credentialId: currentCredentialId, keyVersion: currentKeyVersion
      )
      seeded = true
    }
  }
}

private struct GrokBuildCloudRejectedKeyPreviewHost: View {
  @State private var host = GrokBuildPreviewHost(savedKey: true)
  @State private var credentialId: String? = "default"
  @State private var keyVersion: String? = "v1-fixture"
  @State private var switchedToAccount = false

  private static let rejectedTranscript: [WorkChatEnvelope] = parseWorkChatTranscript("""
  {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:00:00.000Z","sequence":1,"event":{"type":"user_message","text":"Check the staging deployment logs","turnId":"turn-1"}}
  {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:00:02.000Z","sequence":2,"event":{"type":"error","turnId":"turn-1","message":"xAI API key rejected.","errorInfo":{"category":"api_key_rejected"}}}
  {"sessionId":"preview-chat-session","timestamp":"2026-12-31T10:00:02.000Z","sequence":3,"event":{"type":"done","turnId":"turn-1","status":"failed","provider":"grok","model":"xai/grok-4.7"}}
  """)

  private var hold: WorkCloudBillingHold? {
    guard credentialId == "default" else { return nil }
    return WorkCloudBillingHold(
      sessionId: WorkPreviewData.terminalSession.id,
      provider: "grok",
      failureId: "err-xai-rejected",
      reason: .rejectedKey,
      onKey: true
    )
  }

  var body: some View {
    NavigationStack {
      workPreviewChatSessionView(
        transcript: Self.rejectedTranscript,
        provider: "grok",
        providerSignInHost: host,
        providerSignInMachineName: Brand.cloudName,
        billingHold: hold,
        editSummary: { summary in
          summary.surface = "work"
          summary.title = "Staging deployment logs"
          summary.provider = "grok"
          summary.model = "xai/grok-4.7"
          summary.modelId = "xai/grok-4.7"
          summary.credentialId = credentialId
          summary.connectionKeyVersion = keyVersion
          summary.status = "idle"
        },
        artifacts: [],
        onUseGrokSignIn: hold == nil ? nil : {
          let request = AgentChatUpdateSessionRequest(
            sessionId: WorkPreviewData.terminalSession.id,
            modelId: "xai/grok-4.7",
            presetId: .some(nil),
            connection: ChatSessionConnection(id: "account:grok")
          )
          do {
            try request.validateConnection(isCloud: true, target: nil, currentCloudVersion: nil)
            let sessionJson = """
            {"sessionId":"\(WorkPreviewData.terminalSession.id)","laneId":"\(WorkPreviewData.lane.id)","provider":"grok","model":"xai/grok-4.7","modelId":"xai/grok-4.7","credentialId":null,"connectionKeyVersion":null,"status":"idle","createdAt":"2026-12-31T10:00:00Z"}
            """
            let applied = try JSONDecoder().decode(AgentChatSession.self, from: Data(sessionJson.utf8))
            try request.confirmAppliedConnection(in: applied, registryVersion: nil, target: nil)
            credentialId = nil
            keyVersion = nil
            switchedToAccount = true
          } catch {}
        }
      )
      .navigationTitle(switchedToAccount ? "Grok Build · Sign-in active" : "DAEX Cloud · xAI Key Rejected")
      .navigationBarTitleDisplayMode(.inline)
    }
    .environmentObject(WorkPreviewData.syncService)
    .environmentObject(WorkPreviewData.dictationController)
  }
}

private struct GrokBuildArchivedCursorPreviewHost: View {
  @State private var host = GrokBuildPreviewHost(savedKey: true)
  @State private var forkedTargetModelId: String? = nil

  private static let archivedTranscript: [WorkChatEnvelope] = parseWorkChatTranscript("""
  {"sessionId":"preview-chat-session","timestamp":"2026-12-30T14:00:00.000Z","sequence":1,"event":{"type":"user_message","text":"Audit the webhook retry backoff timing","turnId":"turn-1"}}
  {"sessionId":"preview-chat-session","timestamp":"2026-12-30T14:00:05.000Z","sequence":2,"event":{"type":"text","text":"Checked `apps/webhook-relay/src/relay.ts`: retries cap at 60s with exponential backoff.","turnId":"turn-1"}}
  {"sessionId":"preview-chat-session","timestamp":"2026-12-30T14:00:05.000Z","sequence":3,"event":{"type":"done","turnId":"turn-1","status":"completed","provider":"cursor","model":"cursor/composer-1"}}
  """)

  var body: some View {
    NavigationStack {
      let currentProvider = forkedTargetModelId == nil ? "cursor" : "grok"
      let currentModel = forkedTargetModelId ?? "cursor/composer-1"
      var chatView = workPreviewChatSessionView(
        transcript: Self.archivedTranscript,
        provider: currentProvider,
        providerSignInHost: host,
        providerSignInMachineName: "Mac Studio",
        editSummary: { summary in
          summary.surface = "work"
          summary.title = "Webhook retry backoff audit"
          summary.provider = currentProvider
          summary.model = currentModel
          summary.modelId = currentModel
          summary.status = "idle"
        },
        artifacts: []
      )
      let _ = {
        chatView.onForkChatInLane = {
          let result: Result<[String]?, Error>
          do {
            let catalog = try await workReadModelCatalog(on: host, mode: "cached")
            result = .success(catalog.map { workAvailableCatalogModelIds($0) })
          } catch {
            result = .failure(error)
          }
          if case .target(let target) = WorkRetiredCursorGrokTargetResolution.resolve(result) {
            forkedTargetModelId = target
          }
        }
      }()
      chatView
        .navigationTitle(forkedTargetModelId == nil ? "Archived Cursor Chat" : "Continued in Grok Build")
        .navigationBarTitleDisplayMode(.inline)
    }
    .environmentObject(WorkPreviewData.syncService)
    .environmentObject(WorkPreviewData.dictationController)
  }
}

private struct GrokBuildModelPickerPreviewHost: View {
  @State private var seeded = false
  @State private var selectedModelId = "xai/grok-4.7"
  @State private var selectedEffort = "xhigh"

  var body: some View {
    Group {
      if seeded {
        NavigationStack {
          WorkModelPickerSheet(
            currentModelId: selectedModelId,
            currentProvider: "grok",
            currentReasoningEffort: selectedEffort,
            launchAvailabilityMode: .chat,
            isBusy: false,
            onSelect: { option, effort, _, _ in
              selectedModelId = option.id
              selectedEffort = effort ?? ""
            }
          )
          .environmentObject(WorkPreviewData.syncService)
        }
      } else {
        ADEColor.pageBackground.ignoresSafeArea()
      }
    }
    .task {
      if let catalog = WorkNewChatPreviewFixtures.grokCatalog() {
        WorkPreviewData.syncService.seedPreviewChatModelCatalog(catalog)
        WorkModelMentionDirectory.shared.record(catalog: catalog)
      }
      seeded = true
    }
  }
}

private struct GrokBuildSessionSettingsPreviewHost: View {
  private var summary: AgentChatSessionSummary {
    AgentChatSessionSummary(
      sessionId: "preview-grok-session",
      laneId: WorkPreviewData.lane.id,
      provider: "grok",
      model: "grok-4.7",
      modelId: "xai/grok-4.7",
      sessionProfile: nil,
      title: "Refactor checkout API routes",
      goal: "Clean up unused checkout handlers",
      reasoningEffort: "xhigh",
      codexFastMode: nil,
      fastMode: nil,
      executionMode: nil,
      permissionMode: "auto",
      interactionMode: nil,
      claudePermissionMode: nil,
      codexApprovalPolicy: nil,
      codexSandbox: nil,
      codexConfigSource: nil,
      opencodePermissionMode: nil,
      droidPermissionMode: nil,
      identityKey: nil,
      surface: "mobile",
      automationId: nil,
      automationRunId: nil,
      capabilityMode: nil,
      computerUse: nil,
      completion: nil,
      status: "idle",
      idleSinceAt: nil,
      startedAt: WorkPreviewData.timestamp,
      endedAt: nil,
      lastActivityAt: WorkPreviewData.timestamp,
      lastOutputPreview: nil,
      summary: nil,
      awaitingInput: false,
      threadId: nil,
      requestedCwd: WorkPreviewData.lane.worktreePath
    )
  }

  var body: some View {
    WorkSessionSettingsSheet(
      sessionId: summary.sessionId,
      laneName: WorkPreviewData.lane.name,
      summary: summary,
      onSaved: {}
    )
  }
}
#endif
