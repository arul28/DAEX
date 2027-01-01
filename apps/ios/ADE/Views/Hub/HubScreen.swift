import SwiftUI
import OSLog

// The all-projects hub — the mobile app's main surface once a machine is
// connected. Every project on every paired machine as a grid of cards with
// their agents' status counts (from the live roster feed); tapping a card
// opens the project, the only way to its lanes and chats. One compact row of
// status counts filters the grid (All / Needs you / Working / Waiting / Done).
// The bottom "type to vibecode" box is the inline new-chat composer — focusing
// it expands the full controls above the keyboard (see HubInlineComposer).
//
// The cards, their order, the filters and the scroll place live in
// `HubCardsModel`, which outlives this view: the root takes the Hub away while
// a project is open, and a fold builds its other form.

/// Why a launch did or did not connect the phone by itself.
private let hubAutoConnectLog = Logger(subsystem: "com.ade.sync", category: "connect")

/// Watches the app's stores for the Hub. They publish many times a second, so
/// this draws nothing itself: `HubRootView` runs only when `HubInputs` changed.
struct HubScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @EnvironmentObject private var machineFleet: MachineFleet
  @ObservedObject private var bots = BotsStore.shared
  @ObservedObject private var accountGitHub = GitHubAccountConnection.shared
  @ObservedObject private var accountCloud = AccountCloudStore.shared
  // The account's project list: which projects exist, with or without a
  // computer.
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @ObservedObject private var account = AccountService.shared
  @State private var presence = HubPresence()
  @State private var steady = SteadyViewHolder<HubRootView>()

  /// Set after the one automatic connect a launch makes.
  static var autoConnectAttempted = false

  init() {
    // Before the first frame, so it draws the last cards.
    HubCardsModel.shared.openBeforeFirstFrame(sync: SyncMenuSafePublisher.shared.service)
  }

  var body: some View {
    let sync = syncPublishes.service
    steady(HubRootView(
      inputs: HubInputs(sync: sync, fleet: machineFleet, openChat: presence.openChat),
      syncService: sync,
      machineFleet: machineFleet,
      presence: presence
    ))
  }
}

struct HubRootView: View, Equatable {
  let inputs: HubInputs
  /// Deliberately NOT observed, as the stores below: what the body draws of
  /// them is in `inputs`, and an action reads them when it runs.
  let syncService: SyncService
  let machineFleet: MachineFleet
  let presence: HubPresence
  @Bindable var model = HubCardsModel.shared
  let accountProjects = AccountProjectStore.shared
  let account = AccountService.shared
  private let bots = BotsStore.shared
  private let accountGitHub = GitHubAccountConnection.shared
  /// Projects and folders the user hid on this phone (phone only).
  @ObservedObject var hiddenList = HubPhoneHiddenList.shared

  @State private var addProjectSheetPresented = false
  @State private var machinesSheet = false
  // Keep the presenter that opened Machines until dismissal. Swapping a sheet
  // and cover mid-fold also dismisses its nested viewer and tears down video.
  @State private var machinesAsCover = false
  // Whether the bottom composer is expanded (keyboard/session controls up).
  // Owned here so taps on the list behind it collapse it, and so a fold keeps it.
  @State var composerExpanded = false
  @State var projectOpenFailureToast: ADEToastMessage?
  @State private var locationTarget: HubAccountHomeTarget?
  /// The project the "Publish to GitHub" sheet is open for.
  @State private var publishTarget: AccountProject?
  /// The Hub notice waiting for a covering pane to close.
  @State private var heldHubNoticeId: UUID?
  /// The What's new pages that opened by themselves.
  @State private var whatsNew: WhatsNewShowing?
  /// A chat or folder open that waits on a connection. A newer open, or any
  /// change of the open chat, clears it, so a late connect never replaces that
  /// choice.
  @State private var pendingHubChatOpen: UUID?
  // "Created in <project> · <lane>" toast shown after a drawer send (the chat is
  // created in place and does NOT auto-open; the toast offers an Open shortcut).
  @State private var createdToast: HubCreatedChat?
  @State private var toastDismissTask: Task<Void, Never>?
  @State private var personalChatsPresented = HubCardsModel.shared.reopensScouts
  /// The scout or chat open on the Scouts page. Kept here, so a fold shows it
  /// in the other layout.
  @StateObject private var scoutsPlace = ScoutsPlace(.hub)
  /// A launch reopens the chat that was open: until its cover is up, the page
  /// under it stays plain.
  @State private var reopensChat = HubCardsModel.shared.chatToReopen != nil
  // Brief success checkmark shown after a quick-connect from the no-machine
  // home (haptic fires at the same moment).
  @State private var showConnectBeat = false
  @State private var connectBeatTask: Task<Void, Never>?
  // Avoid repeatedly requesting the same roster snapshot while a scoped deep
  // link waits for its project/session to appear. Roster revisions still retry
  // local resolution without creating a request loop.
  @State private var requestedRosterLookupRequestId: String?
  /// Select mode: the ticked card ids.
  @State var selecting = false
  @State var selectedIds: Set<String> = []
  @State var removalTarget: HubRemovalSheetTarget?
  @State private var steadyTiles = SteadyRowsHolder<String, HubProjectTile>()
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  /// The inner display is wide enough for the two-page Home.
  @Environment(\.duoLayout) private var duo

  static func == (lhs: HubRootView, rhs: HubRootView) -> Bool {
    lhs.inputs == rhs.inputs && lhs.syncService === rhs.syncService && lhs.machineFleet === rhs.machineFleet
      && lhs.presence === rhs.presence
  }

  // MARK: What the model holds

  var hubProjectPresentations: [HubProjectPresentation] { model.presentations }
  var duplicatePresentations: [HubProjectPresentation] { model.duplicates }
  var hiddenEntries: [HubHiddenEntry] { model.hiddenEntries }
  var fleetMerge: HubFleetMerge { model.merge }
  var accountJoin: HubAccountJoin { model.join }
  var accountOnlyProjects: [String: AccountProject] { model.accountOnly }
  var accountProjectById: [String: AccountProject] { model.accountProjectById }
  var gitHubIdentityByCard: [String: String] { model.identities }

  private var isNoMachineBlankState: Bool {
    inputs.isUnreachable
      && !machineFleet.machines.contains { $0.state == .live }
      && hubProjectPresentations.isEmpty
      && !inputs.status.governedByAccount
      && !inputs.hasProjects
  }

  /// The computer a signed-in phone with none connects to by itself: an
  /// online computer of the person's own (never ADE Cloud), most recently
  /// seen first. Nil once tried, while anything is attached or connecting, or
  /// when the phone has a pairing of its own (that reconnects as before) or
  /// the user disconnected.
  private var hubAutoConnectAllowed: Bool {
    !HubScreen.autoConnectAttempted
      && account.identity != nil
      && (syncService.connectionState == .disconnected || syncService.connectionState == .error)
      && !syncService.canReconnectToSavedHost
      && !syncService.hasPairedHost
      && !syncService.workspaceDisconnectedByUser
      && machineFleet.machines.isEmpty
  }

  private var hubAutoConnectCandidate: AccountMachine? {
    // Until the account's ADE Cloud computers are known, an online cloud
    // computer looks like the person's own and could take the one attempt.
    guard hubAutoConnectAllowed, syncService.cloudServerReadFinished else { return nil }
    let ownMachines = account.machines.filter { machine in
      machine.online && syncService.accountHasOwnComputer([machine])
    }
    // An awake computer before one that reports sleep (a closed lid can
    // still list online), then the newest.
    return ownMachines.max { lhs, rhs in
      let lhsAwake = lhs.sleepState != .asleep, rhsAwake = rhs.sleepState != .asleep
      if lhsAwake != rhsAwake { return rhsAwake }
      return (lhs.lastSeenAt ?? 0) < (rhs.lastSeenAt ?? 0)
    }
  }

  /// The Hub is in front and the person is not in the middle of something.
  /// Asked while the app is active (`activeSceneTask`).
  private var whatsNewCanOpen: Bool {
    inputs.isInFront && inputs.hasIdentity && !reopensChat
      && !inputs.isCoveredBySheet && !inputs.isCoveredByDrawerOrSettings
      && !composerExpanded && !selecting && !addProjectSheetPresented && !machinesSheet && !personalChatsPresented
      && locationTarget == nil && publishTarget == nil && removalTarget == nil
  }

