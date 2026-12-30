import SwiftUI
import UIKit

private let adeAccent = ADEColor.accent

private enum RootTab: String, Hashable, CaseIterable, Identifiable {
  case work
  case lanes
  case prs
  case files
  case cto

  var id: Self { self }

  var title: String {
    switch self {
    case .work: return "Work"
    case .lanes: return "Lanes"
    case .prs: return "PRs"
    case .files: return "Files"
    // The Scouts tab (code keeps `cto`: saved selections and deep links name it).
    case .cto: return Brand.botsTabLabel
    }
  }

  var symbol: String {
    switch self {
    case .work: return "terminal"
    case .lanes: return "square.stack.3d.up"
    case .prs: return "arrow.triangle.pull"
    case .files: return "doc.text"
    case .cto: return BotsIconArt.symbolToken
    }
  }

  /// The sync domain whose rows this tab lists. The Scouts tab lists nothing
  /// the machine's project services own, so it has none.
  var syncDomain: SyncDomain? {
    switch self {
    case .work: return .work
    case .lanes: return .lanes
    case .prs: return .prs
    case .files: return .files
    case .cto: return nil
    }
  }

  var analyticsScreen: ADEAnalyticsScreen {
    switch self {
    case .work: return .work
    case .lanes: return .lanes
    case .prs: return .pullRequests
    case .files: return .files
    case .cto: return .cto
    }
  }
}

/// Every value the root draws, presents or navigates from, out of
/// `SyncService`, the account, its projects and the scouts. `RootContentView`
/// re-renders for nothing else they publish, so a value its body reads (an
/// `.onChange` or `.task` key, a sheet's binding, a badge) must be here too.
/// Reads inside actions need no field.
private struct RootSyncInputs: Equatable {
  // Which root shows, and what covers it.
  let shouldShowProjectHub: Bool
  let tabsProject: RootTabsProject
  let projectHostContentMayBeStale: Bool
  let shouldShowProjectHostRecovery: Bool
  let accountConnectSuccessLabel: String?
  let accountPhase: AccountService.Phase
  // The tabs and their badges.
  let showsPullRequests: Bool
  let runningChatSessionCount: Int
  let scoutsBadge: Int
  // Deep links.
  let scoutsOpenRequestId: UUID?
  let linearIssueNavigationId: String?
  let filesNavigationId: String?
  let laneNavigationId: String?
  let workLaneNavigationId: String?
  let prNavigationId: String?
  // Sheets and panes.
  let settingsPresented: Bool
  let attentionDrawerPresented: Bool
  let linearPanePresented: Bool
  let cursorCloudPanePresented: Bool
  let cloudPanePresented: Bool
  let githubIssuesPanePresented: Bool
  let machineWakePresented: Bool

  @MainActor
  init(_ sync: SyncService) {
    shouldShowProjectHub = sync.shouldShowProjectHub
    tabsProject = RootTabsProject(sync)
    projectHostContentMayBeStale = sync.projectHostContentMayBeStale
    shouldShowProjectHostRecovery = sync.shouldShowProjectHostRecovery
    accountConnectSuccessLabel = sync.accountConnectSuccessLabel
    accountPhase = AccountService.shared.phase
    showsPullRequests = sync.projectSupportsPullRequests
    runningChatSessionCount = sync.runningChatSessionCount
    scoutsBadge = scoutsTabBadge(bots: .shared, sync: sync)
    scoutsOpenRequestId = BotsStore.shared.openRequest?.id
    linearIssueNavigationId = sync.requestedLinearIssueNavigation?.id
    filesNavigationId = sync.requestedFilesNavigation?.id
    laneNavigationId = sync.requestedLaneNavigation?.id
    workLaneNavigationId = sync.requestedWorkLaneNavigation?.id
    prNavigationId = sync.requestedPrNavigation?.id
    settingsPresented = sync.settingsPresented
    attentionDrawerPresented = sync.attentionDrawerPresented
    linearPanePresented = sync.linearPanePresented
    cursorCloudPanePresented = sync.cursorCloudPanePresented
    cloudPanePresented = sync.cloudPanePresented
    githubIssuesPanePresented = sync.githubIssuesPanePresented
    machineWakePresented = sync.pendingMachineWake != nil
  }
}

/// The app root: a thin shell that turns what the stores publish into
/// `RootSyncInputs`; the root behind it is a `SteadyView` on them (the Work
/// tab's pattern). Built in the publish's own update, never a turn later, so a
/// deep link's Hub close and tab change still land in one frame.
struct ContentView: View {
  /// `SyncService`, observed through the menu-safe publisher: every screen's
  /// menus sit under the root (see `SyncMenuSafePublisher`).
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @ObservedObject private var bots = BotsStore.shared
  @State private var steady = SteadyViewHolder<RootContentView>()

  var body: some View {
    let syncService = syncPublishes.service
    steady(RootContentView(syncService: syncService, inputs: RootSyncInputs(syncService)))
  }
}

/// Whose tabs the root shows, to tell the same project opened again from
/// another one.
private struct RootTabsProject: Equatable {
  let scope: String?
  let rootPath: String?
  let hostIdentity: String?

  @MainActor
  init(_ sync: SyncService) {
    scope = sync.openProjectScope
    rootPath = sync.activeProjectRootPath
    hostIdentity = sync.activeProjectHostIdentity
  }

  /// The same scope, or the same folder on the same computer under a new id.
  func isSamePlace(as other: RootTabsProject) -> Bool {
    if let scope, scope == other.scope { return true }
    guard let rootPath, let hostIdentity else { return false }
    return rootPath == other.rootPath && hostIdentity == other.hostIdentity
  }
}

/// Which tab tree is mounted. Kept by reference and read in the body that
/// draws it: the root must swap in the update that shows or leaves the Hub,
/// never a pass later.
@MainActor
private final class RootTabsMount {
  private var generation: Int?
  private var lastGeneration = 0
  private var project: RootTabsProject?
  private var hubWasShown = true

