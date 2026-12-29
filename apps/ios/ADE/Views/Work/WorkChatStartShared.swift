import SwiftUI

// What Work's new chat and the Hub's composer share when Send starts
// something: the request they build, the calls a start makes (the phone-run
// machine's and the start in one go's, when a machine's link is down), and
// DAEX Cloud's checks before a start through the account.
// Each screen maps the answers to its own page, toast and draft.

/// A model picked with a stored key keeps that route on both launch surfaces.
func workLaunchCredential(_ modelId: String, option: WorkModelOption?, catalog: CloudCatalogProvider?) -> String? {
  (option?.id == modelId ? option?.credentialId : nil) ?? catalog?.models.first { $0.id == modelId }?.credentialId
}

/// Used by the picker, both composers and the final Send check. A person who
/// picked a particular key never starts a subscription session by accident.
enum WorkCloudChatRoute: Equatable {
  case ready, cliOnly, chooseKey, rejected, missing, unknown

  /// A named account and a one-chat key are mutually exclusive. A catalog
  /// default cannot override the account the person just picked.
  static func credential(
    onCloud: Bool, provider: String, cli: Bool, modelCredential: String?,
    accountId: String? = nil, choseKey: Bool, choseGoogle: Bool
  ) -> String? {
    guard onCloud, ["claude", "codex", "antigravity"].contains(provider) else { return modelCredential }
    if cli || accountId != nil || (provider == "antigravity" && choseGoogle) {
      return modelCredential == "default" ? nil : modelCredential
    }
    return choseKey ? "default" : modelCredential
  }

  static func resolve(
    onCloud: Bool, provider: String, credentialId: String?, presetId: String? = nil,
    keyState: CloudSignInKeyState, cli: Bool = false, accountId: String? = nil
  ) -> Self {
    guard onCloud, presetId == nil else { return .ready }
    // A Google sign-in remains available independently of any saved Gemini key.
    if provider == "antigravity" {
      guard credentialId == "default" else { return .ready }
      return picked(keyState)
    }
    guard provider == "codex" || provider == "claude" else { return .ready }
    if let credentialId {
      guard credentialId == "default" else { return .ready }
      return picked(keyState)
    }
    // Subscription CLI runs on the subscription, whatever the saved key's state.
    if cli { return .ready }
    switch keyState {
    case .automatic: return accountId == nil ? .ready : .chooseKey
    case .explicit: return .chooseKey
    case .rejected: return .rejected
    case .absent: return .cliOnly
    case .unknown: return .unknown
    }
  }

  /// A key the person picked for this start: it runs only if it is usable now.
  private static func picked(_ keyState: CloudSignInKeyState) -> Self {
    switch keyState {
    case .automatic, .explicit: return .ready
    case .rejected: return .rejected
    case .absent: return .missing
    case .unknown: return .unknown
    }
  }

  var issue: String? {
    switch self {
    case .rejected: return "This API key was rejected. Test or replace it in Provider settings."
    case .missing: return "This API key isn’t enabled for \(Brand.cloudName). Check Provider settings."
    case .unknown: return "Couldn’t check this sign-in. Check the connection and try again."
    default: return nil
    }
  }

  var badge: String? {
    switch self {
    case .ready, .unknown: return nil
    case .chooseKey: return "CLI or API key"
    case .cliOnly: return "CLI on Cloud"
    case .rejected: return "Key rejected"
    case .missing: return "Check key"
    }
  }
}

/// Shared single-line Cloud CLI notice strip + info popover used by both
/// `WorkNewChatScreen` and `HubComposerDrawer` for Claude and Codex on DAEX Cloud.
struct WorkCloudCliNoteView: View {
  let provider: String
  let paused: Bool
  let onSwitchToCli: () -> Void
  var onUseKey: (() -> Void)? = nil
  var onRunLocallyAndCloud: (() -> Void)? = nil
  let onSwitchModel: () -> Void
  @State private var showDetails = false

