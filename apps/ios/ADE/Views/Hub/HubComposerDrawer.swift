import SwiftUI

// The hub's bottom "type to vibecode" composer. The box pinned to the bottom of
// the hub IS the real composer — focusing it raises the keyboard and expands
// the full new-chat controls in place (the project and Run on pills, then the
// model/access/Chat-or-CLI row) directly above the keyboard, mirroring the
// in-project new-chat composer (`WorkNewChatScreen`). Collapsing the keyboard
// hides the controls but keeps the draft text and every setting; send works
// from the minimized box too. On send it creates the chat IN THE CHOSEN
// PROJECT IN PLACE (no active-project switch), reports the created chat back
// through `onCreated`, and collapses. The hub surfaces a toast; it does NOT
// navigate into the chat.
//
// The picker also lists the projects of the other live machines. Sending,
// starting a shell, or importing a session on one of those runs directly over
// that machine's peer connection, scoped to the owning project and lane,
// without switching the workspace owner.

// MARK: - Public surface (the hub depends on these names)

/// A chat created from the hub composer, handed back to the hub via `onCreated`
/// after a successful create (the composer has already collapsed by then).
struct HubCreatedChat: Equatable {
  let projectId: String
  let projectRootPath: String?
  let projectName: String
  let laneName: String
  let sessionId: String
  let isCli: Bool
  /// Provider the session was created with (e.g. "claude", "cursor").
  let provider: String?
  /// Set when the session lives on another machine (a cloud lane's computer):
  /// the toast opens it through that machine, with `projectId` its checkout's.
  var machineKey: String? = nil
  /// `sessionId` is a start this phone runs: its page opens under the
  /// launch id, as a chat stub, and becomes the chat or terminal in place.
  var opensLaunchPage = false
  /// Lane id on the owning checkout, when known at creation (used by shell/CLI
  /// toast opens to keep peer terminal routing and workspace fallback scoped).
  var laneId: String? = nil
  /// Terminal summary returned by `startShellSession`, allowing immediate peer
  /// terminal streaming before a roster delta arrives.
  var terminalSession: TerminalSessionSummary? = nil

  /// Tool type for the toast's Open-shortcut stub. A CLI session must never
  /// read as a chat (the cross-project chat quick-look renders blank for it);
  /// a chat keeps its provider-derived chat tool type so quick-look applies.
  /// A start's page is a chat stub either way, so it paints at once.
  var stubToolType: String {
    if isCli, !opensLaunchPage { return "cli" }
    let normalized = provider?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    if normalized.isEmpty { return "claude-chat" }
    return "\(normalized)-chat"
  }
}

// MARK: - Inline composer

/// The one animation every hub-composer expand/collapse rides on — shared with
/// HubScreen so a tap-outside collapse moves identically to a focus expand.
let hubComposerSpring = Animation.spring(response: 0.34, dampingFraction: 0.86)

struct HubInlineComposer: View {
  /// The space the composer leaves under its box, for a layout that lines
  /// the box up with something else (`duoEdgeBarAlignedBottom`).
  static let bottomPadding: CGFloat = 8

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  /// The account list: a project removed from ADE leaves the destination.
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  /// ADE Cloud's launches and model catalog: a chat on ADE Cloud starts
  /// through the account server, with no computer of its own linked yet.
  @ObservedObject var cloudLaunches = AccountCloudLaunchStore.shared
  @ObservedObject var cloudStore = AccountCloudStore.shared
  /// The message being sent: every layout of this composer reads the same one.
  @ObservedObject var liveSelection = HubComposerLiveSelection.shared
  var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject var machineFleet: MachineFleet

  /// Owned by the hub so taps on the list behind the composer can collapse it.
  @Binding var expanded: Bool
  let onCreated: (HubCreatedChat) -> Void

  // Composer selection (seeded from the app-wide "last used" record in init so
  // the provider/model onChange handlers don't reset runtimeMode on first
  // layout — same gotcha the in-project new-chat screen guards against).
  @State var provider: String = "claude"
  // A new cloud lane's computer (the Run on sheet's sizes): Linux at Small until
  // picked, then kept for this run with the destination (`HubComposerLiveSelection`).
  @State private var cloudMac = false
  @State private var cloudSizeId = cloudDefaultStartSizeId
  /// The person chose `cloudSizeId` in the menu: the start says `picked`.
  @State private var cloudSizePicked = false
  /// The Run on sheet is open. Held here, not in the pill, so a pose change
  /// that draws the pill again keeps it open.
  @State private var runOnPresented = false
  /// An offline computer of the Run on sheet that is being connected, and one
  /// that did not answer.
  @State private var connectingMachineKey: String?
  @State private var unreachableMachineKey: String?
  /// Goes up with every project, lane or computer the person picks. A
  /// connection that ends after a newer pick changes nothing.
  @State private var destinationSelectionGeneration = 0
  /// The DAEX Free Models sheet a first message opened.
  @State var cloudFreeModelsAsk: WorkCloudFreeModelsAsk?
  /// The DAEX Free Model a send stopped on because ads are off (Work's rule).
  @State var adsOffModelId: String?
  /// This layout's own composer: the open DAEX Free Models question it
  /// recorded (`HubComposerLiveSelection.freeModelsQuestion`) is its own.
  @State var layoutId = UUID()
  /// The question the layout before this one had open, asked again here with
  /// its message once this one appears.
  @State private var resumedFreeModelsQuestion: HubComposerLiveSelection.FreeModelsQuestion?
  /// The free model DAEX Cloud's free default put the composer on: never
  /// saved as the person's pick.
  @State var cloudFreeDefaultPick: String?
  /// The person picked a model in this composer: DAEX Cloud's free default
  /// leaves it alone (Work's rule, `NewChatCloudPick.takesFreeDefault`).
  @State var modelPickedByPerson = false
  /// Empty until a saved pick, the machine's defaults or a free default fills it:
  /// a new person with no provider never sees Claude picked while catalogs load.
  @State var modelId: String = ""
  @State var runtimeMode: String = "default"
  @State var reasoningEffort: String = ""
  @State var codexFastMode: Bool = false
  /// Copilot's context and Auto tiers, as the Work screen keeps them.
  @State var copilotContextTier: String = "default"
  @State var copilotAutoTier: String? = nil
  @State var sessionMode: WorkNewSessionMode = .chat
  /// The accounts and keys this chat can start on, and the one it does.
  @StateObject var payers = WorkPayerModel()
  @StateObject private var mentionSuggestions = WorkComposerSuggestionController()
  /// The person picked Lead for this start (`startChoice` says whether it holds).
  @State var picksLead = false
  /// The catalog option the picker handed us, kept so fast-tier support is read
  /// from the live host-advertised model rather than re-derived from the
  /// curated iOS catalog (which can miss a freshly advertised fast model).
  @State var selectedModelOption: WorkModelOption?

  // Destination (Project ▸ Lane). `selectedLaneId` is a real lane id or the
  // auto-create sentinel; both are resolved against the TARGET project on send.
  @State var pickedProjectId: String = ""
  @State var selectedLaneId: String = ""
  /// The machine of the picked project when it is not the workspace owner one.
  @State var pickedMachineKey: String?
  /// The picked computer has no copy of the project: Send copies it there
  /// first. `pickedProjectId` is the account project's id meanwhile.
  @State private var copyFirst: WorkCopyFirstPick?
  /// The copy Send asks the person to confirm. The message stays in the box.
  @State private var copySheet: WorkCopyFirstPick?
  /// A send to another machine is switching the workspace owner and then sending:
  /// the roster refreshes this causes must not reset the chosen destination.
  @State var holdsDestination = false

  // UI / flow.
  @State private var draft: String = ""
  @State private var attachments: [WorkChatInputAttachment] = []
  /// Issues the start carries, picked from the ⋯ menu as on Work's new chat.
  @State private var launchIssues: [WorkLaunchIssue] = []
  @State private var linearIssuePickerPresented = false
  @State private var githubIssuePickerPresented = false
  @State var busy: Bool = false
  @State var errorMessage: String?
  @State var errorIsGitHubHold: Bool = false
  @State private var modelPickerPresented = false
  @State private var grokCloudDraftPayer: WorkGrokCloudDraftPayer? = nil
  @State private var placePresented = false
  /// The picked project's icon, as the place sheet shows it: a copy on a
  /// computer can have one where DAEX Cloud has none.
  @State private var placeIcon: String?
  @State private var addProjectPresented = false
  /// The place sheet closed to open the sheet that adds a project.
  @State private var addProjectAfterPlace = false
  /// A session import, on the lane it starts from.
  @State private var importTarget: HubImportTarget?
  @State private var presentedPicker: WorkComposerPicker?
  @EnvironmentObject private var dictationController: DictationController
  private var isDictating: Bool {
    dictationController.activeTargetId == dictationTargetId && dictationController.isPresentingRecording
  }
  @State private var composerFocused: Bool = false
  @StateObject private var dictationCoordinator = DictationInsertionCoordinator()

  private let dictationTargetId = "hub-new-chat-drawer"

  init(
    expanded: Binding<Bool>,
    onCreated: @escaping (HubCreatedChat) -> Void
  ) {
    self._expanded = expanded
    self.onCreated = onCreated
    var restoredProvider = "claude"
    var restoredModelId = ""
    if let saved = WorkComposerPreferences.load() {
      restoredProvider = saved.provider
      restoredModelId = saved.modelId
      _provider = State(initialValue: saved.provider)
      _modelId = State(initialValue: saved.modelId)
      _runtimeMode = State(initialValue: saved.runtimeMode)
      _reasoningEffort = State(initialValue: saved.reasoningEffort)
      _codexFastMode = State(initialValue: saved.codexFastMode)
    }
    var restoredProjectId = ""
    let live = HubComposerLiveSelection.shared
    if let projectId = live.projectId {
      // Built again for another pose: the pick made a moment ago stays.
      restoredProjectId = projectId
      _pickedProjectId = State(initialValue: projectId)
      _selectedLaneId = State(initialValue: live.laneId)
      _pickedMachineKey = State(initialValue: live.machineKey)
      _copyFirst = State(initialValue: live.copyFirst)
      _copySheet = State(initialValue: live.copySheet)
      _placePresented = State(initialValue: live.placeOpen)
      _picksLead = State(initialValue: live.picksLead)
      _cloudMac = State(initialValue: live.cloudMac)
      _cloudSizeId = State(initialValue: live.cloudSizeId)
      _cloudSizePicked = State(initialValue: live.cloudSizePicked)
      _runOnPresented = State(initialValue: live.runOnOpen)
      _modelPickedByPerson = State(initialValue: live.modelPickedByPerson)
      _launchIssues = State(initialValue: live.launchIssues)
      _adsOffModelId = State(initialValue: live.adsOffModelId)
      _grokCloudDraftPayer = State(initialValue: live.grokCloudDraftProjectId == restoredProjectId
        && live.grokCloudDraftProvider == restoredProvider
        ? live.grokCloudDraftPayer
        : nil)
      _composerFocused = State(initialValue: live.isFocused)
      _resumedFreeModelsQuestion = State(initialValue: live.freeModelsQuestion)
      // DAEX Cloud's free default is never saved as the model: it comes from here.
      if let free = live.cloudFreeDefaultPick {
        restoredProvider = "opencode"
        restoredModelId = free
        _cloudFreeDefaultPick = State(initialValue: free)
        _provider = State(initialValue: "opencode")
        _modelId = State(initialValue: free)
        _reasoningEffort = State(initialValue: "")
        _codexFastMode = State(initialValue: false)
      } else if let payer = live.payer, payer.isApi {
        // Nor is a saved API connection's model. `onAppearSetup` puts its payer back.
        restoredProvider = payer.harness.rawValue
        restoredModelId = live.payerModelId
        _provider = State(initialValue: restoredProvider)
        _modelId = State(initialValue: restoredModelId)
        _reasoningEffort = State(initialValue: "")
        _codexFastMode = State(initialValue: false)
      }
    } else if let kept = live.keptPick {
      restoredProjectId = kept.projectId
      _pickedProjectId = State(initialValue: kept.projectId)
      _selectedLaneId = State(initialValue: kept.laneId)
      _pickedMachineKey = State(initialValue: kept.machineKey)
    }
    // Restore the last explicitly chosen Chat/CLI interface for the restored
    // destination project (shared per-project store with the in-project New Chat
    // screen), honoring a stored CLI choice only when the restored model can run
    // in CLI — otherwise open on chat without discarding the preference. Seeding
    // the initial @State here keeps the sessionMode onChange from resetting
    // runtimeMode to the provider default. Switching the destination project
    // only updates the destination lane; the independent composer settings stay
    // untouched until the user changes them.
    _sessionMode = State(initialValue: WorkNewSessionModePreferences.resolvedMode(
      stored: WorkNewSessionModePreferences.load(projectId: restoredProjectId),
      modelId: restoredModelId,
      provider: restoredProvider
    ))
  }

  // MARK: Derived state

  /// Expanded while the user is composing, dictating, or inside one of the
  /// pickers (presenting a sheet/popover can resign the text field's focus —
  /// the panel must not collapse underneath it). `expanded` is explicit state
  /// (not derived from focus) so every change happens inside a spring
  /// transaction instead of snapping with the focus flip.
  private var isExpanded: Bool {
    expanded || isDictating || holdsSheet
  }

  /// One of the composer's own sheets owns the screen.
  private var holdsSheet: Bool {
    modelPickerPresented || cloudFreeModelsAsk != nil || placePresented || runOnPresented || importTarget != nil || copySheet != nil || presentedPicker != nil
  }

  /// Collapses the panel, keeping the draft text and all settings.
  func collapse() {
    composerFocused = false
    withAnimation(hubComposerSpring) { expanded = false }
  }

  var composerSelection: WorkComposerPreferences.Selection {
    WorkComposerPreferences.Selection(
      provider: provider,
      modelId: modelId,
      runtimeMode: runtimeMode,
      reasoningEffort: reasoningEffort,
      codexFastMode: codexFastMode
    )
  }

  var pickedProject: MobileProjectSummary? {
    if let copyFirst { return hubAccountCloudSummary(copyFirst.project) }
    if pickedAccountCloud { return accountCloudProject.map(hubAccountCloudSummary) }
    if pickedPeerMachineKey != nil { return pickedRemoteProject?.asRemoteMachineProjectSummary }
    return syncService.projects.first { $0.id == pickedProjectId }
  }

