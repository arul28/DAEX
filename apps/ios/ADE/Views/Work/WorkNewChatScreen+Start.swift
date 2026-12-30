import SwiftUI

// How Work's new chat starts what Send asks for: through DAEX Cloud's
// account, by the machine itself (`chat.startLaunch`), step by step on this
// phone (`WorkPhoneLaunch.swift`), or, with the machine's link down, in one go.

extension WorkNewChatScreen {
  /// Starts the chat on ADE Cloud through the account server: on a new cloud
  /// lane, or on the picked cloud lane (with or without a computer). Its page
  /// opens at once, as a launch on a computer of your own does: the message,
  /// the setup steps (with Retry when the start fails), then the chat.
  @MainActor
  func submitOnCloud(
    submission: WorkPendingSubmissionStore.Submission,
    opener: String,
    displayText: String,
    rawText: String,
    attachments: [WorkChatInputAttachment],
    issues: [RemoteJSONValue] = [],
    existingBranch: String? = nil
  ) async -> Bool {
    guard !cloudCliBlocked else { return false }
    var pick = cloudPick
    // Before anything starts: the time left, a CLI, or a sign-in only the desktop can make.
    if let refusal = pick.refusal(opener: opener, cloudStore: cloudStore) {
      errorMessage = refusal
      return false
    }
    // The files go up with the launch, from the bytes on this phone.
    let files: [CloudLaunchUploadFile]
    switch NewChatCloudPick.uploadFiles(attachments) {
    case .success(let read): files = read
    case .failure(let refusal):
      errorMessage = refusal.message
      return false
    }
    guard let project = syncService.activeAccountProjectForCloud else {
      errorMessage = "Add this project to your account to use \(Brand.cloudName)."
      return false
    }
    // A folder on one computer has no address DAEX Cloud can copy.
    guard let origin = project.canonicalCloudOrigin else {
      errorMessage = workNewChatLocalProjectCloudRefusal
      return false
    }
    // The first message on a DAEX Free Model asks about its ads first; a no sends nothing.
    guard await askFreeModelsIfNeeded() else { return false }
    // The person signed out meanwhile: nothing starts for the next account.
    guard pendingSubmission.submission(submission.id) != nil, !cloudCliBlocked, payerIsReady() else { return false }
    // Tracking left off can move the model: the Mac's refusal reads the one that sends.
    pick = cloudPick
    // A saved API connection runs its own models: the catalog doesn't list them.
    let direct = draftPayer?.isApi == true
    guard direct || cloudProviderEntry?.models.contains(where: { $0.id == modelId }) == true else {
      errorMessage = "Pick a model \(Brand.cloudName) runs."
      return false
    }
    let existingLane: (id: String, name: String)? = isAutoCreateLane ? nil : visibleLanes
      .first { $0.id == selectedLaneId }
      .map { lane in (workParseRemoteLaneId(lane.id)?.laneId ?? lane.id, lane.name) }
    if !isAutoCreateLane, existingLane == nil {
      errorMessage = "Pick a lane."
      return false
    }
    // A lane's new computer must check out the lane's branch; with none known
    // it would make the lane again from the default branch.
    if existingLane != nil, existingBranch == nil {
      errorMessage = NewChatCloudPick.unknownBranchRefusal
      return false
    }
    if let refusal = pick.macRefusal {
      errorMessage = refusal
      return false
    }
    // Fixed here: a later change of the composer or a key never moves this start.
    let payer = payerFields
    busy = true
    errorMessage = nil
    if !isOnFreeDefault, !direct { WorkComposerPreferences.save(composerSelection) }
    // The page opens as soon as the launch is listed, as on desktop and in
    // the Hub: the server answers the start only once it made the computer,
    // which can take minutes. A start that fails says so there, with Retry.
    // Opening the page later would also pull the person back from wherever
    // they went meanwhile.
    let outcome = await cloudLaunches.start(
      accountProjectId: project.id,
      origin: origin,
      prompt: opener,
      provider: provider,
      modelId: modelId,
      cli: sessionMode == .cli,
      presetId: payer.presetId,
      instanceId: payer.instanceId,
      credentialId: payer.credentialId,
      expectedCloudKeyVersion: payer.cloudKeyVersion,
      disableAutomaticApiKey: payer.disableAutomaticApiKey,
      connectionChoice: payer.connectionChoice,
      effort: reasoningEffort,
      // Only a model ADE Cloud runs fast; the saved preference stays.
      fast: codexFastMode && cloudModelRunsFast,
      runtimeMode: runtimeMode,
      copilotContextTier: copilotContextTier,
      copilotAutoTier: copilotAutoTier,
      // The person's own words when the sent text adds the picked issues.
      displayText: displayText,
      contextAttachments: issues,
      files: files,
      existingLane: existingLane,
      existingBranch: existingBranch,
      newLaneName: existingLane == nil ? autoCreatedLaneName(opener: rawText) : nil,
      os: pick.os,
      sizeId: pick.sizeId,
      sizeChoice: pick.sizeChoice,
      shownFiles: workCloudLaunchShownFiles(attachments),
      using: syncService,
      onCreated: { launchId in
        // The launch holds the message and its files from here on.
        pendingSubmission.accept(submission.id)
        busy = false
        ADEHaptics.success()
        Task { @MainActor in await onCloudLaunchStarted(launchId) }
      }
    )
    busy = false
    guard case let .created(launchId) = outcome else {
      if case let .refused(reason) = outcome {
        errorMessage = reason
        ADEHaptics.error()
      }
      return false
    }
    if cloudLaunches.entries.first(where: { $0.launchId == launchId })?.startError != nil {
      ADEHaptics.error()
    }
    return true
  }