  private var isCodex: Bool { provider == "codex" }
  private var label: String { isCodex ? "ChatGPT" : "Claude" }
  private var tint: Color { providerTint(isCodex ? "codex" : "claude") }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 5) {
        WorkProviderBareLogo(provider: isCodex ? "codex" : "claude", fallbackSymbol: "terminal", tint: tint, size: 13)
        ViewThatFits(in: .horizontal) {
          Text("\(label) sign-in uses the CLI on \(Brand.cloudName)").fixedSize()
          Text("\(label) sign-in uses the CLI on Cloud")
        }
        .foregroundStyle(ADEColor.textPrimary)
        Button { showDetails = true } label: {
          Image(systemName: "questionmark.circle").frame(width: 24, height: 24)
        }
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityLabel("Why does \(label) run as CLI on Cloud?")
        .popover(isPresented: $showDetails) {
          VStack(alignment: .leading, spacing: 10) {
            Text(isCodex
              ? "On \(Brand.cloudName), your ChatGPT subscription works in Codex CLI. You can also use Chat on a computer of your own."
              : "On \(Brand.cloudName), your Claude subscription works in Claude Code. You can also use Chat on a computer of your own.")
            if paused { Text("Switch to CLI or pick another model to use Chat.").foregroundStyle(ADEColor.textSecondary) }
            if !isCodex {
              Link("Anthropic Legal & Compliance ↗", destination: URL(string: "https://code.claude.com/docs/en/legal-and-compliance")!)
            }
          }
          .font(.subheadline)
          .lineLimit(nil)
          .tint(ADEColor.accent)
          .padding()
          .frame(width: 288, alignment: .leading)
          .fixedSize(horizontal: false, vertical: true)
          .presentationBackground(ADEColor.surfaceBackground)
          .presentationCompactAdaptation(.popover)
        }
        Spacer(minLength: 0)
      }
      .font(.caption.weight(.medium))
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 12) { actions(showIcons: true) }.fixedSize()
        HStack(spacing: 8) { actions(showIcons: true) }.fixedSize()
        HStack(spacing: 4) { actions(showIcons: false) }.fixedSize()
        VStack(alignment: .leading, spacing: 4) { actions(showIcons: true) }
      }
    }
    .padding(.horizontal, 8).padding(.vertical, 6)
    .background(ADEColor.surfaceBackground.opacity(0.72), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    .modifier(WorkComposerTabSurface(tint: tint))
  }

  @ViewBuilder private func actions(showIcons: Bool) -> some View {
    if paused {
      actionButton("Switch to CLI", symbol: showIcons ? "terminal" : nil, primary: true, action: onSwitchToCli)
    }
    if let onUseKey {
      actionButton("Use API key · Billed separately", symbol: showIcons ? "key" : nil, action: onUseKey)
    }
    if let onRunLocallyAndCloud {
      actionButton("Run locally + Cloud", symbol: showIcons ? "laptopcomputer" : nil, action: onRunLocallyAndCloud)
    }
    actionButton("Switch model", symbol: showIcons ? "arrow.left.arrow.right" : nil, action: onSwitchModel)
  }

  private func actionButton(_ title: String, symbol: String?, primary: Bool = false, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 4) {
        if let symbol { Image(systemName: symbol) }
        Text(title)
      }
      .font(.caption2.weight(.semibold))
      .foregroundStyle(primary ? tint : ADEColor.textSecondary)
      .frame(minHeight: 32)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// Keep billing visible for a one-time choice and for a provider default.
struct WorkCloudChatBillingNote: View {
  let provider: String
  let keyPicked: Bool
  var onUseKey: (() -> Void)? = nil
  var onUsePlan: (() -> Void)? = nil

  private var vendor: String { provider == "antigravity" ? "Gemini" : provider == "claude" ? "Anthropic" : "OpenAI" }
  private var tint: Color { providerTint(provider) }