  /// The tree to mount, nil for none. The same number is the same tree, with
  /// everything it had open; a new one starts fresh.
  func update(hubShown: Bool, project next: RootTabsProject, canStayUnderHub: () -> Bool) -> Int? {
    let isSameProject = project?.isSamePlace(as: next) == true
    if hubShown {
      // Asked once, as the Hub comes up. A tree already under it stays until
      // the open project is another one.
      if generation != nil, !isSameProject || (!hubWasShown && !canStayUnderHub()) {
        generation = nil
      }
    } else {
      if generation == nil || (hubWasShown && !isSameProject) {
        lastGeneration += 1
        generation = lastGeneration
      }
      project = next
    }
    hubWasShown = hubShown
    return generation
  }
}

/// The project's tabs, and the Hub over them.
///
/// Once a project was opened, its tabs stay mounted under the Hub, so Home and
/// back keeps every tab's screen, scroll and search. Each tab reads as not
/// active meanwhile. The Hub is never kept under the tabs: it went on
/// rebuilding its cards while a Work chat scrolled.
private struct RootLayers<Hub: View, Tabs: View>: View {
  let hubShown: Bool
  let project: RootTabsProject
  let syncService: SyncService
  @ViewBuilder let hub: () -> Hub
  @ViewBuilder let tabs: () -> Tabs

  @Environment(\.duoLayout) private var duo
  @EnvironmentObject private var dictation: DictationController
  @State private var mount = RootTabsMount()

  var body: some View {
    let tree = mount.update(hubShown: hubShown, project: project, canStayUnderHub: canStayUnderHub)
    ZStack {
      if let tree {
        tabs()
          .id(tree)
          .opacity(hubShown ? 0 : 1)
          .allowsHitTesting(!hubShown)
          .accessibilityHidden(hubShown)
      }
      if hubShown {
        // No transition: SwiftUI drew all of the Hub again to animate it away.
        hub().transition(.identity)
      }
    }
    .onChange(of: hubShown) { _, shown in
      // The keyboard of a field on the tabs goes with them. On the next turn:
      // resigning inside the update that swaps the root re-enters it.
      guard shown, tree != nil else { return }
      DispatchQueue.main.async {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
      }
    }
  }

  /// False where the tabs must go as the Hub comes up.
  private func canStayUnderHub() -> Bool {
    // A Duo: iOS lays the toolbars of every mounted stack along the display's
    // edge, a hidden one's too (`DuoBarHandover`).
    if duo.hasFold || duo.hasSideRail { return false }
    // What ends when its screen disappears, which a covered one never does: an
    // open chat's stream and live cards, a device stream drawn at the window's
    // root, and the microphone, whose pill hides while its composer is shown.
    if !syncService.visibleChatSessionIds.isEmpty || LiveStage.shared.session != nil { return false }
    if dictation.isPresentingRecording || dictation.isFinishing { return false }
    // A sheet of a tab would stay up over the Hub.
    return !UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .contains { window in
        guard let presented = window.rootViewController?.presentedViewController else { return false }
        return !presented.isBeingDismissed
      }
  }
}

/// The Hub, with the update and privacy prompts above it in its flow, so its
/// bar starts below them. What shows is settled when the Hub comes up: a
/// version found while it is open waits for its next visit, so nothing pushes
/// the page down under a finger. The project's screens never show them.
private struct HubWithPrompts: View {
  @ObservedObject var advisor: AppUpdateAdvisor
  @State private var updateVersion: String?
  @State private var showsPrivacyNotice: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(advisor: AppUpdateAdvisor) {
    self.advisor = advisor
    _updateVersion = State(initialValue: advisor.isAvailableUpdateDismissed ? nil : advisor.availableVersion)
    _showsPrivacyNotice = State(initialValue: !PrivacyPolicyNotice.isSeen)
  }

  var body: some View {
    VStack(spacing: 0) {
      if updateVersion != nil || showsPrivacyNotice {
        prompts
      }
      HubScreen()
    }
  }

  private var prompts: some View {
    VStack(spacing: 8) {
      if let updateVersion {
        AppUpdateBanner(
          version: updateVersion,
          canUpdate: advisor.updateURL != nil,
          onUpdate: {
            guard let url = advisor.updateURL else { return }
            UIApplication.shared.open(url)
          },
          onLater: {
            advisor.dismissAvailableUpdate()
            close { self.updateVersion = nil }
          }
        )
        .transition(.move(edge: .top).combined(with: .opacity))
      }
      if showsPrivacyNotice {
        PrivacyPolicyNoticeBanner(
          onRead: {
            UIApplication.shared.open(PrivacyPolicyNotice.changesURL)
            closePrivacyNotice()
          },
          onClose: closePrivacyNotice
        )
        .transition(.move(edge: .top).combined(with: .opacity))
      }
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 8)
    .transition(.move(edge: .top).combined(with: .opacity))
  }

  private func closePrivacyNotice() {
    PrivacyPolicyNotice.markSeen()
    close { showsPrivacyNotice = false }
  }

  private func close(_ change: () -> Void) {
    withAnimation(rootBannerAnimation(reduceMotion: reduceMotion), change)
  }
}

/// One spring for what mounts at the top of the root (the connect toast, the
/// Hub's prompts). Reduce Motion keeps the change but drops the spring.
private func rootBannerAnimation(reduceMotion: Bool) -> Animation {
  reduceMotion ? .easeInOut(duration: 0.18) : .spring(response: 0.35, dampingFraction: 0.86)
}

/// Re-renders `content` on every (menu-safe) publish: for a sheet whose own
/// views read `SyncService` without observing it.
private struct SyncObservingContent<Content: View>: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  let content: (SyncService) -> Content

  init(@ViewBuilder content: @escaping (SyncService) -> Content) {
    self.content = content
  }

  var body: some View {
    content(syncPublishes.service)
  }
}

/// The access gate, observing the service itself: its credential state can
/// read the keychain, so the root's inputs never ask for it.
private struct RootAccessGate: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @EnvironmentObject private var accountService: AccountService
  let onContinue: () -> Void

  init(onContinue: @escaping () -> Void) {
    self.onContinue = onContinue
  }

  var body: some View {
    let syncService = syncPublishes.service
    let warmingCredentials = syncService.launchCredentialWarmupPending
    let credentialState: PairedHostCredentialState = warmingCredentials
      ? .notPaired
      : syncService.pairedHostCredentialState
    MobileAccessGateView(
      accountConfigured: accountService.isConfigured,
      accountLoading: accountService.phase == .loading || warmingCredentials,
      accountSignedIn: accountService.isSignedIn,
      hasPairedHost: credentialState.isUsable,
      credentialUnreadable: credentialState == .credentialUnreadable,
      onContinue: onContinue
    )
  }
}

