import Combine
import SwiftUI
import UIKit

/// View of one Work tool running on the user's Mac: the browser, App Control,
/// or the lane's Mac Desktop. Each lane tool chip opens its own tool; the Apple
/// device has its own full-screen viewer and no sheet.
///
/// The browser is live on the stage (`stage`): the watched tab edge to edge,
/// and a finger drives it after Take over. A tab can be closed (its ×, with a
/// few seconds to undo before the close is sent), and a lane's dev server can
/// be opened in a background desktop tab and watched. For a computer that
/// serves no picture of a tab, and for App Control and Mac Desktop hosts
/// without their live streams, the sheet lists what it knows.
///
/// Refresh is a poll, not a subscription. The brain has no generic named-event
/// channel to the phone — its push surface is cr-sqlite changesets and this
/// state is deliberately not table-backed (see `workToolsStateService`) — so
/// the sheet polls while it is open and stops the moment it closes.
struct WorkToolsSheet: View {
  /// The one tool the sheet shows.
  enum Tool: Equatable {
    case browser
    case appControl
    case macDesktop

    var title: String {
      switch self {
      case .browser: return "Browser"
      case .appControl: return "App Control"
      case .macDesktop: return "macOS"
      }
    }
  }

  let laneId: String
  let tool: Tool
  /// Shown inside a split column rather than as a sheet: the pane owns closing,
  /// so the nav bar's Done would be a dead control.
  var embedded = false
  /// Set for the live browser: where it is drawn. The sheet then has no chrome
  /// of its own.
  var stage: WorkToolsBrowserStageHost?
  /// Moves the watched tab from the tools drawer to the live stage.
  var onOpenStage: ((String?) -> Void)?
  /// The opener's last read, so the first look is not an empty page.
  var initialState: WorkToolsLaneState?
  /// The tab the opener watched, until the person picks another.
  var initialTabId: String?
  @ObservedObject private var chatHolds = WorkChatToolHoldsStore.shared
  @ObservedObject private var holdRuns = WorkToolHoldRuns.shared