  var body: some View {
    HStack(spacing: 8) {
      WorkProviderBareLogo(provider: provider, fallbackSymbol: "key", tint: tint, size: 13)
      Text(keyPicked
        ? "\(vendor) API key · Billed separately"
        : "Chat uses Google sign-in on \(Brand.cloudName)")
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      if keyPicked, let onUsePlan {
        actionButton(provider == "antigravity" ? "Use Google sign-in" : "Switch to CLI", action: onUsePlan)
      } else if !keyPicked, let onUseKey {
        actionButton("Use Gemini API key · Billed separately", action: onUseKey)
      }
    }
    .padding(.horizontal, 8).padding(.vertical, 6)
    .background(ADEColor.surfaceBackground.opacity(0.72), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    .modifier(WorkComposerTabSurface(tint: tint))
  }

  private func actionButton(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(keyPicked ? ADEColor.textSecondary : tint)
        .frame(minHeight: 32)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// A failed key is a different problem from a subscription-only Chat.
struct WorkCloudKeyIssue: View {
  let message: String
  let onSwitchModel: () -> Void
  var onSwitchToCli: (() -> Void)? = nil
  let onRetry: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.caption)
        .foregroundStyle(ADEColor.warning)
      Text(message)
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      VStack(alignment: .trailing, spacing: 8) {
        Button("Check again", action: onRetry)
        if let onSwitchToCli { Button("Switch to CLI", action: onSwitchToCli) }
        Button("Switch model", action: onSwitchModel)
      }
      .font(.caption.weight(.semibold))
      .foregroundStyle(ADEColor.accent)
      .buttonStyle(.plain)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(ADEColor.surfaceBackground.opacity(0.72), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    .modifier(WorkComposerTabSurface(tint: ADEColor.warning))
  }
}

// MARK: - The request

extension WorkChatStartRequest {
  /// A start's request from a new-chat composer, fixed at Send. Throws when
  /// a CLI start has no launch profile for the model.
  @MainActor
  static func composer(
    provider: String,
    modelId: String,
    reasoningEffort: String,
    codexFastMode: Bool,
    fastModeSupported: Bool,
    runtimeMode: String,
    copilotContextTier: String?,
    copilotAutoTier: String?,
    modelOption: WorkModelOption?,
    presetId: String?,
    credentialId: String?,
    cloudKeyVersion: CloudKeyVersion? = nil,
    disableAutomaticApiKey: Bool = false,
    accountId: String?,
    issues: [WorkLaunchIssue],
    rawText: String,
    opener: String,
    cli: Bool,
    lead: Bool,
    namingSurface: WorkAutoLaneNamingSurface
  ) throws -> WorkChatStartRequest {
    let cliProvider: String? = try cli ? workCliProviderForStart(modelId: modelId, provider: provider) : nil
    return WorkChatStartRequest(
      provider: provider,
      modelId: modelId,
      reasoning: reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines),
      codexFastMode: codexFastMode,
      cliFastMode: fastModeSupported ? codexFastMode : nil,
      runtimeMode: runtimeMode,
      wire: workRuntimeWireFields(
        provider: provider,
        mode: runtimeMode,
        copilotContextTier: copilotContextTier,
        copilotAutoTier: copilotAutoTier
      ),
      piMetadata: workResolvedPiModelMetadata(
        modelId: modelId,
        profileId: modelOption?.piProfileId,
        providerId: modelOption?.piProviderId,
        piModelId: modelOption?.piModelId
      ),
      presetId: presetId,
      // The composer already resolved the route. Nil can be an explicit switch
      // back to subscription CLI or Google sign-in on a key-capable model.
      credentialId: presetId == nil ? credentialId : nil,
      cloudKeyVersion: cloudKeyVersion,
      disableAutomaticApiKey: disableAutomaticApiKey,
      accountId: credentialId == nil ? accountId : nil,
      issues: issues,
      rawText: rawText,
      opener: opener,
      cliProvider: cliProvider,
      namingSurface: namingSurface,
      lead: lead && !cli ? newLeadStartConfig() : nil
    )
  }
}

// MARK: - The calls

/// The calls of one start: the phone-run machine below and the offline
/// starts of Work and the Hub make the same ones, each to its `target`.
@MainActor
struct WorkChatStartCalls {
  let sync: SyncService
  let request: WorkChatStartRequest

