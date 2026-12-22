import SwiftUI

// The hub's bottom "type to vibecode" composer. The box pinned to the bottom of
// the hub IS the real composer — focusing it raises the keyboard and expands
// the full new-chat controls in place (Project ▸ Lane destination, Chat/CLI
// switch, model/mode/dictation row) directly above the keyboard, mirroring the
// in-project new-chat composer (`WorkNewChatScreen`). Collapsing the keyboard
// hides the controls but keeps the draft text and every setting; send works
// from the minimized box too. On send it creates the chat IN THE CHOSEN
// PROJECT IN PLACE (no active-project switch), reports the created chat back
// through `onCreated`, and collapses. The hub surfaces a toast; it does NOT
// navigate into the chat.
//
// The picker also lists the projects of the other live machines. Sending to
// one of those makes its machine primary first (the old primary stays
// connected), then creates the chat there the same way. The draft stays in the
// box until the switch succeeds, and the hub keeps the composer on screen
// while it runs (`onMachineSwitch`), so a failed switch shows its error here.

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

  /// Tool type for the toast's Open-shortcut stub. A CLI session must never
  /// read as a chat (the cross-project chat quick-look renders blank for it);
  /// a chat keeps its provider-derived chat tool type so quick-look applies.
  /// A start's page is a chat stub either way, so it paints at once.
  var stubToolType: String {
    if isCli, !opensLaunchPage { return "cli" }
    let normalized = provider?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    if normalized.isEmpty { return "claude-chat" }
    return normalized == "cursor" ? "cursor" : "\(normalized)-chat"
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
  var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject var machineFleet: MachineFleet

  /// Owned by the hub so taps on the list behind the composer can collapse it.
  @Binding var expanded: Bool
  let onCreated: (HubCreatedChat) -> Void
  /// True while a send is switching the primary machine. The hub keeps the
  /// composer mounted meanwhile, though the primary is not connected.
  var onMachineSwitch: (Bool) -> Void = { _ in }

  // Composer selection (seeded from the app-wide "last used" record in init so
  // the provider/model onChange handlers don't reset runtimeMode on first
  // layout — same gotcha the in-project new-chat screen guards against).
  @State var provider: String = "claude"
  // A new cloud lane's computer (`CloudComputerSegment`): Linux at Small until
  // picked, then kept for this run with the destination (`HubComposerLiveSelection`).
  @State private var cloudMac = false
  @State private var cloudSizeId = cloudDefaultStartSizeId
  /// The person chose `cloudSizeId` in the menu: the start says `picked`.
  @State private var cloudSizePicked = false
  /// The New computer sheet is open. Held here, not in the pill, so a pose
  /// change that draws the pill again keeps it open.
  @State private var cloudComputerMenuOpen = false
  /// The DAEX Free Models sheet the first message of a DAEX Cloud chat opened.
  @State var cloudFreeModelsAsk: WorkCloudFreeModelsAsk?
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
  /// The catalog option the picker handed us, kept so fast-tier support is read
  /// from the live host-advertised model rather than re-derived from the
  /// curated iOS catalog (which can miss a freshly advertised fast model).
  @State var selectedModelOption: WorkModelOption?

  // Destination (Project ▸ Lane). `selectedLaneId` is a real lane id or the
  // auto-create sentinel; both are resolved against the TARGET project on send.
  @State var pickedProjectId: String = ""
  @State var selectedLaneId: String = ""
  /// The machine of the picked project when it is not the primary one.
  @State var pickedMachineKey: String?
  /// A send to another machine is switching the primary and then sending:
  /// the roster refreshes this causes must not reset the chosen destination.
  @State var holdsDestination = false

  // UI / flow.
  @State private var draft: String = ""
  @State private var attachments: [WorkChatInputAttachment] = []
  /// Issues the start carries, picked from the ⋯ menu as on Work's new chat.
  @State private var launchIssues: [WorkLaunchIssue] = []
  @State private var linearIssuePickerPresented = false
  @State private var githubIssuePickerPresented = false
  @State private var composerTextHeight: CGFloat = 28
  @State var busy: Bool = false
  @State var errorMessage: String?
  @State var errorIsGitHubHold: Bool = false
  @State private var modelPickerPresented = false
  @State private var destinationPickerPresented = false
  /// The picker opens as a sheet when the popover has no room above.
  @State private var destinationPickerAsSheet = false
  @State private var addProjectPresented = false
  @State private var presentedPicker: WorkComposerPicker?
  @EnvironmentObject private var dictationController: DictationController
  private var isDictating: Bool {
    dictationController.activeTargetId == dictationTargetId && dictationController.isPresentingRecording
  }
  // Global top edge of the destination control, so the picker popover can size
  // itself to the room above it (and never overflow the top of the screen).
  @State private var destinationControlTopY: CGFloat = 0
  @State private var composerFocused: Bool = false
  @StateObject private var dictationCoordinator = DictationInsertionCoordinator()

  private let dictationTargetId = "hub-new-chat-drawer"

  init(
    expanded: Binding<Bool>,
    onCreated: @escaping (HubCreatedChat) -> Void,
    onMachineSwitch: @escaping (Bool) -> Void = { _ in }
  ) {
    self._expanded = expanded
    self.onCreated = onCreated
    self.onMachineSwitch = onMachineSwitch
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
      _destinationPickerPresented = State(initialValue: live.pickerOpen)
      _cloudMac = State(initialValue: live.cloudMac)
      _cloudSizeId = State(initialValue: live.cloudSizeId)
      _cloudSizePicked = State(initialValue: live.cloudSizePicked)
      _cloudComputerMenuOpen = State(initialValue: live.computerMenuOpen)
      _modelPickedByPerson = State(initialValue: live.modelPickedByPerson)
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
      }
    } else if let dest = HubInlineComposer.loadLastDestination() {
      restoredProjectId = dest.projectId
      _pickedProjectId = State(initialValue: dest.projectId)
      _selectedLaneId = State(initialValue: dest.laneId)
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
    expanded || isDictating || modelPickerPresented || destinationPickerPresented || presentedPicker != nil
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
    if pickedAccountCloud { return accountCloudProject.map(hubAccountCloudSummary) }
    if pickedMachineKey != nil { return pickedRemoteProject?.asRemoteMachineProjectSummary }
    return syncService.projects.first { $0.id == pickedProjectId }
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
    if isAutoCreateLane { return pickedAccountCloud ? "New lane on \(Brand.cloudName)" : "New lane" }
    if let lane = lanesForPickedProject.first(where: { $0.id == selectedLaneId }) {
      return lane.displayName
    }
    return selectedLaneId.isEmpty ? "Select lane" : selectedLaneId
  }

  private var selectedLaneTint: Color {
    guard let lane = lanesForPickedProject.first(where: { $0.id == selectedLaneId }) else {
      return ADEColor.textMuted
    }
    return LaneColorPalette.displayColor(forHex: lane.color)
  }

  private var selectedLaneEmoji: String? {
    lanesForPickedProject.first(where: { $0.id == selectedLaneId })?.emoji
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
      && !pickedProjectId.isEmpty
      && (isAutoCreateLane || !selectedLaneId.isEmpty)
      && !modelId.isEmpty
      // Send stays off while ADE Cloud can't take this start (the web's rule).
      && cloudPick.sendRefusal == nil
  }

  private var attachmentsAvailable: Bool {
    syncService.supportsViewerRemoteAction("chat.saveTempAttachment")
  }

  var canUploadAttachments: Bool {
    // Another machine's project: that machine is checked once it is primary.
    if pickedMachineKey != nil { return true }
    return attachmentsAvailable
      && syncService.connectionState == .connected
  }

  private var canSend: Bool {
    workChatInputCanSend(
      text: draft,
      attachments: attachments,
      baseEnabled: canStart,
      canUploadAttachments: canUploadAttachments
    )
  }

  // MARK: Body

  // The body is split in four parts: one modifier chain this long made the
  // type checker give up on older Xcode releases.
  var body: some View {
    destinationObservers(selectionObservers(composerChrome))
    .cloudComputerMenuSheet(isPresented: $cloudComputerMenuOpen, choice: cloudPick.choice)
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
        cursorAvailabilityMode: sessionMode == .cli ? .cli : .chat,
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
        onSelect: { option, pickedReasoning, runtimeProvider, pickedFastMode in
          // The person's pick: saved, and DAEX Cloud's free default leaves it alone.
          modelPickedByPerson = true
          cloudFreeDefaultPick = nil
          selectedModelOption = option
          modelId = option.id
          provider = sessionMode == .chat
            ? hubNormalizedChatProvider(runtimeProvider)
            : workResolveCliProvider(for: option.id, provider: runtimeProvider) ?? runtimeProvider
          let nextReasoning = pickedReasoning ?? ""
          if nextReasoning != reasoningEffort { reasoningEffort = nextReasoning }
          if pickedFastMode != codexFastMode { codexFastMode = pickedFastMode }
        }
      )
      .environmentObject(syncService)
    }
    // The pickers read the focused machine's active project (Linear through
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

  /// The panel, its gestures, draft persistence and the keyboard rule.
  private var composerChrome: some View {
    VStack(spacing: 12) {
      if isExpanded {
        // A new lane on DAEX Cloud: the computer joins the destination
        // pill as its right part; its shape and price on one line under it.
        destinationPill
          .transition(.move(edge: .bottom).combined(with: .opacity))
        if let choice = cloudPick.choice {
          CloudComputerLine(choice: choice)
            .padding(.horizontal, 4)
            .animation(.snappy(duration: 0.2), value: cloudSizeId)
            .animation(.snappy(duration: 0.2), value: cloudMac)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
        if !isDictating {
          WorkSessionTypeSwitcher(selection: $sessionMode, onUserSelect: { mode in
            WorkNewSessionModePreferences.save(mode, projectId: pickedProjectId)
          })
            .frame(maxWidth: .infinity, alignment: .center)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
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
      if focused { withAnimation(hubComposerSpring) { expanded = true } }
    }
    .onChange(of: expanded) { _, nowExpanded in
      // The hub collapses us from the outside (tap on the list) by flipping the
      // binding — drop focus so the keyboard goes down with the panel.
      if !nowExpanded { composerFocused = false }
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
            !modelPickerPresented,
            !destinationPickerPresented,
            presentedPicker == nil,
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
      guard !isOnCloudFreeDefault else { return }
      WorkComposerPreferences.save(newValue)
    }
    // ADE Cloud runs its own models: picked, it moves to one it runs (its
    // free default first); the account's answer arriving (sign-ins, the model
    // list) or a start ending runs it again, as on the Work screen.
    .task(id: cloudFreeDefaultTaskKey) {
      if pickedAccountCloud { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
      guard !Task.isCancelled else { return }
      pickCloudModelIfNeeded()
    }
    .onChange(of: cloudFreeDefaultPick) { _, _ in rememberLiveSelection() }
    // The account's list loaded empty, or its first project arrived.
    .onChange(of: canStartNewProject) { _, _ in reconcileDestination() }
    .onChange(of: modelPickedByPerson) { _, _ in rememberLiveSelection() }
    .onChange(of: sessionMode) { _, mode in
      // A CLI start records Linear links only (Work's rule).
      guard mode == .cli else { return }
      launchIssues.removeAll { $0.githubRef != nil }
    }
  }

  /// Keeps the destination (project, lane, machine, DAEX Cloud computer) and
  /// an open picker honest as the selection or the account changes.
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
      rememberLiveSelection()
      // Issue links name things on the previous machine (Work's rule).
      launchIssues.removeAll()
    }
    .onChange(of: destinationPickerPresented) { _, _ in rememberLiveSelection() }
    .onChange(of: cloudMac) { _, _ in rememberLiveSelection() }
    .onChange(of: cloudSizeId) { _, _ in rememberLiveSelection() }
    .onChange(of: cloudSizePicked) { _, _ in rememberLiveSelection() }
    .onChange(of: cloudComputerMenuOpen) { _, _ in rememberLiveSelection() }
    // Projects/lanes can appear or vanish while the hub sits open (reconnects,
    // roster refreshes) — keep the persisted destination honest against them.
    .onChange(of: syncService.rosterRevision) { _, _ in reconcileDestination() }
    .onChange(of: syncService.projects.map(\.id)) { _, _ in reconcileDestination() }
    .onChange(of: machineFleet.machines) { _, _ in reconcileDestination() }
    .onChange(of: accountProjects.removedProjects.map(\.id)) { _, _ in reconcileDestination() }
    // A project added to the account (or read late) is the ADE Cloud pick when there is no primary.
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

  // MARK: Combined destination control (Project ▸ Lane)

  /// The destination capsule. It floats over the list behind the scrim, so it
  /// sits on the solid kit surface rather than a translucent track. A new
  /// lane on DAEX Cloud adds the computer as its right part.
  private var destinationPill: some View {
    CloudJoinedPill(computer: cloudPick.choice, textSize: 13, pillHeight: 36, growsFrom: .trailing, computerDisabled: busy) {
      destinationControl
    }
  }

  private var destinationControl: some View {
    Button {
      // With the keyboard up on a short screen (a Duo held open, landscape)
      // the room above the control is less than the picker's smallest height,
      // and a popover there opened its Project section above the top edge.
      // A sheet holds the same picker then.
      destinationPickerAsSheet = destinationControlTopY > 0
        && destinationControlTopY - 64 < Self.destinationPickerMinHeight
      destinationPickerPresented = true
    } label: {
      HStack(spacing: 7) {
        if startsNewProject {
          Image(systemName: "plus")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.accentText)
            .frame(width: 18, height: 18)
        } else {
          HubProjectIcon(iconDataUrl: pickedAccountProject.map { $0.shownIcon(pickedProject?.iconDataUrl) } ?? pickedProject?.iconDataUrl, isActive: false, size: 18, name: pickedAccountProject?.shownName ?? pickedProject?.displayName)
        }

        // The project alone: where it runs is the picker's Start on row.
        Text(destinationTitle)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)

        Image(systemName: "chevron.right")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)

        laneTag

        Spacer(minLength: 4)

        // Joined with the computer, the pill's one chevron is the computer's.
        if !joinsCloudComputer {
          Image(systemName: "chevron.up.chevron.down")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .padding(.leading, 12)
      .padding(.trailing, !joinsCloudComputer ? 12 : 7)
      .frame(minHeight: !joinsCloudComputer ? 36 : 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(CloudPillZonePressStyle(edge: !joinsCloudComputer ? .both : .leading, pillHeight: 36))
    // Measured directly: the preference this used did not reach this view in
    // every layout (it read 0 in the Duo's open pose), so the picker fell
    // back to a fixed height taller than the room above it.
    .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minY }) { top in
      destinationControlTopY = top
    }
    // Fixed while a send runs: it switches machines to reach this destination.
    .disabled(busy)
    .accessibilityLabel("Destination")
    .accessibilityValue("\(destinationTitle), \(startsNewProject ? Brand.cloudName : selectedLaneName)")
    .accessibilityHint("Choose the project and lane for this chat.")
    .popover(
      isPresented: Binding(
        get: { destinationPickerPresented && !destinationPickerAsSheet },
        set: { destinationPickerPresented = $0 }
      ),
      attachmentAnchor: .rect(.bounds),
      arrowEdge: .bottom
    ) {
      destinationPicker
        .frame(width: 320, height: destinationPickerHeight)
        .presentationCompactAdaptation(.popover)
    }
    .sheet(
      isPresented: Binding(
        get: { destinationPickerPresented && destinationPickerAsSheet },
        set: { destinationPickerPresented = $0 }
      )
    ) {
      destinationPicker
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
    .onChange(of: destinationPickerPresented) { _, presented in
      // Presenting the popover can resign the text field; bring the keyboard
      // back when it closes so the flow stays continuous.
      if !presented { composerFocused = true }
    }
  }

  private var destinationTitle: String {
    if startsNewProject { return hubNewProjectTitle }
    return pickedAccountProject?.shownName ?? pickedProject?.displayName ?? "Select project"
  }

  @ViewBuilder
  private var laneTag: some View {
    if startsNewProject {
      Text(Brand.cloudName)
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
    } else if isAutoCreateLane {
      HStack(spacing: 4) {
        Image(systemName: "arrow.triangle.branch")
          .font(.system(size: 10, weight: .semibold))
        Text(lanesForPickedProject.isEmpty ? "New lane · own branch" : "New lane")
          .font(.system(size: 12.5, weight: .medium))
          .lineLimit(1)
      }
      .foregroundStyle(ADEColor.textSecondary)
    } else {
      HStack(spacing: 5) {
        if let selectedLaneEmoji, !selectedLaneEmoji.isEmpty {
          Text(selectedLaneEmoji)
            .font(.system(size: 11))
        } else {
          Circle().fill(selectedLaneTint).frame(width: 7, height: 7)
        }
        Text(selectedLaneName)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
    }
  }

  private static let destinationPickerMinHeight: CGFloat = 240

  /// The picker fills the room between the destination control and the top of
  /// the screen (minus a small margin) so it never overflows and clips a
  /// project — the two sections then split that height evenly. Falls back to a
  /// device fraction until the control's position has been measured.
  private var destinationPickerHeight: CGFloat {
    // Two rows and no lanes.
    if startsNewProject { return 170 }
    let deviceCap = min(UIScreen.main.bounds.height * 0.62, 560)
    guard destinationControlTopY > 0 else { return min(deviceCap, 320) }
    let available = destinationControlTopY - 64
    return max(Self.destinationPickerMinHeight, min(deviceCap, available))
  }

  private var destinationPicker: some View {
    VStack(spacing: 0) {
      sectionLabel("Project")
      let entries = startsNewProject ? [] : composerEntries
      ScrollViewReader { scroll in
        ScrollView {
          LazyVStack(spacing: 2) {
            if startsNewProject {
              newProjectPickerRows
            } else {
              // One flat list: each project once, then where to start it.
              if entries.isEmpty { addProjectPickerRow }
              ForEach(entries) { entry in
                entryRow(entry)
              }
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 8)
        }
        .hubFadedListEdges(top: 8, bottom: 8)
        // A long list opens on the picked project.
        .onAppear {
          if let picked = entries.first(where: { $0.copies.contains(where: isPicked) }) {
            scroll.scrollTo(picked.id, anchor: .center)
          }
        }
      }
      .frame(maxHeight: .infinity)

      if !startsNewProject { lanePicker }
    }
    .frame(maxWidth: 640)
    .padding(.top, destinationPickerAsSheet ? 12 : 0)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .adeAtmosphericBackground(.sheet)
  }

  /// Where in the picked project the chat starts.
  @ViewBuilder
  private var lanePicker: some View {
    // Inset like the rows: a full-width line showed a step at the side rail.
    ADEKit.rule
      .frame(height: 1)
      .padding(.horizontal, 16)

    sectionLabel("Lane")
    ScrollView {
      LazyVStack(spacing: 2) {
        if pickedMachineIsCloud {
          // A new lane on ADE Cloud gets its own computer, through the account.
          if let accountCopy = accountCloudCopy {
            newCloudLaneRow(accountCopy)
          }
          // ADE Cloud is one machine: the lanes of each of its computers.
          ForEach(cloudLaneChoices) { choice in
            laneRow(choice.lane, copy: choice.copy)
          }
        } else {
          autoCreateLaneRow
          ForEach(lanesForPickedProject) { lane in
            laneRow(lane)
          }
        }
      }
      .padding(.horizontal, 8)
      .padding(.top, 8)
      .padding(.bottom, 12)
    }
    .hubFadedListEdges(top: 8, bottom: 12)
    // A few lanes take only their own height; the projects get the rest.
    .frame(maxHeight: laneRowCount <= 3 ? CGFloat(laneRowCount) * 54 + 20 : .infinity)
  }

  private var laneRowCount: Int {
    pickedMachineIsCloud
      ? cloudLaneChoices.count + (accountCloudCopy == nil ? 0 : 1)
      : lanesForPickedProject.count + 1
  }

  private func sectionLabel(_ text: String) -> some View {
    Text(text)
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .accessibilityAddTraits(.isHeader)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 16)
      .padding(.top, 12)
  }

  private var addProjectPickerRow: some View {
    VStack(spacing: 10) {
      Text("No projects yet")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .multilineTextAlignment(.center)
      Button {
        destinationPickerPresented = false
        addProjectPresented = true
      } label: {
        Label("New or open project", systemImage: "plus")
          .font(.footnote.weight(.semibold))
      }
      .buttonStyle(.borderedProminent)
      .tint(ADEColor.accent)
      .accessibilityIdentifier("hub-composer-add-project")
    }
    .frame(maxWidth: .infinity)
    .padding(12)
  }

  /// An account with no projects: the first message makes one, and the one
  /// other way in opens a project the person has.
  @ViewBuilder
  private var newProjectPickerRows: some View {
    Button { destinationPickerPresented = false } label: {
      destinationLabel(hubNewProjectTitle, selected: true) {
        Image(systemName: "plus")
          .font(.system(size: 14, weight: .medium))
          .foregroundStyle(ADEColor.accentText)
      }
    }
    .buttonStyle(ADEKitRowButtonStyle(shape: .sidebar))
    .accessibilityAddTraits(.isSelected)
    Button {
      destinationPickerPresented = false
      addProjectPresented = true
    } label: {
      destinationLabel("Open an existing project", selected: false) {
        Image(systemName: "folder")
          .font(.system(size: 14, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
    .buttonStyle(ADEKitRowButtonStyle(shape: .sidebar))
    .accessibilityIdentifier("hub-composer-add-project")
  }

  /// The composer's projects: each account project once with its live copies
  /// (the primary's and every live computer's), and each folder that is not
  /// on the account. With no account list (signed out, an older server),
  /// every folder is its own project.
  private var composerEntries: [HubComposerProjectEntry] {
    let resolver = syncService.accountProjectResolver()
    let account = AccountService.shared
    let liveById = Dictionary(
      accountProjects.liveProjects.map { ($0.id, $0) },
      uniquingKeysWith: { first, _ in first }
    )
    var copies: [(copy: HubComposerCopy, accountProject: AccountProject?)] = []
    func add(_ copy: HubComposerCopy) {
      let id = resolver.flatMap { syncService.accountProjectId(forCheckout: copy.project, onMachine: copy.machineKey, resolver: $0) }
      // A folder of a project removed from ADE: the Hub hides its card, so
      // the picker does not offer it either (`removedFromAccount`).
      if let id, resolver?.removedIds.contains(id) == true { return }
      // Nor a throwaway folder in a temp location, by the Hub's rule.
      if resolver != nil, id == nil, hubIsSystemTempPath(copy.project.rootPath), !isPicked(copy) { return }
      copies.append((copy, id.flatMap { liveById[$0] }))
    }
    let primaryName = syncService.focusedMachineDisplayName
    let primaryAccountKey = account.machine(forFleetKey: syncService.focusedMachineKey)?.machineKey
    let primaryIsCloud = syncService.isCloudFleetKey(syncService.focusedMachineKey)
    // An unreachable primary can't take a chat: only the other machines and
    // ADE Cloud are offered until it is back.
    for project in syncService.connectionState == .connected ? syncService.projects : [] {
      add(HubComposerCopy(
        machineKey: nil, machineName: primaryName, accountMachineKey: primaryAccountKey,
        project: project, isCloud: primaryIsCloud
      ))
    }
    for machine in machineFleet.composerDestinationMachines {
      let accountKey = account.machine(forFleetKey: machine.machineKey)?.machineKey
      let isCloud = syncService.isCloudFleetKey(machine.machineKey)
      for rosterProject in machine.projects {
        add(HubComposerCopy(
          machineKey: machine.machineKey,
          machineName: isCloud ? ADECloudMachine.name : machine.name,
          accountMachineKey: accountKey,
          project: rosterProject.asRemoteMachineProjectSummary,
          isCloud: isCloud
        ))
      }
    }
    // ADE Cloud is in every "Run on" list: each project the account holds the
    // code of can start there, linked computer or not.
    if resolver != nil, account.isSignedIn {
      for project in cloudProjects {
        copies.append((HubComposerCopy(
          machineKey: ADECloudMachine.id,
          machineName: ADECloudMachine.name,
          accountMachineKey: nil,
          project: hubAccountCloudSummary(project),
          isCloud: true
        ), project))
      }
    }
    return hubComposerProjectEntries(copies)
  }

  private func isPicked(_ copy: HubComposerCopy) -> Bool {
    copy.project.id == pickedProjectId && copy.machineKey == pickedMachineKey
  }

  /// The account project of the current pick (one lookup, not the list).
  private var pickedAccountProject: AccountProject? {
    if pickedAccountCloud { return accountCloudProject }
    return pickedProject.flatMap { syncService.accountProject(forCheckout: $0, onMachine: pickedMachineKey) }
  }

  private func pick(_ picked: HubComposerCopy) {
    var copy = picked
    // DAEX Cloud as the computer means a new lane there. Its one chip can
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
    pickedMachineKey = copy.machineKey
    pickedProjectId = copy.project.id
    // Switching projects resets only that project's lane selection.
    selectedLaneId = defaultLaneId(forProjectId: copy.project.id)
  }

  /// Keep the same columns when the selection moves or a second line appears.
  private func destinationLabel<Icon: View>(
    _ title: String, selected: Bool, branch: String? = nil,
    @ViewBuilder icon: () -> Icon
  ) -> some View {
    HStack(spacing: 9) {
      icon().frame(width: 22, height: 22)
      VStack(alignment: .leading, spacing: 3) {
        Text(title)
          .font(.subheadline.weight(selected ? .semibold : .regular))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if let branch, !branch.isEmpty {
          HStack(spacing: 4) {
            Image(systemName: "arrow.branch")
              .font(.system(size: 10, weight: .medium))
            Text(branch)
              .font(.adeMono(11.5))
              .lineLimit(1)
              .truncationMode(.middle)
          }
          .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      Image(systemName: "checkmark")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.accentText)
        .frame(width: 18)
        .opacity(selected ? 1 : 0)
        .accessibilityHidden(!selected)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 7)
    .frame(minHeight: 44)
    .background(
      selected ? ADEColor.accent.opacity(0.09) : Color.clear,
      in: RoundedRectangle(cornerRadius: 9, style: .continuous)
    )
    .contentShape(Rectangle())
  }

  /// One project, named by the account; when chosen and on more than one
  /// computer, its computers follow as chips (project first, then Start on).
  @ViewBuilder
  private func entryRow(_ entry: HubComposerProjectEntry) -> some View {
    let isSelected = entry.copies.contains(where: isPicked)
    let destinations = hubComposerDestinationCopies(entry.copies, isPicked: isPicked)
    Button {
      guard !isSelected else { return }
      let last = entry.accountProjectId.flatMap { StartOnMemory.lastMachine(for: $0) }
      let mains = entry.accountProjectId.flatMap { id in
        accountProjects.liveProjects.first { $0.id == id }?.copies.filter(\.isMain)
      } ?? []
      if let copy = hubComposerDefaultCopy(entry, lastAccountMachineKey: last, mainCopies: mains) { pick(copy) }
    } label: {
      destinationLabel(entry.name, selected: isSelected) {
        HubProjectIcon(iconDataUrl: entry.iconDataUrl, isActive: isSelected, name: entry.name)
      }
    }
    .buttonStyle(ADEKitRowButtonStyle(shape: .sidebar))
    .accessibilityAddTraits(isSelected ? .isSelected : [])
    if isSelected, destinations.count > 1 {
      HubComposerStartOnChips(copies: destinations, isSelected: isPicked, onPick: pick)
    }
  }

  private var newLaneIcon: some View {
    Image(systemName: "sparkles")
      .font(.system(size: 14, weight: .medium))
      .foregroundStyle(ADEColor.textSecondary)
  }

  private func newCloudLaneRow(_ copy: HubComposerCopy) -> some View {
    let selected = pickedAccountCloud && isAutoCreateLane
    return Button {
      if !isPicked(copy) {
        pickedMachineKey = copy.machineKey
        pickedProjectId = copy.project.id
      }
      selectedLaneId = workAutoCreateLaneSentinelId
      destinationPickerPresented = false
    } label: {
      destinationLabel("New lane on \(Brand.cloudName)", selected: selected) { newLaneIcon }
    }
    .buttonStyle(ADEKitRowButtonStyle(shape: .sidebar))
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private var autoCreateLaneRow: some View {
    Button {
      selectedLaneId = workAutoCreateLaneSentinelId
      destinationPickerPresented = false
    } label: {
      destinationLabel("New lane", selected: isAutoCreateLane) { newLaneIcon }
    }
    .buttonStyle(ADEKitRowButtonStyle(shape: .sidebar))
    .accessibilityAddTraits(isAutoCreateLane ? .isSelected : [])
  }

  /// `copy`: the ADE Cloud computer the lane is on, picked with the lane.
  private func laneRow(_ lane: RemoteRosterLane, copy: HubComposerCopy? = nil) -> some View {
    let isSelected = lane.id == selectedLaneId && (copy.map(isPicked) ?? true)
    let tint = LaneColorPalette.displayColor(forHex: lane.color)
    let branch = normalizedPrBranchName(lane.branchRef)
    return Button {
      if let copy, !isPicked(copy) {
        pickedMachineKey = copy.machineKey
        pickedProjectId = copy.project.id
      }
      selectedLaneId = lane.id
      destinationPickerPresented = false
    } label: {
      destinationLabel(lane.displayName, selected: isSelected, branch: branch) {
        if let emoji = lane.emoji, !emoji.isEmpty {
          Text(emoji).font(.system(size: 15))
        } else {
          Circle().fill(tint).frame(width: 9, height: 9)
        }
      }
    }
    .buttonStyle(ADEKitRowButtonStyle(shape: .sidebar))
    .accessibilityAddTraits(isSelected ? .isSelected : [])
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
        WorkPlainComposerTextView(
          text: $draft,
          isFocused: Binding(
            get: { composerFocused },
            set: { composerFocused = $0 }
          ),
          measuredHeight: $composerTextHeight,
          placeholder: startsNewProject
            ? "What do you want to build?"
            : pickedProject.map { "Ask anything about \($0.displayName)\u{2026}" } ?? "Ask anything\u{2026}",
          acceptsPastedImages: attachmentsAvailable,
          onPasteImages: { images in
            workChatInputPasteImages(images, into: $attachments)
          }
        )
        .frame(height: composerTextHeight)
        .frame(
          height: collapsed
            ? min(composerTextHeight, workComposerFoldedFieldHeight(lineHeight: workComposerBodyFont().lineHeight))
            : composerTextHeight,
          alignment: .top
        )
        .clipped()
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(minHeight: 44)
      },
      menu: {
        WorkComposerOverflowButton(
          presentedPicker: $presentedPicker,
          draft: $draft,
          attachments: $attachments,
          canCompose: !busy,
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
          onSelectMode: { runtimeMode = $0 }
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
            enabled: canSend && !busy,
            sending: busy,
            accessibilityLabelText: "Start chat",
            disabledAccessibilityLabel: "Enter a message to start"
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
    if runtimeMode.isEmpty {
      runtimeMode = workDefaultRuntimeMode(provider: provider)
    }
    reconcileDestination()
    // The layout before this one had the DAEX Free Models question open: its
    // send ended with it, unsent. Ask again here with the same message.
    if let question = resumedFreeModelsQuestion {
      resumedFreeModelsQuestion = nil
      draft = question.text
      attachments = question.attachments
      launchIssues = question.issues
      Task { @MainActor in dispatch() }
    }
  }

  @MainActor
  private func dispatch() {
    let outgoingAttachments = workChatInputReadyAttachments(attachments)
    guard canSend else {
      // A tap during a switch is refused (`busy`) and must not release the
      // hold; the re-entry after a switch that cannot send does release it.
      if !busy { holdsDestination = false }
      return
    }
    // A folder of a project removed from ADE while the composer was open.
    if let picked = pickedProject, removedFromAccount()(picked, pickedMachineKey) {
      holdsDestination = false
      reconcileDestination()
      return
    }
    // Another machine's project: make that machine primary first, before the
    // draft is cleared, then send as usual.
    if let key = pickedMachineKey, key != syncService.focusedMachineKey, !pickedAccountCloud {
      holdsDestination = true
      // Set before the task runs, so a second tap cannot start a second switch.
      busy = true
      Task {
        guard await focusPickedMachine(key) else {
          holdsDestination = false
          return
        }
        dispatch()
      }
      return
    }
    // The computer this send starts on, saved as the project's next default
    // only when the chat starts.
    let remembered: (machine: String, project: String)? = pickedAccountProject.flatMap { project in
      AccountService.shared.machine(forFleetKey: pickedMachineKey ?? syncService.focusedMachineKey)
        .map { (machine: $0.machineKey, project: project.id) }
    }
    let restoredDraft = draft
    let restoredAttachments = attachments
    let outgoingIssues = launchIssues
    collapse()
    draft = ""
    attachments.removeAll()
    launchIssues.removeAll()
    // Drop the persisted draft synchronously — the collapse must not race the
    // 400ms autosave debounce and leave the just-sent text behind.
    WorkComposerDraftStore.clear(WorkComposerDraftStore.hubNewChatKey)
    Task {
      let started = await submit(opener: restoredDraft, attachments: outgoingAttachments, issues: outgoingIssues)
      holdsDestination = false
      if started, let remembered { StartOnMemory.remember(remembered.machine, for: remembered.project) }
      if !started {
        draft = restoredDraft
        attachments = restoredAttachments
        launchIssues = outgoingIssues
      }
    }
  }

  /// Makes the picked project's machine primary so the chat can be created
  /// there; the previous primary stays connected. False (with the error set)
  /// when that machine cannot be reached or does not list the project.
  @MainActor
  private func focusPickedMachine(_ key: String) async -> Bool {
    let machineName = pickedRemoteMachine?.name ?? "that computer"
    let projectId = pickedProjectId
    let rootPath = syncNormalizedProjectRootScope(pickedRemoteProject?.rootPath)
    // The switch reconciles the destination against a roster that may not have
    // its lanes yet; the lane the user chose belongs to that machine and stays.
    let laneId = selectedLaneId
    busy = true
    errorMessage = nil
    errorIsGitHubHold = false
    onMachineSwitch(true)
    defer { onMachineSwitch(false) }
    let switched = await syncService.switchFocusKeepingPrevious(toMachineKey: key, wakeReason: .userMessage)
    busy = false
    guard switched else {
      // The switch can retarget the destination mid-way; a retry must still go
      // to the machine the user picked.
      pickedMachineKey = key
      pickedProjectId = projectId
      selectedLaneId = laneId
      errorMessage = "Can’t reach \(machineName) right now."
      return false
    }
    // The catalog can name the project by a cached id: match its folder too.
    guard let project = syncService.projects.first(where: { candidate in
      candidate.id == projectId
        || (rootPath != nil && syncNormalizedProjectRootScope(candidate.rootPath) == rootPath)
    }) else {
      errorMessage = "\(machineName) no longer has that project."
      return false
    }
    pickedMachineKey = nil
    pickedProjectId = project.id
    selectedLaneId = laneId
    return true
  }

  // MARK: Destination resolution

  /// An ADE Cloud lane computer exists for its one lane: its main checkout is
  /// left out and no new lane is made there.
  private var pickedMachineIsCloud: Bool {
    pickedAccountCloud || syncService.isCloudFleetKey(pickedMachineKey ?? syncService.focusedMachineKey)
  }

  /// What runs DAEX Cloud's free default again: the pick, its answer, a start ending.
  private var cloudFreeDefaultTaskKey: String {
    "\(pickedAccountCloud)|\(cloudFreeDefaultModelId ?? "-")|\(busy)|\(sessionMode)"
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
    if let free = cloudFreeDefaultModelId {
      if NewChatCloudPick.takesFreeDefault(
        free, modelId: modelId, onFreeDefault: isOnCloudFreeDefault, pickedByPerson: modelPickedByPerson,
        hasHarness: false, busy: busy, sessionMode: sessionMode
      ) {
        // Set before the fields change, so the save on change sees it.
        cloudFreeDefaultPick = free
        useCloudModel(provider: "opencode", modelId: free)
        return
      }
    } else if !busy {
      revertCloudFreeDefault()
    }
    guard pickedAccountCloud, !busy,
          cloudLaunches.catalog?.providers.first(where: { $0.provider == provider })?.models.contains(where: { $0.id == modelId }) != true,
          let pick = cloudLaunches.defaultModel()
    else { return }
    useCloudModel(provider: pick.provider, modelId: pick.modelId)
  }

  /// A fresh composer (no saved pick, nothing chosen) on the focused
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

  /// A new DAEX Cloud lane: the computer joins the destination pill once OS/size choices are shown.
  private var joinsCloudComputer: Bool { cloudPick.choice != nil }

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
      menuOpen: $cloudComputerMenuOpen,
      cloudStore: cloudStore,
      cloudLaunches: cloudLaunches
    )
  }

  /// The first message makes a new private project and starts it on DAEX Cloud.
  var startsNewProject: Bool { pickedAccountCloud && pickedProjectId == hubNewProjectId }

  /// The signed-in account's list loaded and holds nothing that can start
  /// now, and no computer offers a project.
  private var canStartNewProject: Bool {
    guard AccountService.shared.isSignedIn, accountProjects.governsHub, accountProjects.hasList,
          cloudProjects.isEmpty else { return false }
    let isRemoved = removedFromAccount()
    return syncService.projects.allSatisfy { isRemoved($0, nil) } && composerEntries.isEmpty
  }

  /// The account's projects that DAEX Cloud can run: a project kept only on a
  /// computer has no code there.
  private var cloudProjects: [AccountProject] {
    accountProjects.liveProjects.filter { $0.storageKind != "local" }
  }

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
    if pickedMachineKey != nil {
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

  /// Reconciles the (possibly persisted) destination against the live project +
  /// lane lists: keep a still-valid choice, else fall back to the active project
  /// (then first) and that project's primary/first lane.
  /// A test for folders of projects removed from ADE, built once for a pass.
  /// The picker hides them, so the composer neither keeps nor sends to one.
  private func removedFromAccount() -> (MobileProjectSummary, String?) -> Bool {
    guard let resolver = syncService.accountProjectResolver(), !resolver.removedIds.isEmpty else { return { _, _ in false } }
    return { project, machineKey in
      syncService.accountProjectId(forCheckout: project, onMachine: machineKey, resolver: resolver)
        .map { resolver.removedIds.contains($0) } ?? false
    }
  }

  private func reconcileDestination() {
    guard !holdsDestination else { return }
    let isRemoved = removedFromAccount()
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
      if key == syncService.focusedMachineKey {
        // That machine became primary: the same project id names it there.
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
    let projects = syncService.connectionState == .connected
      ? syncService.projects.filter { !isRemoved($0, nil) }
      : []
    guard !projects.isEmpty else {
      // No primary to start on (none, or it is unreachable): ADE Cloud,
      // for the open project when the account has it.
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
        pickedMachineKey = ADECloudMachine.id
        pickedProjectId = project.id
        selectedLaneId = workAutoCreateLaneSentinelId
        return
      }
      if canStartNewProject {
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
    live.pickerOpen = destinationPickerPresented
    live.cloudMac = cloudMac
    live.cloudSizeId = cloudSizeId
    live.cloudSizePicked = cloudSizePicked
    live.computerMenuOpen = cloudComputerMenuOpen
    live.cloudFreeDefaultPick = cloudFreeDefaultPick
    live.modelPickedByPerson = modelPickedByPerson
  }

  // MARK: Last-destination persistence (App Group)

  private struct HubLastDestination: Codable, Equatable {
    var projectId: String
    var laneId: String
  }

  /// Removed on sign-out with the account's other stores (`AccountService.publishSignedOut`).
  static let lastDestinationKey = "ade.hub.lastDestination.v1"

  private static func loadLastDestination() -> HubLastDestination? {
    guard let data = ADESharedContainer.defaults.data(forKey: lastDestinationKey) else { return nil }
    return try? JSONDecoder().decode(HubLastDestination.self, from: data)
  }

  func saveLastDestination(projectId: String, laneId: String) {
    let trimmed = projectId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let dest = HubLastDestination(projectId: trimmed, laneId: laneId)
    guard let data = try? JSONEncoder().encode(dest) else { return }
    ADESharedContainer.defaults.set(data, forKey: HubInlineComposer.lastDestinationKey)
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
  let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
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
/// lane's computer and an open picker or New computer sheet stay as the
/// person left them. A send saves the lasting default (`HubLastDestination`).
@MainActor
final class HubComposerLiveSelection {
  static let shared = HubComposerLiveSelection()
  /// Nil until the person (or a restore) picks a project in this run.
  var projectId: String?
  var laneId = ""
  var machineKey: String?
  var pickerOpen = false
  var cloudMac = false
  var cloudSizeId = cloudDefaultStartSizeId
  var cloudSizePicked = false
  var computerMenuOpen = false
  /// The free model DAEX Cloud's free default put the composer on (never saved as the model).
  var cloudFreeDefaultPick: String?
  /// The person picked a model in the composer: the free default leaves it alone.
  var modelPickedByPerson = false
  /// The DAEX Free Models question a DAEX Cloud send opened, with its message,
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
  func reset() {
    projectId = nil
    laneId = ""
    machineKey = nil
    pickerOpen = false
    cloudMac = false
    cloudSizeId = cloudDefaultStartSizeId
    cloudSizePicked = false
    computerMenuOpen = false
    cloudFreeDefaultPick = nil
    modelPickedByPerson = false
    freeModelsQuestion = nil
  }
}

/// The account project as the composer's project row for its ADE Cloud copy.
private func hubAccountCloudSummary(_ project: AccountProject) -> MobileProjectSummary {
  var summary = MobileProjectSummary(
    id: project.id,
    displayName: project.shownName,
    repoOwner: project.owner,
    repoName: project.name,
    defaultBaseRef: project.defaultBranch,
    iconDataUrl: project.iconDataUrl,
    laneCount: 0,
    isAvailable: true,
    isCached: false
  )
  summary.accountProjectId = project.id
  return summary
}