  /// Opens What's new after the Hub has been still for a moment. Anything the
  /// person opens first cancels the wait.
  private func openWhatsNewIfDue() async {
    guard whatsNewCanOpen else { return }
    try? await Task.sleep(for: .seconds(3))
    // Some pages depend on the account: give a slow read a little longer.
    for _ in 0..<7 where AccountCloudStore.shared.account == nil && !syncService.cloudServerReadFinished {
      try? await Task.sleep(for: .seconds(1))
    }
    // Only a page still to come is worth a call to the server.
    if WhatsNewSeen.hasChance(WhatsNewPage.textYourScoutId) { await WhatsNewOffers.shared.read() }
    guard !Task.isCancelled, whatsNewCanOpen else { return }
    let due = WhatsNewSeen.due()
    guard !due.isEmpty else { return }
    whatsNew = WhatsNewShowing(pages: due, undecided: WhatsNewSeen.undecided())
  }

  // MARK: - Body

  // Concrete view boundaries break the 27-level `ModifiedContent<...>` chain
  // (`answeringRequests(keepingCards(presentingPages(hub)))`) so Frame 1 of
  // cold launch does not decode one giant generic type on the main thread
  // (`ADE-IOS-49` / `ADE-IOS-3D`).
  private struct BasePart: View {
    let root: () -> HubRootView
    var body: some View { root().hubBaseView }
  }

  private struct PresentationsPart: View {
    let root: () -> HubRootView
    var body: some View { root().presentingPages(BasePart(root: root)) }
  }

  private struct CardsSyncPart: View {
    let root: () -> HubRootView
    var body: some View { root().keepingCards(PresentationsPart(root: root)) }
  }

  private var hubBaseView: some View {
    hubForms
      .overlay {
        if reopensChat { ADEColor.pageBackground.ignoresSafeArea() }
      }
      .overlay {
        if showConnectBeat { ConnectSuccessBeat() }
      }
      // Outside both forms, so a fold leaves an open sheet alone.
      .background {
        if personalChatsPresented { ScoutsPageHost(place: scoutsPlace, isWide: usesWideHome) }
      }
  }

  var body: some View {
    // The parts capture this render of `HubRootView`. Read dynamic inputs
    // observed inside child parts here so SwiftUI keeps delivering updates.
    let _ = model.purgeCount
    let _ = hiddenList.keys
    let _ = scoutsPlace.selection
    let _ = scoutsPlace.over
    let _ = presence.openChat?.id
    let _ = composerExpanded
    let _ = selecting
    let _ = selectedIds
    let _ = personalChatsPresented
    let _ = reopensChat
    let _ = showConnectBeat
    let _ = addProjectSheetPresented
    let _ = machinesSheet
    let _ = machinesAsCover
    let _ = whatsNew
    let _ = locationTarget
    let _ = publishTarget
    let _ = removalTarget
    let _ = createdToast
    let _ = projectOpenFailureToast
    let _ = dynamicTypeSize
    let _ = duo
    return answeringRequests(CardsSyncPart { self })
      .onAppear {
        model.use(sync: syncService, fleet: machineFleet)
        model.setMounted(true)
        // From the Hub a project opens on its list. On a wide display Work is
        // gone before it can forget the chat that was open in it.
        if syncService.projectHubPresented {
          AppRestorationStore.shared.forget(.work)
          AppRestorationStore.shared.forget(.workList)
        }
        reopenIfNeeded()
        // Back on the Hub is a fresh look at every computer: a link that gave
        // up, or a failed switch that left reconnect off, dials again here
        // instead of only when Settings happens to read the account's list.
        syncService.recoverConnectionsIfStale(reason: "hub_appear")
        if accountGitHub.consumePendingHubCloudLaunch() {
          launchFreeCloudFromHub()
        }
      }
      .onDisappear {
        model.setMounted(false)
        // A project opened: nothing is open over the Hub any more. A page that
        // covers the Hub can end up here too, and stays what a launch reopens.
        if !syncService.shouldShowProjectHub { model.noteOpen(chat: nil, scouts: false) }
        HubComposerLiveSelection.shared.isFocused = false
      }
  }

  private var openChatTarget: Binding<HubChatTarget?> {
    Binding(get: { presence.openChat }, set: { presence.openChat = $0 })
  }

  /// The chat that was open when iOS ended the app comes up at once, over a
  /// plain page: no Hub first, and no slide.
  private func reopenIfNeeded() {
    guard let target = model.takeReopening(), presence.openChat == nil,
          syncService.requestedWorkSessionNavigation == nil, !personalChatsPresented
    else {
      reopensChat = false
      return
    }
    adeWithoutAnimation { presence.openChat = target }
  }

  /// The sheets, the chat and the toasts over the Hub.
  private func presentingPages(_ hub: some View) -> some View {
    hub
      .sheet(isPresented: $addProjectSheetPresented) {
        RemoteProjectAddSheet().environmentObject(syncService)
      }
      .sheet(isPresented: machinesPresentation(when: !machinesAsCover)) {
        HubMachinesSheet(syncService: syncService)
      }
      .fullScreenCover(isPresented: machinesPresentation(when: machinesAsCover)) {
        HubMachinesSheet(syncService: syncService)
      }
      .fullScreenCover(item: $whatsNew) { WhatsNewLiveSheet(showing: $0) }
      .activeSceneTask(id: whatsNewCanOpen) { await openWhatsNewIfDue() }
      .hubAccountProjectSheets(location: $locationTarget, publish: $publishTarget)
      .sheet(item: $removalTarget) { target in
        HubRemoveProjectsSheet(items: target.items, fleet: machineFleet, onFinished: handleRemovalFinish)
          .hubAccountPageDetents()
      }
      .hubChatCover(target: openChatTarget, onShown: { reopensChat = false })
      // Every change of the open chat must cancel a waiting open.
      .onChange(of: presence.openChat?.id) { _, next in
        pendingHubChatOpen = nil
        if next == nil { model.chatClosed() }
        model.noteOpen(chat: presence.openChat, scouts: personalChatsPresented)
        // A chat opened from outside the app shows over the Hub, not under this.
        if next != nil { machinesSheet = false } else { reopensChat = false }
      }
      .onChange(of: personalChatsPresented) { _, presented in
        model.noteOpen(chat: presence.openChat, scouts: presented)
        if !presented { scoutsPlace.close() }
      }
      .hubCreatedToast(createdToast, onOpen: openCreated, onDismiss: dismissToast)
      // A project the machine refused to open says why, instead of the tap
      // looking like it hung on the hub.
      // Above the composer, as the created-chat toast is.
      .adeToast($projectOpenFailureToast, bottomInset: 66)
  }

  /// What the app asks of the Hub from outside it: a link, a notice, a failed
  /// open.
  private func answeringRequests(_ hub: some View) -> some View {
    hub
      // A tap from outside the app that could not land where it pointed lands
      // here and says why ("Arul's Mac Studio is offline.").
      .onChange(of: inputs.notice, initial: true) { _, _ in
        showHubNoticeIfVisible()
      }
      // A notice that arrived while a pane covered the Hub waits for it to close.
      .onChange(of: inputs.isCoveredBySheet) { _, _ in
        showHubNoticeIfVisible()
      }
      // Read at first too: a failed open from New Chat brings the Hub back.
      .onChange(of: inputs.projectOpenFailure, initial: true) { _, failure in
        if let failure { showProjectOpenFailure(failure) }
      }
      // A connect past the live limit dropped the oldest computer: say which.
      .onChange(of: inputs.autoDisconnectNotice) { _, notice in
        guard let notice else { return }
        projectOpenFailureToast = ADEToastMessage(text: notice.message, kind: .info)
        machineFleet.autoDisconnectNotice = nil
      }
      .task(id: inputs.deepLinkKey) {
        handleRequestedWorkSessionNavigation()
      }
      .onChange(of: inputs.cloudLaunchRequested) { _, pending in
        if pending, accountGitHub.consumePendingHubCloudLaunch() {
          launchFreeCloudFromHub()
        }
      }
      // A link to the Scouts, or to one of them with no project open: the
      // Scouts page (`ScoutsPageHost` opens the scout), in both forms of the Hub.
      .onChange(of: inputs.scoutsLinkId, initial: true) { _, _ in openScoutsForLink() }
  }

