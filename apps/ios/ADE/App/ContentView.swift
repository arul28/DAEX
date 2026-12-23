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

/// Every `SyncService` value the root draws, presents or navigates from.
/// `RootContentView` re-renders for nothing else the service publishes, so a
/// value its body reads (an `.onChange` or `.task` key, a sheet's binding, a
/// badge) must be here too. Reads inside actions need no field.
private struct RootSyncInputs: Equatable {
  // Which root shows, and what covers it.
  let shouldShowProjectHub: Bool
  let projectHostContentMayBeStale: Bool
  let shouldShowProjectHostRecovery: Bool
  let accountConnectSuccessLabel: String?
  // Tab badges.
  let runningChatSessionCount: Int
  let ctoIsAwaitingInput: Bool
  /// Read by the Scouts badge only while the CTO waits (`scoutsTabBadge`).
  let awaitingCtoBotId: String?
  // Deep links.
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
    projectHostContentMayBeStale = sync.projectHostContentMayBeStale
    shouldShowProjectHostRecovery = sync.shouldShowProjectHostRecovery
    accountConnectSuccessLabel = sync.accountConnectSuccessLabel
    runningChatSessionCount = sync.runningChatSessionCount
    let ctoWaits = sync.ctoAttention.isAwaitingInput
    ctoIsAwaitingInput = ctoWaits
    awaitingCtoBotId = ctoWaits ? sync.activeProjectCtoBotId : nil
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

/// The app root: a thin shell that turns `SyncService`'s publishes into
/// `RootSyncInputs`; the root behind it is `.equatable()` on them (the Work
/// tab's pattern). Built in the publish's own update, never a turn later, so a
/// deep link's Hub close and tab change still land in one frame.
struct ContentView: View {
  /// `SyncService`, observed through the menu-safe publisher: every screen's
  /// menus sit under the root (see `SyncMenuSafePublisher`).
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  var body: some View {
    let syncService = syncPublishes.service
    RootContentView(syncService: syncService, inputs: RootSyncInputs(syncService))
      .equatable()
  }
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
  @ObservedObject private var bots = BotsStore.shared
  /// Deliberately not observed: what the body reads from it is in `inputs`.
  let syncService: SyncService
  let inputs: RootSyncInputs

  nonisolated static func == (lhs: RootContentView, rhs: RootContentView) -> Bool {
    lhs.inputs == rhs.inputs && lhs.syncService === rhs.syncService
  }

  @EnvironmentObject private var accountService: AccountService
  @EnvironmentObject private var appUpdateAdvisor: AppUpdateAdvisor
  @ObservedObject private var projectDirectory = AccountProjectStore.shared
  private var showsPullRequests: Bool {
    if let project = syncService.activeAccountProjectForCloud {
      return (projectDirectory.liveProjects.first { $0.id == project.id } ?? project).isGitHub
    }
    return syncService.projectSupportsPullRequests
  }
  @State private var selectedTab: RootTab = {
    let saved = UserDefaults.standard.string(forKey: "ade.navigation.lastRootTab")
    return saved.flatMap(RootTab.init(rawValue:)) ?? .work
  }()
  @State private var mobileLaunchAccess = MobileLaunchAccessPolicy()
  /// The result of the invite held at sign-in, shown over whatever screen the person landed on.
  @State private var inviteToast: ADEToastMessage?
  /// The privacy policy version this phone last told the person about. A
  /// sign-in that showed the agree line writes it too (`PrivacyPolicyNotice`).
  @AppStorage(PrivacyPolicyNotice.seenVersionKey) private var privacySeenVersion = ""
  @AppStorage("ade.colorScheme") private var colorSchemeRaw: String = ADEColorSchemeChoice.system.rawValue
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  /// One spring for the top banner stack (connect toast + update banner), so
  /// the two cannot slide at different speeds when they overlap. Reduce Motion
  /// keeps the mount/unmount but drops the spring.
  private var topBannerAnimation: Animation {
    reduceMotion ? .easeInOut(duration: 0.18) : .spring(response: 0.35, dampingFraction: 0.86)
  }