  /// Non-nil when the picked destination lives on a paired peer machine
  /// (neither the workspace owner nor DAEX Cloud's account-server route).
  private var pickedPeerMachineKey: String? {
    guard copyFirst == nil,
          let key = pickedMachineKey,
          key != ADECloudMachine.id,
          key != syncService.workspaceMachineKey
    else { return nil }
    return key
  }

  private var pickedRemoteMachine: MachineFleet.Machine? {
    pickedMachineKey.flatMap { machineFleet.machine(for: $0) }
  }

  private var pickedRemoteProject: RemoteRosterProject? {
    pickedRemoteMachine?.projects.first { $0.projectId == pickedProjectId }
  }

  var lanesForPickedProject: [RemoteRosterLane] {
    lanes(forProjectId: pickedProjectId)
  }

  var isAutoCreateLane: Bool {
    selectedLaneId == workAutoCreateLaneSentinelId
  }

  private var selectedLaneName: String {
    if isAutoCreateLane { return "New lane" }
    if let lane = lanesForPickedProject.first(where: { $0.id == selectedLaneId }) {
      return lane.displayName
    }
    return selectedLaneId.isEmpty ? "Select lane" : selectedLaneId
  }

  /// Fast mode only applies to in-app chat sessions on fast-tier models. The
  /// picker owns the control, but launch still gates the submitted value on the
  /// resolved session interface and model support.
  var fastModeSupported: Bool {
    guard sessionMode == .chat else { return false }
    if let option = selectedModelOption,
       workModelIdsEquivalent(option.id, modelId),
       option.supportsServiceTier("fast") {
      return true
    }
    return workComposerSupportsFastMode(modelId: modelId, provider: provider)
  }

  var canStart: Bool {
    !busy
      && !cloudCliBlocked
      && payerProblem == nil
      && !pickedProjectId.isEmpty
      && (isAutoCreateLane || !selectedLaneId.isEmpty)
      && !modelId.isEmpty
      // Send stays off while ADE Cloud can't take this start (the web's rule).
      && cloudPick.sendRefusal == nil
      && !awaitsPickedPlace
  }

  /// DAEX Cloud takes the files with the start itself, so it needs no computer.
  /// A peer machine advertises its own capability over its fleet connection.
  private var attachmentsAvailable: Bool {
    if pickedAccountCloud || copyFirst != nil { return true }
    if let key = pickedPeerMachineKey {
      return machineFleet.connection(for: key)?.commandDescriptor(for: "chat.saveTempAttachment")?.policy.allowsPhone == true
    }
    return syncService.supportsViewerRemoteAction("chat.saveTempAttachment")
  }

  var canUploadAttachments: Bool {
    if pickedAccountCloud || copyFirst != nil { return true }
    if let key = pickedPeerMachineKey {
      return attachmentsAvailable && machineFleet.connection(for: key)?.presentedLink.showsLive == true
    }
    return attachmentsAvailable
      && syncService.presentedLink.showsLive
  }

  /// A start runs here, or another layout of this composer has one that is
  /// not accepted yet.
  private var isSending: Bool { busy || liveSelection.isSubmitting }

  private var canSend: Bool {
    !liveSelection.isSubmitting && workChatInputCanSend(
      text: draft,
      attachments: attachments,
      baseEnabled: canStart,
      canUploadAttachments: canUploadAttachments
    )
  }

  // MARK: Body

  // The body is split in five parts: one modifier chain this long made the
  // type checker give up on older Xcode releases.
  var body: some View {
    accountObservers(destinationObservers(selectionObservers(composerChrome)))
    .sheet(isPresented: $placePresented, onDismiss: {
      // One sheet at a time: the add-project sheet opens once this one is gone.
      if addProjectAfterPlace {
        addProjectAfterPlace = false
        addProjectPresented = true
      } else {
        composerFocused = true
      }
    }) { placeSheet }
    .workRunOnSheet(
      isPresented: $runOnPresented,
      computer: cloudPick.choice,
      onDismiss: {
        unreachableMachineKey = nil
        composerFocused = true
      },
      rows: { runOnRows },
      onPick: pickRunOn
    )
    .workCopyFirstSheet($copySheet, onCopied: copyIsReady)
    .sheet(item: $importTarget) { target in
      NavigationStack {
        WorkImportSessionScreen(
          lane: target.lane,
          lanes: target.lanes,
          machineKey: target.peerCheckout?.machineKey,
          machineLanes: target.peerCheckout == nil ? [] : target.lanes,
          peerCheckout: target.peerCheckout,
          onCliImported: { session in
            finishImport(target, sessionId: session.id, laneId: session.laneId, isCli: true, provider: session.toolType)
          },
          onChatImported: { chat in
            finishImport(target, sessionId: chat.sessionId, laneId: chat.laneId, isCli: false, provider: chat.provider)
          }
        )
      }
      .environmentObject(syncService)
    }
    .onChange(of: expanded) { _, isOpen in
      if isOpen { composerFocused = true }
    }
    .workCloudFreeModelsAsk($cloudFreeModelsAsk)
    .sheet(isPresented: $addProjectPresented) {
      RemoteProjectAddSheet().environmentObject(syncService)
    }
    .sheet(isPresented: $modelPickerPresented, onDismiss: { composerFocused = true }) {
      WorkModelPickerSheet(
        currentModelId: modelId,
        currentProvider: provider,
        currentReasoningEffort: reasoningEffort,
        currentCodexFastMode: codexFastMode,
        launchAvailabilityMode: sessionMode == .cli ? .cli : .chat,
        onSwitchToChat: { pickStart(.chat) },
        lanes: lanesForPickedProject.map { $0.asLaneSummary() },
        // The Hub can have no open project: the models come from the picked one.
        catalogProject: pickedMachineKey == nil
          ? pickedProject.map { SyncCatalogProject(id: $0.id, rootPath: $0.rootPath) }
          : nil,
        isBusy: false,
        currentCopilotContextTier: copilotContextTier,
        currentCopilotAutoTier: copilotAutoTier,
        onSelectCopilotTiers: { context, auto in
          copilotContextTier = context
          copilotAutoTier = auto
        },
        // ADE Cloud lists its own models, never the connected machine's.
        cloudCatalog: pickedAccountCloud ? (cloudLaunches.catalog ?? .pending) : nil,
        // Another computer picked: its models, never the connected one's.
        freeModelsMachine: pickedCatalogMachine,
        catalogMachine: pickedCatalogMachine,
        payers: payers,
        onSelect: { option, pickedReasoning, runtimeProvider, pickedFastMode in
          // The person's pick: saved, and DAEX Cloud's free default leaves it alone.
          modelPickedByPerson = true
          cloudFreeDefaultPick = nil
          selectedModelOption = option
          modelId = option.id
          provider = option.isDirectConnectionModel
            // The model id is the connection's own: only its agent is known.
            ? runtimeProvider
            : sessionMode == .chat
              ? hubNormalizedChatProvider(runtimeProvider)
              : workResolveCliProvider(for: option.id, provider: runtimeProvider) ?? runtimeProvider
          let nextReasoning = pickedReasoning ?? ""
          if nextReasoning != reasoningEffort { reasoningEffort = nextReasoning }
          if pickedFastMode != codexFastMode { codexFastMode = pickedFastMode }
        }
      )
      .environmentObject(syncService)
    }
    // The pickers read the workspace owner's active project (Linear through
    // the account when no computer answers); the menu offers them only when
    // that is the picked project (`hubLinearIssuesAvailable`).
    .sheet(isPresented: $linearIssuePickerPresented, onDismiss: { composerFocused = true }) {
      WorkLinearIssuePickerSheet(syncService: syncService) { issue in
        addLaunchIssue(.linear(issue))
        linearIssuePickerPresented = false
      }
    }
    .sheet(isPresented: $githubIssuePickerPresented, onDismiss: { composerFocused = true }) {
      WorkGitHubIssuePickerSheet(syncService: syncService) { issue, repo in
        addLaunchIssue(.github(issue, owner: repo.owner, repo: repo.name))
        githubIssuePickerPresented = false
      }
    }
  }

  /// The computer the picker reads its models from.
  private var pickedCatalogMachine: WorkFreeModelsMachine {
    guard let key = copyFirst?.candidate.fleetKey ?? pickedMachineKey, !pickedAccountCloud, key != syncService.workspaceMachineKey else { return .automatic }
    return machineFleet.connection(for: key).map { .host($0) } ?? .unreachable
  }