  /// Builds the cards again when what they are made of changed, and reads what
  /// they need, only while the Hub is in front: the keys are nil otherwise.
  private func keepingCards(_ hub: some View) -> some View {
    hub
      .onChange(of: inputs.isInFront, initial: true) { _, inFront in model.setInFront(inFront) }
      .onChange(of: inputs.scope, initial: true) { _, scope in model.open(scope: scope, sync: syncService) }
      .onChange(of: inputs.layoutKey, initial: true) { _, key in
        model.useLayout(key, machineKey: inputs.machineLayoutKey)
      }
      .onChange(of: inputs.cards, initial: true) { _, cards in
        guard cards != nil else { return }
        model.use(sync: syncService, fleet: machineFleet)
        model.rebuild()
      }
      .onChange(of: inputs.rosters) { old, new in
        if old != nil, new != nil { model.requestRebuild() }
      }
      .onChange(of: inputs.launchRevision) { old, new in
        if old != nil, new != nil { model.rebuild() }
      }
      // A project the person opens says so at once.
      .onChange(of: inputs.isSwitchingProject) { old, new in
        guard old != nil, let new else { return }
        if new { model.rebuildNow() } else { model.rebuild() }
      }
      .onChange(of: hiddenList.keys) { _, _ in model.hiddenListChanged() }
      .onChange(of: model.purgeCount) { _, _ in
        model.open(scope: inputs.scope, sync: syncService)
        model.rebuildNow()
      }
      .task(id: inputs.activeProject) {
        guard inputs.activeProject != nil else { return }
        await model.readActiveProject()
      }
      .task(id: inputs.rosterRequest) {
        guard inputs.rosterRequest?.connectionState == .connected else { return }
        // Use delta-preserving subscribe instead of `requestRosterSnapshot()`,
        // which wiped `sinceSeq` and re-downloaded the entire machine-wide roster
        // on every Hub appearance and connection state transition.
        syncService.subscribeRosterIfNeeded()
      }
      // The badge on Chats. The Chats page reads its own.
      .task(id: personalChatsPresented ? nil : inputs.personalChats) {
        guard !personalChatsPresented, inputs.personalChats != nil else { return }
        _ = try? await syncService.refreshPersonalChats(includeArchived: true)
      }
      // Launches set up in other projects get no pushes. While the Hub is on
      // screen and one is still moving, pull those projects every few seconds;
      // the loop ends as soon as nothing is pending.
      .activeSceneTask(id: inputs.hasForeignLaunches) {
        guard inputs.hasForeignLaunches else { return }
        while !Task.isCancelled {
          await syncService.refreshForeignProjectChatLaunches()
          guard !syncService.foreignChatLaunchRefreshScopes().isEmpty else { return }
          try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
      }
      // A signed-in phone with no computer of its own yet (a new install, a
      // fresh sign-in) connects to the person's most recently active online
      // computer by itself, once per launch, instead of waiting on a tap.
      .task(id: isNoMachineBlankState ? nil : inputs.autoConnect) { await connectOwnComputerOnce() }
      // The Hub coming into view reads the account list (at most once a minute).
      .task(id: inputs.isInFront) {
        if inputs.isInFront { accountProjects.refreshIfStale() }
      }
  }

  private func connectOwnComputerOnce() async {
    guard inputs.autoConnect != nil, !isNoMachineBlankState, hubAutoConnectAllowed else { return }
    // Nothing else reads the account's computers on a plain launch.
    if account.machines.isEmpty { await account.loadMachines() }
    // Tells the account's own computers from its ADE Cloud ones; the key
    // re-runs this task when that read lands.
    syncService.refreshCloudServerIfStale()
    guard !Task.isCancelled, let machine = hubAutoConnectCandidate else { return }
    // The sign-in can still be settling: wait briefly for its pairing
    // authorization rather than spend the one attempt without it.
    var authorization = AccountService.shared.currentPairingAuthorization
    for _ in 0..<20 where authorization == nil {
      try? await Task.sleep(nanoseconds: 500_000_000)
      guard !Task.isCancelled else { return }
      authorization = AccountService.shared.currentPairingAuthorization
    }
    guard let authorization else { return }
    hubAutoConnectLog.notice("hub_auto_connect start machine=\(machine.displayName, privacy: .private)")
    HubScreen.autoConnectAttempted = true
    // Its own task: this one is keyed on the connection state, which the
    // connect itself changes, and that would cancel the connect.
    Task { @MainActor [syncService] in
      _ = await syncService.pairWithAccountMachine(machine, authorization: authorization)
    }
  }

  private func showProjectOpenFailure(_ failure: SyncProjectOpenFailure) {
    let project = failure.project
    projectOpenFailureToast = ADEToastMessage(
      text: "Couldn’t open \(failure.projectName)",
      kind: .failure,
      action: ADEToastAction(title: "Retry") { [syncService] in
        if let machineKey = failure.machineKey {
          Task { @MainActor in
            await syncService.openProject(project, onMachine: machineKey, accountProjectId: failure.accountProjectId)
          }
        } else {
          syncService.selectProject(project, accountProjectId: failure.accountProjectId)
        }
      },
      detail: failure.message
    )
    syncService.projectOpenFailure = nil
  }

  private func openMachines() {
    ADEHaptics.light()
    machinesAsCover = duo.isWide
    machinesSheet = true
  }

  private func machinesPresentation(when condition: Bool) -> Binding<Bool> {
    Binding(
      get: { condition && machinesSheet },
      set: { next in
        guard next || condition else { return }
        machinesSheet = next
      }
    )
  }

  private func launchFreeCloudFromHub() {
    accountGitHub.dismissCloudLaunchReady()
    if hubProjectPresentations.isEmpty && accountProjects.liveProjects.isEmpty {
      addProjectSheetPresented = true
    } else {
      composerExpanded = true
    }
  }

  // MARK: - The forms

  /// The inner display's Home is two pages, each its own navigation stack (the
  /// trailing one's toolbar is the edge bar), so it cannot sit inside the
  /// phone's single stack: a stack nested in another merges into its bar.
  private var usesWideHome: Bool {
    duo.isWide && !isNoMachineBlankState
  }

  @ViewBuilder
  private var hubForms: some View {
    if usesWideHome {
      wideHome
    } else {
      StackOpensWithPages(path: phonePages) {
        ZStack(alignment: .top) {
          if isNoMachineBlankState {
            HubNoMachineState(onConnectSuccess: triggerConnectBeat)
          } else {
            phoneHub
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .adeAtmosphericBackground(.ambient)
        .navigationDestination(for: PhonePage.self) { page in
          switch page {
          case .scouts: PersonalChatsScreen(place: scoutsPlace, onClose: { personalChatsPresented = false })
          case .step(let step): ScoutsStepPage(step: step, place: scoutsPlace)
          }
        }
      }
      .hubHeaderStaysOnTop()
    }
  }

  private enum PhonePage: Hashable {
    case scouts
    case step(ScoutsStep)
  }

  /// What the phone's Hub has over it. A path, not a flag, so a stack that
  /// first appears with pages open (a fold, a launch) shows them.
  private var phonePages: Binding<[PhonePage]> {
    Binding(
      get: {
        guard personalChatsPresented else { return [] }
        return [.scouts] + scoutsPlace.steps(isWide: false).map(PhonePage.step)
      },
      set: { next in
        let steps = next.compactMap { page -> ScoutsStep? in
          if case .step(let step) = page { step } else { nil }
        }
        scoutsPlace.setSteps(steps, isWide: false)
        if next.isEmpty, personalChatsPresented { personalChatsPresented = false }
      }
    )
  }

  private func openScoutsForLink() {
    guard bots.openRequest?.target == .hub else { return }
    bots.openRequest = nil
    // The link can be in the chat over the Hub: the Scouts are under it.
    if presence.openChat != nil { presence.openChat = nil }
    openScouts()
  }

  private func openScouts() {
    guard !personalChatsPresented else { return }
    scoutsPlace.startOver()
    personalChatsPresented = true
  }

  /// Shows the pending Hub notice as a toast, once the Hub is what the user
  /// sees. While the Linear, Cursor Cloud or GitHub Issues pane is up (it may
  /// hold a draft, so it is never closed for this), the notice is held and
  /// shown when the pane closes, however long that takes.
  private func showHubNoticeIfVisible() {
    guard let notice = syncService.hubNotice else { return }
    if syncService.hubIsCoveredBySheet {
      heldHubNoticeId = notice.id
      return
    }
    let wasHeld = heldHubNoticeId == notice.id
    heldHubNoticeId = nil
    syncService.hubNotice = nil
    // A notice raised while the Hub could not show at all (signed out, still
    // launching) is about a tap the user has long moved past.
    guard wasHeld || notice.isFresh() else { return }
    presence.openChat = nil
    projectOpenFailureToast = ADEToastMessage(text: notice.message, kind: .info)
  }

  private func handleCreated(_ created: HubCreatedChat) {
    createdToast = created
    // The person's own start shows on its card at once.
    model.rebuildNow()
    // The brain marks the roster dirty on chat.create; ensure we are subscribed
    // with `sinceSeq` instead of forcing a full machine-wide snapshot download.
    syncService.subscribeRosterIfNeeded()
    toastDismissTask?.cancel()
    toastDismissTask = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 5_000_000_000)
      if !Task.isCancelled { dismissToast() }
    }
  }

  private func dismissToast() {
    toastDismissTask?.cancel()
    createdToast = nil
  }

  private func triggerConnectBeat() {
    connectBeatTask?.cancel()
    withAnimation(.spring(response: 0.3, dampingFraction: 0.7)) { showConnectBeat = true }
    connectBeatTask = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 750_000_000)
      guard !Task.isCancelled else { return }
      withAnimation(.easeOut(duration: 0.2)) { showConnectBeat = false }
    }
  }

  private func openCreated(_ created: HubCreatedChat) {
    dismissToast()
    pendingHubChatOpen = nil
    let chat = RemoteRosterChat(
      id: created.sessionId, laneId: created.laneId ?? "", chatSessionId: nil, title: nil, provider: created.provider, model: nil,
      toolType: created.stubToolType,
      status: .running, awaitingInput: nil, pinned: nil, archived: nil, lastActivityAt: nil, preview: nil
    )
    let targetRoot = syncNormalizedProjectRootScope(created.projectRootPath)
    // A session on another machine opens through that machine. If that machine
    // became the workspace owner before the toast was tapped, open it through
    // the workspace owner's catalog instead of missing in `machineFleet`.
    if let machineKey = created.machineKey, machineKey != syncService.workspaceMachineKey {
      guard let remoteProject = machineFleet.machine(for: machineKey)?.projects.first(where: { candidate in
        candidate.projectId == created.projectId
          || (targetRoot != nil && syncNormalizedProjectRootScope(candidate.rootPath) == targetRoot)
      }) else { return }
      let projectSummary = remoteProject.asRemoteMachineProjectSummary
      // An older live peer that cannot stream terminals falls back to opening
      // that checkout as workspace owner, matching Work's `openRemoteMachineTerminal`.
      if created.isCli, !created.opensLaunchPage,
         let connection = machineFleet.connection(for: machineKey),
         connection.presentedLink.showsLive,
         !connection.canStreamTerminals {
        let sessionId = created.sessionId
        let laneId = created.laneId
        let request = UUID()
        pendingHubChatOpen = request
        Task { @MainActor in
          let ready = await syncService.openProjectAndWait(projectSummary, onMachine: machineKey)
          guard pendingHubChatOpen == request, syncService.shouldShowProjectHub, !personalChatsPresented else { return }
          pendingHubChatOpen = nil
          guard ready else {
            projectOpenFailureToast = ADEToastMessage(
              text: "Couldn\u{2019}t open \(projectSummary.displayName)",
              kind: .failure,
              detail: syncService.lastError ?? "Can\u{2019}t reach that computer right now."
            )
            return
          }
          syncService.closeProjectHub()
          syncService.requestedWorkSessionNavigation = WorkSessionNavigationRequest(
            sessionId: sessionId,
            laneId: laneId
          )
        }
        return
      }
      let lane = created.laneId.flatMap { id in remoteProject.lanes.first { $0.id == id } }
        ?? created.laneId.map { RemoteRosterLane(id: $0, name: created.laneName, color: nil, icon: nil, laneType: nil, branchRef: nil) }
      presence.openChat = HubChatTarget(
        project: projectSummary,
        lane: lane,
        chat: chat,
        machineKey: machineKey,
        terminalSession: created.terminalSession,
        allowsImmediateRemoteTerminal: created.isCli && !created.opensLaunchPage
      )
      return
    }
    guard let project = syncService.projects.first(where: { candidate in
      candidate.id == created.projectId
        || (targetRoot != nil && syncNormalizedProjectRootScope(candidate.rootPath) == targetRoot)
    }) else { return }
    let lane = created.laneId.flatMap { id in syncService.rosterProject(for: project)?.lanes.first { $0.id == id } }
      ?? created.laneId.map { RemoteRosterLane(id: $0, name: created.laneName, color: nil, icon: nil, laneType: nil, branchRef: nil) }
    presence.openChat = HubChatTarget(project: project, lane: lane, chat: chat)
  }

  @MainActor
  private func handleRequestedWorkSessionNavigation() {
    guard let request = syncService.requestedWorkSessionNavigation else { return }
    // A chat already open here yields to a tap from outside the app (a push, a
    // widget, the Live Activity): that tap names the chat the user wants now.
    // An in-app request never replaces the open chat.
    guard presence.openChat == nil || request.origin == .external else { return }
    if request.origin == .external, let fleetTarget = syncService.fleetChatTarget(for: request) {
      // A tap from outside the app has no screen behind it to slide off: the
      // cover's own presentation animation is what showed the Hub for a beat
      // and then lifted the chat over it. `adeWithoutAnimation` disables the
      // presentation too (`Transaction.disablesAnimations`), so the chat is
      // simply what the app comes up on.
      adeWithoutAnimation {
        presence.openChat = HubChatTarget(
          project: fleetTarget.project.asRemoteMachineProjectSummary,
          lane: fleetTarget.lane,
          chat: fleetTarget.chat,
          machineKey: fleetTarget.machineKey
        )
      }
      if request.attentionItemId != nil {
        Task { await AccountService.shared.acknowledgeAttentionNavigation(request.attentionItemId) }
      }
      syncService.requestedWorkSessionNavigation = nil
      return
    }
    // ContentView and Work observe the same request concurrently during a root
    // transition. Hub only consumes requests assigned to Hub by the shared
    // decision table; active-project rows remain for Work to open.
    guard syncService.navigationDestination(request) == .hub else {
      // The app root is asking the computer where this chat is.
      if request.origin == .external, !syncService.listsChat(of: request) { return }
      // Hub is also the cold-launch root. An active/legacy request may already
      // exist before ContentView installs its onChange observer, so hand it to
      // the newly mounted Work root instead of leaving both surfaces waiting.
      adeWithoutAnimation { syncService.closeProjectHub() }
      return
    }
    guard let target = syncService.rosterNavigationTarget(for: request) else {
      if syncService.connectionState != .connected {
        requestedRosterLookupRequestId = nil
      } else if requestedRosterLookupRequestId != request.id {
        requestedRosterLookupRequestId = request.id
        // Its arrival moves the roster revision, which runs this again.
        Task { await syncService.findUnlistedChat(for: request) }
      }
      return
    }
    // An outside tap lands on the chat, not on the Hub with the chat arriving
    // after it (see the fleet branch above). An in-app request keeps the
    // cover's slide: there the Hub IS the screen the user is leaving.
    let opensChat = { presence.openChat = HubChatTarget(
      project: target.project,
      lane: target.lane,
      chat: target.chat
    ) }
    if request.origin == .external {
      adeWithoutAnimation(opensChat)
    } else {
      opensChat()
    }
    requestedRosterLookupRequestId = nil
    if request.attentionItemId != nil {
      Task {
        await AccountService.shared.acknowledgeAttentionNavigation(
          request.attentionItemId
        )
      }
    }
    syncService.requestedWorkSessionNavigation = nil
  }

  /// The toolbar's actions, shared by every form of the Hub.
  private var hubToolbarActions: HubToolbarActions {
    HubToolbarActions(
      chatsAvailable: inputs.chatsAvailable,
      chatsAttentionCount: inputs.chatsAttentionCount,
      onAdd: { addProjectSheetPresented = true },
      onOpenChats: { openScouts() },
      onOpenActivity: { syncService.attentionDrawerPresented = true },
      onOpenSettings: { syncService.settingsPresented = true }
    )
  }

  /// Two pages: every project, and the agents across them by status (see
  /// `DuoHomeWide`).
  private var wideHome: some View {
    let overview = model.overviewPresentations
    return DuoHomeWide(
      presentations: overview,
      counts: model.agentCounts,
      actions: hubToolbarActions,
      // Local folders of other reachable computers have agents too. Only a
      // computer that is really connecting says so; with none (an account
      // that runs on ADE Cloud, or a machine that dropped) the list shows
      // its empty state instead of "Connecting" forever.
      showsOverview: inputs.showsLive || !overview.isEmpty || !computerIsConnecting,
      isLoaded: model.isLoaded,
      activityPresented: inputs.activityPresented,
      agentFilter: Binding(get: { model.agentFilter ?? .needsYou }, set: { model.agentFilter = $0 }),
      chatsPresented: $personalChatsPresented,
      scoutsPlace: scoutsPlace,
      onOpenAgent: { item in
        openHubChat(item.row.chat, lane: item.lane, project: item.project)
      },
      onWarmAgents: warmThreads,
      title: { HubLiveConnectionMenu(onOpenMachines: openMachines) },
      // The wide layout has its own opaque navigation stack per page.
      projects: { rosterList.adeAtmosphericBackground(.ambient) },
      composer: { composerBar }
    )
    .environment(\.hubAwayMachines, inputs.awayMachines)
  }

  private var computerIsConnecting: Bool {
    inputs.status.workspaceLinkState == .connecting || inputs.status.anyFleetMachineConnecting
  }

  private var phoneHub: some View {
    HubPhoneLayout(
      composerExpanded: $composerExpanded,
      actions: hubToolbarActions,
      fadesBottom: !selecting,
      title: { HubLiveConnectionMenu(onOpenMachines: openMachines) },
      filterBar: { rosterFilterBar },
      roster: { rosterList },
      composer: { composerBar }
    )
  }

  @ViewBuilder
  private var rosterFilterBar: some View {
    if !hubProjectPresentations.isEmpty {
      HubRosterFilterBar(counts: model.filterCounts, selection: $model.rosterFilter)
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }
  }

  @ViewBuilder
  private var composerBar: some View {
    // A signed-in account or any live computer can accept a new chat.
    if !selecting && (inputs.showsLive || inputs.isSignedIn || machineFleet.machines.contains { $0.state == .live }) {
      // The list ends above it: the composer is the screen's footer, never a
      // layer over the last rows.
      HubInlineComposer(
        expanded: $composerExpanded,
        onCreated: handleCreated
      )
    }
  }

  // MARK: - The project list

  /// The last build found no project at all, not even a hidden one.
  private var isEmpty: Bool {
    model.isLoaded && hubProjectPresentations.isEmpty && hiddenEntries.isEmpty
  }

  private var rosterList: some View {
    let cards = filteredHubProjectPresentations
    return HubRosterScroll(
      place: model.scroll,
      // Center only a short, empty catalog. Long content still opens at the
      // top and remains scrollable with large type or the keyboard up.
      centers: isEmpty && !selecting
    ) {
      rosterRows(cards)
    }
    // Under the list, over its last rows: what comes and goes here never moves
    // the projects. While selecting, Select all, the count and Remove… sit
    // there instead, on every form of the Hub.
    .safeAreaInset(edge: .bottom, spacing: 0) {
      if selecting {
        HubSelectionBar(
          selected: selectedPresentations.count,
          total: selectableIds.count,
          onSelectAll: toggleSelectAll,
          onHide: hideSelected,
          onRemove: removeSelected
        )
        .transition(.move(edge: .bottom).combined(with: .opacity))
      } else if !composerExpanded {
        hubNotices
      }
    }
    // Pull to refresh: the account list, the computers, and the live rosters.
    .refreshable {
      await reloadAccount()
      if syncService.connectionState == .connected { syncService.requestRosterSnapshot() }
      // They asked for what there is now, from the computers that are up.
      model.rebuildNow()
    }
  }

  private var hubNotices: some View {
    VStack(spacing: 8) {
      if inputs.cloudLaunchIsReady {
        ADESettingsNotice(
          message: "GitHub connected — your free cloud computer is ready.",
          tone: .ok,
          actionTitle: "Start free cloud computer",
          action: { launchFreeCloudFromHub() },
          dismiss: { accountGitHub.dismissCloudLaunchReady() }
        )
        .adeKitCard(padding: nil)
      }
      if let name = inputs.wakingCloudName {
        CloudComputerWakeBanner(machineName: name, insetsFromEdges: false)
      } else if let failure = inputs.cloudWakeFailure {
        CloudComputerWakeFailedBanner(
          message: failure.message,
          action: .dismiss { syncService.clearCloudWakeFailure(fleetKey: failure.fleetKey) },
          insetsFromEdges: false
        )
      }
      // Lane sharing that needs this person (an invite, someone asking): hidden when quiet.
      HubSharingActionPill {
        syncService.presentSettings(.sharing, anchor: SettingsSharingPage.requestsAnchor)
      }
    }
    .padding(.horizontal, 16)
    // Clear of the list's bottom fade.
    .padding(.bottom, inputs.hasNotice || LaneShareGuestStore.shared.actionNeededCount > 0 ? 16 : 0)
  }

  private var projectSearchField: some View {
    HStack(spacing: 6) {
      Image(systemName: "magnifyingglass")
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)
      TextField(
        "Search projects", text: $model.search,
        prompt: Text("Search projects").foregroundStyle(ADEColor.textSecondary)
      )
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .submitLabel(.search)
      .accessibilityIdentifier("hub-project-search")
      if !model.search.isEmpty {
        Button { model.search = "" } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(.tertiary)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
      }
    }
    .font(.body)
    .padding(.horizontal, 12)
    .frame(height: 38)
    .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
  }

  @ViewBuilder
  private func rosterRows(_ cards: [HubProjectPresentation]) -> some View {
    // While selecting, the header stays so Done can end select mode, also
    // when the last row went away.
    if selecting || !hubProjectPresentations.isEmpty || !hiddenEntries.isEmpty {
      projectsHeader
    }
    if !selecting, !hubProjectPresentations.isEmpty {
      projectSearchField
    }
    if !hubProjectPresentations.isEmpty, !cards.isEmpty {
      LazyVGrid(columns: HubProjectGridMetrics.columns(for: dynamicTypeSize), spacing: HubProjectGridMetrics.spacing) {
        ForEach(cards) { presentation in
          projectTile(presentation)
        }
      }
    } else {
      emptyRows
    }
  }

  private var projectsHeader: some View {
    HubProjectsHeader(
      title: "Projects",
      count: hubListCount,
      hidden: hiddenEntries,
      selecting: selecting,
      canSelect: !hubProjectPresentations.isEmpty,
      onToggleSelect: toggleSelecting,
      onShowHidden: { hiddenList.show($0) }
    ) {
      if let notice = hubAccountNotice(statusInputs) {
        HubAccountNoticeMenu(
          notice: notice,
          onRetryList: { Task { await reloadAccount() } },
          onReconnect: { Task { await syncService.reconnectIfPossible(userInitiated: true) } },
          onOpenSettings: { syncService.settingsPresented = true }
        )
      }
    }
  }

  private var statusInputs: HubAccountStatusInputs {
    var status = inputs.status
    status.hasCards = !hubProjectPresentations.isEmpty
    return status
  }

  /// The list with no card to show, and why. Nothing until a build looked.
  @ViewBuilder
  private var emptyRows: some View {
    if hubProjectPresentations.isEmpty, !hiddenEntries.isEmpty {
      // Every project is hidden on this phone: say so, not "no projects".
      emptyLine("Every project is hidden on this iPhone. Use \u{201C}hidden\u{201D} above to show them again.")
    } else if hubProjectPresentations.isEmpty {
      if model.isLoaded {
        HubAccountEmptyCard(
          kind: hubAccountEmptyKind(statusInputs),
          onRetryList: { Task { await reloadAccount() } },
          onConnectComputer: { syncService.presentSettings(.machines) },
          onAddProject: { addProjectSheetPresented = true },
          onRepoAdded: {
            withAnimation(hubComposerSpring) { composerExpanded = true }
          }
        )
        .frame(maxWidth: 460)
        .frame(maxWidth: .infinity)
      }
    } else if hubSearching {
      emptyLine("Nothing matches \u{201C}\(model.search.trimmingCharacters(in: .whitespaces))\u{201D}. The search looks at project names and repositories.")
    } else {
      HubRosterFilterEmptyState(filter: effectiveRosterFilter)
    }
  }

  private func emptyLine(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 13))
      .foregroundStyle(ADEColor.textMuted)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 2)
      .padding(.vertical, 8)
  }

  /// The closures look up what they act on when they run: a tile is drawn again
  /// only when it looks different (`HubProjectTile.==`).
  private func projectTile(_ presentation: HubProjectPresentation) -> some View {
    let project = presentation.project
    let orderKey = model.orderKey(project.id)
    let accountOnly = accountOnlyProjects[project.id]
    let accountId = accountProjectId(ofCard: project.id)
    let accountProject = accountId.flatMap { accountProjectById[$0] } ?? accountOnly
    return steadyTiles(project.id, HubProjectTile(
      presentation: presentation,
      subtitle: hubTileSubtitle(project, accountId: accountId),
      selection: selecting ? selectedIds.contains(project.id) : nil,
      offlineAction: offlineAction(ofCard: project.id),
      canChangeIcon: accountId != nil || hubCanChangeIcon(for: project),
      canMoveToTop: model.order.first != orderKey,
      canPublish: accountProject?.storageKind == "daex",
      canShowLocation: inputs.status.governedByAccount && accountId != nil,
      accountProjectId: accountId,
      otherFolders: otherFolders(ofCard: project.id, accountProject: accountId),
      onOpenProject: { openCard(project.id) },
      onOpenFolder: { openFolder($0, ofCard: project.id) },
      onChangeIcon: { png in changeHubProjectIcon(card(project.id)?.project ?? project, png: png) },
      onMoveToTop: {
        ADEHaptics.light()
        model.moveToTop(model.orderKey(project.id))
      },
      onHide: { hideOnPhone([card(project.id) ?? presentation]) },
      onRemove: { presentRemoval([card(project.id) ?? presentation]) },
      onLocation: {
        guard let accountId = accountProjectId(ofCard: project.id) else { return }
        locationTarget = HubAccountHomeTarget(id: accountId)
      },
      onPublish: { publishTarget = accountProjectId(ofCard: project.id).flatMap { accountProjectById[$0] } }
    ))
    .draggable(orderKey)
    .dropDestination(for: String.self) { items, _ in
      guard let draggedId = items.first else { return false }
      ADEHaptics.light()
      model.move(draggedId, onto: model.orderKey(project.id))
      return true
    }
  }

  private func card(_ id: String) -> HubProjectPresentation? {
    hubProjectPresentations.first { $0.project.id == id }
  }

  /// Not nil while no computer that has this folder answers.
  private func offlineAction(ofCard id: String) -> HubFolderOfflineAction? {
    switch model.folderWaits[id] {
    case nil: return nil
    case .other: return .reconnecting
    case .projectLink:
      // Also while a project switch dials it again.
      if inputs.status.workspaceLinkState == .connected { return nil }
      if inputs.status.workspaceOwnerDisconnected { return .resume }
      // Its row state is steady between two dials.
      let isDialed = switch inputs.workspaceRowState {
      case .holding, .redialing, .updating: inputs.status.workspaceLinkState != .error
      case .connected, .cached, .off: inputs.status.workspaceLinkState == .connecting
      }
      return isDialed ? .reconnecting : .reconnect
    }
  }

  private func accountProjectId(ofCard id: String) -> String? {
    accountJoin.accountIdByCardId[id] ?? accountOnlyProjects[id]?.id
  }

  /// A search is typed: the lists show only what matches it.
  var hubSearching: Bool { !model.search.trimmingCharacters(in: .whitespaces).isEmpty }

  /// A card matches the search by its name or its `owner/name`.
  private func hubCardMatchesSearch(_ project: MobileProjectSummary) -> Bool {
    let address = [hubTileSubtitle(project, accountId: accountProjectId(ofCard: project.id)), gitHubIdentityByCard[project.id]]
      .compactMap { $0 }
    return hubProjectMatchesSearch(model.search, name: project.displayName, address: address.joined(separator: "\n"))
  }

  var filteredHubProjectPresentations: [HubProjectPresentation] {
    let filter = effectiveRosterFilter
    let searched = hubSearching ? hubProjectPresentations.filter { hubCardMatchesSearch($0.project) } : hubProjectPresentations
    guard filter != .all else { return searched }
    return searched.compactMap { tile in
      if let shown = hubProjectPresentation(tile, matching: filter) { return shown }
      // A second folder of the project, folded into this tile, matches: the
      // tile stays. Its chats open from the agent page, on their own folder.
      let folders = accountJoin.accountIdByCardId[tile.project.id].map { accountId in
        duplicatePresentations.filter { accountJoin.duplicateCardIds[$0.project.id] == accountId }
      } ?? []
      return folders.contains { hubProjectPresentation($0, matching: filter) != nil } ? tile : nil
    }
  }

  /// The filter the project list honours. On the inner display the status
  /// filters choose the agent list beside it, and the projects page always
  /// shows every project.
  private var effectiveRosterFilter: HubRosterFilter {
    duo.isWide ? .all : model.rosterFilter
  }

  /// The line under a tile's name: where a project that lives in a folder
  /// only is, else the account project's address or the folder's own
  /// `owner/name`. Never a folder path.
  private func hubTileSubtitle(_ project: MobileProjectSummary, accountId: String?) -> String? {
    if let place = model.placeLines[project.id] { return place }
    if let accountId, let accountProject = accountProjectById[accountId] ?? accountOnlyProjects[accountId] {
      return accountProject.addressLabel
    }
    return gitHubIdentityByCard[project.id]
  }

  // MARK: - Opening

  private func openCard(_ id: String) {
    if selecting {
      toggleSelection(id)
      return
    }
    // Whatever opens now, a folder still waiting for its computer does not.
    pendingHubChatOpen = nil
    if let accountOnly = accountOnlyProjects[id] {
      // No computer shows this project: its tabs open with ADE Cloud
      // and GitHub, the same tabs as with a computer.
      syncService.openAccountProjectScope(accountOnly.id)
    } else if let project = card(id)?.project {
      if offlineAction(ofCard: id) != nil {
        connectThenOpenFolder(project)
      } else {
        openFolderOrProject(project)
      }
    }
  }

  private func openFolderOrProject(_ project: MobileProjectSummary) {
    if accountProjectId(ofCard: project.id) == nil, accountProjects.governsHub {
      openLocalFolder(project)
    } else {
      openHubProject(project)
    }
  }

  /// A folder on no computer that answers opens once one does, as on the
  /// desktop's Home. The card says "Reconnecting…" meanwhile.
  private func connectThenOpenFolder(_ project: MobileProjectSummary) {
    let request = UUID()
    pendingHubChatOpen = request
    Task { @MainActor in
      let connected = await connectComputer(ofFolder: project.id)
      // Another open took over, or the person is somewhere else by now.
      guard pendingHubChatOpen == request, syncService.shouldShowProjectHub, !personalChatsPresented else { return }
      pendingHubChatOpen = nil
      if connected {
        openFolderOrProject(card(project.id)?.project ?? project)
      } else {
        projectOpenFailureToast = ADEToastMessage(text: "No computer with this project is online.", kind: .failure)
      }
    }
  }

  private func connectComputer(ofFolder id: String) async -> Bool {
    if model.folderWaits[id] == .projectLink, await syncService.reconnectForTap() { return true }
    for copy in fleetMerge.projectLocations[id] ?? [] where copy.machineKey != syncService.workspaceMachineKey {
      // One that is off is not dialed, and one the person disconnected stays so.
      guard let machine = machineFleet.machine(for: copy.machineKey), machine.rowState != .off else { continue }
      if await machineFleet.connect(machineKey: copy.machineKey, timeout: .seconds(8)) { return true }
    }
    return false
  }

  private func openFolder(_ folder: HubTileFolder, ofCard id: String) {
    guard let machineKey = folder.machineKey else {
      openHubProject(folder.project)
      return
    }
    let owner = HubRemoteOwner(machineKey: machineKey, project: folder.project, lane: nil)
    if cloudCopyIsAsleep(owner) {
      openSleepingCloudProject(card(id)?.project ?? folder.project, fallbackOwner: owner)
    } else {
      openFleetCopy(folder.project, onMachine: machineKey)
    }
  }

  private func openHubProject(_ project: MobileProjectSummary) {
    // The user chose a project: a chat open still waiting on its machine
    // must not move the phone to that machine later.
    pendingHubChatOpen = nil
    guard let owner = preferredFleetOwner(project.id) else {
      if workspaceMachineLeftAccount(cardId: project.id) {
        // Its machine left the account (a deleted ADE Cloud lane): open a
        // connected computer's copy, else the project's account view, else
        // any other copy; never the gone machine ("ADE Cloud is offline").
        let others = (fleetMerge.projectLocations[project.id] ?? []).filter { $0.machineKey != syncService.workspaceMachineKey }
        if let live = others.first(where: { machineFleet.machine(for: $0.machineKey)?.state == .live }) {
          openFleetCopy(live.project, onMachine: live.machineKey, cardId: project.id)
          return
        }
        if let accountId = accountJoin.accountIdByCardId[project.id] {
          syncService.openAccountProjectScope(accountId)
          return
        }
        if let copy = others.first(where: { !cloudCopyIsAsleep($0) }) {
          openFleetCopy(copy.project, onMachine: copy.machineKey, cardId: project.id)
          return
        }
        if let sleeping = others.first {
          openSleepingCloudProject(project, fallbackOwner: sleeping)
          return
        }
      }
      if let live = hubWorkspaceCardLiveFailoverCopy(
        workspaceConnected: syncService.presentedLink.showsLive,
        workspaceMachineKey: syncService.workspaceMachineKey,
        locations: fleetMerge.projectLocations[project.id] ?? [],
        isLive: { machineFleet.machine(for: $0)?.state == .live },
        isCloud: { syncService.isCloudFleetKey($0) }
      ) {
        openFleetCopy(live.project, onMachine: live.machineKey, cardId: project.id)
        return
      }
      syncService.selectProject(project, accountProjectId: accountJoin.accountIdByCardId[project.id])
      return
    }
    // Every copy is on a sleeping ADE Cloud computer: open the project's
    // account view (or resting cloud fallback when the account list has not
    // matched this card yet), whose chats read their saved copies. Focusing
    // the computer would connect/wake it and spend credits just for looking.
    if cloudCopyIsAsleep(owner) {
      // A connected computer's copy serves it without waking anything.
      let others = (fleetMerge.projectLocations[project.id] ?? []).filter { $0.machineKey != owner.machineKey }
      if let live = others.first(where: { machineFleet.machine(for: $0.machineKey)?.state == .live }) {
        openFleetCopy(live.project, onMachine: live.machineKey, cardId: project.id)
        return
      }
      openSleepingCloudProject(project, fallbackOwner: owner)
      return
    }
    // Lives only on another machine: focus that machine, then open it there.
    switch hubCardOpenAvoidingGoneComputers(
      preferred: owner,
      locations: fleetMerge.projectLocations[project.id] ?? [],
      accountProjectId: accountJoin.accountIdByCardId[project.id],
      isGone: computerLeftAccount,
      isLive: { machineFleet.machine(for: $0)?.state == .live }
    ) {
    case .copy(let copy):
      if cloudCopyIsAsleep(copy) {
        openSleepingCloudProject(project, fallbackOwner: copy)
      } else {
        openFleetCopy(copy.project, onMachine: copy.machineKey, cardId: project.id)
      }
    case .accountProject(let accountId):
      syncService.openAccountProjectScope(accountId)
    case .unavailable:
      projectOpenFailureToast = ADEToastMessage(
        text: "Couldn’t open \(project.displayName)",
        kind: .failure,
        detail: "Its \(Brand.cloudName) computers were deleted, and this account doesn't list the project. Its chats are still in Activity, saved."
      )
    }
  }

  /// Opens a project whose copies are all on resting DAEX Cloud computers
  /// without ever waking a cloud computer. Prefers the matched account project
  /// scope; when `accountJoin.accountIdByCardId` has no entry yet (cold start
  /// before `AccountProjectStore` loads, or non-GitHub origin), opens a
  /// resting-cloud fallback scope that still lists saved chats and lanes.
  private func openSleepingCloudProject(_ project: MobileProjectSummary, fallbackOwner: HubRemoteOwner) {
    if let accountId = accountJoin.accountIdByCardId[project.id] {
      syncService.openAccountProjectScope(accountId)
      return
    }
    let ownerOrigin = machineFleet.listedMachines
      .first(where: { $0.machineKey == fallbackOwner.machineKey })?
      .projects.first(where: { $0.projectId == fallbackOwner.project.id })?
      .repoOriginUrl
    let identity = gitHubIdentityByCard[project.id]
      ?? workRepoIdentity(owner: project.repoOwner, name: project.repoName)
      ?? hostedRepoIdentity(originUrl: ownerOrigin)
      ?? workRepoIdentity(originUrl: ownerOrigin)
    if let identity,
       let matched = AccountProjectStore.shared.liveProjects.first(where: { accountProjectIdentities($0).contains(identity) }) {
      syncService.openAccountProjectScope(matched.id)
      return
    }
    syncService.openRestingCloudProjectScope(fallbackOwner.project, origin: ownerOrigin)
  }

  /// An ADE Cloud copy whose computer is asleep (not running and not waking): opening it on that computer would wake it.
  private func cloudCopyIsAsleep(_ location: HubRemoteOwner) -> Bool {
    guard syncService.isCloudFleetKey(location.machineKey),
          machineFleet.machine(for: location.machineKey)?.state != .live
    else { return false }
    if let instance = syncService.cloudServerInstance(fleetKey: location.machineKey) {
      return instance.isResting
    }
    if machineFleet.restingCloudMachines.contains(where: { $0.machineKey == location.machineKey }) { return true }
    // Not read yet (right after sign-in or a cold launch, before the account's
    // computer list loads): treated as asleep, since opening it on that
    // computer would wake it and spend credits just for looking.
    return true
  }

  /// A computer the account no longer has: a deleted ADE Cloud computer (its
  /// saved copies' key, or a cloud key the server lists gone or not at all).
  private func computerLeftAccount(_ machineKey: String) -> Bool {
    if machineKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix) { return true }
    guard syncService.isCloudFleetKey(machineKey) else { return false }
    return syncService.cloudComputerLeftAccount(fleetKey: machineKey)
  }

  /// The copy a card opens on when the workspace owner has none: a
  /// connected computer first, then one that is connecting, then an ADE
  /// Cloud computer (opening it wakes it, which costs money, so only when no
  /// connected copy can serve), then the rest. Ties keep the card's own order.
  /// A card on the workspace owner, when the account no longer has that
  /// machine (an ADE Cloud lane deleted with its computer): an unconnected
  /// focus the phone can't reach again.
  private func workspaceMachineLeftAccount(cardId: String) -> Bool {
    let account = AccountService.shared
    guard fleetMerge.projectOwners[cardId] == nil,
          !syncService.presentedLink.showsLive,
          let workspaceLinkKey = syncService.workspaceMachineKey
    else { return false }
    // An ADE Cloud computer: the server's word decides (a sleeping one is
    // still the account's), even while the account's machine list still
    // names a deleted one.
    if syncService.isCloudFleetKey(workspaceLinkKey) { return syncService.cloudComputerLeftAccount(fleetKey: workspaceLinkKey) }
    return account.machinesState == .loaded && account.machine(forFleetKey: workspaceLinkKey) == nil
  }

  private func preferredFleetOwner(_ cardId: String) -> HubRemoteOwner? {
    guard let owner = fleetMerge.projectOwners[cardId] else { return nil }
    let candidates = [owner] + (fleetMerge.projectLocations[cardId] ?? []).filter { $0.machineKey != owner.machineKey }
    func rank(_ location: HubRemoteOwner) -> Int {
      let state = machineFleet.machine(for: location.machineKey)?.state
      let isCloud = syncService.cloudMachineFleetKeys.contains(location.machineKey)
      if state == .live { return 0 }
      // A computer the account shows awake, or an ADE Cloud computer that is
      // running, serves it without waking (and paying for) a sleeping one.
      // A computer the phone keeps dialing but the account shows asleep or
      // gone does not answer: it ranks after a cloud copy.
      // A cloud computer's own row says whether it runs; a paired one that
      // sleeps is not in the resting list.
      let cloudAwake = isCloud && (syncService.cloudServerInstance(fleetKey: location.machineKey)?.isAwake
        ?? !machineFleet.restingCloudMachines.contains { $0.machineKey == location.machineKey })
      if isCloud ? cloudAwake : machineFleet.accountShowsAwake(location.machineKey) { return 1 }
      if isCloud { return 2 }
      return 3
    }
    var best = owner
    var bestRank = rank(owner)
    for location in candidates.dropFirst() where rank(location) < bestRank {
      best = location
      bestRank = rank(location)
    }
    return best
  }

  /// A local folder opens on its own computer, or on another reachable
  /// computer that holds it when that one is offline.
  private func openLocalFolder(_ project: MobileProjectSummary) {
    let owner = cardComputer(project.id)
    guard !owner.reachable,
          let holder = reachableHolders(project.id).first,
          let machineKey = holder.phoneKey,
          machineKey != syncService.workspaceMachineKey
    else {
      openHubProject(project)
      return
    }
    openFleetCopy(holder.project, onMachine: machineKey, cardId: project.id)
  }

  /// Opens `project` immediately while focusing `machineKey` in the background.
  private func openFleetCopy(_ project: MobileProjectSummary, onMachine machineKey: String, cardId: String? = nil) {
    pendingHubChatOpen = nil
    let accountProjectId = accountJoin.accountIdByCardId[cardId ?? project.id]
    Task { @MainActor in
      await syncService.openProject(project, onMachine: machineKey, accountProjectId: accountProjectId)
    }
  }

  private func openHubChat(_ chat: RemoteRosterChat, lane: RemoteRosterLane?, project: MobileProjectSummary) {
    pendingHubChatOpen = nil
    guard let owner = fleetMerge.chatOwners[chat.id] else {
      presence.openChat = HubChatTarget(project: project, lane: lane, chat: chat)
      return
    }
    // The chat's own lane id on its machine, not the Hub's namespaced one.
    var ownChat = chat
    if let ownLane = owner.lane { ownChat.laneId = ownLane.id }
    let machine = machineFleet.machine(for: owner.machineKey)
    let state = machine?.state
    // An ADE Cloud chat opens at once, also while its computer is asleep or
    // deleted: it reads its saved copy, and reading never wakes the computer.
    let isCloud = syncService.isCloudFleetKey(owner.machineKey)
      || syncService.cloudServerInstance(fleetKey: owner.machineKey) != nil
    // Reading is independent of dialing. The thread opens against its saved
    // owner immediately. A pending connection fills gaps on the same thread.
    presence.openChat = HubChatTarget(project: owner.project, lane: owner.lane, chat: ownChat, machineKey: owner.machineKey)
    guard !isCloud, state != .live, state != .connecting, state != .needsUpdate,
          machine?.isDisconnectedByUser != true, machine?.rowState != .updating else { return }
    Task { @MainActor in
      _ = await machineFleet.connect(machineKey: owner.machineKey, timeout: .seconds(8))
    }
  }

  /// Reads these chats from the phone's own copy before a tap opens one, so
  /// the chat comes up on its messages. Only what is on screen: the registry
  /// keeps few chats warm.
  private func warmThreads(_ items: [DuoNeedsYouItem], priority: TaskPriority) {
    let keys = items.compactMap { item -> ChatThreadKey? in
      let id = item.row.chat.id
      guard item.row.chat.isChatTool else { return nil }
      if let owner = fleetMerge.chatOwners[id] {
        return ChatThreadKey(
          machineKey: owner.machineKey, sessionId: id,
          scope: .crossProject(projectId: owner.project.id, rootPath: owner.project.rootPath ?? "")
        )
      }
      if syncService.isActiveProject(item.project) { return syncService.chatThreadKey(for: id) }
      guard let machineKey = syncService.workspaceMachineKey else { return nil }
      return ChatThreadKey(
        machineKey: machineKey, sessionId: id,
        scope: .crossProject(projectId: item.project.id, rootPath: item.project.rootPath ?? "")
      )
    }
    if !keys.isEmpty { syncService.chatThreadRegistry.warm(keys, priority: priority) }
  }

  // MARK: - Project card actions

  /// Every other machine that has this project, with its own id and root.
  private func hubProjectLocations(_ project: MobileProjectSummary) -> [HubRemoteOwner] {
    fleetMerge.projectLocations[project.id] ?? []
  }

  /// Reads the account's projects and computers again (pull to refresh and
  /// Try again): a failed read lost both, so a retry needs both.
  private func reloadAccount() async {
    async let list: Void = accountProjects.refresh()
    async let machines: Void = account.loadMachines()
    _ = await (list, machines)
  }

  /// Change icon… shows when a machine the project is on can store one.
  private func hubCanChangeIcon(for project: MobileProjectSummary) -> Bool {
    if fleetMerge.projectOwners[project.id] == nil, inputs.workspaceCanStoreIcon { return true }
    return hubProjectLocations(project).contains { inputs.iconMachineKeys.contains($0.machineKey) }
  }

  /// Sends a picked icon to every machine the project is on, each with its
  /// own project id and root (a project on several machines shows the same
  /// icon on all of them). A machine that is offline or too old is named in
  /// the toast; the others still change.
  private func changeHubProjectIcon(_ project: MobileProjectSummary, png: Data) {
    let onFocused = fleetMerge.projectOwners[project.id] == nil
    let locations = hubProjectLocations(project)
    let accountId = accountJoin.accountIdByCardId[project.id] ?? accountOnlyProjects[project.id]?.id
    Task { @MainActor in
      if let accountId {
        do {
          try await accountProjects.setIcon(projectId: accountId, png: png)
          projectOpenFailureToast = ADEToastMessage(text: "Changed the icon for \(project.displayName).", kind: .info)
        } catch {
          projectOpenFailureToast = ADEToastMessage(text: "Could not save the project icon. Try again.", kind: .failure)
          CrashReporting.captureProjectFailure(error, area: "hub.project_icon")
        }
        return
      }
      let failures = await hubSendProjectIcon(
        project, png: png, onFocused: onFocused, locations: locations, sync: syncService, fleet: machineFleet
      )
      projectOpenFailureToast = failures.isEmpty
        ? ADEToastMessage(text: "Changed the icon for \(project.displayName).", kind: .info)
        : ADEToastMessage(text: "Couldn’t change the icon on \(failures.joined(separator: "; "))", kind: .failure)
    }
  }
}