private struct RootContentView: View, Equatable {
  /// Deliberately not observed: what the body reads from it is in `inputs`.
  let syncService: SyncService
  let inputs: RootSyncInputs

  nonisolated static func == (lhs: RootContentView, rhs: RootContentView) -> Bool {
    lhs.inputs == rhs.inputs && lhs.syncService === rhs.syncService
  }

  @EnvironmentObject private var appUpdateAdvisor: AppUpdateAdvisor
  private var showsPullRequests: Bool { inputs.showsPullRequests }
  @State private var selectedTab: RootTab = {
    let saved = UserDefaults.standard.string(forKey: "ade.navigation.lastRootTab")
    return saved.flatMap(RootTab.init(rawValue:)) ?? .work
  }()
  /// Seeded before the first frame: a phone that holds an account never shows
  /// the gate while its session is restored.
  @State private var mobileLaunchAccess = MobileLaunchAccessPolicy(
    storedOwner: AccountService.shared.openedAsStoredOwner
  )
  /// The result of the invite held at sign-in, shown over whatever screen the person landed on.
  @State private var inviteToast: ADEToastMessage?
  @SavedSetting("ade.colorScheme") private var colorSchemeRaw: String = ADEColorSchemeChoice.system.rawValue
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var colorSchemeChoice: ADEColorSchemeChoice {
    ADEColorSchemeChoice(rawValue: colorSchemeRaw) ?? .system
  }

  // Each part ends a chain of modifiers at a concrete View type. With
  // computed properties alone, Swift still decoded the entire nested type
  // on the main thread during the first render (ADE-IOS-49).
  private struct ChromePart: View {
    let root: () -> RootContentView
    var body: some View { root().rootWithChrome }
  }

  private struct ObservedPart: View {
    let root: () -> RootContentView
    var body: some View { root().observedRootContent }
  }

