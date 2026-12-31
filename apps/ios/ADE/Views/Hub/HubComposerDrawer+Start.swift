import CryptoKit
import SwiftUI

// How the Hub's composer starts what Send asks for, as Work's new chat does
// (`WorkNewChatScreen+Start.swift`): through DAEX Cloud's account, by the
// machine itself, step by step on this phone, or offline in one go.

/// One id for every try at the project a first message makes, so a retry
/// after a lost answer gets the project the first try made. Another message
/// gets another id, and so does another account. It lives here because each
/// pose builds the composer again. It keeps a fingerprint of the message, not
/// its text.
@MainActor
enum HubNewProjectRequest {
  private static var pending: (accountUserId: String?, fingerprint: String, id: String, createdProjectId: String?)?

  static func id(forPrompt prompt: String) -> String {
    let accountUserId = AccountProjectStore.shared.activeUserId
    let fingerprint = fingerprint(of: prompt)
    if let pending, pending.accountUserId == accountUserId, pending.fingerprint == fingerprint { return pending.id }
    let id = UUID().uuidString
    pending = (accountUserId, fingerprint, id, nil)
    return id
  }

  /// Records the exact project id confirmed by the server for this pending prompt.
  static func recordCreatedProject(_ projectId: String, forPrompt prompt: String) {
    let accountUserId = AccountProjectStore.shared.activeUserId
    let fingerprint = fingerprint(of: prompt)
    let id = pending?.accountUserId == accountUserId && pending?.fingerprint == fingerprint
      ? pending!.id
      : UUID().uuidString
    pending = (accountUserId, fingerprint, id, projectId)
  }

  /// True only when this prompt confirmed creating this exact project id and its launch has not succeeded yet.
  static func isConfirmedCreatedProject(_ projectId: String, forPrompt prompt: String) -> Bool {
    guard let pending, let createdProjectId = pending.createdProjectId, createdProjectId == projectId else { return false }
    return pending.accountUserId == AccountProjectStore.shared.activeUserId
      && pending.fingerprint == fingerprint(of: prompt)
  }