  /// Where a start goes once DAEX Cloud's pick is read.
  enum StartRoute {
    /// Handled here (a start through the account, or a refusal); its answer.
    case done(Bool)
    /// A machine: another one's checkout, the workspace owner (nil), or a cloud
    /// lane whose computer wakes as the start's first step.
    case machine(repo: WorkRemoteMachineRepo?, wakeLane: LaneSummary?)
  }

  func submit(_ submission: WorkPendingSubmissionStore.Submission) async -> Bool {
    let files = workChatInputReadyAttachments(submission.attachments)
    let rawText = submission.text.trimmingCharacters(in: .whitespacesAndNewlines)
    let opener = workChatOutgoingText(submission.text, attachmentCount: files.count)
    guard !busy && !shellLaunchBusy && (isAutoCreateLane || !selectedLaneId.isEmpty) else { return false }
    guard !opener.isEmpty && !modelId.isEmpty else { return false }
    guard startPlaceIsReady else { return false }
    guard settleStartMode(), !cloudCliBlocked else { return false }
    // The person signed out meanwhile: nothing starts for the next account.
    guard pendingSubmission.submission(submission.id) != nil else { return false }
    let routedRepo: WorkRemoteMachineRepo?
    let wakeLane: LaneSummary?
    switch await routeCloudPick(submission: submission, opener: opener, rawText: rawText, files: files) {
    case .done(let started): return started
    case .machine(let repo, let lane): routedRepo = repo; wakeLane = lane
    }
    guard files.isEmpty || canUploadAttachments else {
      errorMessage = "Reconnect to attach images."
      return false
    }
    // Another machine's checkout: chats and CLI sessions both start there,
    // over that machine's own connection.
    let remoteRepo = wakeLane != nil ? nil : phoneLaunchSource.checkout(routedRepo)
    if selectedMachineKey != nil, wakeLane == nil, remoteRepo == nil {
      errorMessage = "That machine has no checkout of this project."
      return false
    }
    let existingLane = isAutoCreateLane ? nil : visibleLanes.first { $0.id == selectedLaneId }
    if !isAutoCreateLane, existingLane == nil {
      errorMessage = "Pick a lane."
      return false
    }
    // A computer's DAEX Free Models need the same answers as DAEX Cloud's.
    guard await askFreeModelsIfNeeded(),
          pendingSubmission.submission(submission.id) != nil, !cloudCliBlocked, payerIsReady() else { return false }
    // Everything the start reads is fixed here: a late tap on the machine
    // pill, the lane or the issue list never moves a step that runs later.
    let payer = payerFields
    let request: WorkChatStartRequest
    do {
      request = try WorkChatStartRequest.composer(
        provider: provider,
        modelId: modelId,
        reasoningEffort: reasoningEffort,
        codexFastMode: codexFastMode,
        fastModeSupported: fastModeSupported,
        runtimeMode: runtimeMode,
        copilotContextTier: copilotContextTier,
        copilotAutoTier: copilotAutoTier,
        modelOption: selectedModelOption,
        presetId: payer.presetId,
        credentialId: payer.credentialId,
        cloudKeyVersion: payer.cloudKeyVersion,
        disableAutomaticApiKey: payer.disableAutomaticApiKey,
        accountId: payer.instanceId,
        connectionChoice: payer.connectionChoice,
        issues: launchIssues,
        rawText: rawText,
        opener: opener,
        cli: sessionMode == .cli,
        lead: startChoice == .lead,
        namingSurface: .workNewChat
      )
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
    // The machine and project every step, Retry and cleanup go to.
    let target: WorkChatStartTarget
    do {
      target = try remoteRepo.map(WorkChatStartTarget.init(repo:)) ?? workspaceStartTarget(existingLane)
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
    // The last pick the person sent with, not a free model DAEX picked.
    if !isOnFreeDefault, draftPayer?.isApi != true { WorkComposerPreferences.save(composerSelection) }
    busy = true
    errorMessage = nil
    defer { busy = false }

    // A new lane and a plain chat on the workspace owner: the machine owns
    // the whole start (`chat.startLaunch`) and its page opens at once.
    if let launch = ChatLaunchRequest(
      composerOpener: opener,
      laneName: autoCreatedLaneName(opener: opener),
      provider: request.provider,
      modelId: request.modelId,
      reasoningEffort: reasoningEffort,
      codexFastMode: request.codexFastMode,
      presetId: request.presetId,
      credentialId: request.credentialId,
      cloudKeyVersion: request.cloudKeyVersion,
      disableAutomaticApiKey: request.disableAutomaticApiKey,
      connectionChoice: request.connectionChoice,
      piMetadata: request.piMetadata,
      wire: request.wire,
      projectId: activeProjectId,
      projectRootPath: activeProjectRootPath,
      originClientId: syncService.pairingDeviceId,
      isAutoCreateLane: isAutoCreateLane,
      isChatSession: sessionMode == .chat,
      cursorCloudMode: false,
      // Issue links need a call after the create; the machine's start has none.
      hostCanStartLaunch: phoneLaunchSource.machineMayOwnStart(
        remoteRepo == nil && wakeLane == nil && syncService.canStartChatLaunch && request.issues.isEmpty
      ),
      instanceId: request.accountId,
      lead: request.lead
    ) {
      let calls = WorkChatStartCalls(sync: syncService, request: request)
      let snapshot = syncService.beginChatLaunch(launch) {
        try await calls.saveFiles(files, target: target)
      }
      ADEHaptics.success()
      if sessionMode == .chat {
        noteOpeningMessageSent(chatId: snapshot.launchId, machineKey: target.machineKey, laneId: existingLane?.id)
      }
      await onLaunchStarted(snapshot)
      return true
    }

    let reachable = phoneLaunchSource.answers(
      wakeLane != nil || (remoteRepo.map { machineFleet.isLive($0.machineKey) } ?? syncService.canAskForLiveRequests())
    )
    if reachable {
      await beginPhoneRun(request: request, target: target, files: files, existingLane: existingLane, wakeLane: wakeLane)
      return true
    }
    return await runChainedStart(request: request, target: target, files: files, existingLane: existingLane)
  }

  /// The draft's account or key, checked again at Send: it can change while the composer waits.
  private func payerIsReady() -> Bool {
    guard let problem = payerProblem else { return true }
    errorMessage = problem.message
    return false
  }

  /// Check the model and cloud target before starting.
  func settleStartMode() -> Bool {
    let availabilityMode: WorkCursorAvailabilityMode = sessionMode == .cli ? .cli : .chat
    guard payerIsReady() else { return false }
    guard draftPayer?.isApi == true || workModelAllowedForAvailabilityMode(modelId: modelId, provider: provider, mode: availabilityMode) else {
      errorMessage = sessionMode == .cli
        ? "This model is available for chat only. Choose a CLI-capable model."
        : "This model is available for CLI only. Choose a chat-capable model."
      return false
    }
    if let refusal = cloudPick.sendRefusal {
      errorMessage = refusal
      return false
    }
    return true
  }

  /// DAEX Cloud picked: a new lane, or a cloud lane with no computer, starts
  /// through the account; a cloud lane's computer is a machine like any
  /// other (woken first when it sleeps). Any other pick is its machine.
  func routeCloudPick(
    submission: WorkPendingSubmissionStore.Submission,
    opener: String,
    rawText: String,
    files: [WorkChatInputAttachment]
  ) async -> StartRoute {
    guard isCloudSelected else { return .machine(repo: selectedRemoteRepo, wakeLane: nil) }
    if let refusal = projectCloudRefusal {
      ADEHaptics.error()
      errorMessage = refusal
      return .done(false)
    }
    // The account's start sends the issues with the message, in the
    // desktop's shape; one that can't be built stays in the text.
    let issues = launchIssues.compactMap(\.contextAttachment)
    let cloudOpener = workLaunchChatOpener(opener, issues: sessionMode == .cli ? launchIssues : launchIssues.filter { $0.contextAttachment == nil })
    guard !isAutoCreateLane, let lane = visibleLanes.first(where: { $0.id == selectedLaneId }) else {
      return .done(await submitOnCloud(submission: submission, opener: cloudOpener, displayText: opener, rawText: rawText, attachments: files, issues: issues))
    }
    switch cloudLaneRouteWithoutWake(lane) {
    case nil:
      return .machine(repo: nil, wakeLane: lane)
    case .computer(let repo):
      return .machine(repo: repo, wakeLane: nil)
    case .noComputer:
      return .done(await submitOnCloud(
        submission: submission,
        opener: cloudOpener,
        displayText: opener,
        rawText: rawText,
        attachments: files,
        issues: issues,
        existingBranch: cloudLaneExistingBranchRef(lane.branchRef)
      ))
    case .refused(let sentence):
      ADEHaptics.error()
      errorMessage = sentence
      return .done(false)
    }
  }

  /// The workspace owner, held by its key, and the lane's project (or the
  /// open one for a new lane): a later switch of either never moves a step.
  func workspaceStartTarget(_ existingLane: LaneSummary?) throws -> WorkChatStartTarget {
    // Resolve a namespaced lane before a fallback to the visible project
    // can override its actual checkout. Keep that owner through retries.
    if let existingLane, let repo = try syncService.laneRepo(laneId: existingLane.id) {
      return WorkChatStartTarget(repo: repo)
    }
    let laneScope = existingLane.map { workShellProjectScope(for: $0, projects: syncService.projects) }
    return WorkChatStartTarget(
      machineKey: syncService.workspaceMachineKey,
      projectId: laneScope?.projectId ?? activeProjectId,
      projectRootPath: laneScope?.projectRootPath ?? activeProjectRootPath
    )
  }

  /// A start the machine can take now: this phone runs it step by step
  /// behind its page, which opens at once (`WorkPhoneLaunch.swift`).
  func beginPhoneRun(
    request: WorkChatStartRequest,
    target: WorkChatStartTarget,
    files: [WorkChatInputAttachment],
    existingLane: LaneSummary?,
    wakeLane: LaneSummary?
  ) async {
    let plan = WorkPhoneLaunchPlan(
      kind: request.cliProvider == nil ? .chat : .cli,
      displayText: request.opener,
      sentText: workLaunchChatOpener(request.opener, issues: request.issues),
      files: files,
      issues: request.issues.compactMap(\.launchContext),
      provider: request.provider,
      modelId: request.modelId,
      existingLane: existingLane,
      newLaneName: autoCreatedLaneName(opener: request.opener),
      remoteRepo: target.remoteRepo,
      wakeName: wakeLane?.name,
      machineName: target.remoteRepo?.machineName,
      projectId: activeProjectId,
      projectRootPath: activeProjectRootPath,
      originClientId: syncService.pairingDeviceId,
      lead: request.lead
    )
    let machine = phoneLaunchSource.makeMachine(
      plan,
      syncService,
      request,
      target,
      wakeLane.map(wakeCloudLaneComputer),
      onRefreshLanes
    )
    let snapshot = WorkPhoneLaunches.shared.begin(plan, machine: machine, target: target, store: syncService.chatLaunchStore)
    ADEHaptics.success()
    await onLaunchStarted(snapshot)
  }

  /// A start on the workspace owner while its link is down: the calls go in
  /// one go, and the sync queue keeps what it can't send yet. Another
  /// machine keeps no queue for this phone, so a start there is refused.
  func runChainedStart(
    request: WorkChatStartRequest,
    target: WorkChatStartTarget,
    files: [WorkChatInputAttachment],
    existingLane: LaneSummary?
  ) async -> Bool {
    if let repo = target.remoteRepo {
      ADEHaptics.error()
      errorMessage = "Can’t reach \(repo.machineName) right now."
      return false
    }
    let outcome = await WorkChatStartCalls(sync: syncService, request: request).runInOneGo(
      files: files,
      existingLane: existingLane,
      laneName: autoCreatedLaneName(opener: request.opener),
      target: target,
      area: "work.start",
      refreshLanes: onRefreshLanes
    )
    switch outcome {
    case .chat(let chat, _, let sentText, let state, let refs):
      await onStarted(chat, sentText, true, state, refs)
      return true
    case .cli(let terminal, _):
      await onCliStarted(terminal)
      return true
    case .queued(let error, let consumesDraft):
      ADEHaptics.medium()
      // A queued CLI start owns its first input; the draft would send it
      // twice. A queued chat's opener was not sent, so the draft stays.
      errorMessage = consumesDraft ? nil : error.localizedDescription
      return consumesDraft
    case .maybeCreated(let error):
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    case .chatSendFailed(let chat, _, let refs, let error):
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      await onStarted(chat, request.opener, true, "failed", refs)
      return true
    case .failed(let error):
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
  }

  /// Builds the desktop-parity deterministic fallback name for an auto-created
  /// lane. The host can still replace this through the best-effort naming call.
  func autoCreatedLaneName(opener: String) -> String {
    workDeterministicAutoLaneName(from: opener, genericSuffix: workAutoLaneGenericSuffix())
  }
}

func workCliSupportsReasoningSelection(provider: String) -> Bool {
  let family = providerFamilyKey(provider)
  return family == "claude" || family == "codex" || family == "muse" || family == "droid" || family == "pi" || family == "antigravity"
}

func workCliInitialSessionTitle(provider: String, opener: String) -> String {
  let fallback = providerLabel(provider)
  let seed = WorkAttachmentTokenGrammar.stripTokens(in: opener)
    .replacingOccurrences(of: "\n", with: " ")
    .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    .trimmingCharacters(in: .whitespacesAndNewlines)
  guard !seed.isEmpty else {
    return fallback
  }
  let clipped: String
  if seed.count > 72 {
    let prefix = String(seed.prefix(72))
    clipped = prefix.replacingOccurrences(of: #"\s+\S*$"#, with: "", options: .regularExpression)
  } else {
    clipped = seed
  }
  return clipped.trimmingCharacters(in: CharacterSet(charactersIn: ".?!,:; ").union(.whitespacesAndNewlines))
}

/// The word a CLI start sends for the access pick (`cliPermissionWord`).
func workCliPermissionMode(provider: String, runtimeMode: String) -> String? {
  let word = workRuntimeWireFields(provider: provider, mode: runtimeMode).cliPermissionWord
  return word?.isEmpty == false ? word : nil
}

/// `LAUNCH_PROFILE_TOOL_TYPE` (apps/desktop/src/shared/cliLaunch.ts): the
/// terminal's tool type for each launch profile. The provider comes from
/// `workCliProviderForStart`, so it is always one of them.
func workCliToolType(provider: String) -> String {
  switch providerFamilyKey(provider) {
  case "claude": return "claude"
  case "codex": return "codex"
  case "cursor": return "cursor-cli"
  case "droid": return "droid"
  case "opencode": return "opencode"
  case "pi": return "pi"
  case "muse": return "muse"
  case "qwen": return "qwen"
  case "kimi": return "kimi"
  case "grok": return "grok"
  case "copilot": return "copilot"
  case "devin": return "devin"
  case "antigravity": return "antigravity"
  case "shell": return "shell"
  default: return provider
  }
}