  /// `commandId`: the start's id for this create, sent again on its Retry
  /// (`WorkPhoneLaunchRun.laneCommandId`); nil makes a new one.
  func createLane(name: String, target: WorkChatStartTarget, commandId: String? = nil, queueWhenOffline: Bool = true) async throws -> LaneSummary {
    let scope = target.commandScope
    return try await sync.createLane(
      name: name,
      description: request.opener.isEmpty ? "" : String(request.opener.prefix(280)),
      autoNamedBranch: true,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      setUpLane: true,
      commandId: commandId,
      queueWhenOffline: queueWhenOffline
    )
  }

  func deleteLane(_ laneId: String, target: WorkChatStartTarget) async throws {
    let scope = target.commandScope
    try await sync.deleteLane(laneId, targetProjectId: scope.projectId, targetProjectRootPath: scope.projectRootPath)
  }

  func deleteLaneIfUnused(_ laneId: String, target: WorkChatStartTarget) async throws -> Bool {
    let scope = target.commandScope
    return try await sync.deleteLaneIfUnused(laneId: laneId, targetProjectId: scope.projectId, targetProjectRootPath: scope.projectRootPath)
  }

  func saveFiles(_ files: [WorkChatInputAttachment], target: WorkChatStartTarget) async throws -> [AgentChatFileRef] {
    let scope = target.commandScope
    return try await workChatSaveInputAttachments(
      files,
      syncService: sync,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  func createChat(laneId: String, target: WorkChatStartTarget, commandId: String? = nil) async throws -> AgentChatSessionSummary {
    let scope = target.commandScope
    let wire = request.wire
    let summary = try await sync.createChatSession(
      laneId: laneId,
      provider: request.provider,
      model: request.modelId,
      reasoningEffort: request.reasoning.isEmpty ? nil : request.reasoning,
      // The independent preference; capability checks belong to the host.
      codexFastMode: request.codexFastMode,
      piProfileId: request.piMetadata?.profileId,
      piProviderId: request.piMetadata?.providerId,
      piModelId: request.piMetadata?.modelId,
      permissionMode: wire.permissionWord,
      interactionMode: wire.interactionMode,
      claudePermissionMode: wire.claudePermissionMode,
      codexApprovalPolicy: wire.codexApprovalPolicy,
      codexSandbox: wire.codexSandbox,
      codexConfigSource: wire.codexConfigSource,
      opencodePermissionMode: wire.opencodePermissionMode,
      droidPermissionMode: wire.droidPermissionMode,
      musePermissionMode: wire.musePermissionMode,
      copilotPermissionMode: wire.copilotPermissionMode,
      copilotContextTier: wire.copilotContextTier,
      copilotAutoTier: wire.copilotAutoTier,
      devinPermissionMode: wire.devinPermissionMode,
      cursorModeId: wire.cursorModeId,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      pendingDisplayName: request.opener,
      presetId: request.presetId,
      instanceId: request.accountId,
      credentialId: request.credentialId,
      cloudKeyVersion: request.cloudKeyVersion,
      disableAutomaticApiKey: request.disableAutomaticApiKey,
      lead: request.lead,
      commandId: commandId
    )
    noteChat(summary.sessionId, target: target)
    // A host may take `work.setLead` but not `lead` on a create. Setting it
    // again changes nothing on one that took both, and a miss never costs the chat.
    if let lead = request.lead, sync.currentLead(sessionId: summary.sessionId) == nil {
      try? await sync.setSessionLead(sessionId: summary.sessionId, lead: lead, projectKey: scope.projectId)
    }
    return summary
  }

  /// Keep reads, sends and streams on the computer that owns the chat.
  /// Only chats outside the open checkout need an explicit route.
  func noteChat(_ sessionId: String, target: WorkChatStartTarget) {
    guard let machineKey = target.machineKey, let projectId = target.projectId else { return }
    sync.setRemoteMachineChatScope(
      sessionId: sessionId,
      machineKey: machineKey,
      projectId: projectId,
      projectRootPath: target.projectRootPath
    )
  }

  /// Whether the start's machine lists `action` (`ctoHomeSupportsAction`'s
  /// rule): another machine's own commands, else the workspace owner's. Nil while
  /// that machine is offline: unknown, not "no", so the read still runs.
  func machineSupports(_ action: String, target: WorkChatStartTarget) -> Bool? {
    guard let machineKey = target.machineKey, machineKey != sync.workspaceMachineKey else {
      return sync.supportsRemoteAction(action)
    }
    guard let connection = sync.machineFleet?.connection(for: machineKey), connection.presentedLink.showsLive else { return nil }
    return connection.supportsAction(action)
  }

  /// Records the picked issues on the chat (and its lane). A failed link
  /// never costs the chat; false makes the step warn.
  func linkIssues(sessionId: String, target: WorkChatStartTarget) async -> Bool {
    let scope = target.commandScope
    return await workLinkLaunchIssues(
      request.issues,
      sessionId: sessionId,
      syncService: sync,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  /// The first message. Answers the state the chat's echo shows ("queued",
  /// or nil once sent).
  func sendOpener(
    sessionId: String,
    text: String,
    refs: [AgentChatFileRef],
    clientSendId: String,
    target: WorkChatStartTarget,
    laneId: String? = nil
  ) async throws -> String? {
    let scope = target.commandScope
    let delivery = try await sync.sendChatMessage(
      sessionId: sessionId,
      text: text,
      attachments: refs.isEmpty ? nil : refs,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      cloudKeyVersion: request.cloudKeyVersion,
      clientSendId: clientSendId
    )
    noteOpenerSent(sessionId: sessionId, target: target, laneId: laneId)
    if case .queued = delivery { return "queued" }
    return nil
  }

  /// Pricing v3: the opener is that chat's proof on a DAEX Cloud computer or a
  /// shared runner of its lane. An account call (no pin), under the chat's fixed
  /// `<chat>:opening` message id, which the server counts once.
  func noteOpenerSent(sessionId: String, target: WorkChatStartTarget, laneId: String? = nil) {
    cloudNoteOpeningMessageSent(machineKey: target.machineKey, chatId: sessionId, laneId: laneId, sync: sync)
  }

  /// Whether the chat holds the first message sent under `clientSendId`. A
  /// message with no send id (an older host keeps none) can't be told from
  /// someone else's: unclear, never delivered. Throws when the chat can't be
  /// read.
  func openerCheck(sessionId: String, clientSendId: String, target: WorkChatStartTarget) async throws -> WorkOpenerCheck {
    guard machineSupports(workChatHistoryReadAction, target: target) != false else { return .unclear(workChatHistoryReadMissing) }
    let scope = target.commandScope
    let sendIds = try await sync.fetchUserMessageSendIds(
      sessionId: sessionId,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
    if sendIds.contains(where: { $0 == clientSendId }) { return .delivered }
    if sendIds.contains(where: { $0 == nil }) { return .unclear("a message has no send id") }
    return .notDelivered
  }

  func startCli(laneId: String, laneName: String, refs: [AgentChatFileRef], target: WorkChatStartTarget, commandId: String? = nil) async throws -> TerminalSessionSummary {
    let scope = target.commandScope
    let cliProvider = request.cliProvider ?? request.provider
    // The CLI's own launch profile reads the access pick, not the chat's.
    let wire = workRuntimeWireFields(provider: cliProvider, mode: request.runtimeMode)
    let title = workCliInitialSessionTitle(provider: cliProvider, opener: request.opener)
    let result = try await sync.startCliSession(
      laneId: laneId,
      provider: cliProvider,
      permissionMode: wire.cliPermissionWord,
      droidPermissionMode: wire.droidPermissionMode,
      musePermissionMode: wire.musePermissionMode,
      devinPermissionMode: wire.devinCliPermissionMode,
      title: title,
      initialInput: workLaunchCliInitialInput(text: request.rawText, attachments: refs, issues: request.issues),
      modelId: request.modelId,
      reasoningEffort: workCliSupportsReasoningSelection(provider: cliProvider) && !request.reasoning.isEmpty ? request.reasoning : nil,
      fastMode: request.cliFastMode,
      presetId: request.presetId,
      instanceId: request.accountId,
      credentialId: request.credentialId,
      linearIssues: request.issues.compactMap(\.linearIssue),
      cols: 48,
      rows: 24,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      commandId: commandId
    )
    return result.session ?? TerminalSessionSummary(
      id: result.sessionId,
      laneId: laneId,
      laneName: laneName,
      ptyId: result.ptyId,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: request.opener.isEmpty ? nil : request.opener,
      toolType: workCliToolType(provider: cliProvider),
      title: title,
      status: "running",
      startedAt: workDateFormatter.string(from: Date()),
      endedAt: nil,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: "running",
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil
    )
  }

  /// Desktop-parity naming of a lane the start made: the fallback name now,
  /// the machine's model's name later. Runs on its own; never blocks.
  func nameLane(_ lane: LaneSummary, fallbackName: String, refs: [AgentChatFileRef], target: WorkChatStartTarget, refreshLanes: @escaping @MainActor () async -> Void) {
    let scope = target.commandScope
    let sync = sync
    let request = request
    Task {
      await workRunAutoLaneAiRename(
        laneId: lane.id,
        opener: request.opener,
        fallbackName: fallbackName,
        modelId: request.modelId,
        temporaryBranch: lane.branchRef,
        attachments: refs,
        syncService: sync,
        surface: request.namingSurface,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.projectRootPath,
        refreshLanes: refreshLanes
      )
    }
  }
}

/// The read behind the opener check (`fetchUserMessageSendIds`). A
/// host older than it can never answer the check, so the start reads as
/// unclear (Retry off), never as a read that fails on every Retry.
let workChatHistoryReadAction = "chat.getChatEventHistoryPage"
let workChatHistoryReadMissing = "the machine can't list a chat's messages"

// MARK: - In one go

/// What a start that ran in one go ended with.
enum WorkChatStartOutcome {
  /// The chat runs with its first message.
  case chat(AgentChatSessionSummary, lane: LaneSummary, sentText: String, deliveryState: String?, refs: [AgentChatFileRef])
  case cli(TerminalSessionSummary, lane: LaneSummary)
  /// The sync queue holds a step until the link is back. `consumesDraft`: a
  /// queued CLI start carries the first input itself, so the draft goes.
  case queued(QueuedRemoteCommandError, consumesDraft: Bool)
  /// The chat's create answer was lost, so it may exist: its lane and the
  /// draft stay until the list shows it.
  case maybeCreated(AmbiguousChatCreationError)
  /// The chat exists but a later step failed: it opens with the message
  /// marked failed and the words back in the composer, never sent again.
  case chatSendFailed(AgentChatSessionSummary, lane: LaneSummary, refs: [AgentChatFileRef], error: Error)
  /// Nothing started; a lane this start made is gone again.
  case failed(Error)
}

extension WorkChatStartCalls {
  /// A start on the workspace owner while its link is down: every call
  /// goes in one go to `target`, and the sync queue keeps what it can't
  /// send yet. A lane this start made is named once something runs in it,
  /// and deleted when nothing does (its create answered here).
  func runInOneGo(
    files: [WorkChatInputAttachment],
    existingLane: LaneSummary?,
    laneName: String,
    target: WorkChatStartTarget,
    area: String,
    refreshLanes: @escaping @MainActor () async -> Void
  ) async -> WorkChatStartOutcome {
    var createdLane: LaneSummary?
    var refs: [AgentChatFileRef] = []
    var started: (chat: AgentChatSessionSummary, lane: LaneSummary)?
    func nameCreatedLane() {
      guard let createdLane else { return }
      nameLane(createdLane, fallbackName: laneName, refs: refs, target: target, refreshLanes: refreshLanes)
    }
    do {
      let lane: LaneSummary
      if let existingLane {
        lane = existingLane
      } else {
        lane = try await createLane(name: laneName, target: target)
        createdLane = lane
        await refreshLanes()
      }
      refs = try await saveFiles(files, target: target)
      if request.cliProvider != nil {
        let terminal = try await startCli(laneId: lane.id, laneName: lane.name, refs: refs, target: target)
        nameCreatedLane()
        return .cli(terminal, lane: lane)
      }
      let chat = try await createChat(laneId: lane.id, target: target)
      started = (chat, lane)
      if !request.issues.isEmpty, !(await linkIssues(sessionId: chat.sessionId, target: target)) {
        CrashReporting.breadcrumb(area, message: "issue link failed", data: ["chat": chat.sessionId])
      }
      let sentText = workLaunchChatOpener(request.opener, issues: request.issues)
      let state = try await sendOpener(
        sessionId: chat.sessionId,
        text: sentText,
        refs: refs,
        clientSendId: UUID().uuidString.lowercased(),
        target: target,
        laneId: lane.id
      )
      nameCreatedLane()
      return .chat(chat, lane: lane, sentText: sentText, deliveryState: state, refs: refs)
    } catch let error as QueuedRemoteCommandError {
      let consumesDraft = request.cliProvider != nil
      if consumesDraft { nameCreatedLane() }
      return .queued(error, consumesDraft: consumesDraft)
    } catch let error as AmbiguousChatCreationError {
      return .maybeCreated(error)
    } catch {
      CrashReporting.breadcrumb(area, message: "start failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      if let started {
        nameCreatedLane()
        return .chatSendFailed(started.chat, lane: started.lane, refs: refs, error: error)
      }
      if let createdLane {
        do {
          try await deleteLane(createdLane.id, target: target)
        } catch {
          CrashReporting.capture(error, context: ["area": "\(area).lane_cleanup"])
        }
        await refreshLanes()
      }
      return .failed(error)
    }
  }
}

// MARK: - DAEX Cloud

/// One file a start through the DAEX Cloud account uploads.
typealias CloudLaunchUploadFile = (name: String, contentType: String, data: Data, intent: String?)

extension NewChatCloudPick {
  /// Why a start through the account can't begin, before anything runs: no
  /// time left at its size, a CLI or a sign-in only the desktop can make,
  /// or a prompt the account refuses.
  func refusal(opener: String, cloudStore: AccountCloudStore) -> String? {
    cloudStore.startRefusal(startSize) ?? sendRefusal ?? cloudLaunchPromptRefusal(opener)
  }

  /// The files a start through the account uploads, from the bytes on this
  /// phone, or the sentence for one that lives only on the machine that
  /// saved its draft.
  static func uploadFiles(_ attachments: [WorkChatInputAttachment]) -> Result<[CloudLaunchUploadFile], CloudLaunchFileRefusal> {
    var files: [CloudLaunchUploadFile] = []
    for attachment in attachments {
      guard let data = attachment.uploadData ?? attachment.image?.jpegData(compressionQuality: 0.85) else {
        return .failure(CloudLaunchFileRefusal(
          message: "\(attachment.filename) is on the machine that saved this draft. Remove it and attach it again to send it to \(Brand.cloudName)."
        ))
      }
      files.append((
        name: attachment.filename,
        contentType: attachment.uploadData == nil ? "image/jpeg" : attachment.mimeType,
        data: data,
        intent: workChatAttachmentIntent(attachment)
      ))
    }
    return .success(files)
  }
}

struct CloudLaunchFileRefusal: Error {
  let message: String
}