// MARK: - The list's scroll

/// The project list's scroll view. Its first frame is where the list was left,
/// and it notes where it is without drawing anything again.
private struct HubRosterScroll<Rows: View>: View {
  let place: HubScrollPlace
  let centers: Bool
  @ViewBuilder let rows: () -> Rows

  /// What moves the cards without a finger.
  private struct Frame: Equatable {
    var width: CGFloat = 0
    var viewport: CGFloat = 0
    var length: CGFloat = 0
  }

  /// Not observed: a scroll must not run `body`.
  @MainActor
  private final class Page {
    let link = ScrollViewFinder.Link()
    var frame = Frame()
    /// The list was built or turned, and no finger has moved it since: it goes
    /// back to its place as the cards lay out. Turned back (iOS also turns it
    /// in the background, for the app switcher's pictures), it is where it
    /// was, to the point.
    var isPlacing = true
    /// When the list last got another width.
    var turnedAt = ContinuousClock.now
  }
  @State private var page = Page()

  var body: some View {
    ScrollView {
      // The grid sizes its own columns to the width, so it fills the page
      // edge to edge (with the usual margins) at any width.
      VStack(spacing: 8) {
        rows()
      }
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 16)
      .padding(.top, 8)
      .padding(.bottom, 16)
      .background(ScrollViewFinder(link: page.link))
    }
    .defaultScrollAnchor(centers ? .center : .top, for: .alignment)
    .scrollIndicators(.hidden)
    .scrollDismissesKeyboard(.interactively)
    .onScrollPhaseChange { _, phase in
      guard phase == .idle else {
        page.isPlacing = false
        return
      }
      guard let y = page.link.contentY else { return }
      place.note(y: y, width: page.frame.width, length: page.frame.length)
    }
    .onScrollGeometryChange(for: Frame.self) { geometry in
      Frame(
        width: geometry.containerSize.width.rounded(),
        viewport: geometry.containerSize.height.rounded(),
        length: geometry.contentSize.height.rounded()
      )
    } action: { _, frame in
      if abs(frame.width - page.frame.width) > 0.5 {
        page.isPlacing = true
        page.turnedAt = .now
      }
      page.frame = frame
      scrollToPlace()
    }
    .onAppear { scrollToPlace() }
  }

  private func scrollToPlace() {
    guard page.isPlacing, place.y > 0, page.frame.length > 0 else { return }
    // At another width the place is a share of the length. Once the cards have
    // laid out it stays put, or every card that grows would move the list.
    guard abs(place.width - page.frame.width) <= 0.5
      || page.turnedAt.duration(to: .now) < .seconds(1) else { return }
    page.link.scroll(toContentY: place.y(width: page.frame.width, length: page.frame.length))
  }
}