  private static func fingerprint(of prompt: String) -> String {
    let message = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    return SHA256.hash(data: Data(message.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  static func clearAll() { pending = nil }
}

extension HubInlineComposer {
  /// Where a Hub start goes once DAEX Cloud's pick is read.
  enum StartRoute {
    /// Handled here (a start through the account, or a refusal); its answer.
    case done(Bool)
    /// The picked machine and project.
    case picked
    /// A cloud lane's computer: known now, or woken as the start's first step.
    case cloudLane(RemoteRosterLane, repo: WorkRemoteMachineRepo?, wake: (@MainActor () async -> CloudLaneChatRoute)?)
  }

  @MainActor
  func submit(_ submission: HubComposerLiveSelection.Submission) async -> Bool {
    let rawOpener = submission.text
    let issues = submission.issues
    let files = workChatInputReadyAttachments(submission.attachments)
    let rawText = rawOpener.trimmingCharacters(in: .whitespacesAndNewlines)
    let opener = workChatOutgoingText(rawOpener, attachmentCount: files.count)
    guard canStart, !opener.isEmpty, !modelId.isEmpty else { return false }
    errorIsGitHubHold = false
    guard !cloudCliBlocked else {
      errorMessage = cloudRoute.issue ?? "Switch to CLI or pick another model to use Chat on \(Brand.cloudName)."
      return false
    }
    let availabilityMode: WorkCursorAvailabilityMode = sessionMode == .cli ? .cli : .chat
    guard draftPayer?.isApi == true || workModelAllowedForAvailabilityMode(modelId: modelId, provider: provider, mode: availabilityMode) else {
      errorMessage = sessionMode == .cli
        ? "This model is available for chat only. Choose a CLI-capable model."
        : "This model is available for CLI only. Choose a chat-capable model."
      return false
    }
    var cloudLane: (lane: RemoteRosterLane, repo: WorkRemoteMachineRepo?, wake: (@MainActor () async -> CloudLaneChatRoute)?)?
    switch await routeCloudPick(submission: submission, opener: opener, rawText: rawText, files: files) {
    case .done(let started): return started
    case .picked: break
    case .cloudLane(let lane, let repo, let wake): cloudLane = (lane, repo, wake)
    }
    guard files.isEmpty || canUploadAttachments else {
      errorMessage = "Reconnect to attach images."
      return false
    }
    guard let project = pickedProject else {
      errorMessage = "Pick a project first."
      return false
    }
    let existingLane: LaneSummary?
    if let cloudLane {
      // The lane id names its computer, so every call goes there.
      var lane = cloudLane.lane.asLaneSummary()
      if let repo = cloudLane.repo { lane.id = workRemoteLaneId(machineKey: repo.machineKey, laneId: lane.id) }
      existingLane = lane
    } else {
      existingLane = isAutoCreateLane ? nil : lanesForPickedProject.first { $0.id == selectedLaneId }?.asLaneSummary()
      if !isAutoCreateLane, existingLane == nil {
        errorMessage = "Pick a lane."
        return false
      }
    }
    // A computer's DAEX Free Models need the same answers as DAEX Cloud's.
    guard await askFreeModelsIfNeeded(submission), !cloudCliBlocked, payerIsReady() else { return false }
    // Fixed here: a later change of the composer or a key never moves this start.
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
        issues: issues,
        rawText: rawText,
        opener: opener,
        cli: sessionMode == .cli,
        lead: startChoice == .lead,
        namingSurface: .hubComposer
      )
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
    let cliProvider = request.cliProvider
    // The picked machine is workspace by now (`dispatch`): it and the picked
    // project hold for every step, Retry and cleanup.
    let target = cloudLane?.repo.map(WorkChatStartTarget.init(repo:))
      ?? WorkChatStartTarget(machineKey: syncService.workspaceMachineKey, projectId: project.id, projectRootPath: project.rootPath)
    if draftPayer?.isApi != true { WorkComposerPreferences.save(composerSelection) }
    busy = true
    errorMessage = nil
    errorIsGitHubHold = false
    defer { busy = false }

    // A new lane and a plain chat: the machine owns the whole start in the
    // picked project (`chat.startLaunch`), and the Hub reports it at once.
    if let launch = ChatLaunchRequest(
      composerOpener: opener,
      laneName: workDeterministicAutoLaneName(from: opener, genericSuffix: workAutoLaneGenericSuffix()),
      provider: provider,
      modelId: modelId,
      reasoningEffort: reasoningEffort,
      codexFastMode: codexFastMode,
      presetId: request.presetId,
      credentialId: request.credentialId,
      cloudKeyVersion: request.cloudKeyVersion,
      disableAutomaticApiKey: request.disableAutomaticApiKey,
      connectionChoice: request.connectionChoice,
      piMetadata: request.piMetadata,
      wire: request.wire,
      projectId: project.id,
      projectRootPath: project.rootPath,
      originClientId: syncService.pairingDeviceId,
      isAutoCreateLane: isAutoCreateLane,
      isChatSession: sessionMode == .chat,
      cursorCloudMode: false,
      // Issue links need a call after the create; the machine's start has none.
      hostCanStartLaunch: cloudLane == nil && syncService.canStartChatLaunch && issues.isEmpty,
      instanceId: request.accountId,
      lead: request.lead
    ) {
      let calls = WorkChatStartCalls(sync: syncService, request: request)
      let snapshot = syncService.beginChatLaunch(launch) {
        try await calls.saveFiles(files, target: target)
      }
      saveLastDestination(projectId: project.id, laneId: workAutoCreateLaneSentinelId)
      // Pricing v3: the opener is that chat's proof on a DAEX Cloud computer, as on Work's new chat.
      if sessionMode == .chat {
        cloudNoteOpeningMessageSent(
          machineKey: target.machineKey,
          chatId: snapshot.chatSessionId,
          laneId: isAutoCreateLane ? nil : (existingLane?.id ?? selectedLaneId),
          sync: syncService
        )
      }
      ADEHaptics.success()
      picksLead = false
      collapse()
      onCreated(HubCreatedChat(
        projectId: project.id,
        projectRootPath: project.rootPath,
        projectName: project.displayName,
        laneName: launch.laneName,
        sessionId: snapshot.chatSessionId,
        isCli: false,
        provider: provider
      ))
      return true
    }

    let reachable = cloudLane?.wake != nil
      || (target.remoteRepo.map { machineFleet.isLive($0.machineKey) } ?? syncService.canAskForLiveRequests())
    guard reachable else {
      return await runChainedStart(request: request, target: target, project: project, files: files, existingLane: existingLane)
    }
    // Every other start: this phone runs it step by step behind its page
    // (`WorkPhoneLaunch.swift`), which the toast opens at once. A cloud
    // lane's start is listed under the open project, as Work lists it.
    let listedProjectId = cloudLane == nil ? project.id : (syncService.activeProjectId ?? project.id)
    let listedRootPath = cloudLane == nil ? project.rootPath : syncService.activeProjectRootPath
    let plan = WorkPhoneLaunchPlan(
      kind: cliProvider == nil ? .chat : .cli,
      displayText: opener,
      sentText: workLaunchChatOpener(opener, issues: issues),
      files: files,
      issues: issues.compactMap(\.launchContext),
      provider: provider,
      modelId: modelId,
      existingLane: existingLane,
      newLaneName: workDeterministicAutoLaneName(from: opener, genericSuffix: workAutoLaneGenericSuffix()),
      remoteRepo: target.remoteRepo,
      wakeName: cloudLane?.wake == nil ? nil : cloudLane?.lane.displayName,
      machineName: target.remoteRepo?.machineName,
      projectId: listedProjectId,
      projectRootPath: listedRootPath,
      originClientId: syncService.pairingDeviceId,
      lead: request.lead
    )
    let syncService = syncService
    let machine = WorkPhoneLaunchMachine.live(
      sync: syncService,
      request: request,
      target: target,
      wake: cloudLane?.wake,
      refreshLanes: { syncService.requestRosterSnapshot() }
    )
    let snapshot = WorkPhoneLaunches.shared.begin(plan, machine: machine, target: target, store: syncService.chatLaunchStore)
    // A cloud lane's start keeps the destination the person picked (DAEX Cloud).
    if cloudLane == nil {
      saveLastDestination(projectId: project.id, laneId: isAutoCreateLane ? workAutoCreateLaneSentinelId : selectedLaneId)
    }
    ADEHaptics.success()
    picksLead = false
    collapse()
    // The start's page, under its launch id: it paints at once, and a CLI
    // start becomes its terminal there.
    onCreated(HubCreatedChat(
      projectId: listedProjectId,
      projectRootPath: listedRootPath,
      projectName: project.displayName,
      laneName: snapshot.laneName,
      sessionId: snapshot.launchId,
      isCli: cliProvider != nil,
      provider: provider,
      opensLaunchPage: true
    ))
    return true
  }

  /// DAEX Cloud picked: a new lane, or a cloud lane with no computer, starts
  /// through the account; a cloud lane's computer runs the chat like any
  /// other machine, woken first when it sleeps (as on Work's new chat).
  @MainActor
  func routeCloudPick(
    submission: HubComposerLiveSelection.Submission,
    opener: String,
    rawText: String,
    files: [WorkChatInputAttachment]
  ) async -> StartRoute {
    guard pickedAccountCloud else { return .picked }
    guard !isAutoCreateLane,
          let lane = lanesForPickedProject.first(where: { $0.id == selectedLaneId }),
          let cloudProject = accountCloudProject else {
      return .done(await submitOnCloud(submission: submission, opener: opener, rawText: rawText, attachments: files))
    }
    guard let origin = cloudProject.canonicalCloudOrigin else {
      ADEHaptics.error()
      errorMessage = workNewChatLocalProjectCloudRefusal
      return .done(false)
    }
    switch syncService.routeNewChatToCloudLaneWithoutWake(fleetKey: nil, laneId: lane.id, laneName: lane.displayName, origin: origin) {
    case nil:
      let syncService = syncService
      return .cloudLane(lane, repo: nil, wake: {
        await syncService.routeNewChatToCloudLane(fleetKey: nil, laneId: lane.id, laneName: lane.displayName, origin: origin)
      })
    case .computer(let repo):
      return .cloudLane(lane, repo: repo, wake: nil)
    case .noComputer:
      return .done(await submitOnCloud(submission: submission, opener: opener, rawText: rawText, attachments: files))
    case .refused(let sentence):
      ADEHaptics.error()
      errorMessage = sentence
      errorIsGitHubHold = isCloudGitHubHoldActive
      return .done(false)
    }
  }

  /// A start on the workspace owner while its link is down: the calls go in
  /// one go, and the sync queue keeps what it can't send yet. Another
  /// machine keeps no queue for this phone, so a start there is refused.
  @MainActor
  func runChainedStart(
    request: WorkChatStartRequest,
    target: WorkChatStartTarget,
    project: MobileProjectSummary,
    files: [WorkChatInputAttachment],
    existingLane: LaneSummary?
  ) async -> Bool {
    if let repo = target.remoteRepo {
      ADEHaptics.error()
      errorMessage = "Can’t reach \(repo.machineName) right now."
      return false
    }
    let syncService = syncService
    let outcome = await WorkChatStartCalls(sync: syncService, request: request).runInOneGo(
      files: files,
      existingLane: existingLane,
      laneName: workDeterministicAutoLaneName(from: request.opener, genericSuffix: workAutoLaneGenericSuffix()),
      target: target,
      area: "hub.start",
      refreshLanes: { syncService.requestRosterSnapshot() }
    )
    func created(_ sessionId: String, lane: LaneSummary, isCli: Bool) -> HubCreatedChat {
      HubCreatedChat(
        projectId: project.id,
        projectRootPath: project.rootPath,
        projectName: project.displayName,
        laneName: lane.name,
        sessionId: sessionId,
        isCli: isCli,
        provider: request.provider
      )
    }
    func opened(_ chat: HubCreatedChat) {
      saveLastDestination(projectId: project.id, laneId: isAutoCreateLane ? workAutoCreateLaneSentinelId : selectedLaneId)
      ADEHaptics.success()
      picksLead = false
      collapse()
      onCreated(chat)
    }
    switch outcome {
    case .chat(let chat, let lane, _, _, _):
      opened(created(chat.sessionId, lane: lane, isCli: false))
      return true
    case .cli(let terminal, let lane):
      opened(created(terminal.id, lane: lane, isCli: true))
      return true
    case .queued(let error, let consumesDraft):
      ADEHaptics.medium()
      // A queued CLI start owns its first input; the draft would send it
      // twice. A queued chat's opener was not sent: the lane and the draft
      // stay until the pending chat shows after the reconnect.
      errorMessage = consumesDraft ? nil : error.localizedDescription
      return consumesDraft
    case .maybeCreated(let error):
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    case .chatSendFailed(let chat, let lane, _, let error):
      // The chat may already run the message: the toast opens it, and the
      // draft comes back without being sent again.
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      onCreated(created(chat.sessionId, lane: lane, isCli: false))
      return false
    case .failed(let error):
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
  }

  /// The project a DAEX Cloud start runs in. An account with no projects gets
  /// a private one here, named from the message, after every refusal that
  /// could stop the start. Nil (with the error set) when it was not made.
  @MainActor
  private func cloudStartProject(prompt: String, requestId: String?) async -> AccountProject? {
    guard startsNewProject else {
      if accountCloudProject == nil { errorMessage = "Pick a project first." }
      return accountCloudProject
    }
    let accountProjects = AccountProjectStore.shared
    // The new project reaches the list before this returns: keep the pick.
    holdsDestination = true
    do {
      let project = try await accountProjects.createHosted(
        name: hubProjectName(fromPrompt: prompt),
        requestId: requestId ?? HubNewProjectRequest.id(forPrompt: prompt)
      )
      // Stays picked if the launch fails later: the next send runs in this confirmed project.
      HubNewProjectRequest.recordCreatedProject(project.id, forPrompt: prompt)
      pickedProjectId = project.id
      keepPick()
      return project
    } catch {
      ADEHaptics.error()
      CrashReporting.captureProjectFailure(error, area: "hub.first_project")
      let change = error as? AccountProjectsClient.ChangeError
      // Clear pending state on any definitive rejection so retries never carry over stale state.
      if change?.unconfirmed != true { HubNewProjectRequest.clearAll() }
      if change?.code == "verification_required" || change?.code == "unverified_ip_rate_limited" {
        let account = AccountCloudStore.shared.account
        let mentionsGitHub = change?.message.localizedCaseInsensitiveContains("github") == true
        let isDeviceCreditRefusal = change?.code == "verification_required" && (
          change?.message.localizedCaseInsensitiveContains("already used another account") == true
          || (!mentionsGitHub && account?.freePlan?.state == "refused")
        )
        errorIsGitHubHold = !isDeviceCreditRefusal
        errorMessage = isDeviceCreditRefusal
          ? (cloudPhoneWords(change?.message) ?? "This computer already used another account's free plan.")
          : (cloudPhoneWords(change?.message)
            ?? account.flatMap(cloudFreeGithubHoldLine)
            ?? "Connect a GitHub account (at least 30 days old) before creating a project.")
      } else {
        errorIsGitHubHold = false
        errorMessage = change.map { cloudPhoneWords($0.message) ?? "\(Brand.name) couldn't create the project right now." }
          ?? SyncUserFacingError.message(for: error)
      }
      // The answer was lost: the project may exist. The fresh list then moves
      // the destination to it, so the next send does not make a second one.
      holdsDestination = false
      if change?.unconfirmed == true { await accountProjects.refresh(startingNow: true) }
      return nil
    }
  }

  /// OpenCode Zen's free model where this chat would run.
  var freeModelsZenId: String? {
    NewChatCloudPick.zenModelId(onCloud: pickedAccountCloud, cloudLaunches: cloudLaunches)
  }

  /// OpenCode Zen as the person's pick (Work's rule): the free default leaves it alone.
  func pickOpenCodeZen(_ zen: String) {
    guard !busy else { return }
    modelPickedByPerson = true
    payers.pick(nil, modelId: zen, from: (provider, modelId))
    cloudFreeDefaultPick = nil
    useCloudModel(provider: "opencode", modelId: zen)
  }

  /// Before a send: the DAEX Free Models question, and whether the send may
  /// go. False: nothing is sent, and the message comes back to the box.
  @MainActor
  func askFreeModelsIfNeeded(_ submission: HubComposerLiveSelection.Submission) async -> Bool {
    // An open question is kept with its message for the next layout (a pose
    // change), which asks again; only this layout's answer clears it.
    let live = liveSelection
    let question = HubComposerLiveSelection.FreeModelsQuestion(
      owner: layoutId, text: submission.text, attachments: submission.attachments, issues: submission.issues
    )
    let ask = Binding<WorkCloudFreeModelsAsk?>(
      get: { cloudFreeModelsAsk },
      set: { opened in
        cloudFreeModelsAsk = opened
        if opened != nil { live.freeModelsQuestion = question }
      }
    )
    let goes = await askFreeModels(into: ask)
    if live.freeModelsQuestion?.owner == question.owner { live.freeModelsQuestion = nil }
    // The person signed out, or the next layout asks this again: nothing starts here.
    return goes && liveSelection.submission(submission.id) != nil
  }

  /// `NewChatCloudPick.askFreeModelsIfNeeded` for this composer's model, with its answer applied.
  @MainActor
  func askFreeModels(turningOn: Bool = false, into ask: Binding<WorkCloudFreeModelsAsk?>) async -> Bool {
    guard sessionMode == .chat, workIsAdeFreeModel(modelId) else { return true }
    let asked = modelId
    let name = cloudLaunches.catalog?.providers.first { $0.provider == provider }?.models.first { $0.id == asked }?.displayName
      ?? prettyWorkChatModelName(asked)
    busy = true
    let answer = await NewChatCloudPick.askFreeModelsIfNeeded(
      modelId: asked, modelName: name, turningOn: turningOn, cloudStore: cloudStore,
      zenModelId: { freeModelsZenId }, into: ask
    )
    // Set before `busy` ends: a start ending runs the free default again.
    adsOffModelId = answer == .adsOff ? asked : (answer == .stop(nil) ? adsOffModelId : nil)
    busy = false
    switch answer {
    case .send: return true
    case .sendOn(let zen):
      pickOpenCodeZen(zen)
      return true
    case .adsOff: return false
    case .stop(let message):
      if let message { errorMessage = message }
      return false
    }
  }

  /// A chat on ADE Cloud through the account server (as the Work screen
  /// starts one): a new cloud lane, or an existing one. The project's Work
  /// tab opens on the launch's page as soon as the launch has its id.
  @MainActor
  func submitOnCloud(
    submission: HubComposerLiveSelection.Submission,
    opener: String,
    rawText: String,
    attachments: [WorkChatInputAttachment]
  ) async -> Bool {
    let issues = submission.issues
    errorIsGitHubHold = false
    // A Mac always uses credits, and so does a bigger size picked for a new
    // lane; otherwise the server picks the size and refuses one that needs credits itself.
    // Before anything starts: the time left or a sign-in only the desktop can make.
    if let refusal = cloudPick.refusal(opener: opener, cloudStore: cloudStore) {
      errorMessage = refusal
      errorIsGitHubHold = isCloudGitHubHoldActive
      return false
    }
    guard accountCloudProject != nil || startsNewProject else {
      errorMessage = "Pick a project first."
      return false
    }
    // The first message on a DAEX Free Model asks about its ads first; a no sends nothing.
    guard await askFreeModelsIfNeeded(submission) else { return false }
    // Tracking left off can move the model: the Mac's refusal reads the one that sends.
    let pick = cloudPick
    let listed = cloudLaunches.catalog?.providers.first { $0.provider == provider }?.models.first { $0.id == modelId }
    // A saved API connection runs its own models: the catalog doesn't list them.
    let direct = draftPayer?.isApi == true
    guard direct || listed != nil else {
      errorMessage = "Pick a model \(Brand.cloudName) runs."
      return false
    }
    let files: [CloudLaunchUploadFile]
    switch NewChatCloudPick.uploadFiles(attachments) {
    case .success(let read): files = read
    case .failure(let refusal):
      errorMessage = refusal.message
      return false
    }
    let pickedLane = isAutoCreateLane ? nil : lanesForPickedProject.first { $0.id == selectedLaneId }
    let existingLane: (id: String, name: String)? = pickedLane.map { (id: $0.id, name: $0.name) }
    if !isAutoCreateLane, existingLane == nil {
      errorMessage = "Pick a lane."
      return false
    }
    // A lane the project has: only a lane whose computer was deleted gets
    // here (`submit` sends a lane with a computer to that computer through
    // `routeNewChatToCloudLane`), and starts on a new computer on its branch.
    var existingBranch: String?
    if let pickedLane {
      guard let branch = cloudLaneExistingBranchRef(pickedLane.branchRef) else {
        errorMessage = NewChatCloudPick.unknownBranchRefusal
        return false
      }
      existingBranch = branch
    }
    if let refusal = pick.macRefusal {
      errorMessage = refusal
      return false
    }
    // Creating the first project changes pickedProjectId, which resets the
    // composer's one-time choice. Keep this launch on the route shown at Send.
    guard !cloudCliBlocked, payerIsReady() else { return false }
    let payer = payerFields
    let startProvider = provider
    let startModel = modelId
    if !isOnCloudFreeDefault, !direct { WorkComposerPreferences.save(composerSelection) }
    busy = true
    errorMessage = nil
    errorIsGitHubHold = false
    guard let project = await cloudStartProject(prompt: rawText, requestId: submission.hostedRequestId),
          liveSelection.submission(submission.id) != nil else {
      busy = false
      return false
    }
    guard let origin = project.canonicalCloudOrigin else {
      busy = false
      ADEHaptics.error()
      errorMessage = workNewChatLocalProjectCloudRefusal
      return false
    }
    // The issues go with the message in the desktop's shape; one that can't
    // be built stays in the text (Work's rule).
    let issueAttachments = issues.compactMap(\.contextAttachment)
    let outcome = await cloudLaunches.start(
      accountProjectId: project.id,
      origin: origin,
      prompt: workLaunchChatOpener(opener, issues: sessionMode == .cli ? issues : issues.filter { $0.contextAttachment == nil }),
      provider: startProvider,
      modelId: startModel,
      cli: sessionMode == .cli,
      presetId: payer.presetId,
      instanceId: payer.instanceId,
      credentialId: payer.credentialId,
      expectedCloudKeyVersion: payer.cloudKeyVersion,
      disableAutomaticApiKey: payer.disableAutomaticApiKey,
      connectionChoice: payer.connectionChoice,
      effort: reasoningEffort,
      fast: codexFastMode && listed?.fast == true,
      runtimeMode: runtimeMode,
      copilotContextTier: copilotContextTier,
      copilotAutoTier: copilotAutoTier,
      // The person's own words when the sent text adds the picked issues.
      displayText: opener,
      contextAttachments: issueAttachments,
      files: files,
      existingLane: existingLane,
      existingBranch: existingBranch,
      newLaneName: existingLane == nil && submission.checkoutMode != "primary"
        ? workDeterministicAutoLaneName(from: rawText, genericSuffix: workAutoLaneGenericSuffix())
        : nil,
      checkoutMode: submission.checkoutMode,
      os: pick.os,
      sizeId: pick.sizeId,
      sizeChoice: pick.sizeChoice,
      shownFiles: workCloudLaunchShownFiles(attachments),
      using: syncService,
      onCreated: { launchId in
        // The launch holds the message and its files from here on.
        liveSelection.accept(submission.id)
        // The launch's page opens at once, in the project's Work tab: the
        // start can take a minute, and the page shows it, then the chat. A
        // start that fails says so there, with Retry.
        syncService.openAccountProjectScope(project.id)
        cloudLaunches.requestPage(launchId, accountProjectId: project.id)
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
    if cloudLaunches.entries.first(where: { $0.launchId == launchId })?.startError == nil {
      HubNewProjectRequest.clearAll()
      ADEHaptics.success()
    } else {
      ADEHaptics.error()
    }
    return true
  }
}