  /// The panel, its gestures, draft persistence and the keyboard rule.
  private var composerChrome: some View {
    VStack(spacing: 12) {
      if isExpanded {
        startPills
          .transition(.move(edge: .bottom).combined(with: .opacity))
      }
      if errorMessage == nil, let refusal = cloudStartRefusal ?? cloudPick.sendRefusal {
        VStack(alignment: .leading, spacing: 8) {
          // Why Send is off, above the composer as the web's label says it.
          Text(refusal)
            .font(.caption)
            .foregroundStyle(ADEColor.warningText)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
          if cloudStartRefusal != nil, isCloudGitHubHoldActive {
            GitHubAuthRecoveryControls(
              forCloudLaunch: true,
              connectAccessibilityIdentifier: "Cloud.ConnectGitHub"
            ) {
              errorMessage = nil
              errorIsGitHubHold = false
            }
          }
        }
        .padding(.horizontal, 4)
      }
      if let errorMessage {
        VStack(alignment: .leading, spacing: 8) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
              .font(.caption)
              .foregroundStyle(ADEColor.dangerText)
            Text(errorMessage)
              .font(.footnote)
              .fixedSize(horizontal: false, vertical: true)
              .foregroundStyle(ADEColor.dangerText)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          if errorIsGitHubHold || isCloudGitHubHoldActive {
            GitHubAuthRecoveryControls(
              forCloudLaunch: true,
              connectAccessibilityIdentifier: "Cloud.ConnectGitHub"
            ) {
              self.errorMessage = nil
              self.errorIsGitHubHold = false
            }
          }
        }
        .padding(10)
        .background(ADEColor.danger.opacity(0.1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      }
      if adsOffHere {
        WorkFreeModelsAdsOffCard(
          modelId: modelId,
          disabled: busy,
          onTurnAdsOn: turnFreeModelAdsOn,
          onUseZen: freeModelsZenId.map { zen in { pickOpenCodeZen(zen) } },
          onOtherModels: { modelPickerPresented = true }
        )
      }
      if let problem = payerProblem, problem.fix != .wait || !cloudCliBlocked {
        WorkPayerNote(
          problem: problem,
          onPick: { modelPickerPresented = true },
          onRetry: {
            if usesGrokCloudDraftPayer {
              grokCloudDraftPayer = nil
              rememberLiveSelection()
              cloudLaunches.signInsMayHaveChanged()
              Task { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
            }
            Task { await payers.refresh(payerPlace, host: payerHost, using: syncService, force: true) }
          },
          onSettings: { syncService.settingsPresented = true }
        )
        .padding(.horizontal, 6)
      } else if let issue = cloudRoute.issue {
        WorkCloudKeyIssue(
          message: issue, onSwitchModel: { modelPickerPresented = true },
          onUseSubscription: provider == "claude" || provider == "codex" ? useCloudSubscription : nil,
              subscriptionInChat: CloudPlan.isOn(provider)
        ) {
          cloudLaunches.signInsMayHaveChanged()
          Task { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
        }
        .padding(.horizontal, 6)
      } else if cloudCliBlocked {
        WorkCloudCliNoteView(
          provider: provider == "codex" ? "codex" : "claude",
          paused: cloudCliBlocked,
          onSwitchToCli: useCloudSubscription,
          onUseKey: cloudRoute == .chooseKey ? useCloudKeyOnce : nil,
          onSwitchModel: { modelPickerPresented = true }
        )
        .padding(.horizontal, 6)
      } else if let billingNote = cloudBillingNote {
        billingNote
          .padding(.horizontal, 6)
      }
      if isExpanded, let payer = payers.shown(provider: provider, modelId: modelId, cli: sessionMode == .cli) {
        WorkPayerPill(label: payer.label, isAccount: draftPayer?.isAccount == true) { modelPickerPresented = true }
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      composerCard
    }
    .frame(maxWidth: 640)
    .frame(maxWidth: .infinity)
    .padding(.horizontal, 16)
    .padding(.top, isExpanded ? 12 : 0)
    .padding(.bottom, Self.bottomPadding)
    .workChatAttachmentPicker(
      isPresented: $presentedPicker.isPresenting(.photos),
      attachments: $attachments,
      onDismiss: { composerFocused = true }
    )
    .animation(hubComposerSpring, value: isExpanded)
    .animation(.easeOut(duration: 0.16), value: errorMessage != nil)
    // Dragging down anywhere on the panel collapses it (the keyboard follows
    // via the focus reset in collapse()).
    .gesture(
      DragGesture(minimumDistance: 16)
        .onEnded { value in
          if isExpanded && value.translation.height > 24 { collapse() }
        }
    )
    .onAppear { onAppearSetup() }
    .workPersistedDraft($draft, key: WorkComposerDraftStore.hubNewChatKey)
    .workPersistedDraftAttachments($attachments, key: WorkComposerDraftStore.hubNewChatKey)
    .workChatFileAttachmentPickers(
      presentedPicker: $presentedPicker,
      attachments: $attachments,
      onDismiss: { composerFocused = true }
    )
    .onChange(of: composerFocused) { _, focused in
      liveSelection.isFocused = focused
      if focused { withAnimation(hubComposerSpring) { expanded = true } }
    }
    .onChange(of: expanded) { _, nowExpanded in
      // The hub collapses us from the outside (tap on the list) by flipping the
      // binding — drop focus so the keyboard goes down with the panel.
      if !nowExpanded {
        composerFocused = false
      } else {
        cloudLaunches.signInsMayHaveChanged()
        if pickedMachineIsCloud {
          Task { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
        }
      }
    }
    // The keyboard can disappear while the panel is open (interactive scroll
    // dismissal). Never leave the panel expanded once the field lost focus —
    // unless a picker or dictation legitimately owns the screen. A field that
    // keeps focus means a hardware keyboard took over (iPad, a paired keyboard,
    // the simulator): its software keyboard "hides" the moment it shows, and
    // collapsing then made the composer impossible to open. The hub's tap
    // outside still collapses it.
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
      guard expanded,
            !holdsSheet,
            !isDictating else { return }
      // The text view reports a resign in `textViewDidEndEditing`, which can
      // land just after this notification; read focus on the next turn.
      DispatchQueue.main.async {
        guard expanded, !composerFocused else { return }
        collapse()
      }
    }
  }

  /// Remembers the model and keeps DAEX Cloud's free default in step.
  private func selectionObservers<Content: View>(_ content: Content) -> some View {
    content
    .onChange(of: composerSelection) { _, newValue in
      // DAEX Cloud's free default is DAEX's choice, not the person's.
      // Nor is a saved API connection's model: its id means nothing without its key.
      guard !isOnCloudFreeDefault, draftPayer?.isApi != true else { return }
      WorkComposerPreferences.save(newValue)
    }
    .modifier(WorkPayerSync(
      payers: payers, place: payerPlace, host: payerHost, sync: syncService,
      provider: provider, modelId: modelId, cli: sessionMode == .cli, projectId: pickedProjectId,
      holds: isSending || isOnCloudFreeDefault,
      onModel: useCloudModel(provider:modelId:),
      onDefaultsKnown: pickCloudModelIfNeeded
    ))
    .onChange(of: mentionDestination, initial: true) { _, next in
      mentionSuggestions.bindModels(to: next, using: syncService, payers: payers)
    }
    .onChange(of: payers.payer) { _, _ in rememberLiveSelection() }
    // ADE Cloud runs its own models: picked, it moves to one it runs (its
    // free default first); the account's answer arriving (sign-ins, the model
    // list) or a start ending runs it again, as on the Work screen.
    .task(id: cloudFreeDefaultTaskKey) {
      if pickedMachineIsCloud { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
      guard !Task.isCancelled else { return }
      pickCloudModelIfNeeded()
    }
    .onChange(of: cloudFreeDefaultPick) { _, _ in rememberLiveSelection() }
    // The account's list loaded empty, or its first project arrived.
    .onChange(of: canStartNewProject) { _, _ in reconcileDestination() }
    .onChange(of: modelPickedByPerson) { _, _ in rememberLiveSelection() }
    .onChange(of: adsOffModelId) { _, _ in rememberLiveSelection() }
    .onChange(of: launchIssues.map(\.id)) { _, _ in rememberLiveSelection() }
    .onChange(of: grokCloudDraftPayer) { _, _ in rememberLiveSelection() }
    .task(id: grokCloudConsentScopeKey) {
      if !usesGrokCloudDraftPayer { grokCloudDraftPayer = nil }
      captureAutomaticGrokCloudKeyIfNeeded()
      if pickedMachineIsCloud, ["claude", "codex", "antigravity", "grok"].contains(provider) {
        await cloudLaunches.loadCatalogIfNeeded(using: syncService)
        captureAutomaticGrokCloudKeyIfNeeded()
      }
    }
    .onChange(of: grokAutomaticKeyCaptureKey, initial: true) { _, _ in
      captureAutomaticGrokCloudKeyIfNeeded()
    }
    .onChange(of: grokCloudConsentScopeKey) { _, _ in
      grokCloudDraftPayer = nil
      captureAutomaticGrokCloudKeyIfNeeded()
    }
    .onChange(of: sessionMode) { _, mode in
      // A CLI start records Linear links only (Work's rule).
      guard mode == .cli else { return }
      if workIsAdeFreeModel(modelId) {
        useCloudModel(provider: provider, modelId: "")
        if pickedAccountCloud {
          pickCloudModelIfNeeded()
        } else if let pick = workDefaultModelIdForAvailabilityMode(preferredProvider: provider, mode: .cli) {
          useCloudModel(provider: pick.provider, modelId: pick.modelId)
        }
      }
      launchIssues.removeAll { $0.githubRef != nil }
    }
    // A start that failed, here or in the layout before this one: its message
    // comes back to the composer on screen.
    .onChange(of: liveSelection.failedSubmissionId, initial: true) { _, failed in
      if failed != nil { takeFailedSubmission() }
    }
    // The layout before this one held this destination while its start ran.
    .onChange(of: liveSelection.isSubmitting) { _, submitting in
      if !submitting { reconcileDestination() }
    }
  }

  /// Keeps the destination (project, lane, machine, DAEX Cloud computer) and
  /// an open picker honest as the selection changes.
  private func destinationObservers<Content: View>(_ content: Content) -> some View {
    content
    // A pose change builds this composer again in another layout; these keep
    // the destination and an open picker across it.
    .onChange(of: pickedProjectId) { _, _ in
      rememberLiveSelection()
      // A GitHub issue names the previous project's repo.
      launchIssues.removeAll { $0.githubRef != nil }
    }
    .onChange(of: selectedLaneId) { _, _ in rememberLiveSelection() }
    .onChange(of: pickedMachineKey) { _, _ in
      selectedModelOption = nil
      dropDefaultPayer()
      rememberLiveSelection()
      // Issue links name things on the previous machine (Work's rule).
      launchIssues.removeAll()
    }
    .onChange(of: copyFirst) { _, _ in rememberLiveSelection() }
    .onChange(of: copySheet) { _, _ in rememberLiveSelection() }
    .onChange(of: placePresented) { _, _ in rememberLiveSelection() }
    .onChange(of: "\(pickedMachineKey ?? "")|\(pickedProjectId)|\(syncService.rosterRevision)|\(isExpanded)", initial: true) { _, _ in
      // Built from the whole list, so read once per change, not per keystroke.
      if isExpanded { placeIcon = pickedEntry?.iconDataUrl ?? pickedProject?.iconDataUrl }
    }
    .onChange(of: picksLead) { _, _ in rememberLiveSelection() }
    .onChange(of: cloudMac) { _, _ in rememberLiveSelection() }
    .onChange(of: cloudSizeId) { _, _ in rememberLiveSelection() }
    .onChange(of: cloudSizePicked) { _, _ in rememberLiveSelection() }
    .onChange(of: runOnPresented) { _, _ in rememberLiveSelection() }
  }

  /// Keeps the destination honest as the account changes. Apart from
  /// `destinationObservers`: one chain of both is too long for Swift to type-check.
  private func accountObservers<Content: View>(_ content: Content) -> some View {
    content
    // Projects/lanes can appear or vanish while the hub sits open (reconnects,
    // roster refreshes) — keep the persisted destination honest against them.
    .onChange(of: syncService.rosterRevision) { _, _ in reconcileDestination() }
    .onChange(of: syncService.projects.map(\.id)) { _, _ in reconcileDestination() }
    .onChange(of: machineFleet.machines) { _, _ in reconcileDestination() }
    .onChange(of: machineFleet.hasReadPairings) { _, _ in reconcileDestination() }
    .onChange(of: accountProjects.phase) { _, _ in reconcileDestination() }
    .onChange(of: syncService.presentedLink.showsLive) { _, live in if live { reconcileDestination() } }
    .onChange(of: accountProjects.removedProjects.map(\.id)) { _, _ in reconcileDestination() }
    // A project added to the account (or read late) is the ADE Cloud pick when no personal computer has it.
    .onChange(of: accountProjects.liveProjects.map(\.id)) { _, _ in reconcileDestination() }
    .onChange(of: cloudStore.account?.needsGitHubForFreeCredits) { _, needsGitHub in
      if needsGitHub != true, errorIsGitHubHold {
        errorMessage = nil
        errorIsGitHubHold = false
      }
    }
    // No saved pick: the connected computer's own launch defaults fill the model.
    .task(id: "\(syncService.connectionState == .connected)|\(pickedMachineKey ?? "")") { await fillModelFromComputerIfNeeded() }
  }

  private func addLaunchIssue(_ picked: WorkLaunchIssue) {
    if !launchIssues.contains(where: { $0.id == picked.id }) {
      launchIssues.append(picked)
    }
  }

  // MARK: The two start pills

  private var startPills: some View {
    WorkStartPills(
      place: .init(
        project: destinationTitle,
        iconDataUrl: placeIcon,
        lane: startsNewProject || pickedProjectId.isEmpty ? nil : selectedLaneName,
        isNewProject: startsNewProject
      ),
      runOn: pickedMachineIsCloud
        ? .init(name: "Cloud", symbol: ADECloudMachine.symbol, detail: cloudPick.choice?.label)
        : .init(
          name: pickedMachineName,
          symbol: copyFirst?.candidate.symbol
            ?? machineSymbol(machineKey: pickedMachineKey ?? syncService.workspaceMachineKey, name: pickedMachineName),
          isLive: copyFirst.map(\.candidate.isLive) ?? (
            pickedPeerMachineKey.map { key in
              machineFleet.connection(for: key)?.presentedLink.showsLive == true || pickedRemoteMachine?.state == .live
            } ?? syncService.presentedLink.showsLive
          )
        ),
      // Fixed while a send runs: it switches machines to reach this destination.
      disabled: isSending,
      onPlace: { placePresented = true },
      onRunOn: { runOnPresented = true }
    )
  }

  private var destinationTitle: String? {
    if startsNewProject { return hubNewProjectTitle }
    return pickedAccountProject?.shownName ?? pickedProjectName
  }

  private var pickedProjectName: String? {
    if let pickedProject { return pickedProject.displayName }
    guard let kept = liveSelection.keptPick, kept.projectId == pickedProjectId else { return nil }
    return kept.projectName
  }

  private var pickedMachineName: String {
    copyFirst?.candidate.name ?? pickedRemoteMachine?.name ?? syncService.workspaceMachineDisplayName
  }

  // MARK: Project and lane

  private var placeSheet: some View {
    let entries = startsNewProject ? [] : composerEntries
    return WorkStartPlaceSheet(
      projects: entries.map { entry in
        WorkStartPlaceProject(
          id: entry.id, name: entry.name, iconDataUrl: entry.iconDataUrl,
          isSelected: isPicked(entry)
        )
      },
      lanes: placeLanes,
      startsNewProject: startsNewProject,
      onPickProject: { id in
        guard let entry = entries.first(where: { $0.id == id }), let copy = hubComposerDefaultCopy(entry) else { return }
        pick(copy)
      },
      onPickLane: pickLane,
      onOpenProject: {
        addProjectAfterPlace = true
        placePresented = false
      }
    )
  }

  /// Where in the picked project the chat can start.
  private var placeLanes: [WorkStartPlaceLane] {
    guard !startsNewProject, !pickedProjectId.isEmpty else { return [] }
    guard pickedMachineIsCloud else {
      return [.new(isSelected: isAutoCreateLane)] + lanesForPickedProject.map { lane in
        .existing(lane.asLaneSummary(), isSelected: lane.id == selectedLaneId)
      }
    }
    // A new lane on DAEX Cloud gets its own computer, through the account.
    // DAEX Cloud is one machine: the lanes of each of its computers follow.
    let new: [WorkStartPlaceLane] = accountCloudCopy == nil ? [] : [.new(isSelected: pickedAccountCloud && isAutoCreateLane)]
    return new + cloudLaneChoices.map { choice in
      .existing(
        choice.lane.asLaneSummary(), id: choice.id,
        isSelected: choice.lane.id == selectedLaneId && (choice.copy.map(isPicked) ?? true)
      )
    }
  }

  /// A pick by the person: a connection still in progress no longer decides
  /// the destination.
  private func noteDestinationPick() {
    destinationSelectionGeneration &+= 1
    connectingMachineKey = nil
    unreachableMachineKey = nil
  }

  /// Where the person put the box, for as long as they do not move it: it comes
  /// back here after its computer was away, and after the app was quit.
  func keepPick() {
    guard copyFirst == nil, !pickedProjectId.isEmpty else { return }
    liveSelection.movedToCloud = false
    saveLastDestination(projectId: pickedProjectId, laneId: selectedLaneId)
  }

  private func pickLane(_ id: String) {
    noteDestinationPick()
    defer { keepPick() }
    if id == workAutoCreateLaneSentinelId {
      if pickedMachineIsCloud, let accountCloudCopy { move(to: accountCloudCopy) }
      selectedLaneId = workAutoCreateLaneSentinelId
    } else if pickedMachineIsCloud {
      guard let choice = cloudLaneChoices.first(where: { $0.id == id }) else { return }
      if let copy = choice.copy { move(to: copy) }
      selectedLaneId = choice.lane.id
    } else {
      selectedLaneId = id
    }
  }

  private var composerEntries: [HubComposerProjectEntry] {
    hubComposerEntries(syncService: syncService, fleet: machineFleet, isPicked: isPicked)
  }

  private var pickedEntry: HubComposerProjectEntry? {
    composerEntries.first(where: isPicked)
  }

  private func isPicked(_ entry: HubComposerProjectEntry) -> Bool {
    if let copyFirst { return entry.accountProjectId == copyFirst.project.id }
    return entry.copies.contains(where: isPicked)
  }

  private func isPicked(_ copy: HubComposerCopy) -> Bool {
    copyFirst == nil && copy.project.id == pickedProjectId && copy.machineKey == pickedMachineKey
  }

  /// The account project of the current pick (one lookup, not the list).
  private var pickedAccountProject: AccountProject? {
    if let copyFirst { return copyFirst.project }
    if pickedAccountCloud { return accountCloudProject }
    return pickedProject.flatMap { syncService.accountProject(forCheckout: $0, onMachine: pickedMachineKey) }
  }

  private func move(to copy: HubComposerCopy) {
    guard !isPicked(copy) else { return }
    copyFirst = nil
    if pickedMachineKey != copy.machineKey { selectedModelOption = nil }
    pickedMachineKey = copy.machineKey
    pickedProjectId = copy.project.id
  }

  /// `keepsNewLane`: another computer of the same project, where "New lane"
  /// means the same thing.
  private func pick(_ picked: HubComposerCopy, keepsNewLane: Bool = false) {
    noteDestinationPick()
    defer { keepPick() }
    var copy = picked
    // DAEX Cloud as the computer means a new lane there. Its one row can
    // stand for a linked cloud computer, which only has its own lane.
    if picked.isCloud, let accountCopy = composerEntries
      .first(where: { $0.copies.contains(picked) })?
      .copies.first(where: { $0.machineKey == ADECloudMachine.id }) {
      copy = accountCopy
    }
    guard !isPicked(copy) else {
      if pickedAccountCloud { selectedLaneId = workAutoCreateLaneSentinelId }
      return
    }
    let newLane = keepsNewLane && isAutoCreateLane
    move(to: copy)
    // Switching projects resets only that project's lane selection.
    selectedLaneId = newLane ? workAutoCreateLaneSentinelId : defaultLaneId(forProjectId: copy.project.id)
  }

  // MARK: Run on

  /// DAEX Cloud, then the project's copy on each computer: the connected ones
  /// and the ones a tap connects.
  private var runOnRows: [WorkRunOnRow] {
    if startsNewProject { return [cloudRunOnRow(isOffered: true)] }
    guard let entry = pickedEntry else { return [] }
    let copies = hubComposerDestinationCopies(entry.copies, isPicked: isPicked)
    let computers = copies.filter { !$0.isCloud }
    let offline = offlineMachines(of: entry)
    return [cloudRunOnRow(isOffered: copies.contains(where: \.isCloud))]
      + computers.map { copy in
        WorkRunOnRow(
          id: copy.id,
          name: copy.machineName,
          symbol: machineSymbol(machineKey: copy.machineKey ?? syncService.workspaceMachineKey, name: copy.machineName),
          detail: hubComposerFolderLabel(copy, among: computers) ?? "Connected",
          isSelected: isPicked(copy)
        )
      }
      + offline.map { machine in
        WorkRunOnRow(
          id: machine.machineKey,
          name: machine.name,
          symbol: machineSymbol(machineKey: machine.machineKey, name: machine.name),
          detail: connectingMachineKey == machine.machineKey
            ? "Connecting\u{2026}"
            : unreachableMachineKey == machine.machineKey ? "Can\u{2019}t reach it right now" : "Not connected. Tap to connect.",
          isDisabled: connectingMachineKey != nil,
          warns: unreachableMachineKey == machine.machineKey,
          staysOpen: true
        )
      }
      + workCopyFirstRows(
        copyFirstMachines(of: entry),
        beside: computers.map(\.machineName) + offline.map(\.name),
        pickedId: copyFirst?.candidate.id
      )
  }

  /// The computers a copy of the project can go to first.
  private func copyFirstMachines(of entry: HubComposerProjectEntry) -> [StartOnCandidate] {
    guard let project = accountProjects.liveProjects.first(where: { $0.id == entry.accountProjectId }) else { return [] }
    let listed = entry.copies.compactMap { $0.machineKey ?? syncService.workspaceMachineKey }
      + offlineMachines(of: entry).map(\.machineKey)
    return workCopyFirstMachines(for: project, syncService: syncService, listed: Set(listed))
  }

  private func cloudRunOnRow(isOffered: Bool) -> WorkRunOnRow {
    let refusal = isOffered ? cloudStore.startRefusal(pickedAccountCloud ? cloudPick.startSize : .unknown) : nil
    let detail: String? = if !isOffered {
      AccountService.shared.showsSignedIn ? "This project is only on your computer." : "Sign in to use \(Brand.cloudName)."
    } else if let refusal {
      refusal
    } else if !pickedMachineIsCloud {
      "A new lane on its own computer"
    } else {
      // A new lane reads its computer's size; a lane there has its own.
      isAutoCreateLane ? nil : "In \(selectedLaneName)"
    }
    return WorkRunOnRow(
      id: ADECloudMachine.id, name: ADECloudMachine.name, symbol: ADECloudMachine.symbol,
      detail: detail, isCloud: true, isSelected: pickedMachineIsCloud, isDisabled: !isOffered, warns: refusal != nil,
      staysOpen: true
    )
  }

  /// The person's own computers that hold the project and are not connected.
  private func offlineMachines(of entry: HubComposerProjectEntry) -> [MachineFleet.Machine] {
    guard entry.accountProjectId != nil, let resolver = syncService.accountProjectResolver() else { return [] }
    return machineFleet.machines.filter { machine in
      machine.state != .live && machine.machineKey != syncService.workspaceMachineKey
        && !syncService.isCloudFleetKey(machine.machineKey)
        && machine.projects.contains { project in
          syncService.accountProjectId(
            forCheckout: project.asRemoteMachineProjectSummary, onMachine: machine.machineKey, resolver: resolver
          ) == entry.accountProjectId
        }
    }
  }

  private func pickRunOn(_ row: WorkRunOnRow) {
    guard let entry = pickedEntry else { return }
    noteDestinationPick()
    if row.isCloud {
      if let copy = entry.copies.first(where: \.isCloud) { pick(copy) }
    } else if let copy = entry.copies.first(where: { $0.id == row.id }) {
      pick(copy, keepsNewLane: true)
    } else if let project = accountProjects.liveProjects.first(where: { $0.id == entry.accountProjectId }),
              let candidate = copyFirstMachines(of: entry).first(where: { workCopyFirstRowId($0) == row.id }) {
      pickCopyFirst(candidate, of: project)
    } else {
      connect(machineKey: row.id, projectEntryId: entry.id)
    }
  }

  /// A computer without the project: a new lane there, once Send copied the
  /// project to it.
  private func pickCopyFirst(_ candidate: StartOnCandidate, of project: AccountProject) {
    copyFirst = WorkCopyFirstPick(
      project: project, candidate: candidate, accountUserId: accountProjects.activeUserId
    )
    pickedMachineKey = candidate.fleetKey ?? candidate.accountMachineKey
    pickedProjectId = project.id
    selectedLaneId = workAutoCreateLaneSentinelId
  }

  /// The project is on the picked computer: waits (bounded) until that
  /// computer lists the folder, then sends to it. A changed account, project
  /// or pick sends nothing, and the message stays in the box.
  private func copyIsReady(_ pick: WorkCopyFirstPick, folder: MobileProjectSummary, phoneKey: String) {
    // A pose change built the composer again: its own sheet finds the folder.
    guard liveSelection.layoutId == layoutId else { return }
    copySheet = nil
    let generation = destinationSelectionGeneration
    @MainActor func isCurrent() -> Bool {
      copyFirst == pick && pick.isCurrent && generation == destinationSelectionGeneration
        && liveSelection.layoutId == layoutId && !liveSelection.isSubmitting
    }
    errorMessage = nil
    busy = true
    Task { @MainActor in
      let root = syncNormalizedProjectRootScope(folder.rootPath)
      @MainActor func listedId() -> String? {
        func matches(_ id: String, _ path: String?) -> Bool {
          id == folder.id || (root != nil && syncNormalizedProjectRootScope(path) == root)
        }
        if phoneKey == syncService.workspaceMachineKey {
          return syncService.projects.first { matches($0.id, $0.rootPath) }?.id
        }
        return machineFleet.machine(for: phoneKey)?.projects.first { matches($0.projectId, $0.rootPath) }?.projectId
      }
      let deadline = Date().addingTimeInterval(20)
      while isCurrent(), listedId() == nil, Date() < deadline {
        try? await Task.sleep(for: .milliseconds(400))
      }
      busy = false
      guard isCurrent() else {
        errorMessage = "The project or the computer changed, so nothing was sent. Pick a computer, then send again."
        return
      }
      guard let projectId = listedId() else {
        errorMessage = "\(pick.candidate.name) has the project, but it does not list it yet. Send again in a moment."
        return
      }
      copyFirst = nil
      pickedMachineKey = phoneKey == syncService.workspaceMachineKey ? nil : phoneKey
      pickedProjectId = projectId
      selectedLaneId = workAutoCreateLaneSentinelId
      keepPick()
      guard canSend else {
        errorMessage = "The project is copied. Check where the chat starts, then send your message."
        return
      }
      dispatch()
    }
  }

  /// Connects a computer of the Run on sheet, then picks the project there.
  private func connect(machineKey: String, projectEntryId: String) {
    guard connectingMachineKey == nil else { return }
    noteDestinationPick()
    let generation = destinationSelectionGeneration
    connectingMachineKey = machineKey
    Task { @MainActor in
      let live = await machineFleet.connect(machineKey: machineKey)
      // Another project, lane or computer was picked meanwhile, or the message
      // was sent: that choice stays.
      guard generation == destinationSelectionGeneration else { return }
      connectingMachineKey = nil
      guard let entry = pickedEntry, entry.id == projectEntryId else { return }
      if live, let copy = entry.copies.first(where: { $0.machineKey == machineKey }) {
        pick(copy, keepsNewLane: true)
      } else {
        unreachableMachineKey = machineKey
      }
    }
  }

  // MARK: Chat, CLI, shell, import

  /// The start's computer can take a Lead (Work's rule).
  private var leadStartAvailable: Bool {
    !pickedAccountCloud && copyFirst == nil && syncService.supportsLeadStart(machineKey: pickedMachineKey)
  }

  /// Chat, CLI or Lead, as Send starts it now.
  var startChoice: WorkStartChoice {
    WorkStartChoice(mode: sessionMode, isLead: picksLead && leadStartAvailable)
  }

  private func pickStart(_ choice: WorkStartChoice) {
    sessionMode = choice.mode
    picksLead = choice == .lead
    if choice != .lead { WorkNewSessionModePreferences.save(choice.mode, projectId: pickedProjectId) }
  }

  private var startModeMenu: WorkStartModeMenu {
    WorkStartModeMenu(
      mode: startChoice,
      leadAvailable: leadStartAvailable,
      disabled: isSending,
      onSelect: pickStart,
      shell: .init(
        blocked: pickedAccountCloud ? "Pick a computer first" : isAutoCreateLane || selectedLaneId.isEmpty ? "Pick a lane first" : nil,
        action: { startShellOnPickedComputer() }
      ),
      importSession: .init(
        blocked: pickedMachineIsCloud || copyFirst != nil || pickedProjectId.isEmpty ? "Pick a computer first" : nil,
        action: { openImportOnPickedComputer() }
      )
    )
  }

  /// Starts a shell on the picked computer without switching the workspace owner
  /// when the destination lives on a paired peer machine.
  private func startShellOnPickedComputer() {
    guard !isSending else { return }
    noteDestinationPick()
    errorMessage = nil
    errorIsGitHubHold = false
    holdsDestination = true
    busy = true
    let peerKey = pickedPeerMachineKey
    let targetProjectId = pickedProjectId
    let targetRootPath = syncNormalizedProjectRootScope(pickedRemoteProject?.rootPath)
    let targetLaneId = hubComposerPlainLaneId(selectedLaneId)
    let laneName = selectedLaneName
    Task { @MainActor in
      defer {
        holdsDestination = false
        busy = false
      }
      if let peerKey {
        let machineName = machineFleet.machine(for: peerKey)?.name ?? "that computer"
        guard await ensurePeerMachineConnected(peerKey, machineName: machineName) else { return }
        if peerKey == syncService.workspaceMachineKey {
          guard let project = syncService.projects.first(where: { candidate in
            candidate.id == targetProjectId
              || (targetRootPath != nil && syncNormalizedProjectRootScope(candidate.rootPath) == targetRootPath)
          }) else {
            errorMessage = "\(machineName) no longer has that project."
            return
          }
          pickedMachineKey = nil
          pickedProjectId = project.id
          selectedLaneId = targetLaneId
          keepPick()
          await startShell(in: project, machineKey: nil, laneId: targetLaneId, laneName: laneName)
          return
        }
        guard let resolved = await resolvePeerProject(
          machineKey: peerKey,
          projectId: targetProjectId,
          normalizedRootPath: targetRootPath,
          waitForRoster: true
        ) else {
          errorMessage = "\(machineName) no longer has that project."
          return
        }
        let isCloudPeer = syncService.isCloudFleetKey(peerKey)
        let visibleLanes = isCloudPeer
          ? resolved.project.lanes.filter { ($0.laneType ?? "") != "primary" }
          : resolved.project.lanes
        guard let lane = visibleLanes.first(where: { $0.id == targetLaneId }) else {
          errorMessage = "Pick a lane."
          return
        }
        pickedProjectId = resolved.project.projectId
        await startShell(
          in: resolved.project.asRemoteMachineProjectSummary,
          machineKey: peerKey,
          laneId: lane.id,
          laneName: lane.displayName
        )
        return
      }
      guard let project = pickedProject else { return }
      await startShell(in: project, machineKey: nil, laneId: targetLaneId, laneName: laneName)
    }
  }

  /// Opens the import browser for the picked computer: peer destinations open
  /// directly against their explicit checkout without switching the workspace
  /// owner; workspace-owner projects open in place as before.
  private func openImportOnPickedComputer() {
    guard !isSending else { return }
    noteDestinationPick()
    errorMessage = nil
    errorIsGitHubHold = false
    holdsDestination = true
    busy = true
    let peerKey = pickedPeerMachineKey
    let targetProjectId = pickedProjectId
    let targetRootPath = syncNormalizedProjectRootScope(pickedRemoteProject?.rootPath)
    let targetLaneId = hubComposerPlainLaneId(selectedLaneId)
    Task { @MainActor in
      defer {
        holdsDestination = false
        busy = false
      }
      if let peerKey {
        let machineName = machineFleet.machine(for: peerKey)?.name ?? "that computer"
        guard await ensurePeerMachineConnected(peerKey, machineName: machineName) else { return }
        if peerKey == syncService.workspaceMachineKey {
          guard let project = syncService.projects.first(where: { candidate in
            candidate.id == targetProjectId
              || (targetRootPath != nil && syncNormalizedProjectRootScope(candidate.rootPath) == targetRootPath)
          }) else {
            errorMessage = "\(machineName) no longer has that project."
            return
          }
          pickedMachineKey = nil
          pickedProjectId = project.id
          selectedLaneId = targetLaneId
          keepPick()
          await openImport(in: project)
          return
        }
        guard let resolved = await resolvePeerProject(
          machineKey: peerKey,
          projectId: targetProjectId,
          normalizedRootPath: targetRootPath,
          waitForRoster: true
        ) else {
          errorMessage = "\(machineName) no longer has that project."
          return
        }
        pickedProjectId = resolved.project.projectId
        let repo = workRemoteMachineRepo(
          resolved.project,
          machineKey: peerKey,
          machineName: resolved.machine.name
        )
        let projectSummary = resolved.project.asRemoteMachineProjectSummary
        var rawLanes = resolved.project.lanes.map { $0.asLaneSummary() }
        if rawLanes.isEmpty,
           let snapshots = try? await syncService.fetchRemoteLaneSnapshots(
             repo: repo,
             timeoutNanoseconds: LaneRemoteMachinesModel.readTimeoutNanoseconds
           ) {
          rawLanes = snapshots.map(\.lane).filter { $0.archivedAt == nil }
        }
        let taggedLanes = hubComposerTaggedPeerLanes(rawLanes, in: repo)
        guard let lane = taggedLanes.first(where: { hubComposerPlainLaneId($0.id) == targetLaneId })
          ?? workNewChatPrimaryLane(taggedLanes) else {
          errorMessage = "Can\u{2019}t open \(projectSummary.displayName) right now."
          return
        }
        importTarget = HubImportTarget(
          project: projectSummary,
          lane: lane,
          lanes: taggedLanes,
          peerCheckout: repo
        )
        return
      }
      guard let project = pickedProject else { return }
      await openImport(in: project)
    }
  }

  private func startShell(
    in project: MobileProjectSummary,
    machineKey: String?,
    laneId: String,
    laneName: String
  ) async {
    let scopedProjectId = machineKey.map { syncFleetMarkedProjectId(machineKey: $0, projectId: project.id) } ?? project.id
    do {
      let result = try await syncService.startShellSession(
        laneId: laneId,
        targetProjectId: scopedProjectId,
        targetProjectRootPath: project.rootPath
      )
      saveLastDestination(projectId: project.id, laneId: laneId)
      ADEHaptics.success()
      collapse()
      onCreated(HubCreatedChat(
        projectId: project.id, projectRootPath: project.rootPath, projectName: project.displayName,
        laneName: laneName, sessionId: result.sessionId, isCli: true, provider: "shell",
        machineKey: machineKey,
        laneId: laneId,
        terminalSession: result.session
      ))
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  /// The import browser reads the active project, so the picked one becomes it.
  private func openImport(in project: MobileProjectSummary) async {
    await syncService.openProjectForHubChat(project)
    // The computer can name the project by another id once it is open: its
    // folder says it is the same one.
    let root = syncNormalizedProjectRootScope(project.rootPath)
    if let active = syncService.activeProject,
       active.id == project.id || (root != nil && syncNormalizedProjectRootScope(active.rootPath) == root) {
      pickedProjectId = active.id
      keepPick()
    }
    let lanes = lanesForPickedProject.map { $0.asLaneSummary() }
    guard syncService.activeProjectId == pickedProjectId,
          let lane = lanes.first(where: { $0.id == selectedLaneId }) ?? workNewChatPrimaryLane(lanes) else {
      errorMessage = "Can\u{2019}t open \(project.displayName) right now."
      return
    }
    importTarget = HubImportTarget(project: project, lane: lane, lanes: lanes)
  }

  private func finishImport(_ target: HubImportTarget, sessionId: String, laneId: String, isCli: Bool, provider: String?) {
    // Imported on another computer: the toast opens it through that one.
    let remote = workParseRemoteLaneId(laneId)
    let chatRemote = isCli ? nil : syncService.remoteMachineChat(sessionId: sessionId)
    let repo = target.peerCheckout ?? syncService.remoteLaneRepo(laneId: laneId)
    let plainLaneId = hubComposerPlainLaneId(laneId)
    let laneName = (repo?.lanes.first { hubComposerPlainLaneId($0.id) == plainLaneId }?.displayName)
      ?? target.lanes.first { hubComposerPlainLaneId($0.id) == plainLaneId }?.displayName
    let rawMachineKey = target.peerCheckout?.machineKey
      ?? remote?.machineKey
      ?? chatRemote?.machineKey
    let machineKey = rawMachineKey == syncService.workspaceMachineKey ? nil : rawMachineKey
    let rawProjectId = repo?.projectId ?? chatRemote?.projectId ?? target.project.id
    let projectId = hubComposerPlainProjectId(rawProjectId)
    let projectRootPath = repo?.rootPath
      ?? (chatRemote?.rootPath.isEmpty == false ? chatRemote?.rootPath : nil)
      ?? target.project.rootPath
    importTarget = nil
    collapse()
    onCreated(HubCreatedChat(
      projectId: projectId,
      projectRootPath: projectRootPath,
      projectName: target.project.displayName,
      laneName: laneName ?? target.lane.displayName,
      sessionId: sessionId,
      isCli: isCli,
      provider: provider,
      machineKey: machineKey,
      laneId: plainLaneId.isEmpty ? nil : plainLaneId
    ))
  }

  // MARK: Composer card

  /// The app's shared glass prompt box (`ADEGlassComposerCard`): folded to
  /// [⋯][field][send] while the drawer is closed, the full composer with the
  /// model/mode controls once it opens. The drawer owns the fold (`isExpanded`
  /// also covers pickers and dictation), so the card never folds under a sheet.
  private var composerCard: some View {
    let collapsed = !isExpanded
    return ADEGlassComposerCard(
      collapsed: collapsed,
      isDictating: isDictating,
      onFold: { intent in
        switch intent {
        case .collapse: collapse()
        case .expand, .focusChanged:
          composerFocused = true
          withAnimation(hubComposerSpring) { expanded = true }
        }
      },
      accessory: {
        if !collapsed {
          WorkComposerSuggestionStrip(controller: mentionSuggestions)
        }
        if !attachments.isEmpty {
          WorkChatInputAttachmentTray(
            attachments: $attachments,
            compact: collapsed,
            onExpand: {
              composerFocused = true
              withAnimation(hubComposerSpring) { expanded = true }
            }
          )
          .fixedSize(horizontal: false, vertical: true)
        }
      },
      field: {
        // Its own height, cut to one whole line while folded, so folding a
        // long draft does not lay the text out again.
        WorkComposerFoldedFieldLayout(collapsed: collapsed) {
          WorkPlainComposerTextView(
            text: $draft,
            isFocused: Binding(
              get: { composerFocused },
              set: { composerFocused = $0 }
            ),
            placeholder: startsNewProject
              ? "What do you want to build?"
              : pickedProjectName.map { "Ask anything about \($0)\u{2026}" } ?? "Ask anything\u{2026}",
            cloudSuggestions: mentionSuggestions,
            acceptsPastedImages: attachmentsAvailable,
            onPasteImages: { images in
              workChatInputPasteImages(images, into: $attachments, reserved: liveSelection.reservedAttachmentCount)
            }
          )
        }
        .clipped()
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(minHeight: 44)
      },
      menu: {
        WorkComposerOverflowButton(
          presentedPicker: $presentedPicker,
          draft: $draft,
          attachments: $attachments,
          canCompose: !isSending,
          attachmentsAvailable: attachmentsAvailable,
          onDictate: { dictationCoordinator.requestStart() },
          draftsAvailable: syncService.canInvokeRemoteAction("chat.listDrafts"),
          scheduleAvailable: syncService.canInvokeRemoteAction("chat.createDraft"),
          scope: WorkDraftScope(
            projectId: pickedProjectId.isEmpty || startsNewProject ? nil : pickedProjectId
          ),
          provider: provider,
          modelId: modelId,
          runtimeMode: runtimeMode,
          extraMenuContent: AnyView(Group {
            Section {
              Button {
                modelPickerPresented = true
              } label: {
                Label("Model · \(hubPrettyModelName(modelId))", systemImage: "cpu")
              }
            }
            WorkLaunchIssueMenuSection(
              linearAvailable: hubLinearIssuesAvailable,
              githubAvailable: hubGitHubIssuesAvailable,
              githubNeedsComputer: hubGitHubIssuesNeedComputer,
              issues: $launchIssues,
              identifierPrefix: "Hub.Composer",
              onPickLinear: { linearIssuePickerPresented = true },
              onPickGitHub: { githubIssuePickerPresented = true }
            )
          })
        )
      },
      controls: {
        // No scroll: a long model name ends in "…" beside Send, never cut.
        WorkComposerControlsRow(
          provider: provider,
          modelDisplayName: hubPrettyModelName(modelId),
          modelBrandKey: WorkModelMentionDirectory.shared.entry(for: modelId)?.brandKey,
          reasoningEffort: reasoningEffort,
          currentMode: workRuntimeModeShown(provider: provider, mode: runtimeMode, surface: sessionMode.runtimeModeSurface),
          modeOptions: workRuntimeModeOptions(provider: provider, surface: sessionMode.runtimeModeSurface),
          modeLabel: workRuntimeModeLabel(provider: provider, mode: runtimeMode, surface: sessionMode.runtimeModeSurface),
          fastModeEnabled: codexFastMode,
          onOpenModelPicker: { modelPickerPresented = true },
          onSelectMode: { runtimeMode = $0 },
          startMode: startModeMenu
        )
        .layoutPriority(-1)

        DictationRawUndoChip(coordinator: dictationCoordinator, draft: $draft)
      },
      trailing: {
        DictationMicButton(
          draft: $draft,
          coordinator: dictationCoordinator,
          targetId: dictationTargetId,
          showsIdleButton: false
        )
        .frame(maxWidth: isDictating ? .infinity : nil)

        if !isDictating {
          ADEComposerSendButton(
            enabled: canSend && !isSending,
            sending: isSending,
            accessibilityLabelText: "Start chat",
            disabledAccessibilityLabel: cloudCliBlocked
              ? "Choose a sign-in or model for this Cloud chat before sending."
              : "Enter a message to start"
          ) {
            dispatch()
          }
        }
      }
    )
  }

  // MARK: Actions

  @MainActor
  private func onAppearSetup() {
    liveSelection.layoutId = layoutId
    if payers.payer == nil { payers.restore(liveSelection.payer, leftDefault: liveSelection.leftDefaultPayer) }
    if runtimeMode.isEmpty {
      runtimeMode = workDefaultRuntimeMode(provider: provider)
    }
    reconcileDestination()
    // The layout before this one had the DAEX Free Models question open: its
    // send ended with it, unsent. Ask again here with the same message.
    if let question = resumedFreeModelsQuestion {
      resumedFreeModelsQuestion = nil
      // That layout's send can still end: it no longer owns this message.
      liveSelection.discardSubmission()
      errorMessage = nil
      draft = question.text
      attachments = question.attachments
      launchIssues = question.issues
      Task { @MainActor in dispatch() }
    }
  }

  /// A message waits here on a model whose ads are off (`WorkFreeModelsAdsOffCard`).
  private var adsOffHere: Bool {
    WorkFreeModelsAdsOffCard.shows(stoppedOn: adsOffModelId, modelId: modelId, freeModels: cloudStore.account?.freeModels)
  }

  /// Turn ads on: the question again, then the message in the box goes.
  private func turnFreeModelAdsOn() {
    guard !busy else { return }
    errorMessage = nil
    Task { @MainActor in
      if await askFreeModels(turningOn: true, into: $cloudFreeModelsAsk) { dispatch() }
    }
  }

  @MainActor
  private func dispatch() {
    guard canSend else { return }
    // The copy is confirmed first; the message stays here until it is there.
    if let copyFirst {
      copySheet = copyFirst
      return
    }
    // A folder of a project removed from ADE while the composer was open.
    if let picked = pickedProject, removedFromAccount()(picked, pickedMachineKey) {
      holdsDestination = false
      reconcileDestination()
      return
    }
    noteDestinationPick()
    // The shared store holds the message, on disk too, until the start is
    // accepted. A pose change can build this composer again meanwhile, and a
    // failure gives the message to whichever composer is on screen then.
    let submissionId = liveSelection.begin(
      owner: layoutId,
      text: draft,
      attachments: attachments,
      issues: launchIssues,
      hostedRequestId: startsNewProject ? HubNewProjectRequest.id(forPrompt: draft) : nil,
      checkoutMode: sendsFirstProjectMessage ? "primary" : nil
    )
    collapse()
    draft = ""
    attachments.removeAll()
    launchIssues.removeAll()
    launch(submissionId)
  }

  /// Starts the held message on the picked destination (workspace owner, DAEX
  /// Cloud account server, or directly across a paired peer machine).
  @MainActor
  private func launch(_ submissionId: UUID) {
    // Gone after a sign-out: nothing starts for the next account.
    guard let submission = liveSelection.submission(submissionId) else {
      holdsDestination = false
      return
    }
    // The computer this send starts on, saved as the project's next default
    // only when the chat starts.
    let remembered: (machine: String, project: String)? = pickedAccountProject.flatMap { project in
      AccountService.shared.machine(forFleetKey: pickedMachineKey ?? syncService.workspaceMachineKey)
        .map { (machine: $0.machineKey, project: project.id) }
    }
    let peerKey = pickedPeerMachineKey
    if peerKey != nil { holdsDestination = true }
    Task {
      let started: Bool
      if let peerKey {
        started = await submitOnPeerMachine(submission, machineKey: peerKey)
      } else {
        started = await submit(submission)
      }
      holdsDestination = false
      if started {
        // The choice was for this chat only.
        if let base = payers.clear() { useCloudModel(provider: base.provider, modelId: base.modelId) }
        if let remembered { StartOnMemory.remember(remembered.machine, for: remembered.project) }
        liveSelection.accept(submissionId)
      } else {
        liveSelection.fail(submissionId, message: errorMessage, isGitHubHold: errorIsGitHubHold)
      }
    }
  }

  /// Launches a chat, CLI or Lead directly on a paired peer machine via
  /// `WorkPhoneLaunches` scoped to that machine's owning project and lane,
  /// without switching the workspace owner connection.
  @MainActor
  private func submitOnPeerMachine(
    _ submission: HubComposerLiveSelection.Submission,
    machineKey key: String
  ) async -> Bool {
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
    let availabilityMode: WorkLaunchAvailabilityMode = sessionMode == .cli ? .cli : .chat
    guard draftPayer?.isApi == true || workModelAllowedForAvailabilityMode(modelId: modelId, provider: provider, mode: availabilityMode) else {
      errorMessage = sessionMode == .cli
        ? "This model is available for chat only. Choose a CLI-capable model."
        : "This model is available for CLI only. Choose a chat-capable model."
      return false
    }
    let targetProjectId = pickedProjectId
    let targetRootPath = syncNormalizedProjectRootScope(pickedRemoteProject?.rootPath)
    let targetLaneId = selectedLaneId
    let isCloudPeer = syncService.isCloudFleetKey(key)
    let machineName = machineFleet.machine(for: key)?.name ?? "that computer"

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

    busy = true
    errorMessage = nil
    errorIsGitHubHold = false
    defer { busy = false }

    guard await ensurePeerMachineConnected(
      key,
      machineName: machineName,
      shouldContinue: { self.liveSelection.submission(submission.id) != nil }
    ) else {
      pickedMachineKey = key
      pickedProjectId = targetProjectId
      selectedLaneId = targetLaneId
      return false
    }
    guard liveSelection.submission(submission.id) != nil else { return false }

    // Pairing on a phone with no workspace owner can promote this peer to the
    // workspace owner; match the project there and hand off to `submit`.
    if key == syncService.workspaceMachineKey {
      guard let project = syncService.projects.first(where: { candidate in
        candidate.id == targetProjectId
          || (targetRootPath != nil && syncNormalizedProjectRootScope(candidate.rootPath) == targetRootPath)
      }) else {
        errorMessage = "\(machineName) no longer has that project."
        return false
      }
      pickedMachineKey = nil
      pickedProjectId = project.id
      selectedLaneId = targetLaneId
      keepPick()
      busy = false
      return await submit(submission)
    }

    guard let resolved = await resolvePeerProject(
      machineKey: key,
      projectId: targetProjectId,
      normalizedRootPath: targetRootPath,
      waitForRoster: true,
      shouldContinue: { self.liveSelection.submission(submission.id) != nil }
    ) else {
      pickedMachineKey = key
      pickedProjectId = targetProjectId
      selectedLaneId = targetLaneId
      errorMessage = "\(machineName) no longer has that project."
      ADEHaptics.error()
      return false
    }
    guard liveSelection.submission(submission.id) != nil else { return false }

    let peerConnection = machineFleet.connection(for: key)
    let peerShowsLive = peerConnection?.presentedLink.showsLive == true
    guard peerShowsLive else {
      pickedMachineKey = key
      pickedProjectId = resolved.project.projectId
      selectedLaneId = targetLaneId
      errorMessage = syncService.cloudWakeFailure(fleetKey: key) ?? "Can\u{2019}t reach \(resolved.machine.name) right now."
      ADEHaptics.error()
      return false
    }
    let peerSupportsAttachments = peerConnection?.commandDescriptor(for: "chat.saveTempAttachment")?.policy.allowsPhone == true
    guard files.isEmpty || peerSupportsAttachments else {
      errorMessage = "Reconnect to attach images."
      return false
    }

    let projectSummary = resolved.project.asRemoteMachineProjectSummary
    let visibleLanes = isCloudPeer
      ? resolved.project.lanes.filter { ($0.laneType ?? "") != "primary" }
      : resolved.project.lanes
    let plainTargetLaneId = hubComposerPlainLaneId(targetLaneId)
    let existingLane: LaneSummary?
    if targetLaneId == workAutoCreateLaneSentinelId {
      if isCloudPeer {
        // A live DAEX Cloud lane computer hosts one lane; new cloud lanes start through the account.
        errorMessage = "Pick a lane."
        return false
      }
      existingLane = nil
    } else {
      existingLane = visibleLanes.first { $0.id == plainTargetLaneId }?.asLaneSummary()
      if existingLane == nil {
        errorMessage = "Pick a lane."
        return false
      }
    }

    pickedProjectId = resolved.project.projectId
    let repo = workRemoteMachineRepo(
      resolved.project,
      machineKey: key,
      machineName: resolved.machine.name
    )
    let target = WorkChatStartTarget(repo: repo)
    if draftPayer?.isApi != true { WorkComposerPreferences.save(composerSelection) }

    let plan = WorkPhoneLaunchPlan(
      kind: request.cliProvider == nil ? .chat : .cli,
      displayText: opener,
      sentText: workLaunchChatOpener(opener, issues: issues),
      files: files,
      issues: issues.compactMap(\.launchContext),
      provider: provider,
      modelId: modelId,
      existingLane: existingLane,
      newLaneName: workDeterministicAutoLaneName(from: opener, genericSuffix: workAutoLaneGenericSuffix()),
      remoteRepo: repo,
      wakeName: nil,
      machineName: repo.machineName,
      // Fleet-marked project id with nil rootPath keeps this peer launch from
      // colliding with a workspace-owner project that shares an id or path.
      projectId: target.commandScope.projectId,
      projectRootPath: nil,
      originClientId: syncService.pairingDeviceId,
      lead: request.lead
    )
    let syncService = syncService
    let machine = peerPhoneLaunchMachine(sync: syncService, request: request, target: target)
    let snapshot = WorkPhoneLaunches.shared.begin(
      plan,
      machine: machine,
      target: target,
      store: syncService.chatLaunchStore
    )
    saveLastDestination(
      projectId: resolved.project.projectId,
      laneId: existingLane == nil ? workAutoCreateLaneSentinelId : plainTargetLaneId
    )
    ADEHaptics.success()
    picksLead = false
    collapse()
    onCreated(HubCreatedChat(
      projectId: resolved.project.projectId,
      projectRootPath: resolved.project.rootPath,
      projectName: projectSummary.displayName,
      laneName: snapshot.laneName,
      sessionId: snapshot.launchId,
      isCli: request.cliProvider != nil,
      provider: provider,
      machineKey: key,
      opensLaunchPage: true
    ))
    return true
  }

  /// Ensures `key` has a live (or resuming) peer connection without switching
  /// the workspace owner. Sets `errorMessage` on failure.
  @MainActor
  private func ensurePeerMachineConnected(
    _ key: String,
    machineName: String,
    shouldContinue: @MainActor () -> Bool = { true }
  ) async -> Bool {
    if machineFleet.connection(for: key)?.presentedLink.showsLive == true {
      return true
    }
    let connected = await machineFleet.connect(
      machineKey: key,
      timeout: .seconds(10),
      wake: true,
      wakeReason: .userMessage
    )
    guard shouldContinue() else { return false }
    guard connected else {
      errorMessage = syncService.cloudWakeFailure(fleetKey: key) ?? "Can\u{2019}t reach \(machineName) right now."
      ADEHaptics.error()
      return false
    }
    return true
  }

  /// Looks up the picked project on `machineKey`, waiting briefly when a fresh
  /// peer connection has not received its first roster yet.
  @MainActor
  private func resolvePeerProject(
    machineKey key: String,
    projectId: String,
    normalizedRootPath: String?,
    waitForRoster: Bool,
    shouldContinue: @MainActor () -> Bool = { true }
  ) async -> (machine: MachineFleet.Machine, project: RemoteRosterProject)? {
    func lookup() -> (machine: MachineFleet.Machine, project: RemoteRosterProject)? {
      guard let machine = machineFleet.machine(for: key),
            let project = hubComposerMatchingRemoteProject(
              in: machine.projects,
              projectId: projectId,
              normalizedRootPath: normalizedRootPath
            ) else { return nil }
      return (machine, project)
    }
    if let found = lookup() { return found }
    guard waitForRoster else { return nil }
    let deadline = ContinuousClock.now.advanced(by: .seconds(4))
    while ContinuousClock.now < deadline, !Task.isCancelled, shouldContinue() {
      guard let conn = machineFleet.connection(for: key),
            conn.presentedLink.showsLive,
            !conn.rosterAnswered
      else { break }
      try? await Task.sleep(for: .milliseconds(150))
      if let found = lookup() { return found }
    }
    return lookup()
  }

  /// Phone-run launch machine for a peer destination: preserves plain lane ids
  /// so follow-up commands route via `target`'s fleet-marked project scope
  /// rather than `remoteReposForActiveProject()`.
  @MainActor
  private func peerPhoneLaunchMachine(
    sync: SyncService,
    request: WorkChatStartRequest,
    target: WorkChatStartTarget
  ) -> WorkPhoneLaunchMachine {
    var machine = WorkPhoneLaunchMachine.live(
      sync: sync,
      request: request,
      target: target,
      wake: nil,
      refreshLanes: {}
    )
    let rawCreateLane = machine.createLane
    machine.createLane = { run in
      var lane = try await rawCreateLane(run)
      lane.id = hubComposerPlainLaneId(lane.id)
      return lane
    }
    let rawFindLateLane = machine.findLateLane
    machine.findLateLane = { run in
      var lane = try await rawFindLateLane(run)
      lane.id = hubComposerPlainLaneId(lane.id)
      return lane
    }
    return machine
  }

  /// Puts a message that did not start back in this composer, before anything
  /// the person typed after it, with the reason.
  @MainActor
  private func takeFailedSubmission() {
    guard let (failed, restored) = liveSelection.takeFailed(
      before: .init(text: draft, attachments: attachments)
    ) else { return }
    draft = restored.text
    attachments = restored.attachments
    launchIssues = failed.issues + launchIssues.filter { issue in !failed.issues.contains { $0.id == issue.id } }
    let limit = workChatInputLimitMessage(restored.attachments)
    if failed.failure?.message != nil || limit != nil {
      errorMessage = [failed.failure?.message, limit].compactMap { $0 }.joined(separator: " ")
      errorIsGitHubHold = failed.failure?.isGitHubHold ?? false
    }
  }

  // MARK: Destination resolution

  /// An ADE Cloud lane computer exists for its one lane: its main checkout is
  /// left out and no new lane is made there.

  /// The computer this chat starts on, as the account's saved choices name it.
  var payerPlace: WorkPayerPlace {
    .current(
      fleetKey: copyFirst.map { $0.candidate.fleetKey ?? $0.candidate.accountMachineKey }
        ?? pickedMachineKey ?? syncService.workspaceMachineKey,
      newCloudComputer: pickedAccountCloud, name: pickedMachineName, sync: syncService
    )
  }

  private var mentionDestination: WorkMentionDestination {
    WorkMentionDestination(
      place: payerPlace, host: payerHost,
      project: pickedMachineKey == nil ? pickedProject.map { SyncCatalogProject(id: $0.id, rootPath: $0.rootPath) } : nil,
      cloudCatalog: pickedAccountCloud ? cloudLaunches.catalog : nil
    )
  }

  /// The connection its accounts are read on.
  private var payerHost: ProviderAccountsHost? {
    guard !pickedAccountCloud, let key = payerPlace.fleetKey else { return nil }
    if key == syncService.workspaceMachineKey { return syncService }
    return machineFleet.connection(for: key)
  }

  /// The account or key the draft names.
  var draftPayer: WorkDraftPayer? { payers.current(provider: provider, modelId: modelId) }

  private var usesGrokCloudDraftPayer: Bool {
    pickedMachineIsCloud && sessionMode == .chat && draftPayer?.isApi != true && provider == "grok"
  }

  /// Why the draft can't start on its account or key, or nil.
  var payerProblem: WorkPayerProblem? {
    if usesGrokCloudDraftPayer,
       let problem = WorkGrokCloudDraftPayer.staleProblem(
         selected: grokCloudDraftPayer,
         liveState: cloudKeyState,
         liveVersion: cloudLaunches.launchKeyVersion("grok")
       ) {
      return problem
    }
    return payers.problem(
      provider: provider, modelId: modelId, cli: sessionMode == .cli,
      automaticKey: pickedMachineIsCloud && cloudCredentialId == "default"
    )
  }

  /// Checked again at Send: a key or a switch can change while the composer waits.
  func payerIsReady() -> Bool {
    guard let problem = payerProblem else { return true }
    errorMessage = problem.message
    return false
  }

  /// What the next start sends for its account or key.
  var payerFields: WorkPayerFields {
    if usesGrokCloudDraftPayer {
      return WorkGrokCloudDraftPayer.fields(
        selected: grokCloudDraftPayer,
        liveState: cloudKeyState,
        liveVersion: cloudLaunches.launchKeyVersion("grok")
      )
    }
    return payers.fields(
      provider: provider, modelId: modelId, presetId: nil, credentialId: cloudCredentialId,
      cloudKeyVersion: selectedCloudKeyVersion, disableAutomaticApiKey: googleSignInForCloudChat
    )
  }

  /// Settings' default is read again for the next computer. A choice of the
  /// person stays, and says so when it can't be used there.
  private func dropDefaultPayer() {
    guard payers.payer?.byPerson == false, let base = payers.clear() else { return }
    useCloudModel(provider: base.provider, modelId: base.modelId)
  }

  var cloudCredentialId: String? {
    if usesGrokCloudDraftPayer {
      return WorkGrokCloudDraftPayer.credentialId(selected: grokCloudDraftPayer, liveState: cloudKeyState)
    }
    let entry = pickedAccountCloud ? cloudLaunches.catalog?.providers.first { $0.provider == provider } : nil
    return payers.credentialId(
      provider: provider, modelId: modelId, cli: sessionMode == .cli, onCloud: pickedMachineIsCloud,
      modelCredential: workLaunchCredential(modelId, option: selectedModelOption, catalog: entry),
      keyState: cloudKeyState
    )
  }

  private func useCloudKeyOnce() {
    if provider == "grok" {
      guard let version = cloudLaunches.launchKeyVersion("grok") else {
        cloudLaunches.signInsMayHaveChanged()
        Task { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
        errorMessage = "Couldn’t confirm your xAI API key version. Try again."
        return
      }
      grokCloudDraftPayer = .explicitKey(version)
      return
    }
    payers.pickNativeKey(provider: provider, modelId: modelId, cli: sessionMode == .cli)
  }

  /// The subscription, also when a key was chosen or is the default here: in
  /// Chat while its plan is on, else in the CLI.
  private func useCloudSubscription() {
    let inChat = CloudPlan.isOn(provider)
    if inChat {
      let accountId = CloudPlanProvider(rawValue: provider).map(CloudPlan.chatAccount) ?? provider
      payers.pickAccount(accountId, provider: provider, modelId: modelId)
    } else {
      if draftPayer?.isAccount != true { payers.leaveDefault() }
      sessionMode = .cli
    }
  }

  var cloudRoute: WorkCloudChatRoute {
    WorkCloudChatRoute.resolve(
      onCloud: pickedMachineIsCloud, provider: provider, credentialId: cloudCredentialId,
      presetId: draftPayer?.presetId, keyState: cloudKeyState,
      cli: sessionMode == .cli, accountId: draftPayer?.accountId
    )
  }

  var cloudCliBlocked: Bool { cloudRoute != .ready }

  private var cloudKeyState: CloudSignInKeyState {
    guard cloudLaunches.hasCurrentAccountSignIns else { return .unknown }
    return cloudLaunches.accountSignIns?.launchKeyState(provider) ?? .unknown
  }

  var selectedCloudKeyVersion: CloudKeyVersion? {
    guard pickedMachineIsCloud, sessionMode == .chat, cloudCredentialId == "default" else { return nil }
    if usesGrokCloudDraftPayer {
      return WorkGrokCloudDraftPayer.pinnedCloudKeyVersion(
        selected: grokCloudDraftPayer,
        liveState: cloudKeyState,
        liveVersion: cloudLaunches.launchKeyVersion("grok")
      )
    }
    return cloudLaunches.launchKeyVersion(provider)
  }

  private var grokCloudConsentScopeKey: String {
    WorkGrokCloudDraftPayer.consentScopeKey(
      provider: provider,
      machineKey: payerPlace.machineKey,
      isCloud: pickedAccountCloud,
      isCli: sessionMode == .cli,
      projectId: pickedProjectId
    )
  }

  private var grokAutomaticKeyCaptureKey: String {
    "\(usesGrokCloudDraftPayer)|\(cloudKeyState)|\(cloudLaunches.launchKeyVersion("grok")?.value ?? "")"
  }

  private func captureAutomaticGrokCloudKeyIfNeeded() {
    guard usesGrokCloudDraftPayer else {
      if grokCloudDraftPayer != nil { grokCloudDraftPayer = nil }
      return
    }
    if grokCloudDraftPayer == nil, cloudKeyState == .automatic, let version = cloudLaunches.launchKeyVersion("grok") {
      grokCloudDraftPayer = .automaticKey(version)
    }
  }

  // Capture the chosen sign-in on this request. A later change to the
  // account default must never bill a draft shown as using Google or Grok Build.
  var googleSignInForCloudChat: Bool {
    pickedMachineIsCloud && sessionMode == .chat && (provider == "antigravity" || provider == "grok") && cloudCredentialId == nil
  }

  private var cloudBillingNote: WorkCloudChatBillingNote? {
    guard pickedMachineIsCloud, sessionMode == .chat, draftPayer?.isApi != true,
          ["claude", "codex", "antigravity", "grok"].contains(provider) else { return nil }
    let subscriptionChat = provider == "antigravity" || provider == "grok"
    let usingKey = cloudCredentialId == "default"
    guard usingKey || (subscriptionChat && (cloudKeyState == .explicit || cloudKeyState == .automatic)) else { return nil }
    return WorkCloudChatBillingNote(
      provider: provider,
      keyPicked: usingKey,
      onUseKey: useCloudKeyOnce,
      onUsePlan: {
        if provider == "antigravity" { payers.pickAccount("google", provider: provider, modelId: modelId) }
        else if provider == "grok" { grokCloudDraftPayer = .account }
        else { useCloudSubscription() }
      }
    )
  }

  private var pickedMachineIsCloud: Bool {
    pickedAccountCloud || syncService.isCloudFleetKey(pickedMachineKey ?? syncService.workspaceMachineKey)
  }

  /// What runs DAEX Cloud's free default (and existing Cloud computer sign-in refresh) again: the pick, its answer, a start ending.
  private var cloudFreeDefaultTaskKey: String {
    "\(pickedAccountCloud)|\(pickedMachineIsCloud)|\(cloudFreeDefaultModelId ?? "-")|\(busy)|\(sessionMode)"
  }

  /// DAEX Cloud's free default for a new chat (`NewChatCloudPick.freeDefaultModelId`), while DAEX Cloud is picked.
  private var cloudFreeDefaultModelId: String? {
    pickedAccountCloud ? NewChatCloudPick.freeDefaultModelId(cloudStore: cloudStore, cloudLaunches: cloudLaunches) : nil
  }

  /// The composer still runs the free model DAEX Cloud's free default chose.
  var isOnCloudFreeDefault: Bool {
    guard let cloudFreeDefaultPick else { return false }
    return provider == "opencode" && modelId == cloudFreeDefaultPick
  }

  /// Keeps the model on one ADE Cloud runs, as the Work screen does: with
  /// nothing on the account to run a chat there, DAEX Cloud's free default
  /// unless the person picked a model here (`NewChatCloudPick.takesFreeDefault`);
  /// else the last cloud pick, else the catalog's default. Off DAEX Cloud, or
  /// once the free default no longer applies, the remembered model comes back.
  private func pickCloudModelIfNeeded() {
    // Ads off never switches the model by itself: the card offers it.
    guard !adsOffHere else { return }
    // The account's defaults say whether an API key runs this model: read them
    // first. `WorkPayerSync` checks again when they are here.
    let place = payerPlace
    guard payers.defaultsKnown(at: place) || modelId.isEmpty else { return }
    // A key the person made the default needs no sign-in, so it gives no reason for a free model.
    let owner = isOnCloudFreeDefault ? WorkComposerPreferences.load()?.provider ?? "claude" : provider
    let free = payers.paidDefault(provider: owner, at: place) ? nil : cloudFreeDefaultModelId
    if let free {
      if NewChatCloudPick.takesFreeDefault(
        free, modelId: modelId, onFreeDefault: isOnCloudFreeDefault, pickedByPerson: modelPickedByPerson,
        hasHarness: payers.payer?.byPerson == true || draftPayer.map { !$0.isAccount } == true, busy: busy, sessionMode: sessionMode
      ) {
        // Set before the fields change, so the save on change sees it.
        cloudFreeDefaultPick = free
        useCloudModel(provider: "opencode", modelId: free)
        return
      }
    } else if !busy {
      revertCloudFreeDefault()
    }
    guard pickedAccountCloud, !busy, !payers.keepsModel(provider: provider, modelId: modelId, at: place),
          cloudLaunches.catalog?.providers.first(where: { $0.provider == provider })?.models.contains(where: { $0.id == modelId }) != true,
          let pick = cloudLaunches.defaultModel(cli: sessionMode == .cli)
    else { return }
    useCloudModel(provider: pick.provider, modelId: pick.modelId)
  }

  /// A fresh composer (no saved pick, nothing chosen) on the workspace
  /// computer takes that computer's launch defaults, so it never shows a
  /// provider the person hasn't signed in to. DAEX Cloud has its own default.
  @MainActor
  private func fillModelFromComputerIfNeeded() async {
    guard modelId.isEmpty, !modelPickedByPerson, pickedMachineKey == nil,
          syncService.connectionState == .connected else { return }
    guard let defaults = await syncService.fetchChatLaunchDefaults(),
          modelId.isEmpty, !modelPickedByPerson, !defaults.modelId.isEmpty else { return }
    let nextProvider = workNormalizedChatProvider(defaults.provider)
    provider = nextProvider
    modelId = defaults.modelId
    runtimeMode = workDefaultRuntimeMode(provider: nextProvider)
    reasoningEffort = defaults.reasoningEffort ?? ""
    codexFastMode = false
  }

  /// Puts back the remembered model when the free default DAEX Cloud chose no
  /// longer applies (another machine, something signed in on the account).
  private func revertCloudFreeDefault() {
    guard isOnCloudFreeDefault else {
      cloudFreeDefaultPick = nil
      return
    }
    cloudFreeDefaultPick = nil
    let saved = WorkComposerPreferences.load()
    provider = saved?.provider ?? "claude"
    modelId = saved?.modelId ?? ""
    runtimeMode = saved?.runtimeMode ?? workDefaultRuntimeMode(provider: provider)
    reasoningEffort = saved?.reasoningEffort ?? ""
    codexFastMode = saved?.codexFastMode ?? false
    selectedModelOption = nil
  }

  /// Puts the composer on one DAEX Cloud model, with no option, effort or fast mode.
  func useCloudModel(provider: String, modelId: String) {
    self.provider = provider
    self.modelId = modelId
    selectedModelOption = nil
    reasoningEffort = ""
    codexFastMode = false
  }

  /// ADE Cloud through the account server: `pickedProjectId` is then the
  /// account project's id.
  var pickedAccountCloud: Bool { pickedMachineKey == ADECloudMachine.id }

  /// Upfront DAEX Cloud start refusal when DAEX Cloud is selected (e.g. free credits held for GitHub).
  private var cloudStartRefusal: String? {
    pickedAccountCloud ? cloudStore.startRefusal(cloudPick.startSize) : nil
  }

  /// True when DAEX Cloud is selected and blocked by the free-credits GitHub hold.
  var isCloudGitHubHoldActive: Bool {
    pickedAccountCloud && cloudStore.isBlockedByFreeCreditsGitHubHold(cloudPick.startSize)
  }

  /// What DAEX Cloud's pick means for this start (`NewChatCloudPick`).
  var cloudPick: NewChatCloudPick {
    NewChatCloudPick(
      isCloud: pickedAccountCloud,
      isNewLane: isAutoCreateLane,
      cli: sessionMode == .cli,
      provider: provider,
      mac: $cloudMac,
      sizeId: $cloudSizeId,
      sizePicked: $cloudSizePicked,
      cloudStore: cloudStore,
      cloudLaunches: cloudLaunches,
      onApiConnection: draftPayer?.isApi == true
    )
  }

  /// The first message makes a new private project and starts it on DAEX Cloud.
  var startsNewProject: Bool { pickedAccountCloud && pickedProjectId == hubNewProjectId }

  /// The message starts a new project's main checkout: either this send makes
  /// the project, or an earlier send confirmed creating this exact project and
  /// its launch failed before starting.
  private var sendsFirstProjectMessage: Bool {
    if startsNewProject { return true }
    return pickedAccountCloud && isAutoCreateLane
      && HubNewProjectRequest.isConfirmedCreatedProject(pickedProjectId, forPrompt: draft)
  }

  /// The signed-in account's list loaded and holds nothing that can start
  /// now, and no computer offers a project.
  private var canStartNewProject: Bool {
    guard AccountService.shared.isSignedIn, accountProjects.governsHub, accountProjects.hasList,
          cloudProjects.isEmpty else { return false }
    let isRemoved = removedFromAccount()
    return syncService.projects.allSatisfy { isRemoved($0, nil) } && composerEntries.isEmpty
  }

  private var cloudProjects: [AccountProject] { hubComposerCloudProjects(accountProjects) }

  var accountCloudProject: AccountProject? {
    guard pickedAccountCloud else { return nil }
    return cloudProjects.first { $0.id == pickedProjectId }
  }

  private struct CloudLaneChoice: Identifiable {
    let lane: RemoteRosterLane
    /// Nil: the picked computer.
    let copy: HubComposerCopy?
    var id: String { "\(copy?.id ?? "")|\(lane.id)" }
  }

  /// The picked project's lanes on every ADE Cloud computer (each holds one),
  /// so ADE Cloud lists as one machine; a pick routes to the lane's computer.
  /// With no cloud copy: the picked computer's lanes.
  private var cloudLaneChoices: [CloudLaneChoice] {
    let cloudCopies = composerEntries
      .first { $0.copies.contains(where: isPicked) }?
      .copies.filter(\.isCloud) ?? []
    guard !cloudCopies.isEmpty else {
      return lanesForPickedProject.map { CloudLaneChoice(lane: $0, copy: nil) }
    }
    var choices = cloudCopies.filter { $0.machineKey != ADECloudMachine.id }.flatMap { copy in
      cloudLanes(on: copy).map { CloudLaneChoice(lane: $0, copy: copy) }
    }
    // The project's other cloud lanes, read from the account (their computers
    // are not linked here, or asleep): a chat there wakes its computer.
    if let accountCopy = cloudCopies.first(where: { $0.machineKey == ADECloudMachine.id }) {
      let shown = Set(choices.map(\.lane.id))
      choices += accountCloudLanes(accountProjectId: accountCopy.project.id)
        .filter { !shown.contains($0.id) }
        .map { CloudLaneChoice(lane: $0, copy: accountCopy) }
    }
    return choices
  }

  /// The cloud lanes of one account project, from the account's ADE Cloud
  /// computers (each holds one lane), newest name order.
  private func accountCloudLanes(accountProjectId: String) -> [RemoteRosterLane] {
    guard let project = accountProjects.liveProjects.first(where: { $0.id == accountProjectId }),
          let origin = project.canonicalCloudOrigin else { return [] }
    var seen = Set<String>()
    return syncService.cloudServerInstances.compactMap { instance -> RemoteRosterLane? in
      guard let instanceOrigin = instance.projectOrigin.map(AccountProject.normalizeCloudOrigin),
            instanceOrigin == origin,
            let id = instance.laneId,
            seen.insert(id).inserted else { return nil }
      return RemoteRosterLane(id: id, name: instance.laneName ?? "Lane", laneType: "worktree", branchRef: instance.laneBranch)
    }
    .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
  }

  /// The account-server ADE Cloud destination of the picked project.
  private var accountCloudCopy: HubComposerCopy? {
    composerEntries
      .first { $0.copies.contains(where: isPicked) }?
      .copies.first { $0.machineKey == ADECloudMachine.id }
  }

  private func cloudLanes(on copy: HubComposerCopy) -> [RemoteRosterLane] {
    let lanes: [RemoteRosterLane]
    if let key = copy.machineKey {
      lanes = machineFleet.machine(for: key)?.projects.first { $0.projectId == copy.project.id }?.lanes ?? []
    } else {
      lanes = syncService.projects.first { $0.id == copy.project.id }
        .flatMap { syncService.rosterProject(for: $0)?.lanes } ?? []
    }
    return lanes.filter { ($0.laneType ?? "") != "primary" }
  }

  func lanes(forProjectId id: String) -> [RemoteRosterLane] {
    if pickedAccountCloud { return accountCloudLanes(accountProjectId: id) }
    let lanes: [RemoteRosterLane]
    if pickedPeerMachineKey != nil {
      lanes = pickedRemoteMachine?.projects.first { $0.projectId == id }?.lanes ?? []
    } else {
      guard !id.isEmpty, let project = syncService.projects.first(where: { $0.id == id }) else { return [] }
      lanes = syncService.rosterProject(for: project)?.lanes ?? []
    }
    return pickedMachineIsCloud ? lanes.filter { ($0.laneType ?? "") != "primary" } : lanes
  }

  /// Primary lane for a project (or its first lane); falls back to the
  /// auto-create sentinel when the project has no synced lanes yet. DAEX
  /// Cloud always starts a new lane: its lanes belong to other work.
  private func defaultLaneId(forProjectId id: String) -> String {
    if pickedAccountCloud { return workAutoCreateLaneSentinelId }
    let lanes = lanes(forProjectId: id)
    if let primary = lanes.first(where: { ($0.laneType ?? "") == "primary" }) {
      return primary.id
    }
    if let first = lanes.first {
      return first.id
    }
    return pickedMachineIsCloud ? "" : workAutoCreateLaneSentinelId
  }

  /// A test for folders of projects removed from ADE, built once for a pass.
  /// The picker hides them, so the composer neither keeps nor sends to one.
  private func removedFromAccount() -> (MobileProjectSummary, String?) -> Bool {
    guard let resolver = syncService.accountProjectResolver(), !resolver.removedIds.isEmpty else { return { _, _ in false } }
    return { project, machineKey in
      syncService.accountProjectId(forCheckout: project, onMachine: machineKey, resolver: resolver)
        .map { resolver.removedIds.contains($0) } ?? false
    }
  }

  /// The picked project is on another computer, or on ADE Cloud, and what this
  /// phone knows of those is still loading (right after a launch).
  private var awaitsPickedPlace: Bool {
    guard pickedMachineKey != nil, copyFirst == nil, !startsNewProject else { return false }
    return pickedAccountCloud
      ? accountCloudProject == nil && accountProjects.phase == .loading
      : pickedRemoteProject == nil && !machineFleet.hasReadPairings
  }

  /// The box left the person's pick, or its computer, only because that was
  /// away (a launch, a lost link): back to it once a chat can start there.
  private func returnToKeptPick(isRemoved: (MobileProjectSummary, String?) -> Bool) {
    let live = syncService.presentedLink.showsLive ? syncService.projects.filter { !isRemoved($0, nil) } : []
    if let kept = liveSelection.keptPick {
      let key = kept.machineKey == syncService.workspaceMachineKey ? nil : kept.machineKey
      let isHere: Bool
      if key == ADECloudMachine.id {
        isHere = cloudProjects.contains { $0.id == kept.projectId }
      } else if let key {
        isHere = machineFleet.machine(for: key)?.projects.contains {
          $0.projectId == kept.projectId && !isRemoved($0.asRemoteMachineProjectSummary, key)
        } ?? false
      } else {
        isHere = live.contains { $0.id == kept.projectId }
      }
      if isHere {
        pickedMachineKey = key
        pickedProjectId = kept.projectId
        if kept.laneId == workAutoCreateLaneSentinelId
            || lanesForPickedProject.contains(where: { $0.id == kept.laneId }) {
          selectedLaneId = kept.laneId
        }
        liveSelection.movedToCloud = false
        return
      }
    }
    if liveSelection.movedToCloud, !live.isEmpty {
      liveSelection.movedToCloud = false
      pickedMachineKey = nil
      pickedProjectId = ""
    }
  }

  /// Reconciles the (possibly persisted) destination against the live project +
  /// lane lists: keep a still-valid choice, else fall back to the active project
  /// (then first) and that project's primary/first lane.
  private func reconcileDestination() {
    guard !holdsDestination, !liveSelection.isSubmitting(outside: layoutId) else { return }
    if let copyFirst {
      // Kept while the account has the project; the copy itself decides the rest.
      if copyFirst.isCurrent { return }
      self.copyFirst = nil
      copySheet = nil
      pickedMachineKey = nil
      pickedProjectId = ""
    }
    let isRemoved = removedFromAccount()
    returnToKeptPick(isRemoved: isRemoved)
    if awaitsPickedPlace { return }
    if let picked = pickedProject, isRemoved(picked, pickedMachineKey) {
      pickedMachineKey = nil
      pickedProjectId = ""
    }
    if startsNewProject, canStartNewProject {
      selectedLaneId = workAutoCreateLaneSentinelId
      return
    }
    if pickedAccountCloud {
      // ADE Cloud through the account: kept while the project is on it.
      if accountCloudProject != nil {
        if !isAutoCreateLane, !lanesForPickedProject.contains(where: { $0.id == selectedLaneId }) {
          selectedLaneId = workAutoCreateLaneSentinelId
        }
        return
      }
      pickedMachineKey = nil
      pickedProjectId = ""
    }
    if let key = pickedMachineKey {
      if key == syncService.workspaceMachineKey {
        // The picked checkout is now open on its own project link.
        pickedMachineKey = nil
      } else if pickedRemoteProject != nil {
        if !isAutoCreateLane, !lanesForPickedProject.contains(where: { $0.id == selectedLaneId }) {
          selectedLaneId = defaultLaneId(forProjectId: pickedProjectId)
        }
        return
      } else {
        // The machine went away or no longer has the project.
        pickedMachineKey = nil
        pickedProjectId = ""
      }
    }
    // A return to the app dials again: that must not move the pick.
    let projects = syncService.presentedLink.showsLive
      ? syncService.projects.filter { !isRemoved($0, nil) }
      : []
    guard !projects.isEmpty else {
      // Prefer a reachable computer to a new cloud launch. Keep the user's
      // last computer for that project when it still offers a live checkout.
      if let entry = composerEntries.first(where: { $0.copies.contains { !$0.isCloud } }) {
        var local = entry
        local.copies.removeAll { $0.isCloud }
        if let copy = hubComposerDefaultCopy(local) {
          move(to: copy)
          selectedLaneId = defaultLaneId(forProjectId: copy.project.id)
          return
        }
      }
      let live = cloudProjects
      let active = syncService.activeProject
      let openProject = active?.accountProjectId.flatMap { id in live.first { $0.id == id } }
        ?? active.flatMap { active in
          live.first {
            $0.owner.caseInsensitiveCompare(active.repoOwner ?? "") == .orderedSame
              && $0.name.caseInsensitiveCompare(active.repoName ?? "") == .orderedSame
          }
        }
      if let project = openProject ?? live.first {
        liveSelection.movedToCloud = true
        pickedMachineKey = ADECloudMachine.id
        pickedProjectId = project.id
        selectedLaneId = workAutoCreateLaneSentinelId
        return
      }
      if canStartNewProject {
        liveSelection.movedToCloud = true
        pickedMachineKey = ADECloudMachine.id
        pickedProjectId = hubNewProjectId
        selectedLaneId = workAutoCreateLaneSentinelId
        return
      }
      pickedProjectId = ""
      selectedLaneId = ""
      return
    }
    if pickedProjectId.isEmpty || !projects.contains(where: { $0.id == pickedProjectId }) {
      let active = syncService.activeProject.flatMap { active in projects.first { $0.id == active.id } }
      let resolvedProjectId = active?.id ?? projects[0].id
      pickedProjectId = resolvedProjectId
      selectedLaneId = defaultLaneId(forProjectId: resolvedProjectId)
      return
    }
    if !isAutoCreateLane || pickedMachineIsCloud {
      let lanes = lanesForPickedProject
      if selectedLaneId.isEmpty || !lanes.contains(where: { $0.id == selectedLaneId }) {
        selectedLaneId = defaultLaneId(forProjectId: pickedProjectId)
      }
    }
  }

  private func rememberLiveSelection() {
    let live = HubComposerLiveSelection.shared
    live.projectId = pickedProjectId
    live.laneId = selectedLaneId
    live.machineKey = pickedMachineKey
    live.copyFirst = copyFirst
    live.copySheet = copySheet
    live.placeOpen = placePresented
    live.picksLead = picksLead
    live.cloudMac = cloudMac
    live.cloudSizeId = cloudSizeId
    live.cloudSizePicked = cloudSizePicked
    live.runOnOpen = runOnPresented
    live.cloudFreeDefaultPick = cloudFreeDefaultPick
    live.modelPickedByPerson = modelPickedByPerson
    live.adsOffModelId = adsOffModelId
    live.payer = payers.payer
    live.payerModelId = modelId
    live.leftDefaultPayer = payers.leftDefault
    live.grokCloudDraftPayer = grokCloudDraftPayer
    live.grokCloudDraftProjectId = grokCloudDraftPayer == nil ? nil : pickedProjectId
    live.grokCloudDraftProvider = grokCloudDraftPayer == nil ? nil : provider
    live.launchIssues = launchIssues
  }

  /// A start was accepted there.
  func saveLastDestination(projectId: String, laneId: String) {
    let trimmed = projectId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    liveSelection.keptPick = HubComposerPick(
      projectId: trimmed,
      laneId: laneId,
      machineKey: pickedMachineKey,
      projectName: pickedProject?.displayName
    )
  }

}

/// Where the person last chose, in the Hub's message box, to start a chat.
struct HubComposerPick: Codable, Equatable {
  var projectId: String
  var laneId: String
  /// Nil: the open computer. Also in a pick an older version saved.
  var machineKey: String?
  var projectName: String?

  /// Removed on sign-out with the account's other stores (`AccountService.publishSignedOut`).
  static let defaultsKey = "ade.hub.lastDestination.v1"

  static func load() -> HubComposerPick? {
    ADESharedContainer.defaults.data(forKey: defaultsKey)
      .flatMap { try? JSONDecoder().decode(HubComposerPick.self, from: $0) }
  }

  static func save(_ pick: HubComposerPick?) {
    guard let pick, let data = try? JSONEncoder().encode(pick) else {
      ADESharedContainer.defaults.removeObject(forKey: defaultsKey)
      return
    }
    ADESharedContainer.defaults.set(data, forKey: defaultsKey)
  }
}

// MARK: - File-private helpers (mirror the private new-chat-screen helpers)

/// Collapse a free-form provider key to a chat-capable runtime family, matching
/// the new-chat screen so routed Pi and Droid models stay on their native
/// runtimes instead of silently routing to Claude.
private func hubNormalizedChatProvider(_ provider: String) -> String {
  workNormalizedChatProvider(provider)
}

/// Beautify a raw model id for the composer pill (mirrors the new-chat screen's
/// `prettyNewChatModelName`), preferring the host-known display name.
private func hubPrettyModelName(_ model: String) -> String {
  let trimmed = workConnectionModelName(model.trimmingCharacters(in: .whitespacesAndNewlines))
  guard !trimmed.isEmpty else { return "Model" }
  if let entry = WorkModelMentionDirectory.shared.entry(for: trimmed) {
    let title = entry.title.trimmingCharacters(in: .whitespacesAndNewlines)
    if !title.isEmpty { return title }
  }
  if let known = workKnownModelDisplayName(trimmed) {
    return known
  }
  if let pretty = workPrettyModelNameFromId(trimmed) {
    return pretty
  }
  return trimmed
}

/// The Hub composer's destination while the app runs. Each pose lays the Hub
/// out in its own container, so the composer is built again on a fold or an
/// unfold; it reads this, and the project, lane, machine, a new DAEX Cloud
/// lane's computer and an open project or Run on sheet stay as the person
/// left them. `keptPick` is the part that outlives the app.
///
/// It also holds the message being sent (`WorkPendingSubmissionStore`), for the
/// same reason: the start can outlive the layout that sent it.
@MainActor
final class HubComposerLiveSelection: WorkPendingSubmissionStore {
  static let shared = HubComposerLiveSelection()

  private init() {
    super.init(
      heldKey: WorkComposerDraftStore.hubPendingSubmissionKey,
      draftKey: WorkComposerDraftStore.hubNewChatKey
    )
  }

  /// The person's pick, on disk too (`HubComposerPick`).
  var keptPick = HubComposerPick.load() {
    didSet { if keptPick != oldValue { HubComposerPick.save(keptPick) } }
  }
  /// The box is on DAEX Cloud only because no computer was reachable.
  var movedToCloud = false
  /// Nil until the person (or a restore) picks a project in this run.
  var projectId: String?
  var laneId = ""
  var machineKey: String?
  var copyFirst: WorkCopyFirstPick?
  var copySheet: WorkCopyFirstPick?
  /// The newest layout of the composer: only it acts on a copy that ended.
  var layoutId: UUID?
  var placeOpen = false
  var picksLead = false
  var cloudMac = false
  var cloudSizeId = cloudDefaultStartSizeId
  var cloudSizePicked = false
  var runOnOpen = false
  /// The free model DAEX Cloud's free default put the composer on (never saved as the model).
  var cloudFreeDefaultPick: String?
  /// The person picked a model in the composer: the free default leaves it alone.
  var modelPickedByPerson = false
  /// The DAEX Free Model a send stopped on because ads are off.
  var adsOffModelId: String?
  /// The account or key of the draft, and its model when that is the key's own.
  var payer: WorkDraftPayer?
  var payerModelId = ""
  var leftDefaultPayer = false
  /// Frozen Cloud Grok billing state across Hub layout pose changes.
  var grokCloudDraftPayer: WorkGrokCloudDraftPayer?
  var grokCloudDraftProjectId: String?
  var grokCloudDraftProvider: String?
  var launchIssues: [WorkLaunchIssue] = []
  /// The keyboard is up for the composer: the next pose keeps it up. Off when
  /// the Hub goes away.
  var isFocused = false
  /// The DAEX Free Models question a send opened, with its message,
  /// while it waits for an answer. A pose change ends the layout's send (its
  /// sheet goes, answering nothing); the next layout asks again with the same
  /// message, so nothing is sent before the person answers.
  var freeModelsQuestion: FreeModelsQuestion?

  struct FreeModelsQuestion {
    /// The layout that asked (`HubInlineComposer.layoutId`): only it clears the question.
    let owner: UUID
    let text: String
    let attachments: [WorkChatInputAttachment]
    let issues: [WorkLaunchIssue]
  }

  /// Every pick back to its first value: the account left, and its projects,
  /// machines, DAEX Cloud computers and answers are not the next account's.
  /// New Chat's kept picks, its message being sent and a first message's
  /// project id go with them.
  func reset() {
    discardSubmission()
    WorkNewChatPendingSubmission.shared.discardSubmission()
    HubNewProjectRequest.clearAll()
    WorkNewChatPoseCarry.shared.clearAll()
    keptPick = nil
    movedToCloud = false
    projectId = nil
    laneId = ""
    machineKey = nil
    copyFirst = nil
    copySheet = nil
    placeOpen = false
    picksLead = false
    cloudMac = false
    cloudSizeId = cloudDefaultStartSizeId
    cloudSizePicked = false
    runOnOpen = false
    cloudFreeDefaultPick = nil
    modelPickedByPerson = false
    adsOffModelId = nil
    payer = nil
    payerModelId = ""
    leftDefaultPayer = false
    launchIssues = []
    isFocused = false
    freeModelsQuestion = nil
  }
}

/// A session import opened from the composer: its project, its lane, and
/// (for a peer machine) the explicit peer checkout target.
struct HubImportTarget: Identifiable {
  let id = UUID()
  let project: MobileProjectSummary
  let lane: LaneSummary
  let lanes: [LaneSummary]
  var peerCheckout: WorkRemoteMachineRepo? = nil
}