  /// Everything that can mount, swap, or dismiss a banner in the top stack,
  /// as one comparable value. Both banners carry a move+fade transition, so
  /// every one of these has to be animated — keying only the toast left the
  /// update banner to pop in and out with no transition at all.
  private struct TopBannerKey: Equatable {
    let connectLabel: String?
    let updateVersion: String?
    let updateDismissed: Bool
    let privacyNotice: Bool
  }

  private var topBannerKey: TopBannerKey {
    TopBannerKey(
      connectLabel: syncService.accountConnectSuccessLabel,
      updateVersion: appUpdateAdvisor.availableVersion,
      updateDismissed: appUpdateAdvisor.isAvailableUpdateDismissed,
      privacyNotice: showsPrivacyNotice
    )
  }

  /// Past the access gate only.
  private var showsPrivacyNotice: Bool {
    hasMobileAccess && privacySeenVersion != PrivacyPolicyNotice.version
  }

  private var colorSchemeChoice: ADEColorSchemeChoice {
    ADEColorSchemeChoice(rawValue: colorSchemeRaw) ?? .system
  }

  // Split the root into explicit `some View` stages. As one expression this
  // chain exceeds the Swift type-checker's budget; each stage stays bounded.
  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.rootBody)
    rootWithChrome
      // An invite held at sign-in (a `daex://invite` link, the sign-in sheet's box) is entered once signed in,
      // and tried again each time the app comes back to the front while one is still held (no answer before).
      .task(id: "\(accountService.isSignedIn):\(scenePhase == .active)") {
        guard accountService.isSignedIn, scenePhase == .active else { return }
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
      .onChange(of: bots.openRequest?.id) { _, _ in openScoutsForLink() }
      .onAppear { openScoutsForLink() }
      .modifier(WorkSessionNavigationModifier(syncService: syncService, selectedTab: $selectedTab))
      // The inner display's edge bar carries the tabs (Views/Duo/DuoShell.swift):
      // this keeps its items, badges and selection in step with the root.
      .modifier(DuoAppNavigationSync(
        syncService: syncService,
        drawer: syncService.attentionDrawer,
        selectedTab: $selectedTab
      ))
      .duoAppNavigationRoot()
  }