  private struct PresentedPart: View {
    let root: () -> RootContentView
    var body: some View { root().presentedRootContent }
  }

  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.rootBody)
    // The parts capture this render of the root. Keep their dynamic inputs
    // observed here so a change gives every part the updated root.
    let _ = mobileLaunchAccess.hasAccess
    let _ = selectedTab
    let _ = colorSchemeRaw
    let _ = reduceMotion
    let _ = appUpdateAdvisor
    ChromePart { self }
      // An invite held at sign-in (a `daex://invite` link, the sign-in sheet's box) is entered once signed in,
      // and tried again each time the app comes back to the front while one is still held (no answer before).
      .activeSceneTask(id: inputs.accountPhase == .signedIn) {
        guard inputs.accountPhase == .signedIn else { return }
        await syncService.redeemPendingInviteAfterSignIn()
        await syncService.announcePromoCode()
      }
      .onReceive(syncService.$signInInviteOutcome.dropFirst()) { outcome in
        if let outcome { inviteToast = .inviteAtSignIn(outcome) }
      }
      .adeToast($inviteToast, bottomInset: 66)
      // Every deep link below leaves the Hub and picks a tab. Both writes go in
      // ONE non-animated transaction (`landDeepLink`): taken separately and
      // animated, a tap showed the Hub cross-fading out, then the landing tab
      // settling, then whatever that tab pushes — the "flashing through
      // screens" a notification tap used to do. One transaction is one frame.
      .onChange(of: syncService.requestedLinearIssueNavigation?.id) { _, requestId in
        guard requestId != nil else { return }
        // A linear-issue deep link opens the global pane (it consumes the
        // request once presented). Only reached when a project is active — the
        // router bounces the link to the computer otherwise.
        landDeepLink { syncService.linearPanePresented = true }
      }
      .onChange(of: syncService.requestedFilesNavigation?.id) { _, requestId in
        guard requestId != nil else { return }
        landDeepLink(on: .files)
      }
      .onChange(of: syncService.requestedLaneNavigation?.id) { _, requestId in
        guard requestId != nil else { return }
        landDeepLink(on: .lanes)
      }
      .onChange(of: syncService.requestedWorkLaneNavigation?.id) { _, requestId in
        guard requestId != nil else { return }
        landDeepLink(on: .work)
      }
      .task(id: syncService.requestedPrNavigation?.id) {
        guard let request = syncService.requestedPrNavigation else { return }
        guard showsPullRequests else { landDeepLink(on: .work); return }
        // A PR link from a resting DAEX Cloud computer opens directly via
        // GitHub Direct without waking or prompting for the sleeping machine.
        if let key = request.accountMachineKey,
           syncService.isCloudMachineResting(accountMachineKey: key) {
          landDeepLink(on: .prs)
          return
        }
        guard await syncService.ensureAccountMachineForNavigation(
                request.accountMachineKey, prNavigationId: request.id
              ),
              syncService.requestedPrNavigation?.id == request.id else { return }
        landDeepLink(on: .prs)
      }
      // `daex://bot/<id>` with a project open: the Scouts tab (its list opens the scout).
      .onChange(of: inputs.scoutsOpenRequestId) { _, _ in openScoutsForLink() }
      .onAppear { openScoutsForLink() }
      .modifier(WorkSessionNavigationModifier(syncService: syncService, selectedTab: $selectedTab))
      // The inner display's edge bar carries the tabs (Views/Duo/DuoShell.swift):
      // this keeps its items, badges and selection in step with the root.
      .modifier(DuoAppNavigationSync(
        syncService: syncService,
        showsPullRequests: inputs.showsPullRequests,
        scoutsBadge: inputs.scoutsBadge,
        drawer: syncService.attentionDrawer,
        selectedTab: $selectedTab
      ))
      .duoAppNavigationRoot()
  }

  private func openScoutsForLink() {
    guard BotsStore.shared.openRequest?.target == .projectTab else { return }
    BotsStore.shared.openRequest = nil
    landDeepLink(on: .cto)
  }

  /// Leaves the Hub and lands on `tab`, in one update with no motion.
  ///
  /// The point is atomicity, not speed: `closeProjectHub()` swaps the root from
  /// the Hub to the tabs and the tab write moves the selection, so applied in
  /// two transactions (or in one that animates) the user watches the app travel
  /// to where the link pointed. `then` rides along for a link that also opens
  /// a pane.
  private func landDeepLink(on tab: RootTab? = nil, then extra: () -> Void = {}) {
    adeWithoutAnimation {
      syncService.closeProjectHub()
      if let tab, selectedTab != tab { selectedTab = tab }
      extra()
    }
  }

  private var rootWithChrome: some View {
    ObservedPart { self }
      // Settings, Activity and Linear: the phone's sheets, or on the Duo's
      // inner display a two-column window, an inspector column and a
      // three-pane window (Views/Duo/DuoWindows.swift).
      .modifier(DuoWindowPresentations(syncService: syncService, appUpdateAdvisor: appUpdateAdvisor))
      // A cloud lane's delete and its computer's page, asked from any tab.
      .cloudLaneActionsHost()
      // A lane's share sheet, asked from a lane menu, a lane page or a chat header.
      .laneShareSheetHost()
      // A share link or invite opened as a guest, the open shared lane, and
      // "<Owner> let you in"; reads the sharing directory on sign-in and foreground.
      .laneShareGuestHost()
      .sheet(isPresented: Brand.grokBuildCloudVisible ? syncService.bindings.cursorCloudPanePresented : .constant(false), onDismiss: { Self.rootSheetDismissed("cursor-cloud") }) {
        CursorCloudPaneSheet(syncService: syncService)
          .environmentObject(syncService)
          .voiceCallPillOnTop()
          .laneShareRootSheet("cursor-cloud")
      }
      .sheet(isPresented: syncService.bindings.cloudPanePresented, onDismiss: { Self.rootSheetDismissed("cloud") }) {
        // Its cards read the service (an invite link opened while it shows,
        // a requested section, what the computer allows) without observing it.
        SyncObservingContent { CloudPaneSheet(syncService: $0) }
          .environmentObject(syncService)
          .voiceCallPillOnTop()
          .laneShareRootSheet("cloud")
      }
      .sheet(isPresented: syncService.bindings.githubIssuesPanePresented, onDismiss: { Self.rootSheetDismissed("github-issues") }) {
        GitHubIssuesPaneSheet(syncService: syncService)
          .environmentObject(syncService)
          .voiceCallPillOnTop()
          .laneShareRootSheet("github-issues")
      }
      // Presented rather than bound to the request itself: the card's stage
      // changes under a stable id as the wake runs, and `sheet(item:)` would
      // keep rendering the state the card was opened with.
      .sheet(isPresented: Binding(
        get: { syncService.pendingMachineWake != nil },
        set: { presented in
          guard !presented else { return }
          syncService.cancelPendingMachineWake()
        }
      ), onDismiss: { Self.rootSheetDismissed("machine-wake") }) {
        MachineWakeCard()
          .environmentObject(syncService)
          .laneShareRootSheet("machine-wake")
      }
  }

  /// A root sheet has fully closed: a guest link or lane waiting on it presents now.
  @MainActor private static func rootSheetDismissed(_ name: String) {
    LaneShareGuestPresenter.shared.rootSheetDismissed(name)
  }

  @ViewBuilder
  private var rootContent: some View {
    if !hasMobileAccess {
      RootAccessGate {
        mobileLaunchAccess.grantAccess()
        if syncService.hasPairedHost, syncService.presentedConnectionState.isHostUnreachable {
          Task { await syncService.reconnectIfPossible(userInitiated: true) }
        }
      }
    } else {
      // The hub is the home screen: all projects open and ready. Opening a
      // project shows its tabs. Losing access unmounts both.
      RootLayers(hubShown: inputs.shouldShowProjectHub, project: inputs.tabsProject, syncService: syncService) {
        HubWithPrompts(advisor: appUpdateAdvisor)
      } tabs: {
        rootTabs
      }
    }
  }

  private var presentedRootContent: some View {
    // A running call sits above the app in its flow while it shows, so every
    // page (its navigation bar, and a chat's floating header that reaches into
    // the top safe area) starts below it instead of under it.
    VStack(spacing: 0) {
      VoiceCallPill()
      rootContent
        // Global capture popup. Sits just below the notch on every tab, stays in
        // sync with the composer's pill (both observe the same global
        // DictationController), and lets you Done/Cancel from anywhere.
        .safeAreaInset(edge: .top, spacing: 0) {
          GlobalDictationPill()
        }
    }
      .tint(adeAccent)
      .adeScreenBackground()
      .adeNavigationGlass()
      .adeInspectorHost()
      .overlay(alignment: .top) {
        // A toast that goes by itself: drawn over the page.
        VStack(spacing: 8) {
          if let label = syncService.accountConnectSuccessLabel {
            AccountConnectStatusToast(label: label)
              .transition(.move(edge: .top).combined(with: .opacity))
          }
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .animation(rootBannerAnimation(reduceMotion: reduceMotion), value: syncService.accountConnectSuccessLabel)
      }
      .preferredColorScheme(colorSchemeChoice.preferredColorScheme)
      .sensoryFeedback(.selection, trigger: selectedTab)
      .environmentObject(syncService.attentionDrawer)
      // The sidebar's one writable signal, for a pane that needs the whole
      // inner display (a Work chat with its tools pane open). The shared
      // instance is what makes it reachable from any tab without threading it
      // through every view: a pane can either read this environment object or
      // call `DuoShellChrome.shared` directly.
      .environmentObject(DuoShellChrome.shared)
  }

  private var observedRootContent: some View {
    PresentedPart { self }
      .onAppear {
        mobileLaunchAccess.observeInitialAccountPhase(inputs.accountPhase)
        captureCurrentRootScreen()
      }
      .onChange(of: hasMobileAccess) { _, hasAccess in
        guard hasAccess else { return }
        captureCurrentRootScreen()
      }
      .onChange(of: inputs.accountPhase) { _, phase in
        mobileLaunchAccess.observeInitialAccountPhase(phase)
      }
      .onChange(of: selectedTab) { _, _ in
        UserDefaults.standard.set(selectedTab.rawValue, forKey: "ade.navigation.lastRootTab")
        captureCurrentRootScreen()
      }
      .onChange(of: syncService.shouldShowProjectHub) { _, _ in
        captureCurrentRootScreen()
      }
      .onChange(of: syncService.settingsPresented) { _, isPresented in
        guard isPresented else { return }
        ProductAnalytics.shared.captureScreen(.settings)
      }
      .onChange(of: syncService.attentionDrawerPresented) { _, isPresented in
        guard isPresented else { return }
        ProductAnalytics.shared.captureScreen(.attentionDrawer)
      }
      .onChange(of: syncService.linearPanePresented) { _, isPresented in
        guard isPresented else { return }
        ProductAnalytics.shared.captureScreen(.linear)
      }
  }

  private var hasMobileAccess: Bool {
    mobileLaunchAccess.hasAccess
  }

  private func captureCurrentRootScreen() {
    guard hasMobileAccess else { return }
    ProductAnalytics.shared.captureScreen(
      syncService.shouldShowProjectHub ? .hub : selectedTab.analyticsScreen
    )
  }

  /// Under the Hub no tab is active, as if another one were selected.
  private func isActive(_ tab: RootTab) -> Bool {
    selectedTab == tab && !inputs.shouldShowProjectHub
  }

  private var rootTabs: some View {
    // The same five tabs on every display: the bottom bar as always on a phone;
    // on the Duo's inner display each tab hides the bar and the edge bar carries
    // the tabs instead (see Views/Duo/DuoShell.swift).
    DuoAdaptableTabShell(selection: Binding(get: {
      selectedTab == .prs && !showsPullRequests ? .work : selectedTab
    }, set: { selectedTab = $0 })) {
      workTab
      lanesTab
      if showsPullRequests { prsTab }
      filesTab
      ctoTab
    }
    // Again when the PRs tab comes or goes: iOS makes the tabs anew.
    .modifier(TabsBuiltAhead(tabs: RootTab.allCases.filter { $0 != .prs || showsPullRequests }) { tab in
      opensOnPage(tab)
    })
    .onChange(of: showsPullRequests, initial: true) { _, visible in
      if !visible && selectedTab == .prs { selectedTab = .work }
    }
    .overlay {
      WorkspaceProjectOfflineGate()
    }
    .overlay {
      if syncService.shouldShowProjectHostRecovery {
        ProjectHostRecoveryScreen()
          .environmentObject(syncService)
      }
    }
    // Over everything on this machine's tabs while its ADE is below its
    // track's minimum. Other machines, the Hub and Settings stay reachable.
    .overlay {
      WorkspaceMachineUpdateGate()
    }
  }

  /// The tab was left on a page over its list, and would open on that.
  private func opensOnPage(_ tab: RootTab) -> Bool {
    switch tab {
    case .work: WorkLaunchChat.isWaiting(syncService)
    case .lanes: LanesRootModel.opensOnPage(syncService)
    case .prs: PrsListModel.opensOnPage(syncService)
    case .files: FilesBrowserModel.opensOnPage(syncService)
    case .cto: ScoutsPlace.tabOpensOnPage
    }
  }

  // The root tabs are declared with `Tab`, the API Apple's adaptable sidebar
  // needs: `.tabItem` inside a `.sidebarAdaptable` tab view silently drops the
  // sidebar. The compact bar these draw is the same bar as before — same order,
  // same labels, same badges — and the CTO mark stays the same asset.
  private var workTab: some TabContent<RootTab> {
    Tab(value: RootTab.work) {
      WorkTab()
        .duoLayoutOfTab(isActive: isActive(.work), turn: 0)
        .environment(\.tabIsActive, isActive(.work))
        .modifier(rootTabChrome(.work))
    } label: {
      Label("Work", systemImage: "terminal")
    }
    // The phone's bar keeps its running count; the inner display's edge bar
    // counts what needs the user (`DuoAppNavigationSync`).
    .badge(syncService.runningChatSessionCount)
  }

  private var lanesTab: some TabContent<RootTab> {
    Tab(value: RootTab.lanes) {
      LanesTabShell(isActive: isActive(.lanes))
        .duoLayoutOfTab(isActive: isActive(.lanes), turn: 1)
        .environment(\.tabIsActive, isActive(.lanes))
        .modifier(rootTabChrome(.lanes))
    } label: {
      Label("Lanes", systemImage: "square.stack.3d.up")
    }
  }

  private var prsTab: some TabContent<RootTab> {
    Tab(value: RootTab.prs) {
      PRsTabShell(isActive: isActive(.prs))
        .duoLayoutOfTab(isActive: isActive(.prs), turn: 2)
        .environment(\.tabIsActive, isActive(.prs))
        .modifier(rootTabChrome(.prs))
    } label: {
      Label("PRs", systemImage: "arrow.triangle.pull")
    }
  }

  private var filesTab: some TabContent<RootTab> {
    Tab(value: RootTab.files) {
      FilesRootScreen()
        .duoLayoutOfTab(isActive: isActive(.files), turn: 3)
        .environment(\.tabIsActive, isActive(.files))
        .modifier(rootTabChrome(.files))
    } label: {
      Label("Files", systemImage: "doc.text")
    }
  }

  /// The Scouts tab: every scout, then the plain project-less chats.
  private var ctoTab: some TabContent<RootTab> {
    let badgeCount = inputs.scoutsBadge
    return Tab(value: RootTab.cto) {
      ScoutsRoot(isActive: isActive(.cto))
        .duoLayoutOfTab(isActive: isActive(.cto), turn: 4)
        .environment(\.tabIsActive, isActive(.cto))
        .modifier(rootTabChrome(.cto))
    } label: {
      Label { Text(Brand.botsTabLabel) } icon: { Image(uiImage: BotsIconArt.cluster(size: 16)) }
    }
    // Scouts with "needs you" or an unread reply (mute drops only unread).
    .badge(badgeCount)
    // The badge is not part of what VoiceOver reads. It counts unread
    // replies too, so it says "need attention", not "need you".
    .accessibilityLabel(
      badgeCount > 0
        ? "\(Brand.botsTabLabel), \(badgeCount) need attention"
        : Brand.botsTabLabel
    )
  }

  private func rootTabChrome(_ tab: RootTab) -> RootTabChromeModifier {
    RootTabChromeModifier(
      hostIsStarting: inputs.projectHostContentMayBeStale,
      staleContentNoun: tab.syncDomain?.contentNoun,
      showsPullRequests: inputs.showsPullRequests,
      syncService: syncService
    )
  }
}