  /// Poll cadence while the sheet is visible. Slow enough to be free on a
  /// cellular link, fast enough that switching tools on the Mac reads as live.
  private static let refreshInterval: Duration = .seconds(3)

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.duoLayout) private var duoLayout
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveSecondary) private var secondary

  @State private var state: WorkToolsLaneState?
  /// The lane `state` was read for.
  @State private var stateLaneId: String?
  @State private var loaded = false
  @State private var frame: UIImage?
  @State private var loadedFramePath: String?
  /// The observation path the host has already refused to turn into bytes. See
  /// `loadFrameIfNeeded`: only a definitive answer lands here, never a
  /// transport failure.
  @State private var unreadableFramePath: String?
  /// The Mac Desktop card's own still image, separate from the active-tool
  /// frame above. While a live session is up it is the placeholder behind the
  /// stream and is fetched exactly once; it is only polled on hosts without
  /// the stream feature.
  @State private var macDesktopFrame: UIImage?
  @State private var loadedMacDesktopFramePath: String?
  /// While the full-screen viewer is up it owns the picture and the poll, so
  /// the inline session stops rather than streaming the same screen twice.
  @State private var macDesktopViewerPresented = false
  /// True while the card holds a live subscription. The active-tool frame
  /// reuses the card's still instead of polling the same path.
  @State private var isLiveMacDesktopMounted = false
  /// Bumped after each tools poll. The card retries a stopped stream and
  /// reloads its still on that tick.
  @State private var macDesktopRefreshTick = 0
  /// The App Control viewer owns the live picture while it is up.
  @State private var appControlViewerPresented = false
  /// Tabs whose × was tapped and whose close has not been sent yet: each one
  /// waits `closeUndoWindow` so Undo can take it back. Keyed by tab id.
  @State private var pendingTabCloses: [String: Task<Void, Never>] = [:]
  /// Tabs this sheet closed. Hidden at once, before the next poll confirms it.
  @State private var closedTabIds: Set<String> = []
  @State private var tabCloseError: String?

  @Environment(\.scenePhase) private var scenePhase
  /// The tab the person tapped to watch. Nil follows the agent, then the
  /// active tab; see `liveTabId`.
  @State private var watchedTabId: String?
  /// The watched tab as live video, with this phone's input on it.
  @StateObject private var surface = LiveSurfaceModel()
  /// Newest picture of `liveFrameTabId`, from `workTools.readBrowserTabFrame`,
  /// for a computer without live video. Nil until the first frame arrives and
  /// again once frames stop for `liveFrameStaleAfter`.
  @State private var liveFrame: UIImage?
  @State private var liveFrameTabId: String?
  @State private var liveFrameInfo: WorkToolsBrowserTabFrame?
  /// "Take over" is on: taps, drags and typing go to the tab.
  @State private var browserInControl = false
  /// True while a `workTools.takeOver` or `workTools.handBack` request is in flight.
  @State private var browserControlBusy = false
  /// Latest desired control state, serialized across rapid Take over / Hand back taps.
  @State private var desiredBrowserControl = false
  /// A tap belongs to one lane and tab. Nil means cleanup after dismissal.
  @State private var browserControlRequest: (id: UUID, pollKey: String)?
  /// Single serialized reconciliation task ensuring takeOver/handBack never race on the wire.
  @State private var browserControlLoopTask: Task<Void, Never>?
  /// Remembers a Phone/Desktop choice blocked by an active agent so Take over applies it.
  @State private var pendingBlockedViewportIsPhone: Bool?
  /// Reloads the failed page once an in-flight Take over completes.
  @State private var pendingReloadAfterTakeOver = false
  @State private var browserTabsSheetPresented = false
  @State private var browserInput = LiveInputQueue<WorkToolsBrowserTabInputEvent>()
  @State private var browserNotice: String?
  @State private var browserViewportState: WorkToolsBrowserViewportState = .idle
  /// The computer's layout note the person closed.
  @State private var dismissedViewportNote: String?
  @State private var browserViewportChangeId = 0
  @State private var browserViewportRequestedAt: Date?
  /// Recorded before sending, so a lost reply can be reconciled even after dismissal.
  @State private var browserHold: BrowserToolHold?
  @State private var browserHoldNeedsRelease = false
  /// The `givenControlKey` whose control another device took.
  @State private var lostGivenControl: String?
  /// The HTTP sign-in this phone answered or cancelled: its sheet stays closed
  /// until the next frame says the page moved on (or asks again, with a new id).
  @State private var answeredHttpAuthId: String?
  /// Lay the watched page out at Phone size (the default) or Desktop layout.
  /// Kept across launches.
  @SavedSetting("ade.workTools.browserPhoneSize") private var browserPhoneSize = true
  /// The width and height of the live page's stage in points: what the remote
  /// viewport is sized from.
  @State private var contentWidth: CGFloat = 0
  @State private var visibleHeight: CGFloat = 0
  @Environment(\.displayScale) private var displayScale
  @Environment(\.pixelLength) private var pixelLength
  /// The lane's dev servers, from `workTools.listDevServers`, refreshed with the state.
  @State private var devServers: [WorkToolsDevServer] = []
  /// The last fresh read of the dev servers failed.
  @State private var devServersLoadFailed = false
  /// The desktop answered a viewport read without saying whether it applied it
  /// (it predates remote viewport sizing), so the switch would do nothing.
  @State private var desktopIgnoresPhoneSize = false
  /// Goes up on each lane switch, so work started for the old lane can tell.
  @State private var laneGeneration = 0

  /// Live frame cadence. One request is in flight at a time, so a slow link
  /// simply gets fewer frames.
  private static let liveFrameInterval: Duration = .milliseconds(300)
  /// While live video shows the page this read only carries the tab's details
  /// and keeps its layout.
  private static let liveDetailsInterval: Duration = .seconds(1)
  /// Faster cadence while verifying a Phone ↔ Desktop layout transition.
  private static let viewportVerifyInterval: Duration = .milliseconds(100)
  /// Maximum wait for the desktop to confirm a requested layout change.
  private static let viewportVerifyTimeout: TimeInterval = 4.0
  /// Older Phone-only hosts hold Phone emulation for 2 s before clearing on `viewport: nil`.
  private static let legacyDesktopClearGraceSeconds: TimeInterval = 2.2
  /// After a failed read, wait this long before asking again.
  private static let liveFrameRetryDelay: Duration = .seconds(1)
  /// No picture for this long and the stage says that it waits for one.
  private static let liveFrameStaleAfter: TimeInterval = 5
  /// Width asked of the desktop. 1,280 px covers crisp 1:1 Desktop viewports
  /// while keeping each JPEG compact.
  private static let liveFrameMaxWidth = 1_280

  /// How long a closed tab can be taken back before the close is sent.
  private static let closeUndoWindow: Duration = .seconds(5)

  #if DEBUG
  /// Fixture seam for previews and simulator screenshots. When set, `refresh`
  /// installs this instead of asking the sync socket, so the sheet renders its
  /// populated state with no desktop, no pairing, and no network.
  var previewState: WorkToolsLaneState?
  var previewFrame: UIImage?
  /// Optional Desktop-layout frame for offline preview fixtures so toggling
  /// Phone ↔ Desktop visibly switches the rendered page layout.
  var previewDesktopFrame: UIImage? = nil
  /// Optional dynamic frame renderer keyed by the exact requested
  /// `WorkToolsBrowserViewport` so preview fixtures match real host sizing.
  var previewViewportFrameProvider: ((WorkToolsBrowserViewport) -> UIImage)? = nil
  /// Shows the tab rows' × with no host to send the close to.
  var previewAllowsTabClose = false
  /// Opens with this tab's close already waiting on Undo.
  var previewPendingCloseTabId: String?
  /// Shows `previewFrame` as the live picture, with Take over.
  var previewLiveBrowser = false
  /// DEBUG fixture: the live tab's page failed to load, with this reason.
  var previewLiveLoadError: String? = nil
  /// DEBUG fixture: initial Phone (`true`) or Desktop (`false`) layout without
  /// touching persisted `@SavedSetting`.
  var previewInitialPhoneSize: Bool? = nil
  /// DEBUG fixture: simulates a host viewport blocker note.
  var previewViewportNote: String? = nil
  /// DEBUG fixture: whether the viewer has controller access.
  var previewCanControl: Bool = true
  /// DEBUG fixture: whether the host supports explicit Desktop viewports.
  var previewSupportsDesktopViewport: Bool = true
  @State private var previewPhoneSizeOverride: Bool? = nil
  @State private var lastPreviewRenderedViewport: WorkToolsBrowserViewport? = nil
  #endif

  /// A scout's own browser, not a lane's (`SyncService.botToolLaneId`).
  private var isScout: Bool { botToolTarget(laneId: laneId) != nil }

  /// The chat the browser is shown for, so a take-over made in it is this view's too.
  private var chatSessionId: String? { stage?.chatSessionId }

  /// The host serves live frames of a browser tab.
  private var supportsLiveBrowser: Bool {
    #if DEBUG
    if previewLiveBrowser { return true }
    #endif
    return syncService.supportsWorkToolsBrowserTabFrame(laneId: laneId)
  }

  /// A DEBUG fixture that draws the browser cards with no host behind them.
  private var previewBrowserFixtures: Bool {
    #if DEBUG
    return previewLiveBrowser || previewAllowsTabClose
    #else
    return false
    #endif
  }

  /// The host lists the lane's dev servers to the phone.
  private var supportsDevServers: Bool {
    previewBrowserFixtures || syncService.supportsWorkToolsDevServers(laneId: laneId)
  }

  /// The host lets this phone open a dev server in the desktop browser.
  private var canOpenDevServers: Bool {
    previewBrowserFixtures || syncService.canOpenWorkToolsBrowserTab(laneId: laneId)
  }

  /// The host lets this phone click and type into a browser tab.
  private var canControlBrowser: Bool {
    #if DEBUG
    if previewLiveBrowser { return previewCanControl }
    #endif
    return syncService.supportsWorkToolsBrowserTabInput(laneId: laneId)
  }

  /// Current Phone (`true`) vs Desktop (`false`) selection (isolated from
  /// `@SavedSetting` in DEBUG preview fixtures).
  private var activeBrowserPhoneSize: Bool {
    #if DEBUG
    if previewLiveBrowser {
      return previewPhoneSizeOverride ?? previewInitialPhoneSize ?? true
    }
    #endif
    return browserPhoneSize
  }

  /// The fixture holds Undo longer so a slow driven capture can still see it.
  private var undoWindow: Duration {
    #if DEBUG
    if previewAllowsTabClose { return .seconds(previewPendingCloseTabId == nil ? 30 : 600) }
    #endif
    return Self.closeUndoWindow
  }

  private var canCloseTabs: Bool {
    #if DEBUG
    if previewAllowsTabClose { return true }
    #endif
    return syncService.canCloseWorkToolsBrowserTab(laneId: laneId)
  }

  var body: some View {
    chrome
    .task(id: laneId) { await refresh(.fresh) }
    .task(id: "\(laneId)|\(scenePhase == .active)") {
      guard scenePhase == .active else { return }
      // The poll lives beside the initial load rather than inside it so a slow
      // first response cannot delay the cadence, and pauses while backgrounded.
      while !Task.isCancelled {
        try? await Task.sleep(for: Self.refreshInterval)
        guard !Task.isCancelled else { return }
        // The viewer polls the same read itself while it is up.
        guard !macDesktopViewerPresented, !appControlViewerPresented else { continue }
        await refresh()
      }
    }
    .onChange(of: macDesktopViewerPresented) { _, presented in
      // Catch up on whatever changed while the viewer was up.
      if !presented { Task { await refresh() } }
    }
    .onChange(of: appControlViewerPresented) { _, presented in
      if !presented { Task { await refresh() } }
    }
    // Live frames only while the browser sheet is on screen and the app is in
    // front: leaving either changes the key, which cancels the poll.
    .task(id: livePollKey) { await pollLiveFrames() }
    // After the key's own change dropped control: a person who comes back from
    // a password app is in the page again, with no second Take over.
    .task(id: givenControlKey) { await startGivenControl() }
    .task(id: chatSessionId) {
      guard tool == .browser, let chatSessionId else { return }
      await chatHolds.refresh(sessionId: chatSessionId, laneId: laneId, using: syncService)
    }
    .onChange(of: livePollKey) { _, _ in stopBrowserInput() }
    .onChange(of: scenePhase) { _, phase in
      if phase == .inactive { browserInput.cancelAll() }
    }
    .modifier(WorkToolsBrowserSurfaceLifecycle(
      surface: surface,
      active: stage != nil,
      key: surfaceKey,
      inControl: browserInControl,
      update: updateSurface,
      dropHeldPage: dropHeldPage,
      onControlLost: { loss in
        // Never taken back from the other device without a press.
        if loss == .taken { lostGivenControl = givenControlKey }
        requestBrowserControl(false)
        browserNotice = loss.message
      }
    ))
    .onAppear {
      if state == nil, let initialState {
        state = initialState
        loaded = true
      }
      if watchedTabId == nil { watchedTabId = initialTabId }
      updateIdleTimer()
    }
    .onChange(of: stage) { _, _ in updateIdleTimer() }
    .onChange(of: browserInControl) { _, _ in updateIdleTimer() }
    .onDisappear {
      stopBrowserInput()
      surface.stop()
      if stage != nil, !secondary { UIApplication.shared.isIdleTimerDisabled = false }
    }
    .onDisappear { sendPendingTabClosesNow(laneId: laneId) }
    .onChange(of: laneId) { previousLaneId, _ in
      // Closes waiting on the old lane go out for that lane; its hidden rows
      // must not hide a tab in the new one.
      sendPendingTabClosesNow(laneId: previousLaneId)
      closedTabIds = []
      // Another lane can be on another machine, with its own desktop.
      desktopIgnoresPhoneSize = false
      browserViewportState = .idle
      browserViewportRequestedAt = nil
      pendingBlockedViewportIsPhone = nil
      laneGeneration += 1
    }
    #if DEBUG
    .onChange(of: loaded) { _, isLoaded in
      guard isLoaded, let id = previewPendingCloseTabId,
        let tab = state?.browser?.tabs.first(where: { $0.id == id })
      else { return }
      scheduleTabClose(tab)
    }
    #endif
    .alert(
      "Couldn't close the tab",
      isPresented: Binding(get: { tabCloseError != nil }, set: { if !$0 { tabCloseError = nil } }),
      actions: { Button("OK", role: .cancel) { tabCloseError = nil } },
      message: { Text(tabCloseError ?? "") }
    )
    .sheet(isPresented: $browserTabsSheetPresented) {
      browserTabsAndServersSheet
    }
    .sheet(item: httpAuthPrompt) { challenge in
      WorkToolsHttpAuthSheet(
        challenge: challenge,
        answer: { credentials in await answerHttpAuth(challenge, credentials: credentials) }
      )
    }
  }

  /// The screen stays awake while the page has it, or while this phone drives it.
  private func updateIdleTimer() {
    #if DEBUG
    if previewLiveBrowser { return }
    #endif
    guard let stage, !secondary else { return }
    UIApplication.shared.isIdleTimerDisabled = stage.presentation.isFullScreen || browserInControl
  }

  /// Changes whenever the live video should watch something else, or nothing.
  private var surfaceKey: String {
    scenePhase == .background ? "hidden" : (livePollKey ?? "")
  }

  private func updateSurface() {
    #if DEBUG
    if previewLiveBrowser { return }
    #endif
    guard stage != nil else { return }
    guard scenePhase != .background else {
      surface.setVisible(false)
      return
    }
    let target = liveTabId.map { LiveSurfaceTarget.browserTab(laneId: laneId, tabId: $0) }
    guard livePollKey != nil, let target else {
      // What the computer can do is known only while it is connected: through
      // a drop the page stays as it was.
      if surface.target != target || syncService.isLaneMachineConnected(laneId: laneId) { surface.stop() }
      return
    }
    surface.setVisible(true)
    surface.start(target, using: syncService)
  }

  /// Another project or account now: a page kept through a drop is not theirs.
  private func dropHeldPage() {
    guard !surface.isLive || scenePhase == .background else { return }
    surface.stop()
    dropLiveFrame()
    updateSurface()
  }

  /// The watched tab's pending HTTP sign-in, while this phone may answer it.
  /// The sheet closes only through its own buttons (or when the sign-in ends
  /// on the desktop), so the setter has nothing to do.
  private var httpAuthPrompt: Binding<WorkToolsHttpAuthChallenge?> {
    Binding(
      get: {
        guard tool == .browser, canControlBrowser,
          let info = liveFrameInfo, info.tabId == liveTabId,
          let challenge = info.pendingHttpAuth, challenge.id != answeredHttpAuthId
        else { return nil }
        return challenge
      },
      set: { _ in }
    )
  }

  /// Signs in (credentials) or cancels (nil) the watched tab's HTTP sign-in on
  /// the desktop. False when the desktop refused it: it ended there, or a
  /// newer one replaced it.
  private func answerHttpAuth(
    _ challenge: WorkToolsHttpAuthChallenge,
    credentials: (username: String, password: String)?
  ) async -> Bool {
    guard let tabId = liveFrameInfo?.tabId else { return false }
    let event: WorkToolsBrowserTabInputEvent
    if let credentials {
      event = .httpAuth(challengeId: challenge.id, username: credentials.username, password: credentials.password)
    } else {
      event = .cancelHttpAuth(challengeId: challenge.id)
    }
    let ok = (try? await syncService.sendWorkToolsBrowserTabInput(tabId: tabId, laneId: laneId, event: event)) ?? false
    if ok { answeredHttpAuthId = challenge.id }
    return ok
  }

  /// The sheet's own stack and Done; embedded (the Duo's tools pane) it has
  /// neither, since a nested stack would take over the chat's title and rail.
  @ViewBuilder
  private var chrome: some View {
    if stage != nil {
      browserStage
    } else if embedded {
      stateContent
    } else {
      NavigationStack {
        stateContent
          // On the Duo's outer display the bar's trailing items are the edge
          // rail: close there as an ×, like the other screens, and leave the
          // top to the content (each card already names the tool).
          .navigationTitle(duoLayout.hasEdgeRail || tool == .browser ? "" : (tool == .macDesktop && state?.macDesktop?.linuxDesktop != nil ? "Linux" : (tool == .macDesktop && state?.macDesktop?.windowsDesktop != nil ? "Windows" : tool.title)))
          .navigationBarTitleDisplayMode(.inline)
          .toolbar {
            if duoLayout.hasEdgeRail {
              ToolbarItem(placement: .topBarTrailing) {
                Button { dismiss() } label: {
                  Image(systemName: "xmark")
                }
                .accessibilityLabel("Close \(tool.title)")
              }
            } else {
              ToolbarItem(placement: .cancellationAction) {
                Button("Done") { dismiss() }
              }
            }
          }
      }
    }
  }

  private var stateContent: some View {
    Group {
      if !loaded {
        loadingState
      } else if state == nil {
        noDesktopState
      } else if tool == .browser {
        browserSurface
      } else {
        content
      }
    }
    .adeScreenBackground()
  }

  /// The browser of a computer that serves no picture of a tab.
  @ViewBuilder
  private var browserSurface: some View {
    if visibleTabs.isEmpty {
      browserEmptyState
    } else {
      browserFallbackList
    }
  }

  /// The live browser: the watched tab on the shared stage.
  @ViewBuilder
  private var browserStage: some View {
    if let stage {
      let tab = visibleTabs.first { $0.id == liveTabId }
      let info = liveFrameInfo.flatMap { $0.tabId == liveTabId ? $0 : nil }
      WorkToolsBrowserLiveCard(
        host: stage,
        surface: surface,
        still: liveFrameTabId == liveTabId ? liveFrame : nil,
        connected: previewBrowserFixtures || syncService.isLaneMachineConnected(laneId: laneId),
        offline: !syncService.laneMachineShowsLive(laneId: laneId),
        standIn: browserStandIn,
        laneId: laneId,
        title: info?.title ?? tab?.title,
        url: info?.url ?? tab?.url,
        machineName: syncService.laneMachineName(laneId: laneId),
        isLoading: info?.isLoading == true,
        canControl: canControlBrowser,
        inControl: browserInControl,
        controlBusy: browserControlBusy,
        pausedAgent: returnsToAgent,
        agentBrowsing: isAgentUsingWatchedTab || isAgentUsingBrowser,
        handoffReason: handoffReason,
        takeOver: { reload in
          lostGivenControl = nil
          requestBrowserControl(true, reloadOnAcquire: reload)
        },
        stopControl: handBackBrowser,
        dropControl: { requestBrowserControl(false) },
        send: { event in
          // Back, Reload and an address count as use of the page, as a touch does.
          surface.noteControlActivity()
          if let liveTabId { sendBrowserInput(event, tabId: liveTabId) }
        },
        phoneSize: desktopIgnoresPhoneSize || tab == nil ? nil : activeBrowserPhoneSize,
        viewportState: browserViewportState,
        selectViewport: { isPhone in
          surface.noteControlActivity()
          selectBrowserViewport(isPhone: isPhone)
        },
        notice: browserNotice,
        clearNotices: {
          browserNotice = nil
          if case .blocked = browserViewportState {
            browserViewportState = .idle
            pendingBlockedViewportIsPhone = nil
            dismissedViewportNote = viewportNote(in: liveFrameInfo)
          }
        },
        navigation: info?.navigation,
        tabCount: visibleTabs.count,
        devServerCount: supportsDevServers ? devServers.count : 0,
        openTabs: { browserTabsSheetPresented = true },
        reconnect: {
          surface.reconnect()
          Task { await refresh(.fresh) }
        },
        openStage: onOpenStage.map { open in { open(liveTabId) } },
        onPageSize: { size in
          if abs(contentWidth - size.width) >= 1 { contentWidth = size.width }
          if abs(visibleHeight - size.height) >= 1 { visibleHeight = size.height }
          #if DEBUG
          refreshPreviewFrameIfNeeded()
          #endif
        },
        onClose: { if let stageClose { stageClose() } else { dismiss() } }
      )
      .notesLaneWatching(laneId: laneId, tool: "browser", using: syncService)
    }
  }

  /// What the stage says when it has no page to show.
  private var browserStandIn: WorkToolsBrowserStandIn? {
    guard loaded else {
      return WorkToolsBrowserStandIn(title: "Reading \(syncService.laneMachineName(laneId: laneId))…", busy: true)
    }
    guard let state else { return WorkToolsBrowserStandIn(title: "No browser yet", detail: noDesktopMessage) }
    guard let tabId = liveTabId else {
      guard state.browser != nil else {
        return WorkToolsBrowserStandIn(title: "No browser yet", detail: browserUnavailableMessage)
      }
      return WorkToolsBrowserStandIn(
        title: "No page open",
        detail: isScout
          ? "Ask for a website in the chat. It opens here, and you can take over to sign in."
          : "Open a dev server, or start browsing on your computer.",
        action: supportsDevServers ? (.tabs, "Dev servers", "server.rack") : nil
      )
    }
    let showsPage = surface.showsLive || (liveFrame != nil && liveFrameTabId == tabId)
    let waiting = WorkToolsBrowserStandIn(title: "Waiting for \(syncService.laneMachineName(laneId: laneId))…", busy: true)
    guard supportsLiveBrowser else {
      guard syncService.laneMachineShowsLive(laneId: laneId) else { return showsPage ? nil : waiting }
      return WorkToolsBrowserStandIn(
        title: "No live view",
        detail: "Update \(Brand.name) on \(syncService.laneMachineName(laneId: laneId)) to watch its browser here."
      )
    }
    if let info = liveFrameInfo, info.tabId == tabId, let failure = info.loadError?.description, !failure.isEmpty {
      return WorkToolsBrowserStandIn(
        title: "Couldn't load page",
        detail: failure,
        action: canControlBrowser && info.navigation != nil
          ? (.reload, browserInControl ? "Reload" : "Take over to reload", "arrow.clockwise")
          : nil
      )
    }
    if showsPage { return nil }
    if !syncService.laneMachineShowsLive(laneId: laneId) { return waiting }
    let url = visibleTabs.first { $0.id == tabId }?.url
    let site = url.flatMap { URL(string: $0)?.host } ?? "the page"
    return WorkToolsBrowserStandIn(title: "Opening \(site)…", busy: true)
  }

  /// Clean flat empty state when no tabs are open in this lane.
  private var browserEmptyState: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(spacing: 10) {
          Image(systemName: "globe")
            .font(.title2.weight(.medium))
            .foregroundStyle(ADEColor.textMuted)
          Text("No page open")
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
          Text(state?.browser == nil ? browserUnavailableMessage : isScout
            ? "Ask for a website in the chat. It opens here, and you can take over to sign in."
            : "Open a dev server below or start browsing on your computer.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 24)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 36)

        if supportsDevServers {
          devServersCard
            .padding(.horizontal, 16)
        }
      }
      .padding(.bottom, 24)
    }
    .refreshable { await refresh(.fresh) }
  }

  /// Flat fallback layout for hosts that do not serve live browser frames (or
  /// tab-close preview fixtures). Avoids card-in-card and redundant Browser titles.
  private var browserFallbackList: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        if latestObservation != nil {
          lastFrameCard
        }
        browserTabsFlatSection
        if supportsDevServers {
          devServersCard
        }
        Text(footerHint)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .frame(maxWidth: .infinity, alignment: .center)
          .padding(.top, 2)
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 12)
    }
    .scrollIndicators(.hidden)
    .refreshable { await refresh(.fresh) }
  }

  /// Sheet opened from the orb's Tabs tile: a flat list of the tabs (with
  /// Close and Undo) and the lane's dev servers.
  private var browserTabsAndServersSheet: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          browserTabsFlatSection
          if supportsDevServers {
            devServersCard
          }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
      }
      .scrollIndicators(.hidden)
      .refreshable { await refresh(.fresh) }
      .adeScreenBackground()
      .navigationTitle("Tabs")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { browserTabsSheetPresented = false }
        }
      }
    }
    .presentationDetents([.medium, .large])
  }

  @ViewBuilder
  private var browserTabsFlatSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      ADEFlatSectionHeader("Tabs", detail: browserSubtitle)
      if isAgentUsingBrowser {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: "globe")
            .font(.caption2)
            .foregroundStyle(ADEColor.accent)
          Text("Agent is using the browser")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityLabel("An agent is using the browser right now")
      }
      if let reason = handoffReason {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: "hand.raised.fill")
            .font(.caption2)
            .foregroundStyle(ADEColor.warning)
          Text("Agent needs you to sign in · “\(reason)”")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      if !visibleTabs.isEmpty {
        let canClose = canCloseTabs
        let canWatch = supportsLiveBrowser && visibleTabs.count > 1
        let watching = supportsLiveBrowser ? liveTabId : nil
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(visibleTabs.enumerated()), id: \.element.id) { index, tab in
            WorkToolsTabRow(
              tab: tab,
              isClosing: pendingTabCloses[tab.id] != nil,
              isWatched: watching == tab.id,
              onSelect: canWatch ? {
                watchTab(tab.id)
                browserTabsSheetPresented = false
              } : nil,
              onClose: canClose ? { scheduleTabClose(tab) } : nil,
              onUndo: { undoTabClose(tab.id) }
            )
            .padding(.vertical, 6)
            if index < visibleTabs.count - 1 {
              Rectangle()
                .fill(ADEFlat.hairline)
                .frame(height: pixelLength)
            }
          }
        }
      } else {
        Text(state?.browser == nil ? browserUnavailableMessage : isScout ? "No tabs are open." : "No tabs are open in this lane.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
  }

  private var content: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        switch tool {
        case .browser:
          EmptyView()
        case .appControl:
          AppControlCard(
            laneId: laneId,
            appControl: state?.appControl,
            refreshTick: macDesktopRefreshTick,
            viewerPresented: $appControlViewerPresented
          )
        case .macDesktop:
          MacDesktopCard(
            laneId: laneId,
            macDesktop: state?.macDesktop,
            refreshTick: macDesktopRefreshTick,
            refreshLane: { await refresh() },
            macDesktopViewerPresented: $macDesktopViewerPresented,
            macDesktopFrame: $macDesktopFrame,
            loadedMacDesktopFramePath: $loadedMacDesktopFramePath,
            isLiveMacDesktopMounted: $isLiveMacDesktopMounted
          )
        }
        if tool != .macDesktop {
          Text(footerHint)
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.top, 2)
        }
      }
      // The column the cards fill, before the page margin: the live picture
      // is this wide less the card's own inset.
      .onGeometryChange(for: CGFloat.self) { proxy in
        proxy.size.width
      } action: { width in
        if abs(contentWidth - width) >= 1 { contentWidth = width }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 16)
    }
    .scrollIndicators(.hidden)
    .onGeometryChange(for: CGFloat.self) { proxy in
      proxy.size.height
    } action: { height in
      if abs(visibleHeight - height) >= 1 { visibleHeight = height }
    }
    .refreshable { await refresh(.fresh) }
  }

  // MARK: - Dev servers

  /// The lane's dev servers, each with Open: the page opens in a background tab
  /// of the desktop browser on the lane's machine, and the live picture below
  /// switches to it.
  private var devServersCard: some View {
    let laneId = laneId
    let tabs = visibleTabs
    let isFixture = previewBrowserFixtures
    let generation = laneGeneration
    return WorkToolsDevServersCard(
      servers: devServers,
      tabs: tabs,
      loadFailed: devServersLoadFailed,
      canOpen: canOpenDevServers,
      open: { server in
        // The DEBUG fixtures have no host: Open watches the fixture's tab.
        if isFixture {
          return WorkToolsOpenedBrowserTab(tabId: tabs.first { workToolsLoopbackPort($0.url) == server.port }?.id)
        }
        return try await syncService.openWorkToolsBrowserTab(laneId: laneId, url: server.url)
      },
      watch: { tabId in
        // An Open that answers after a lane switch is about the old lane.
        guard generation == laneGeneration else { return }
        watchedTabId = tabId
        browserTabsSheetPresented = false
        await refresh()
      }
    )
    .id(laneId)
  }

  /// Chat session actively driving the watched tab, if any.
  private var watchedAgentSessionId: String? {
    guard let tabId = liveTabId else { return nil }
    return (state?.agentBrowserPresence ?? [])
      .first { $0.tabId == tabId || $0.tabId == nil }?
      .chatSessionId
  }

  private var isAgentUsingWatchedTab: Bool {
    watchedAgentSessionId != nil
  }

  /// Controllers may request remote viewport changes; read-only viewers never
  /// mutate layout, and watching an agent never resizes its tab without Take over.
  private var canRequestRemoteViewport: Bool {
    guard canControlBrowser else { return false }
    if isAgentUsingWatchedTab, !browserInControl { return false }
    return true
  }

  /// The requested Phone or Desktop layout sent with `readBrowserTabFrame`.
  ///
  /// - Phone layout: clamps CSS width to real phone breakpoints (`280...430`)
  ///   so Phone mode always triggers mobile layouts even on a wide Duo view.
  /// - Desktop layout: sends an explicit `1280` px `mobile: false` viewport
  ///   whenever the host advertises `supportsDesktopViewport`, so switching to
  ///   Desktop actually changes the remote page layout even if the desktop
  ///   browser sidebar pane is narrow.
  private var browserViewport: WorkToolsBrowserViewport? {
    guard canRequestRemoteViewport else { return nil }
    let stageW = contentWidth
    let stageH = visibleHeight
    let controlled: Bool? = browserInControl ? true : nil

    if activeBrowserPhoneSize {
      guard stageW > 0 else { return nil }
      let width = min(max(stageW.rounded(.down), 280), 430)
      let aspect = stageH > 0 ? (stageH / max(stageW, 1)) : 1.75
      let height = min(max((width * aspect).rounded(.down), (width * 1.15).rounded(.down)), (width * 2.3).rounded(.down))
      // At most 2x: the desktop renders the page at this scale for a frame
      // capped near 1,280 px wide, so a phone's 3x only costs it memory.
      return WorkToolsBrowserViewport(
        width: Int(width),
        height: Int(height),
        deviceScaleFactor: min(Double(displayScale), 2),
        mobile: true,
        userControlled: controlled
      )
    } else {
      let hostSupportsDesktop: Bool = {
        #if DEBUG
        if previewLiveBrowser { return previewSupportsDesktopViewport }
        #endif
        return liveFrameInfo?.supportsDesktopViewport == true
      }()
      guard hostSupportsDesktop else { return nil }
      let width: CGFloat = 1_280
      let aspect = (stageW > 0 && stageH > 0) ? (stageH / stageW) : (800.0 / 1_280.0)
      let height = min(max((width * aspect).rounded(.down), 720), 2_160)
      return WorkToolsBrowserViewport(
        width: Int(width),
        height: Int(height),
        deviceScaleFactor: 1,
        mobile: false,
        userControlled: controlled
      )
    }
  }

  /// Handles a Phone / Desktop layout choice, enforcing access controls and
  /// agent-browsing safety and starting live verification of the remote change.
  private func selectBrowserViewport(isPhone: Bool) {
    guard canControlBrowser else {
      browserViewportState = .blocked("View-only access — only a controller can change layout.")
      return
    }
    if isAgentUsingWatchedTab, !browserInControl {
      pendingBlockedViewportIsPhone = isPhone
      browserViewportState = .blocked("Agent is browsing — take over to change layout.")
      return
    }
    if desktopIgnoresPhoneSize {
      browserViewportState = .blocked("Update \(Brand.name) on your computer to switch Phone and Desktop layouts.")
      return
    }
    pendingBlockedViewportIsPhone = nil
    #if DEBUG
    if previewLiveBrowser {
      previewPhoneSizeOverride = isPhone
      if let note = previewViewportNote, !note.isEmpty {
        browserViewportState = .blocked(note)
        return
      }
      refreshPreviewFrameIfNeeded(force: true)
      browserViewportState = .applied(isPhone: isPhone)
      return
    }
    #endif
    browserPhoneSize = isPhone
    dismissedViewportNote = nil
    browserViewportChangeId += 1
    browserViewportRequestedAt = Date()
    browserViewportState = .applying(isPhone: isPhone)
  }

  #if DEBUG
  /// Renders the preview fixture image at the exact `browserViewport` requested
  /// for the current stage so Phone and Desktop previews match
  /// real host sizing without letterboxing mismatch.
  private func refreshPreviewFrameIfNeeded(force: Bool = false) {
    guard previewLiveBrowser else { return }
    if let provider = previewViewportFrameProvider, let viewport = browserViewport {
      guard force || lastPreviewRenderedViewport != viewport else { return }
      lastPreviewRenderedViewport = viewport
      liveFrame = provider(viewport)
      return
    }
    guard force || liveFrame == nil else { return }
    liveFrame = activeBrowserPhoneSize ? previewFrame : (previewDesktopFrame ?? previewFrame)
  }
  #endif

  private var requiredBrowserHoldSession: String? {
    #if DEBUG
    if previewLiveBrowser { return nil }
    #endif
    guard let id = watchedAgentSessionId, syncService.supportsWorkToolHolds(sessionId: id) else { return nil }
    return id
  }

  /// Set while the person already has the page on screen: the agent handed it
  /// over, or they pressed Take over in the chat on this phone. Control then
  /// starts with the picture.
  private var givenControlKey: String? {
    #if DEBUG
    if previewLiveBrowser { return nil }
    #endif
    // Back in the app, the link takes a moment longer than the last picture.
    guard let pollKey = livePollKey, canControlBrowser, syncService.isLaneMachineConnected(laneId: laneId),
      surface.showsLive || liveFrame != nil, liveFrameTabId == liveTabId else { return nil }
    if let handoff = visibleTabs.first(where: { $0.id == liveTabId })?.handoff { return "\(pollKey)|\(handoff.startedAt)" }
    guard let chatSessionId, let hold = chatHolds.hold(sessionId: chatSessionId, kind: "browser"),
      hold.isHeld, holdRuns.tookOver(hold.holdId) else { return nil }
    return "\(pollKey)|\(hold.holdId)"
  }

  /// Starts control for `givenControlKey`; a try the computer didn't take is made again.
  private func startGivenControl() async {
    guard let given = givenControlKey else { return }
    for wait in [0, 2, 4, 8] {
      try? await Task.sleep(for: .seconds(wait))
      if Task.isCancelled || browserInControl || lostGivenControl == given { return }
      requestBrowserControl(true)
      await browserControlLoopTask?.value
    }
  }

  /// Stop control gives the page back to an agent that waits for it.
  private var returnsToAgent: Bool {
    browserHold != nil || visibleTabs.first { $0.id == liveTabId }?.handoff != nil
      || chatSessionId.flatMap { chatHolds.hold(sessionId: $0, kind: "browser") }?.isHeld == true
  }

  /// The person is done with the page: their control ends, and so does what the
  /// agent waits on.
  private func handBackBrowser() {
    guard browserInControl else { return requestBrowserControl(false) }
    if currentBrowserControlRequestId != nil { browserHold?.explicitHandBack = true }
    // This view's own hold goes back with its control. One taken in the chat does not.
    let chatHeld = browserHold == nil
    requestBrowserControl(false)
    if let liveTabId { handBackSignIn(tabId: liveTabId) }
    if chatHeld {
      releaseServerToolHoldIfHeld(sessionId: chatSessionId, kind: "browser", laneId: laneId, using: syncService) { message in
        browserNotice = message
      }
    }
  }

  /// Hand back on a page the agent handed over for a sign-in: the agent goes on with it.
  private func handBackSignIn(tabId: String) {
    guard let handoff = visibleTabs.first(where: { $0.id == tabId })?.handoff else { return }
    let lane = laneId
    Task {
      let ended = (try? await syncService.sendWorkToolsBrowserTabInput(tabId: tabId, laneId: lane, event: .handBack(handoff))) ?? false
      guard lane == laneId else { return }
      if !ended {
        browserNotice = "Couldn't hand the page back. Try again."
        ADEHaptics.error()
      }
      await refresh()
    }
  }

  // A refresh can switch the watched tab before SwiftUI delivers onChange.
  private var currentBrowserControlRequestId: UUID? {
    guard let request = browserControlRequest, request.pollKey == watchedPageKey else { return nil }
    return request.id
  }

  /// Requests taking over or handing back browser control.
  ///
  /// When an agent is actively browsing the tab and the brain supports tool
  /// holds (`workTools.takeOver` / `workTools.handBack`), `browserInControl`
  /// only flips to `true` after `takeOverChatTool` actually succeeds, and rapid
  /// toggles are serialized through one reconciliation loop so an older
  /// `handBack` can never overtake a newer `takeOver` and drop the lock.
  private func requestBrowserControl(_ wantControl: Bool, reloadOnAcquire: Bool = false) {
    if wantControl && (!canControlBrowser || livePollKey == nil) { return }
    browserControlRequest = livePollKey.map { (id: UUID(), pollKey: $0) }
    if wantControl {
      desiredBrowserControl = true
      if reloadOnAcquire { pendingReloadAfterTakeOver = true }
      if browserControlLoopTask == nil && requiredBrowserHoldSession == nil && browserHold == nil {
        browserNotice = nil
        browserInControl = true
        applyPostTakeOverActions(tabId: liveTabId)
        return
      }
      browserControlBusy = true
      startBrowserControlReconciliation()
    } else {
      desiredBrowserControl = false
      pendingReloadAfterTakeOver = false
      browserInput.cancelAll()
      browserInControl = false
      if case .applying = browserViewportState, isAgentUsingWatchedTab {
        browserViewportState = .idle
      }
      if browserHold != nil || browserControlLoopTask != nil {
        browserControlBusy = browserHold != nil
        startBrowserControlReconciliation()
      }
    }
  }

  private func startBrowserControlReconciliation() {
    guard browserControlLoopTask == nil else { return }
    browserControlLoopTask = Task { @MainActor in
      defer {
        browserControlLoopTask = nil
        browserControlBusy = false
      }
      await reconcileBrowserControl()
    }
  }

  private func reconcileBrowserControl() async {
    var failedTakeoverRequestId: UUID?
    while true {
      let requestId = currentBrowserControlRequestId
      let tabId = liveTabId
      if requestId == nil || !canControlBrowser { desiredBrowserControl = false }
      let sessionId = desiredBrowserControl ? requiredBrowserHoldSession : nil
      if !desiredBrowserControl {
        browserInControl = false
        pendingReloadAfterTakeOver = false
        if case .applying = browserViewportState, isAgentUsingWatchedTab {
          browserViewportState = .idle
        }
      }

      if let prior = browserHold,
         !desiredBrowserControl || browserHoldNeedsRelease || prior.receipt == nil
          || (sessionId != nil && prior.sessionId != sessionId) {
        let silent = requestId == nil
        let takeoverFailed = !silent && failedTakeoverRequestId == requestId
        browserControlBusy = !takeoverFailed && !silent
        do {
          try await syncService.releaseBrowserHold(prior, retryAfterDismissal: silent)
          if !silent && !takeoverFailed && currentBrowserControlRequestId == requestId {
            browserNotice = prior.hasUnattributedReceipt && !prior.explicitHandBack
              ? BrowserToolHoldReleaseError.unconfirmedHold.errorDescription
              : nil
          }
          browserHold = nil
          browserHoldNeedsRelease = false
        } catch {
          browserHoldNeedsRelease = true
          // Reconcile a newer tap (or dismissal) on its own terms. Only its
          // own release attempt can fail it, and an interactive failure is visible.
          guard currentBrowserControlRequestId == requestId else { continue }
          desiredBrowserControl = false
          browserInControl = false
          pendingReloadAfterTakeOver = false
          let unconfirmed = error as? BrowserToolHoldReleaseError == .unconfirmedHold
          if !silent && (!takeoverFailed || unconfirmed) {
            let message = SyncUserFacingError.message(for: error).trimmingCharacters(in: .whitespacesAndNewlines)
            browserNotice = message.isEmpty ? "Couldn't hand control back to the agent." : message
            if !takeoverFailed { ADEHaptics.error() }
          }
          return
        }
        continue
      }
      guard desiredBrowserControl else { return }
      if let sessionId, browserHold == nil {
        browserControlBusy = true
        // Check before sending. A disconnect after the request can temporarily
        // hide capabilities on a host that can reconcile this acquisition.
        let canRecover = syncService.supportsChatRemoteAction("workTools.listHolds", sessionId: sessionId)
        var attempt = BrowserToolHold(sessionId: sessionId)
        browserHold = attempt
        do {
          guard let receipt = try await syncService.takeOverChatTool(
            chatSessionId: sessionId, kind: "browser", laneId: laneId, acquisitionId: attempt.acquisitionId
          ) else { throw URLError(.badServerResponse) }
          attempt.receipt = receipt
          browserHold = attempt
        } catch {
          // Never guess which hold to release on hosts without a listing.
          // A rejected action cannot have created a hold.
          if !canRecover || (error as NSError).userInfo["ADEErrorCode"] as? String == "unsupported_action" {
            browserHold = nil
          }
          if currentBrowserControlRequestId == requestId {
            let message = SyncUserFacingError.message(for: error).trimmingCharacters(in: .whitespacesAndNewlines)
            browserNotice = message.isEmpty ? "Couldn't take over from the agent. Try again." : message
            ADEHaptics.error()
            failedTakeoverRequestId = requestId
            desiredBrowserControl = false
          }
          // A lost reply leaves the receipt nil, forcing recovery before another attempt.
          continue
        }
        // Presence can expire while the agent is paused. Keep our hold
        // unless another chat has actually taken its place.
        let currentSession = requiredBrowserHoldSession
        if currentBrowserControlRequestId != requestId
            || !canControlBrowser || (currentSession != nil && currentSession != sessionId) {
          browserHoldNeedsRelease = browserHold != nil
          continue
        }
      }

      browserControlBusy = false
      browserNotice = browserHold?.hasUnattributedReceipt == true
        ? "Tap Return to agent before leaving. This computer can’t confirm which viewer paused the agent."
        : nil
      browserInControl = true
      applyPostTakeOverActions(tabId: tabId)
      return
    }
  }

  private func applyPostTakeOverActions(tabId: String?) {
    #if DEBUG
    if previewLiveBrowser { refreshPreviewFrameIfNeeded() }
    #endif
    if let requestedPhone = pendingBlockedViewportIsPhone {
      pendingBlockedViewportIsPhone = nil
      selectBrowserViewport(isPhone: requestedPhone)
    } else if case .blocked = browserViewportState, isAgentUsingWatchedTab {
      selectBrowserViewport(isPhone: activeBrowserPhoneSize)
    }
    if pendingReloadAfterTakeOver {
      pendingReloadAfterTakeOver = false
      if let tabId, liveFrameInfo?.navigation != nil {
        sendBrowserInput(.history(.reload), tabId: tabId)
      }
    }
  }

  // MARK: - Cards

  /// The last frame this tool captured, when it has one. The Mac Desktop sheet
  /// has its own picture in `MacDesktopCard`.
  @ViewBuilder
  private var lastFrameCard: some View {
    if latestObservation != nil {
      ADEKitCard(title: "Last frame", hint: latestObservation?.caption) {
        switch frameState {
        case .image:
          if let frame {
            Image(uiImage: frame)
              .resizable()
              .scaledToFit()
              .frame(maxWidth: .infinity)
              .background(Color.black.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
              .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
              .accessibilityLabel(latestObservation?.caption ?? "Latest captured frame")
          }
        case .loading:
          HStack(spacing: 10) {
            ProgressView()
            Text("Loading the last frame…")
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        case .unavailable(let message):
          Text(message)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
        case .empty:
          EmptyView()
        }
      }
    }
  }

  private var loadingState: some View {
    VStack(spacing: 12) {
      ProgressView()
      Text("Reading \(syncService.laneMachineName(laneId: laneId))…")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private var noDesktopMessage: String {
    syncService.isCloudLane(laneId) && !syncService.laneMachineShowsLive(laneId: laneId)
      ? "Not connected to \(ADECloudMachine.name). If it's off, send a message to start it."
      : "Tools run on the desktop. Open \(Brand.name) on your computer to see them here."
  }

  private var noDesktopState: some View {
    VStack(spacing: 12) {
      Image(systemName: "desktopcomputer")
        .font(.title3.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)
      Text(noDesktopMessage)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 28)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  // MARK: - Data

  /// The lane's tabs, less the ones this sheet just closed.
  private var visibleTabs: [WorkToolsBrowserTab] {
    (state?.browser?.tabs ?? []).filter { !closedTabIds.contains($0.id) }
  }

  // MARK: - Live tab

  /// The tab the live picture shows: the one the person tapped, else the one
  /// an agent waits on them for, else the tab an agent is driving right now,
  /// else the active tab, else the first.
  private var liveTabId: String? {
    let tabs = visibleTabs
    guard !tabs.isEmpty else { return nil }
    if let watchedTabId, tabs.contains(where: { $0.id == watchedTabId }) { return watchedTabId }
    #if DEBUG
    if previewLiveBrowser { return tabs.first(where: \.active)?.id ?? tabs.first?.id }
    #endif
    if let handed = tabs.first(where: { $0.handoffReason != nil }) { return handed.id }
    if let agentTab = (state?.agentBrowserPresence ?? []).compactMap(\.tabId)
      .first(where: { id in tabs.contains { $0.id == id } }) {
      return agentTab
    }
    return tabs.first(where: \.active)?.id ?? tabs.first?.id
  }

  /// Identity of the live poll. Nil — no poll — when this is not the browser,
  /// the host cannot serve frames, the app is not in front, or there is no tab.
  private var livePollKey: String? {
    // A brief inactive interval while folding shouldn't hand an agent's
    // tab back. Backgrounding still ends the watch and releases control.
    guard scenePhase != .background else { return nil }
    return watchedPageKey
  }

  /// The watched page, whatever the app's own state. A task that started as the
  /// app left the front keeps that old state, and can still run on return.
  private var watchedPageKey: String? {
    guard tool == .browser, stage != nil, supportsLiveBrowser, let liveTabId else { return nil }
    return "\(laneId)|\(liveTabId)"
  }

  private var footerHint: String {
    guard tool == .browser else { return "Control from the desktop" }
    return canCloseTabs ? "Close tabs here. Browse from the desktop." : "Control from the desktop"
  }

  private func watchTab(_ tabId: String) {
    guard watchedTabId != tabId || liveTabId != tabId else { return }
    ADEHaptics.light()
    watchedTabId = tabId
  }

  /// Polls `workTools.readBrowserTabFrame` for the watched tab until the task is
  /// cancelled (sheet gone, app in the background, another tab picked). Each
  /// read renews the desktop's short watch, so stopping needs no message.
  private func pollLiveFrames() async {
    guard livePollKey != nil, let tabId = liveTabId else { return }
    if liveFrameTabId != tabId {
      liveFrame = nil
      liveFrameInfo = nil
      liveFrameTabId = nil
      browserViewportState = .idle
      browserViewportRequestedAt = nil
      pendingBlockedViewportIsPhone = nil
    }
    #if DEBUG
    if previewLiveBrowser {
      let initialIsPhone = activeBrowserPhoneSize
      if let previewLiveLoadError {
        liveFrameInfo = WorkToolsBrowserTabFrame(
          navigation: .init(back: true, forward: false),
          tabId: tabId,
          loadError: WorkToolsBrowserTabLoadError(code: -102, description: previewLiveLoadError),
          supportsDesktopViewport: previewSupportsDesktopViewport
        )
      } else {
        liveFrameInfo = WorkToolsBrowserTabFrame(
          navigation: .init(back: true, forward: false),
          tabId: tabId,
          viewportApplied: previewViewportNote == nil,
          viewportNote: previewViewportNote,
          supportsDesktopViewport: previewSupportsDesktopViewport
        )
      }
      refreshPreviewFrameIfNeeded(force: true)
      liveFrameTabId = liveFrame == nil ? nil : tabId
      if let note = previewViewportNote, !note.isEmpty {
        browserViewportState = .blocked(note)
      } else {
        browserViewportState = .applied(isPhone: initialIsPhone)
      }
      return
    }
    #endif
    let laneId = laneId
    let syncService = syncService
    // The desktop starts capturing on the first read, so the first poll or two
    // answer with no frame; the grace period counts from here.
    // Local to this tab and foreground watch. Never reuse another tab's
    // validator or acknowledge a frame we could not decode.
    var displayedAt: String?
    var lastFrameAt = Date()
    var lastViewportChangeId = browserViewportChangeId
    var lastAskedViewport: WorkToolsBrowserViewport?
    while !Task.isCancelled {
      let started = ContinuousClock.now
      // Keep a presented native menu anchored while the page is changing.
      if SyncMenuSafePublisher.menuIsPresented() {
        try? await Task.sleep(for: Self.liveFrameInterval)
        continue
      }
      let isVerifyingViewport: Bool = {
        if case .applying = browserViewportState { return true }
        return false
      }()
      // Once live video carries the picture, this read only brings the tab's
      // details and keeps its layout. Until then it brings the picture too.
      let live = surface.showsLive
      var delay = isVerifyingViewport
        ? Self.viewportVerifyInterval
        : (live ? Self.liveDetailsInterval : Self.liveFrameInterval)
      do {
        // Read each time: the toggle, expand, and rotation change it mid-watch.
        let requestChangeId = browserViewportChangeId
        let askedViewport = browserViewport
        let targetPhone = activeBrowserPhoneSize
        let viewportChanged = requestChangeId != lastViewportChangeId || askedViewport != lastAskedViewport
        if viewportChanged {
          lastViewportChangeId = requestChangeId
          lastAskedViewport = askedViewport
          // Drop conditional validator so the host returns the freshly reflowed frame immediately.
          displayedAt = nil
        }
        let answer = try await syncService.readWorkToolsBrowserTabFrame(
          tabId: tabId,
          laneId: laneId,
          maxWidth: Self.liveFrameMaxWidth,
          viewport: askedViewport,
          ifNoneMatchCapturedAt: !live && !isVerifyingViewport && liveFrameTabId == tabId && liveFrame != nil ? displayedAt : nil,
          live: live
        )
        guard !Task.isCancelled else { return }
        var image: UIImage?
        if let dataUrl = answer?.frame?.dataUrl {
          image = await Task.detached(priority: .userInitiated) { workToolsDecodeLiveFrame(dataUrl) }.value
          guard !Task.isCancelled else { return }
        }
        // A toggle can supersede a frame while it is in flight or decoding.
        guard requestChangeId == browserViewportChangeId else { continue }
        if let answer, answer.tabId != tabId { dropLiveFrame(); return }
        let unchanged = answer?.unchanged == true && displayedAt != nil &&
          answer?.frameCapturedAt == displayedAt && liveFrameTabId == tabId && liveFrame != nil
        if live {
          displayedAt = nil
          liveFrameInfo = answer
          liveFrameTabId = answer == nil ? nil : tabId
          liveFrame = nil
          if answer != nil { lastFrameAt = Date() }
        } else if unchanged || image != nil {
          if let image {
            liveFrame = image
            displayedAt = answer?.frame?.capturedAt
          }
          liveFrameTabId = tabId
          liveFrameInfo = answer
          lastFrameAt = Date()
        } else {
          displayedAt = nil
          if let answer { liveFrameInfo = answer }
          if Date().timeIntervalSince(lastFrameAt) > Self.liveFrameStaleAfter { dropLiveFrame() }
        }
        // Verify requested Phone / Desktop viewport state against host response.
        if let answer {
          reconcileViewportState(
            answer: answer,
            askedViewport: askedViewport,
            targetPhone: targetPhone,
            requestChangeId: requestChangeId,
            receivedFreshFrame: image != nil || surface.showsPage(since: browserViewportRequestedAt)
          )
          // Nothing to touch on a page that failed and cannot be loaded again.
          if browserInControl, answer.loadError != nil, answer.navigation == nil { requestBrowserControl(false) }
        }
      } catch {
        guard !Task.isCancelled else { return }
        if Date().timeIntervalSince(lastFrameAt) > Self.liveFrameStaleAfter { dropLiveFrame() }
        delay = Self.liveFrameRetryDelay
      }
      if case .applying = browserViewportState,
         let requestedAt = browserViewportRequestedAt,
         Date().timeIntervalSince(requestedAt) >= Self.viewportVerifyTimeout {
        browserViewportState = .blocked("No new picture yet. Try reloading the tab.")
      }
      let wait = delay - (ContinuousClock.now - started)
      if wait > .zero { try? await Task.sleep(for: wait) }
    }
  }

  /// Why the computer keeps its own layout for this page, in its words.
  private func viewportNote(in answer: WorkToolsBrowserTabFrame?) -> String? {
    guard let note = answer?.viewportNote?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty else { return nil }
    return note
  }

  /// Updates `browserViewportState` from the host's response so layout changes
  /// are verified and blocked states always surface an actionable reason.
  private func reconcileViewportState(
    answer: WorkToolsBrowserTabFrame,
    askedViewport: WorkToolsBrowserViewport?,
    targetPhone: Bool,
    requestChangeId: Int,
    receivedFreshFrame: Bool
  ) {
    // Drop responses from an earlier Phone ↔ Desktop toggle superseded while in flight.
    guard requestChangeId == browserViewportChangeId, targetPhone == activeBrowserPhoneSize else {
      return
    }
    if let note = viewportNote(in: answer) {
      // Each read repeats the note, so one the person closed stays closed.
      browserViewportState = note == dismissedViewportNote ? .idle : .blocked(note)
      return
    }
    dismissedViewportNote = nil
    if askedViewport != nil {
      if answer.viewportApplied == true {
        // A host acknowledgement alone cannot prove the displayed image reflowed.
        if receivedFreshFrame { browserViewportState = .applied(isPhone: targetPhone) }
        return
      }
      if answer.viewportApplied == nil, canControlBrowser {
        desktopIgnoresPhoneSize = true
        if case .applying = browserViewportState {
          browserViewportState = .blocked("Update \(Brand.name) on your computer to switch Phone and Desktop layouts.")
        } else {
          browserViewportState = .idle
        }
        return
      }
      if case .applying = browserViewportState,
         let requestedAt = browserViewportRequestedAt,
         Date().timeIntervalSince(requestedAt) >= Self.viewportVerifyTimeout {
        browserViewportState = .blocked("Desktop didn't confirm the layout change. Try reloading the tab.")
      }
    } else if !targetPhone, answer.supportsDesktopViewport != true {
      // Older Phone-only desktop clears Phone emulation after a 2 s hold when
      // reads stop carrying `viewport`: wait past the hold window before
      // confirming so a stale Phone frame at t=100ms isn't reported as Desktop.
      if case .applying = browserViewportState,
         let requestedAt = browserViewportRequestedAt {
        let elapsed = Date().timeIntervalSince(requestedAt)
        if elapsed >= Self.legacyDesktopClearGraceSeconds && receivedFreshFrame {
          browserViewportState = .applied(isPhone: false)
        }
      }
    }
  }

  /// Frames stopped: no picture, and out of control. The
  /// frame's info goes too, so a pending sign-in's sheet closes rather than
  /// waiting on a desktop this phone cannot reach.
  private func dropLiveFrame() {
    liveFrameInfo = nil
    guard liveFrame != nil else { return }
    liveFrame = nil
    liveFrameTabId = nil
    stopBrowserInput()
  }

  private func stopBrowserInput() {
    browserControlRequest = nil
    desiredBrowserControl = false
    pendingReloadAfterTakeOver = false
    pendingBlockedViewportIsPhone = nil
    browserInput.cancelAll()
    browserInControl = false
    browserControlBusy = false
    browserNotice = nil
    if browserHold != nil {
      startBrowserControlReconciliation()
    }
  }

  private func sendBrowserInput(_ event: WorkToolsBrowserTabInputEvent, tabId: String) {
    #if DEBUG
    if previewLiveBrowser { return }
    #endif
    guard liveTabId == tabId, liveFrameTabId == tabId, browserInControl, canControlBrowser else { return }
    let lane = laneId
    browserInput.enqueue(event, merge: { previous, next in
      guard case let .scroll(x, y, dy) = previous,
            case let .scroll(nx, ny, delta) = next,
            abs(x - nx) < 0.05, abs(y - ny) < 0.05,
            dy.sign == delta.sign, abs(dy + delta) <= 2_000 else { return nil }
      return .scroll(x: nx, y: ny, deltaY: dy + delta)
    }, send: { next in
      guard lane == laneId, tabId == liveTabId, tabId == liveFrameTabId,
            scenePhase == .active, browserInControl, canControlBrowser else { return }
      if surface.showsLive, surface.canControl {
        guard await surface.waitForControl(),
              tabId == liveTabId, scenePhase == .active, browserInControl else { return }
      }
      let accepted = try await syncService.sendWorkToolsBrowserTabInput(tabId: tabId, laneId: lane, event: next)
      if !accepted, tabId == liveTabId, browserInControl, !Task.isCancelled {
        browserNotice = "The browser couldn’t perform that action."
      }
    }, onFailure: { error in
      let taken = LiveSurfaceErrorCode.of(error) == LiveSurfaceErrorCode.controlTaken
      // This can come before the live view's own word of it.
      if taken { lostGivenControl = givenControlKey }
      stopBrowserInput()
      browserNotice = taken
        ? LiveSurfaceModel.ControlLoss.taken.message
        : "Control stopped. Check the tab and take over again."
    }, onOverflow: { _ in
      stopBrowserInput()
      browserNotice = "The connection fell behind. Unsent input was dropped."
    })
  }

  // MARK: - Closing a tab

  /// The × was tapped: the row turns into "Closing… Undo" and the close goes
  /// out once the undo window passes. No confirmation dialog: the window is
  /// the safety, the way Mail's undo-send is.
  private func scheduleTabClose(_ tab: WorkToolsBrowserTab) {
    guard pendingTabCloses[tab.id] == nil else { return }
    ADEHaptics.light()
    let tabId = tab.id
    let laneId = laneId
    pendingTabCloses[tabId] = Task { @MainActor in
      try? await Task.sleep(for: undoWindow)
      guard !Task.isCancelled else { return }
      pendingTabCloses[tabId] = nil
      await sendTabClose(tabId, laneId: laneId)
    }
  }

  private func undoTabClose(_ tabId: String) {
    guard let pending = pendingTabCloses.removeValue(forKey: tabId) else { return }
    pending.cancel()
    ADEHaptics.light()
  }

  private func sendTabClose(_ tabId: String, laneId: String) async {
    closedTabIds.insert(tabId)
    #if DEBUG
    if previewAllowsTabClose { return }
    #endif
    do {
      try await syncService.closeWorkToolsBrowserTab(laneId: laneId, tabId: tabId)
      if laneId == self.laneId { await refresh() }
    } catch {
      guard laneId == self.laneId else { return }
      // The tab is still open on the desktop: show it again, and say why.
      closedTabIds.remove(tabId)
      tabCloseError = error.localizedDescription
    }
  }

  /// The sheet is going away (or moving to another lane) with closes still
  /// waiting for `laneId`: the user asked for
  /// them and did not undo, so they go out now rather than being dropped.
  /// Nothing is left on screen to report a failure on; the tab simply stays
  /// open on the desktop and in the list next time.
  private func sendPendingTabClosesNow(laneId: String) {
    let tabIds = Array(pendingTabCloses.keys)
    guard !tabIds.isEmpty else { return }
    for task in pendingTabCloses.values { task.cancel() }
    pendingTabCloses = [:]
    let syncService = syncService
    Task { @MainActor in
      for tabId in tabIds {
        try? await syncService.closeWorkToolsBrowserTab(laneId: laneId, tabId: tabId)
      }
    }
  }

  /// The first open login handoff in this lane, if any.
  private var handoffReason: String? {
    state?.browser?.tabs.compactMap(\.handoffReason).first
  }

  /// Whether any chat in this lane is driving the browser right now. Nil from an
  /// older desktop and empty both read as "nobody".
  private var isAgentUsingBrowser: Bool {
    !(state?.agentBrowserPresence ?? []).isEmpty
  }

  private var browserUnavailableMessage: String {
    workToolsBrowserUnavailableMessage(state?.browserUnavailable)
  }

  private var browserSubtitle: String? {
    let tabs = visibleTabs
    guard !tabs.isEmpty else { return nil }
    return tabs.count == 1 ? "1 tab" : "\(tabs.count) tabs"
  }

  /// The last frame of the sheet's tool. The Mac Desktop sheet draws its own.
  private var latestObservation: WorkToolsObservation? {
    switch tool {
    case .browser: return state?.browser?.latestObservation
    case .appControl: return state?.appControl?.latestObservation
    case .macDesktop: return nil
    }
  }

  /// What the frame slot renders. Split out of the view so the one case that
  /// cannot be reached from a preview or a screenshot — a host that advertises
  /// `workTools.getLaneState` but not `workTools.readObservationPreview` — is
  /// covered by a test rather than by hoping.
  private var frameState: WorkToolsFrameState {
    let observationPath = latestObservation?.path
    return workToolsFrameState(
      observationPath: observationPath,
      loadedFramePath: frame == nil ? nil : loadedFramePath,
      unreadableFramePath: unreadableFramePath,
      supportsObservationPreview: syncService.supportsWorkToolsObservationPreview(laneId: laneId)
    )
  }

  /// The window's own title when the lane still knows it, else its id — the
  /// same choice the desktop panel makes, so one screen does not name a window
  /// the other cannot.
  static func strandedWindowLabel(
    _ stranded: WorkToolsMacDesktopNotParked,
    in windows: [WorkToolsMacDesktopWindow]
  ) -> String {
    let title = windows.first { $0.id == stranded.windowId }?.title?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if let title, !title.isEmpty { return title }
    return String(stranded.windowId)
  }

  /// The human half of a driver reason code. Mirrors
  /// `macDesktopNotParkedPhrase` in `shared/types/macDesktop.ts`; the host only
  /// sends codes worth showing, so there is no retry case to hide here — it is
  /// still mapped, because an older host may send one.
  static func notParkedPhrase(_ reason: String) -> String {
    let code = reason.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if code == "not_ready" || code == "window_not_ready" { return "is still opening" }
    if code == "escaped" || code == "window_escaped" || code == "gave_up" {
      return "keeps leaving the lane screen"
    }
    if code.contains("permission") || code.contains("accessibility") || code.contains("not_trusted") {
      return "needs Accessibility permission"
    }
    // Never the raw code: a user cannot act on "window_not_movable".
    return "couldn't move to the lane screen"
  }

  /// Where `refresh` takes the dev-server list from.
  private enum DevServerRead {
    /// The list the lane state carries: no scan on the host (the 3 s poll).
    case carried
    /// A fresh read, which also finds a server started outside ADE's
    /// terminals (opening the sheet, pull to refresh).
    case fresh
  }

  private func refresh(_ devServerRead: DevServerRead = .carried) async {
    #if DEBUG
    if let previewState {
      state = previewState
      if previewBrowserFixtures {
        devServers = [
          WorkToolsDevServer(port: 5173, url: "http://localhost:5173/"),
          WorkToolsDevServer(port: 4180, url: "http://localhost:4180/"),
        ]
      }
      frame = previewFrame
      loadedFramePath = previewFrame == nil ? nil : latestObservation?.path
      loaded = true
      return
    }
    #endif
    // Same gate the lane tool chips use. The sheet is only reachable from a
    // chip that has already checked this, but a reconnect to an older brain can
    // drop the action while the sheet is open — and a 3s timer must not keep
    // putting an unknown command on the wire.
    guard syncService.supportsWorkToolsState(laneId: laneId) else {
      dropStateOfAnotherLane()
      loaded = true
      return
    }
    let next = try? await syncService.fetchWorkToolsLaneState(laneId: laneId)
    guard !Task.isCancelled else { return }
    if let next {
      state = next
      stateLaneId = laneId
    } else {
      // One read that failed is a slow link or a dropped connection. Without
      // the last state the cards would go, with their pictures and the scroll.
      dropStateOfAnotherLane()
    }
    loaded = true
    if tool == .browser, syncService.supportsWorkToolsDevServers(laneId: laneId) {
      // The poll takes the list the lane state carries (no scan on the host);
      // opening the sheet and pulling to refresh ask for a fresh one, which
      // also finds a server started outside ADE's terminals.
      switch devServerRead {
      case .carried:
        if let known = next?.devServers {
          devServers = known
          devServersLoadFailed = false
        }
      case .fresh:
        do {
          let servers = try await syncService.listWorkToolsDevServers(laneId: laneId)
          guard !Task.isCancelled else { return }
          devServers = servers
          devServersLoadFailed = false
        } catch {
          // Keeps the last list rather than blanking it; the card says the
          // read failed only when it has nothing to show.
          devServersLoadFailed = true
        }
      }
    }
    await loadFrameIfNeeded()
    // The card retries a stopped stream and reloads its still on this tick.
    // While a live session is mounted that still is not polled: the picture
    // arrives on the socket and the one-shot placeholder loaded at session
    // start is all the fallback that is ever needed.
    macDesktopRefreshTick += 1
  }

  private func dropStateOfAnotherLane() {
    if stateLaneId != laneId { state = nil }
  }

  private func loadFrameIfNeeded() async {
    guard let path = latestObservation?.path else {
      frame = nil
      loadedFramePath = nil
      unreadableFramePath = nil
      return
    }
    guard loadedFramePath != path else { return }
    // The live view owns the mac-desktop observation while it is mounted. If
    // the top card is showing that tool, reuse the placeholder already loaded
    // for the card instead of starting the 3s still poll the stream replaced.
    if isLiveMacDesktopMounted, path == state?.macDesktop?.lastObservation?.screenshotPath {
      if loadedMacDesktopFramePath == path, let macDesktopFrame {
        frame = macDesktopFrame
        loadedFramePath = path
        unreadableFramePath = nil
      }
      return
    }
    // A host that advertises the state read but not the preview read cannot
    // send bytes at all. Nothing is put on the wire, and `frameState` says so
    // instead of spinning under a frame that is never coming.
    guard syncService.supportsWorkToolsObservationPreview(laneId: laneId) else { return }
    // The host already answered "no bytes" for this exact path. That verdict is
    // about the file, not the link, so re-asking every 3s would spin forever.
    guard unreadableFramePath != path else { return }
    let cacheKey = "work-tools-observation::\(path)"
    if let cached = await workSavedProofImage(cacheKey) {
      guard !Task.isCancelled else { return }
      frame = cached
      loadedFramePath = path
      unreadableFramePath = nil
      return
    }
    let preview: WorkToolsObservationPreview?
    do {
      preview = try await syncService.readWorkToolsObservationPreview(path: path, laneId: laneId)
    } catch {
      // Transient: a timeout or a dropped socket. Deliberately NOT recorded as
      // unreadable — the spinner stays and the next poll asks again.
      return
    }
    guard !Task.isCancelled else { return }
    // Megabytes of base64 and pixels, on every new frame: not on the main thread.
    let data = await Task.detached(priority: .userInitiated) {
      preview.flatMap { Self.decodeDataUrl($0.dataUrl) }
    }.value
    var image: UIImage?
    if let data { image = await workStoredProofImage(data, cacheKey: cacheKey) }
    guard !Task.isCancelled else { return }
    guard let image else {
      // The host answered and had nothing to give: the file is gone, over the
      // size cap, or not an image type it serves. A retry cannot change that.
      unreadableFramePath = path
      return
    }
    frame = image
    loadedFramePath = path
    unreadableFramePath = nil
  }

  /// Ceiling on a decoded observation frame. These are desktop-resolution PNG
  /// screenshots, so a real one lands well under this; 8 MiB clears even a
  /// Retina full-screen capture while bounding what a malformed or oversized
  /// payload can make the phone allocate. This decode runs on every poll while
  /// the sheet is open, so an unbounded one is a repeatable allocation.
  private nonisolated static let observationPreviewMaxBytes = 8 * 1024 * 1024

  /// Splits a `data:<mime>;base64,<payload>` URL. The host only ever sends this
  /// shape, but a malformed one must produce no image rather than a crash — and
  /// the size is checked before the bytes are allocated.
  nonisolated static func decodeDataUrl(_ dataUrl: String) -> Data? {
    guard dataUrl.hasPrefix("data:"), let commaIndex = dataUrl.firstIndex(of: ",") else { return nil }
    let payload = String(dataUrl[dataUrl.index(after: commaIndex)...])
    return WorkChatAttachmentImagePreview.base64DecodedImageData(
      payload,
      maxBytes: observationPreviewMaxBytes
    )
  }
}

/// The sign-in sheet for a desktop browser tab whose page asks for an HTTP
/// sign-in (Basic auth). What the person types goes straight to the page on
/// the desktop, which neither stores nor logs it. Cancel cancels the sign-in
/// there, and the page shows what the site sends without one.
private struct WorkToolsHttpAuthSheet: View {
  let challenge: WorkToolsHttpAuthChallenge
  /// Sends the answer; false when the desktop refused it.
  let answer: ((username: String, password: String)?) async -> Bool

  @Environment(\.dismiss) private var dismiss
  @State private var username = ""
  @State private var password = ""
  @State private var sending = false
  @State private var failed = false
  @FocusState private var focusedField: Field?

  private enum Field { case username, password }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField("Username", text: $username)
            .textContentType(.username)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .focused($focusedField, equals: .username)
            .submitLabel(.next)
            .onSubmit { focusedField = .password }
          SecureField("Password", text: $password)
            .textContentType(.password)
            .focused($focusedField, equals: .password)
            .submitLabel(.go)
            .onSubmit { send(signIn: true) }
        } header: {
          Text("Sign in to \(challenge.target)")
        } footer: {
          VStack(alignment: .leading, spacing: 6) {
            if let realm = challenge.realm, !realm.isEmpty {
              Text("The site says: \(realm)")
            }
            if challenge.isInsecure {
              Text("This connection is not encrypted.")
                .foregroundStyle(ADEColor.warning)
            }
            Text("The page is open on the desktop. \(Brand.name) passes what you type to it and does not store it.")
          }
        }
        if failed {
          Section {
            Text("The desktop didn't take this. The sign-in may have ended there; check the page.")
              .font(.footnote)
              .foregroundStyle(ADEColor.danger)
          }
        }
      }
      .disabled(sending)
      .navigationTitle("Sign in")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { send(signIn: false) }
            .disabled(sending)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Sign in") { send(signIn: true) }
            .disabled(sending)
        }
      }
    }
    // Only Cancel or Sign in closes it: a swipe would leave the page waiting.
    .interactiveDismissDisabled()
    .onAppear { focusedField = .username }
  }

  private func send(signIn: Bool) {
    guard !sending else { return }
    sending = true
    failed = false
    let credentials = signIn ? (username: username, password: password) : nil
    Task { @MainActor in
      let ok = await answer(credentials)
      sending = false
      if ok {
        dismiss()
      } else {
        failed = true
      }
    }
  }
}