  private func openScoutsForLink() {
    guard bots.openRequest?.target == .projectTab else { return }
    bots.openRequest = nil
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
    observedRootContent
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
      .sheet(isPresented: syncService.bindings.cursorCloudPanePresented, onDismiss: { Self.rootSheetDismissed("cursor-cloud") }) {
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
    // The hub is the home screen: all projects open and ready. Opening a
    // project swaps to the detailed tab view. Keep these roots mutually
    // mounted: if the hub stays alive under the project tabs it continues
    // rebuilding roster cards while the user scrolls Work chat detail.
    if !hasMobileAccess {
      RootAccessGate {
        mobileLaunchAccess.grantAccess()
        if syncService.hasPairedHost, syncService.connectionState.isHostUnreachable {
          Task { await syncService.reconnectIfPossible(userInitiated: true) }
        }
      }
    } else if syncService.shouldShowProjectHub {
      HubScreen()
    } else {
      rootTabs
    }
  }

  private var presentedRootContent: some View {
    // The update and privacy prompts and a running call sit above the app in its flow
    // while they show, so every page (its navigation bar, and a chat's floating header
    // that reaches into the top safe area) starts below them instead of under them.
    VStack(spacing: 0) {
      topPrompts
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
        .animation(topBannerAnimation, value: topBannerKey)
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

  /// The update banner, then the privacy notice, in the page's flow.
  @ViewBuilder
  private var topPrompts: some View {
    let showsUpdate = appUpdateAdvisor.availableVersion != nil && !appUpdateAdvisor.isAvailableUpdateDismissed
    VStack(spacing: 8) {
      if showsUpdate, let version = appUpdateAdvisor.availableVersion {
        AppUpdateBanner(
          version: version,
          canUpdate: appUpdateAdvisor.updateURL != nil,
          onUpdate: openAppUpdate,
          onLater: appUpdateAdvisor.dismissAvailableUpdate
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
    .padding(.top, showsUpdate || showsPrivacyNotice ? 8 : 0)
    .padding(.bottom, showsUpdate || showsPrivacyNotice ? 8 : 0)
    // One key for every value that mounts a prompt, so each transition runs and a
    // prompt appearing doesn't drag an unrelated root change into the same spring.
    .animation(topBannerAnimation, value: topBannerKey)
  }

  private var observedRootContent: some View {
    presentedRootContent
      .onAppear {
        mobileLaunchAccess.observeInitialAccountPhase(accountService.phase)
        captureCurrentRootScreen()
      }
      .onChange(of: hasMobileAccess) { _, hasAccess in
        guard hasAccess else { return }
        captureCurrentRootScreen()
      }
      .onChange(of: accountService.phase) { _, phase in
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

  private func closePrivacyNotice() {
    PrivacyPolicyNotice.markSeen()
  }

  private func openAppUpdate() {
    guard let url = appUpdateAdvisor.updateURL else { return }
    UIApplication.shared.open(url)
  }

  private var rootTabs: some View {
    // The same five tabs on every display: the bottom bar as always on a phone;
    // on the Duo's inner display each tab hides the bar and the edge bar carries
    // the tabs instead (see Views/Duo/DuoShell.swift).
    DuoAdaptableTabShell(selection: Binding(get: {
      selectedTab == .prs && !showsPullRequests ? .work : selectedTab
    }, set: { selectedTab = $0 }), values: RootTab.allCases.filter { $0 != .prs || showsPullRequests }) {
      workTab
      lanesTab
      if showsPullRequests { prsTab }
      filesTab
      ctoTab
    }
    .onChange(of: showsPullRequests, initial: true) { _, visible in
      if !visible && selectedTab == .prs { selectedTab = .work }
    }
    .safeAreaInset(edge: .top, spacing: 0) {
      if syncService.projectHostContentMayBeStale {
        ProjectHostStartingBanner(
          syncService: syncService,
          staleContentNoun: selectedTab.syncDomain?.contentNoun
        )
      }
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
      FocusedMachineUpdateGate()
    }
  }

  // The root tabs are declared with `Tab`, the API Apple's adaptable sidebar
  // needs: `.tabItem` inside a `.sidebarAdaptable` tab view silently drops the
  // sidebar. The compact bar these draw is the same bar as before — same order,
  // same labels, same badges — and the CTO mark stays the same asset.
  private var workTab: some TabContent<RootTab> {
    Tab(value: RootTab.work) {
      WorkTabView(isActive: selectedTab == .work)
        .adeRootTabBarVisibility()
    } label: {
      Label("Work", systemImage: "terminal")
    }
    // The phone's bar keeps its running count; the inner display's edge bar
    // counts what needs the user (`DuoAppNavigationSync`).
    .badge(syncService.runningChatSessionCount)
  }

  private var lanesTab: some TabContent<RootTab> {
    Tab(value: RootTab.lanes) {
      LanesTabShell(isActive: selectedTab == .lanes)
        .adeRootTabBarVisibility()
    } label: {
      Label("Lanes", systemImage: "square.stack.3d.up")
    }
  }

  private var prsTab: some TabContent<RootTab> {
    Tab(value: RootTab.prs) {
      PRsTabShell(isActive: selectedTab == .prs)
        .adeRootTabBarVisibility()
    } label: {
      Label("PRs", systemImage: "arrow.triangle.pull")
    }
  }

  private var filesTab: some TabContent<RootTab> {
    Tab(value: RootTab.files) {
      FilesTabView(isActive: selectedTab == .files)
        .adeRootTabBarVisibility()
    } label: {
      Label("Files", systemImage: "doc.text")
    }
  }

  /// The Scouts tab: every scout, then the plain project-less chats.
  private var ctoTab: some TabContent<RootTab> {
    let badgeCount = scoutsTabBadge(bots: bots, sync: syncService)
    return Tab(value: RootTab.cto) {
      ScoutsRoot(isActive: selectedTab == .cto, onClose: { syncService.showProjectHub() })
      .adeRootTabBarVisibility()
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
}

/// Persistent while this machine's project services are still starting. The
/// tabs below keep their cached rows, so this banner is what says the machine
/// is not answering yet — and offers the same retry the recovery screen runs.
private struct ProjectHostStartingBanner: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  /// What the rows under this banner are, so the stale marker names them.
  /// `nil` on tabs that show nothing this machine's project services own.
  let staleContentNoun: String?

  var body: some View {
    VStack(spacing: 6) {
      HStack(spacing: 10) {
        ProgressView()
          .controlSize(.small)
        Text("Still starting this project's services…")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        Button("Retry") {
          Task { await syncService.retryProjectHost() }
        }
        .buttonStyle(.plain)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
      }
      // The cached rows stay on screen; this is the one place that says they
      // may be out of date, so no tab has to grow its own marker.
      if let staleContentNoun {
        ADEStaleContentMarker(noun: staleContentNoun)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity)
    .background(.ultraThinMaterial)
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
  static let version = "2026-12-22"
  static let changesURL = URL(string: "https://daex.dev/privacy#changes")!
  static let seenVersionKey = "ade.privacyPolicyNotice.seenVersion"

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
      detail: "It now lists everything \(Brand.name) collects and where it goes, and adds sponsored cards on the \(Brand.cloudName) Free plan.",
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

/// The look of a prompt in the top banner stack: an icon, a title with an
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
  @ObservedObject private var bots = BotsStore.shared
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject var drawer: ActivityDrawerModel
  @Binding var selectedTab: RootTab

  private var items: [DuoAppTabItem] {
    let hasProject = syncService.activeProjectId != nil
    var items = [DuoAppTabItem(id: "home", title: "Home", systemImage: "house", role: .home)]
    for tab in RootTab.allCases where tab != .prs || syncService.projectSupportsPullRequests {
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
        item.badge = scoutsTabBadge(bots: bots, sync: syncService)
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
private struct ADERootTabBarVisibilityModifier: ViewModifier {
  @Environment(\.duoLayout) private var duo
  @State private var detailHidesTabBar = false

  func body(content: Content) -> some View {
    content
      .onPreferenceChange(ADERootTabBarHiddenPreferenceKey.self) { hidden in
        if detailHidesTabBar != hidden { detailHidesTabBar = hidden }
      }
      .toolbar(duo.isWide || detailHidesTabBar ? .hidden : .automatic, for: .tabBar)
      .toolbar(duo.isWide ? .automatic : .hidden, for: .bottomBar)
  }
}

extension View {
  /// Apply once per root tab, on the tab's own content. See
  /// `ADERootTabBarVisibilityModifier`.
  func adeRootTabBarVisibility() -> some View {
    modifier(ADERootTabBarVisibilityModifier())
  }
}

/// Kept out of ContentView's already-long modifier chain so SwiftUI does not
/// have to infer the entire app root and the cold-start task in one expression.
private struct WorkSessionNavigationModifier: ViewModifier {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Binding var selectedTab: RootTab

  func body(content: Content) -> some View {
    // A task runs for an already-present cold-launch request as well as later
    // changes; onChange alone misses the initial value before this root mounts.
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
      // that machine's roster connection: no focus switch, no socket teardown.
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
      // build is one of those. Only an externally-minted request offers it:
      // this task also runs for the cold-launch restore, and resolving an owner
      // there would turn a plain launch into a machine transition.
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
        adeWithoutAnimation { syncService.showProjectHub() }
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