/// Up while this machine's project services are still starting. The tab under
/// it keeps its cached rows, so this pill is what says the machine is not
/// answering yet and that the rows may be old, and offers the same retry the
/// recovery screen runs. It floats: a strip in the page's flow moved every
/// tab, and an open chat, down and back up.
private struct ProjectHostStartingPill: View {
  /// What the rows under the pill are. `nil` on tabs that show nothing this
  /// machine's project services own.
  let staleContentNoun: String?
  let onRetry: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      ProgressView()
        .controlSize(.small)
      VStack(alignment: .leading, spacing: 1) {
        Text("Still starting this project's services")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        if let staleContentNoun {
          Text("These \(staleContentNoun) may be out of date")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .accessibilityElement(children: .combine)
      Button("Retry", action: onRetry)
        .buttonStyle(.plain)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
    .padding(.leading, 16)
    .padding(.trailing, 8)
    .background(ADEColor.cardBackground.opacity(0.92), in: Capsule())
    .glassEffect()
    .overlay(Capsule().stroke(ADEColor.border.opacity(0.6), lineWidth: 0.75))
    .shadow(color: .black.opacity(0.18), radius: 14, y: 6)
    .accessibilityElement(children: .contain)
  }
}

struct AccountConnectStatusToast: View {
  let label: String

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "checkmark.circle.fill")
        .foregroundStyle(ADEColor.success)
      Text(label)
        .font(.system(.footnote, design: .rounded).weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(ADEColor.cardBackground.opacity(0.92), in: Capsule())
    .glassEffect()
    .overlay(Capsule().stroke(ADEColor.success.opacity(0.3), lineWidth: 0.75))
    .shadow(color: .black.opacity(0.18), radius: 14, y: 6)
    .accessibilityElement(children: .combine)
  }
}

/// The privacy policy version this phone last told the person about, and the
/// link to the policy's list of changes. `version` is the policy's "Last updated" date (with `.2`, `.3` for a later change on the same date); change it with
/// `PRIVACY_POLICY_VERSION` (`apps/desktop/src/shared/legalLinks.ts`) so the
/// notice shows once again. Per device: a notice, not a consent.
enum PrivacyPolicyNotice {
  static let version = "2026-12-29"
  static let changesURL = URL(string: "https://daex.dev/privacy#changes")!
  static let seenVersionKey = "ade.privacyPolicyNotice.seenVersion"

  static var isSeen: Bool {
    UserDefaults.standard.string(forKey: seenVersionKey) == version
  }

  static func markSeen() {
    UserDefaults.standard.set(version, forKey: seenVersionKey)
  }
}

/// "We updated our Privacy Policy", once per policy version. Any answer counts
/// as seen. It sends no analytics event.
private struct PrivacyPolicyNoticeBanner: View {
  let onRead: () -> Void
  let onClose: () -> Void

  var body: some View {
    TopPromptBanner(
      systemImage: "checkmark.shield.fill",
      title: "We updated our Privacy Policy",
      detail: "\(Brand.name) Free Models now start on in most of the US, and Antigravity sign-ins stay on each computer. See all changes.",
      secondary: .init(title: "OK", accessibilityLabel: "Close the privacy policy notice", identifier: "privacy-notice-ok", action: onClose),
      primary: .init(title: "Read", accessibilityLabel: "Read what changed in the Privacy Policy", identifier: "privacy-notice-read", action: onRead)
    )
  }
}

private struct AppUpdateBanner: View {
  let version: String
  let canUpdate: Bool
  let onUpdate: () -> Void
  let onLater: () -> Void

  var body: some View {
    TopPromptBanner(
      systemImage: "arrow.down.circle.fill",
      title: "\(Brand.name) \(version) is available",
      secondary: .init(title: "Later", action: onLater),
      primary: .init(title: "Update", isEnabled: canUpdate, action: onUpdate)
    )
  }
}

/// The look of a prompt above the Hub: an icon, a title with an
/// optional detail line, a text button and a capsule button.
private struct TopPromptBanner: View {
  struct Action {
    let title: String
    var accessibilityLabel: String? = nil
    var identifier: String? = nil
    var isEnabled = true
    let action: () -> Void
  }

  let systemImage: String
  let title: String
  var detail: String? = nil
  let secondary: Action
  let primary: Action

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: systemImage)
        .foregroundStyle(ADEColor.purpleAccent)

      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(.footnote, design: .rounded).weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          // Two lines rather than one: at accessibility text sizes a single
          // scaled line drops the part the banner exists to state.
          .lineLimit(2)
        if let detail {
          Text(detail)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(3)
        }
      }
      .minimumScaleFactor(0.8)

      Spacer(minLength: 0)

      // Both actions carry a 44pt hit area. The text button draws nothing but
      // text, so without an explicit frame its target was the glyph box alone.
      Button(secondary.title, action: secondary.action)
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .buttonStyle(.plain)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityLabel(secondary.accessibilityLabel ?? secondary.title)
        .accessibilityIdentifier(secondary.identifier ?? "")

      Button(primary.title, action: primary.action)
        .font(.caption.weight(.semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(ADEColor.purpleAccent, in: Capsule())
        .buttonStyle(.plain)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .disabled(!primary.isEnabled)
        .opacity(primary.isEnabled ? 1 : 0.45)
        .accessibilityLabel(primary.accessibilityLabel ?? primary.title)
        .accessibilityIdentifier(primary.identifier ?? "")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .background(ADEColor.cardBackground.opacity(0.94), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .glassEffect()
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(ADEColor.purpleAccent.opacity(0.28), lineWidth: 0.75)
    )
    .shadow(color: .black.opacity(0.16), radius: 12, y: 5)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(title)
  }
}

/// Feeds the inner display's edge bar: Home, the five tabs with the counts
/// that matter there (what needs you on Work, a waiting CTO), and the two
/// windows the phone opens from its top bar. Selecting routes the way the
/// phone's own controls do. Only the outer display shows the tab bar, so this
/// is inert there (`DuoAppTabsToolbar` draws nothing in compact).
/// The Scouts tab's count: scouts with "needs you" or an unread reply, and
/// the open project's CTO while it waits on the person without a scout
/// record that already says so.
@MainActor
private func scoutsTabBadge(bots: BotsStore, sync: SyncService) -> Int {
  var count = bots.attentionCount
  if sync.ctoAttention.isAwaitingInput {
    let ctoNeedsYou = sync.activeProjectCtoBotId.flatMap { bots.bot($0) }?.badges.needsYou == true
    if !ctoNeedsYou { count += 1 }
  }
  return count
}

private struct DuoAppNavigationSync: ViewModifier {
  let syncService: SyncService
  let showsPullRequests: Bool
  let scoutsBadge: Int
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject var drawer: ActivityDrawerModel
  @Binding var selectedTab: RootTab

  private var items: [DuoAppTabItem] {
    // An account project with no computer's copy open yet has its tabs too.
    let hasProject = syncService.activeProjectId != nil || syncService.activeAccountProjectSummary != nil
    var items = [DuoAppTabItem(id: "home", title: "Home", systemImage: "house", role: .home)]
    for tab in RootTab.allCases where tab != .prs || showsPullRequests {
      var item = DuoAppTabItem(
        id: tab.rawValue,
        title: tab.title,
        systemImage: tab.symbol,
        assetImage: nil,
        isEnabled: hasProject
      )
      switch tab {
      case .work:
        item.badge = syncService.awaitingInputSessionsCount
        item.badgeNoun = "need you"
      case .cto:
        item.badge = scoutsBadge
        // It counts unread replies too, so not "need you".
        item.badgeNoun = "need attention"
      default:
        break
      }
      items.append(item)
    }
    items.append(DuoAppTabItem(
      id: "activity", title: "Activity", systemImage: "bell",
      badge: drawer.unreadCount, role: .utility, badgeNoun: "need you"
    ))
    items.append(DuoAppTabItem(id: "settings", title: "Settings", systemImage: "gearshape", role: .utility))
    return items
  }

  private var selectedId: String {
    syncService.shouldShowProjectHub ? "home" : selectedTab.rawValue
  }

  func body(content: Content) -> some View {
    content
      .onChange(of: items, initial: true) { _, _ in configure() }
      .onChange(of: selectedId) { _, _ in configure() }
  }

  private func configure() {
    DuoAppNavigation.shared.configure(items: items, selectedId: selectedId) { [syncService, $selectedTab] id in
      switch id {
      case "home":
        syncService.showProjectHub()
      case "activity":
        syncService.attentionDrawerPresented = true
      case "settings":
        syncService.settingsPresented = true
      default:
        guard let tab = RootTab(rawValue: id) else { return }
        syncService.closeProjectHub()
        if $selectedTab.wrappedValue != tab { $selectedTab.wrappedValue = tab }
      }
    }
  }
}

/// The root tab bar is hidden while a tab shows a detail screen. The tab's own
/// content asks for it with `.adeRootTabBarHidden()` (a chat, a new chat, a
/// file detail, a terminal); this reads that preference at the tab root and
/// applies the ONE visibility the native `TabView` honors, because a native
/// tab bar survives a push and would otherwise sit under a chat's composer.
/// `duo.isWide` also hides it on the inner display, where the edge bar carries
/// the tabs. The bottom bar follows `duo.isWide` alone: it holds the inner
/// display's tabs, and a detail screen hiding the tab bar must not bring it
/// up on a phone.
///
/// It also draws the "still starting" pill, over the tab and out of its layout:
/// above the tab bar, or under the header where a chat's prompt box can have
/// the bottom.
private struct RootTabChromeModifier: ViewModifier {
  let hostIsStarting: Bool
  let staleContentNoun: String?
  /// iOS makes the tabs anew when it changes, and shows the bar with them.
  let showsPullRequests: Bool
  /// Not a closure: a new one on each switch ran this for every tab.
  let syncService: SyncService

  @Environment(\.duoLayout) private var duo
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var detailHidesTabBar = false

  private var pillSitsAtTop: Bool { duo.isWide || detailHidesTabBar }

  func body(content: Content) -> some View {
    content
      .onPreferenceChange(ADERootTabBarHiddenPreferenceKey.self) { hidden in
        if detailHidesTabBar != hidden { detailHidesTabBar = hidden }
      }
      .toolbar(duo.isWide || detailHidesTabBar ? .hidden : .automatic, for: .tabBar)
      .background(
        RootTabBarHiddenAtOnce(isHidden: duo.isWide || detailHidesTabBar, tabs: showsPullRequests)
          .accessibilityHidden(true)
      )
      .toolbar(duo.isWide ? .automatic : .hidden, for: .bottomBar)
      .overlay(alignment: pillSitsAtTop ? .top : .bottom) {
        ZStack {
          if hostIsStarting {
            ProjectHostStartingPill(staleContentNoun: staleContentNoun, onRetry: {
              Task { await syncService.retryProjectHost() }
            })
              .transition(.opacity)
          }
        }
        .padding(.horizontal, 16)
        .padding(pillSitsAtTop ? .top : .bottom, pillSitsAtTop ? 60 : 12)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: hostIsStarting)
      }
  }
}

/// `.toolbar(.hidden, for: .tabBar)` reaches the native tab bar one update
/// after a tab first appears. In a launch those are the frames that fade in
/// from the launch screen: the bar shows, and the prompt box sits above it and
/// then drops. This hides the bar before the first layout; the toolbar
/// visibility on the same tab says the same from the next update on.
///
/// It hides it again after `tabs` changed: iOS shows the bar with the new tabs
/// and does not ask the open one again.
private struct RootTabBarHiddenAtOnce: UIViewRepresentable {
  let isHidden: Bool
  let tabs: Bool

  func makeUIView(context: Context) -> Probe {
    let probe = Probe()
    probe.isUserInteractionEnabled = false
    probe.hidesBar = isHidden
    probe.tabs = tabs
    return probe
  }

  func updateUIView(_ probe: Probe, context: Context) {
    probe.hidesBar = isHidden
    guard probe.tabs != tabs else { return }
    probe.tabs = tabs
    // After this update: iOS sets the new tabs at its end.
    DispatchQueue.main.async { probe.hideBarNow() }
  }

  final class Probe: UIView {
    var hidesBar = false
    var tabs = false

    override func didMoveToWindow() {
      super.didMoveToWindow()
      hideBarNow()
    }

    func hideBarNow() {
      guard window != nil, hidesBar else { return }
      var responder: UIResponder? = self
      while let current = responder, !(current is UIViewController) { responder = current.next }
      guard let bar = (responder as? UIViewController)?.tabBarController, !bar.isTabBarHidden else { return }
      bar.setTabBarHidden(true, animated: false)
    }
  }
}

/// Kept out of ContentView's already-long modifier chain so SwiftUI does not
/// have to infer the entire app root and the cold-start task in one expression.
private struct WorkSessionNavigationModifier: ViewModifier {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Binding var selectedTab: RootTab

  func body(content: Content) -> some View {
    // A task runs for a request a launch link left before this root mounted, as
    // well as for later ones; onChange alone misses the first value. The chat a
    // launch reopens is not a request (`takeRestoredWorkSessionId`).
    content.task(id: syncService.requestedWorkSessionNavigation?.id) {
      guard let request = syncService.requestedWorkSessionNavigation else { return }
      // Before anything that awaits: fold the chat's transcript in from disk
      // now, so it overlaps the machine check, the root swap and the tab
      // change instead of starting when the destination mounts. A warm engine
      // is what lets the thread paint its bottom rows on its first frame.
      // Only with a project open, where the chat's scope — and so its engine's
      // key — is the one the destination will attach to.
      if syncService.activeProjectId != nil,
         let key = syncService.chatThreadKey(for: request.sessionId) {
        syncService.chatThreadRegistry.model(for: key)
      }
      // A chat another live machine already streams opens in the Hub through
      // that machine's roster connection: no workspace change, no socket teardown.
      if request.origin == .external, syncService.fleetChatTarget(for: request) != nil {
        adeWithoutAnimation { syncService.showProjectHub() }
        return
      }
      // A resting DAEX Cloud chat opens directly from its saved copy without
      // prompting to wake its computer.
      if let ownerKey = syncService.navigationMachineKey(
        rawMachineKey: request.accountMachineKey,
        sessionId: request.ownerResolutionSessionId
      ), syncService.isCloudMachineResting(accountMachineKey: ownerKey) {
        if let saved = syncService.cloudSavedChats.first(where: {
          $0.chatId == request.sessionId && $0.machineKey.lowercased() == ownerKey.lowercased()
        }), let laneId = saved.laneId {
          let expectedLaneId = workRemoteLaneId(
            machineKey: syncService.cloudFleetKey(accountMachineKey: saved.machineKey),
            laneId: laneId
          )
          if request.laneId != expectedLaneId {
            KeptCloudLane.openChat(saved, laneId: laneId, sync: syncService)
            return
          }
        }
        adeWithoutAnimation {
          syncService.closeProjectHub()
          if selectedTab != .work { selectedTab = .work }
        }
        return
      }
      // The session id is what lets the guard recover the owning machine of a
      // link that names none — every widget link minted by an already-installed
      // build is one of those. Only an externally-minted request offers it: an
      // in-app one is already on its machine, and resolving an owner there
      // could turn a tap into a machine transition.
      let reached = await syncService.ensureAccountMachineForNavigation(for: request)
      guard syncService.requestedWorkSessionNavigation?.id == request.id else { return }
      guard reached else {
        // The owner is offline, unknown, or the user said "Not now" to Wake &
        // open. An outside tap must still land somewhere: the Hub, with why.
        if request.origin == .external {
          adeWithoutAnimation {
            syncService.landOnHub(notice: syncService.unresolvedNavigationNotice(for: request))
          }
        }
        return
      }
      // A scoped or roster-resolved session may belong to any project. Keep
      // the machine-wide Hub mounted so it can activate and hydrate the target.
      if syncService.navigationDestination(request) == .hub {
        adeWithoutAnimation {
          if request.origin == .external, syncService.connectionState == .connected,
             !syncService.listsChat(of: request) {
            syncService.landOnHub(notice: syncService.unresolvedNavigationNotice(for: request))
          } else {
            syncService.showProjectHub()
          }
        }
        return
      }
      // One transaction, no motion: the root leaves the Hub and the Work tab
      // becomes the selection together, so the Work list is never a screen the
      // user watches on the way to the chat.
      adeWithoutAnimation {
        syncService.closeProjectHub()
        if selectedTab != .work {
          selectedTab = .work
        }
      }
    }
  }
}

// MARK: - Work that waits for the app to be in front

extension View {
  /// `.task(id:)` for work that runs only while the app is active: it starts
  /// again on each return and is cancelled when the app leaves.
  func activeSceneTask<Key: Equatable>(
    id key: Key, _ action: @escaping @MainActor () async -> Void
  ) -> some View {
    modifier(ActiveSceneTask(key: key, action: action))
  }
}

/// Reads the scene phase itself: read in the body of the root or the Hub, each
/// step of it drew that whole screen again.
private struct ActiveSceneTask<Key: Equatable>: ViewModifier {
  let key: Key
  let action: @MainActor () async -> Void
  @Environment(\.scenePhase) private var scenePhase

  private struct TaskID: Equatable {
    let key: Key
    let isActive: Bool
  }

  func body(content: Content) -> some View {
    let isActive = scenePhase == .active
    content.task(id: TaskID(key: key, isActive: isActive)) {
      if isActive { await action() }
    }
  }
}

/// Makes Work when its tab first opens, not with the tab bar: Work's init takes
/// the chat it reopens (`WorkLaunchChat`), and the app can start on another tab.
private struct WorkTab: View {
  var body: some View { WorkRootScreen() }
}
