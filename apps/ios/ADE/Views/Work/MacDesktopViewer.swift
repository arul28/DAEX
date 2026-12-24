import Combine
import SwiftUI
import UIKit

/// The live view of the lane's private macOS (or Windows) screen, on the live
/// stage like the simulator (`LiveStage`).
///
/// The picture is the whole surface: full screen on a phone (and the Duo's
/// front screen), or the whole tools pane beside or above the chat on a large
/// display. The shared toolbar handles navigation and input modes. The
/// actions menu keeps thread-specific actions like Return to agent, Stop,
/// Placement and Reconnect. Turn rotates the picture so a wide
/// screen can fill a tall page; it is remembered per place (`LiveStageTurns`).
///
/// While watching, the picture zooms (pinch, pan, double-tap) and a single
/// tap opens the menu. Take over opens the control deck under the picture
/// (`MacDesktopTakeoverStage`): a precision trackpad, keys, modifiers,
/// shortcuts and the phone's keyboard, with this view's lease, so the menu
/// can return it (or Esc on a hardware keyboard). The zoom stays through
/// control and every touch maps through it. In Touch mode the finger on the
/// picture is the pointer, and on a phone shown full screen Take over turns
/// the phone to landscape and holds it (unless the picture is already
/// turned); Return puts back the orientation from before. Over a pane the
/// phone never turns.
///
/// It runs its own live subscription under its own id. The tools sheet pauses
/// its inline picture while a viewer it opened is up, and even if both were
/// live, two ids cannot unsubscribe each other on the host.
struct MacDesktopViewer: View {
  let laneId: String
  /// The chat this viewer was opened from, so an inspect handoff goes back to
  /// the right composer. Nil for a viewer opened without a chat.
  var chatSessionId: String?
  /// Where the stage draws it. Changes without re-creating the viewer.
  var presentation: LiveStagePresentation = .fullScreen
  /// What the menu button keeps clear of; nil reads this view's safe area.
  var chromeInsets: EdgeInsets?
  #if DEBUG
  /// Fixture seam (`-adePreviewScreen mac-desktop-viewer`): a seeded state and
  /// a drawn stand-in for the picture, with no sync and no subscription.
  var preview: MacDesktopViewerPreview?
  #endif

  /// Poll cadence for the lease, recording and stream summary. Same as the
  /// tools sheet: this is a surface the user opened to watch.
  private static let refreshInterval: Duration = .seconds(3)

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.liveStageTransparentBackdrop) private var transparentBackdrop
  @Environment(\.liveStageEmbeddedInDrawer) private var embeddedInDrawer
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar
  @Environment(\.duoLayout) private var duo
  @Environment(\.windowIsLandscape) private var windowIsLandscape

  /// Seeded with the caller's last snapshot so the ribbon and the picture's
  /// geometry are right on the first frame rather than after the first poll.
  @State private var desktop: WorkToolsMacDesktopState?
  @State private var session: MacDesktopLiveSession?
  @StateObject private var lease = MacDesktopControlHolder()
  /// Account video remains available if the native lane stream is unavailable.
  @State private var failedNativeCloudID: String?
  @StateObject private var cloudMac = CloudMacScreenModel()
  #if DEBUG
  /// The fixture's stand-in session: never started, so it subscribes to
  /// nothing. It only gives the deck the picture's shape (16:10).
  @StateObject private var previewSession = MacDesktopLiveSession(
    laneId: "preview",
    subscriptionId: "preview",
    viewerLabel: nil,
    hostName: "the Mac",
    botScreen: MacDesktopLiveSession.BotScreen(botId: "preview", machineKey: "preview", width: 1728, height: 1080)
  )
  #endif
  /// The Off card's Start is in flight. Opening this viewer never starts a
  /// display; only that button does.
  @State private var starting = false
  @State private var startError: String?
  @State private var stopping = false
  @State private var stopLoss: String?
  /// The last read failed, so the window list can be out of date.
  @State private var readFailed = false
  @State private var orientation = MacDesktopViewerOrientation()
  @ObservedObject private var turns = LiveStageTurns.shared
  @ObservedObject private var chatHolds = WorkChatToolHoldsStore.shared
  @ObservedObject private var holdRuns = WorkToolHoldRuns.shared
  /// The Turn key from before Take over turned the phone; nil otherwise.
  @State private var controlTurnKey: String?
  @State private var menuOpen = false
  @State private var railKeyboardOn = false
  @State private var railShortcutsOpen = false
  @State private var laptopCombinedPad = false
  /// Trackpad (the deck drives a pointer) or Touch (the finger is the pointer).
  @SavedSetting(MacDesktopInputMode.storageKey) private var inputModeRaw = MacDesktopInputMode.trackpad.rawValue
  @State private var hint: String?
  @State private var hintTask: Task<Void, Never>?
  #if DEBUG
  @State private var previewControlling = false
  #endif
  /// The frozen inspect view, over everything, until its Close resumes the live
  /// subscription.
  @State private var inspect: LiveInspectMarkupModel?

  #if DEBUG
  init(
    laneId: String,
    initialState: WorkToolsMacDesktopState?,
    chatSessionId: String? = nil,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil,
    preview: MacDesktopViewerPreview? = nil
  ) {
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    self.preview = preview
    _desktop = State(initialValue: preview?.desktop ?? initialState)
    _previewControlling = State(initialValue: preview?.controlling ?? false)
  }
  #else
  init(
    laneId: String,
    initialState: WorkToolsMacDesktopState?,
    chatSessionId: String? = nil,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil
  ) {
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    _desktop = State(initialValue: initialState)
  }
  #endif

  private var isPreview: Bool {
    #if DEBUG
    preview != nil
    #else
    false
    #endif
  }

  private var controlling: Bool {
    #if DEBUG
    if preview != nil { return previewControlling }
    #endif
    return lease.controlling || cloudMac.controls
  }

  /// The Cloud Mac eligible for the NoMac fallback when native streaming is
  /// unavailable. Only the main display can be reached through that viewer.
  private var cloudMacInstanceId: String? {
    guard !isPreview, macDesktopIsMainDisplay(desktop?.display), desktop?.windowsDesktop == nil, desktop?.linuxDesktop == nil else { return nil }
    let remote = workParseRemoteLaneId(laneId)
    guard let instance = syncService.cloudLaneInstance(fleetKey: remote?.machineKey, laneId: remote?.laneId ?? laneId, origin: nil),
          instance.isMac, !instance.isGone else { return nil }
    return instance.id
  }

  var body: some View {
    lifecycleModifiers(viewerBody)
  }

  private var hasDisplayForStage: Bool {
    #if DEBUG
    if isPreview { return desktop?.display != nil }
    #endif
    if cloudMac.inUse { return desktop?.display != nil }
    // A paused session keeps its picture, and so its layout, through a drop.
    return desktop?.display != nil && session != nil
  }

  private var activeLaptopMode: MacDesktopLaptopMode {
    MacDesktopLaptopModeLogic.activeMode(
      keyboardOn: railKeyboardOn,
      inputMode: inputMode.wrappedValue,
      combinedPad: laptopCombinedPad
    )
  }

  private func selectLaptopMode(_ mode: MacDesktopLaptopMode) {
    MacDesktopLaptopModeLogic.apply(
      mode,
      inputMode: inputMode,
      keyboardOn: $railKeyboardOn,
      combinedPad: $laptopCombinedPad
    )
  }

  private var viewerBody: some View {
    return ZStack {
      if presentation.isFullScreen || !transparentBackdrop {
        Color.black.ignoresSafeArea()
      }
      GeometryReader { root in
        let safe = chromeInsets ?? root.safeAreaInsets
        let totalSize = CGSize(
          width: root.size.width + root.safeAreaInsets.leading + root.safeAreaInsets.trailing,
          height: root.size.height + root.safeAreaInsets.top + root.safeAreaInsets.bottom
        )
        let canFoldHalf = presentation.isFullScreen && !turned && hasDisplayForStage
        let isLaptopFold = canFoldHalf && duo.fold.isStacked
        let chromeInControlHalf = canFoldHalf && duo.fold.frame != nil
        let rightRail = presentation.isFullScreen
          && MacDesktopChromeLayout.usesVerticalRightRail(size: totalSize, safe: root.safeAreaInsets, duo: duo)
        HStack(spacing: 0) {
          VStack(spacing: 0) {
            if !rightRail && !chromeInControlHalf {
              horizontalBar(safe: safe)
            }
            if rightRail || !chromeInControlHalf {
              hintBanner
            }
            stageHost(
              safe: safe,
              rightRail: rightRail,
              isLaptopFold: isLaptopFold,
              chromeInControlHalf: chromeInControlHalf
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
          }
          if rightRail {
            verticalActionRail(safe: root.safeAreaInsets, totalSize: totalSize)
              .frame(width: root.safeAreaInsets.trailing)
          }
        }
        .ignoresSafeArea(
          isLaptopFold ? .all : .container,
          edges: presentation.isPane
            ? (embeddedInDrawer ? [] : .vertical)
            : .all
        )
      }
      .ignoresSafeArea(.keyboard, edges: presentation.isFullScreen && !turned && !cloudMac.inUse ? .bottom : [])
    }
    .environment(\.colorScheme, .dark)
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || duo.fold.isStacked) ? .hidden : .automatic)
    .fullScreenCover(isPresented: Binding(
      get: { inspect != nil },
      set: { presented in if !presented, inspect != nil { exitInspect() } }
    )) {
      if let inspect {
        LiveInspectStage(model: inspect, onClose: exitInspect)
      }
    }
    .laneScreenStopQuestion(seat: stopSeat, loss: $stopLoss) { stopScreen() }
  }

  /// The subscription's and the poll's lifetime.
  private func lifecycleModifiers<Content: View>(_ content: Content) -> some View {
    streamModifiers(content
      .task(id: laneId) {
        guard !isPreview else { return }
        await refresh()
        while !Task.isCancelled {
          try? await Task.sleep(for: Self.refreshInterval)
          guard !Task.isCancelled else { return }
          await refresh()
        }
      }
      .onAppear {
        orientation.openedIn = MacDesktopViewerRotation.currentOrientation()
        lease.onReturn = { handBackHold() }
        updateLifecycle()
        updateIdleTimer()
      }
      .notesLaneWatching(laneId: laneId, tool: "mac-desktop", using: syncService)
      // The agent waits for the person here: show Take over with what it asks.
      .onChange(of: screenHold?.isWaiting == true && !controlling, initial: true) { _, waits in
        if waits, !isPreview { menuOpen = true }
      }
      .onDisappear {
        hintTask?.cancel()
        cloudMac.stop()
        stopSession()
        // Take over holds the lease with no session of this view's own.
        lease.release(laneId: laneId, using: syncService)
        // It holds this view, which holds the lease.
        lease.onReturn = nil
        restoreOrientationOnClose()
        if !isPreview { UIApplication.shared.isIdleTimerDisabled = false }
      }
      .task(id: givenControlKey) {
        guard givenControlKey != nil, !controlling else { return }
        if cloudMac.inUse { return cloudMacTakeOver() }
        // The key is set with the session, before its first picture, and
        // `takeControl` refuses until the picture is live.
        while session?.phase != .live {
          do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
        }
        if !controlling { takeControl() }
      }
      // A Cloud Mac's page renews the lease here; the video's picture renews its own.
      .task(id: cloudMac.inUse ? lease.holderId : nil) {
        if cloudMac.inUse { await lease.heartbeat(laneId: laneId, using: syncService) }
      }
      .onChange(of: lease.controlling) { _, next in
        // Without the lease the agent drives: the Cloud Mac's page goes back to watching.
        if !next { cloudMac.setControl(false) }
        controlOrientationChanged(wantsLandscape)
        updateIdleTimer()
      }
      // Touch wants the whole width; the trackpad deck fits best upright.
      .onChange(of: inputModeRaw) { _, _ in controlOrientationChanged(wantsLandscape) }
      // Moved off the phone's whole screen (unfolded into the pane) while
      // holding landscape: let the display go where it wants.
      .onChange(of: turnsPhone) { _, turns in
        if !turns, orientation.locksLandscape {
          _ = orientation.endControl()
          MacDesktopViewerRotation.apply(lockLandscape: false, request: nil)
        }
      }
      .onChange(of: presentation) { _, _ in updateIdleTimer() }
      .onChange(of: lease.notice) { _, notice in
        if let notice { flashHint(notice, warning: true) }
      }
      .onChange(of: lease.errorText) { _, text in
        if let text { flashHint(text, warning: true) }
      }
      .onChange(of: cloudMac.notice) { _, notice in
        if let notice { flashHint(notice, warning: true) }
      }
      .onChange(of: cloudMac.controls) { _, control in
        if control { flashHint("You have control. The menu returns it.", warning: false) }
        updateIdleTimer()
      }
      // Control of the Mac ended (Return to agent, a Take over that failed, the
      // viewer went away): the lease Take over took goes back with it.
      .onChange(of: cloudMac.wantsControl) { _, wants in
        if !wants { lease.release(laneId: laneId, using: syncService) }
      })
  }

  /// What starts, stops and picks the picture's source. Apart from the rest:
  /// one chain of all of them is too long for the type checker.
  private func streamModifiers<Content: View>(_ content: Content) -> some View {
    content
      .onChange(of: scenePhase) { _, phase in
        if phase == .background { lease.release(laneId: laneId, using: syncService) }
        updateLifecycle()
      }
      .onChange(of: syncService.isLaneMachineConnected(laneId: laneId)) { _, connected in
        if connected, case .error = cloudMac.phase { cloudMac.retry() }
      }
      // Every transition, from the service itself: through the menu-safe
      // publisher a drop and reconnect under an open menu could coalesce
      // into no change, and the stream would not restart.
      .onReceive(syncService.$connectionState.removeDuplicates().receive(on: DispatchQueue.main)) { _ in updateLifecycle() }
      // A lane on another machine rides that machine's socket instead.
      .onReceive(machineListChanges) { _ in updateLifecycle() }
      .onChange(of: isLiveCapable) { _, _ in updateLifecycle() }
      .onChange(of: cloudMacInstanceId) { _, _ in updateLifecycle() }
      // An older account server (no link) hands the picture back to this view's video.
      .onChange(of: cloudMac.phase) { _, _ in updateLifecycle() }
      .dropsHeldPicture(using: syncService) {
        guard session?.isPaused == true else { return }
        stopSession()
        updateLifecycle()
      }
  }

  private var machineListChanges: AnyPublisher<Void, Never> {
    syncService.machineFleet?.$machines.map { _ in () }.receive(on: DispatchQueue.main).eraseToAnyPublisher()
      ?? Empty().eraseToAnyPublisher()
  }

  // MARK: - Stage

  private var cornerRadius: CGFloat { presentation.screenCornerRadius }

  private func stageHost(
    safe: EdgeInsets,
    rightRail: Bool,
    isLaptopFold: Bool,
    chromeInControlHalf: Bool
  ) -> some View {
    let gap: CGFloat = (presentation.isPane && !embeddedInDrawer) ? presentation.pictureGap : 0
    return ZStack(alignment: .bottom) {
      GeometryReader { box in
        let container = CGSize(width: max(0, box.size.width - gap * 2), height: max(0, box.size.height - gap * 2))
        let inner = turned ? CGSize(width: container.height, height: container.width) : container
        stageContent(
          safe: safe,
          rightRail: rightRail,
          isLaptopFold: isLaptopFold,
          chromeInControlHalf: chromeInControlHalf
        )
        .frame(width: inner.width, height: inner.height)
        .livePictureViewport()
        .liveStageQuarterTurn(turned, in: container)
        .position(x: gap + container.width / 2, y: gap + container.height / 2)
        .frame(width: box.size.width, height: box.size.height)
      }
    }
  }

  @ViewBuilder
  private func stageContent(
    safe: EdgeInsets,
    rightRail: Bool,
    isLaptopFold: Bool,
    chromeInControlHalf: Bool
  ) -> some View {
    #if DEBUG
    if preview != nil {
      previewStage(
        safe: safe,
        rightRail: rightRail,
        isLaptopFold: isLaptopFold,
        chromeInControlHalf: chromeInControlHalf
      )
    } else {
      liveStage(
        safe: safe,
        rightRail: rightRail,
        isLaptopFold: isLaptopFold,
        chromeInControlHalf: chromeInControlHalf
      )
    }
    #else
    liveStage(
      safe: safe,
      rightRail: rightRail,
      isLaptopFold: isLaptopFold,
      chromeInControlHalf: chromeInControlHalf
    )
    #endif
  }

  @ViewBuilder
  private func liveStage(
    safe: EdgeInsets,
    rightRail: Bool,
    isLaptopFold: Bool,
    chromeInControlHalf: Bool
  ) -> some View {
    if cloudMac.inUse, let display = desktop?.display {
      // NoMac's picture needs no connection to the lane's machine; only control does.
      if isLaptopFold {
        cloudMacLaptopStage(display)
      } else {
        cloudMacStage(display)
      }
    } else if let session, let display = desktop?.display {
      // Before the reasons below: a paused session has a picture to show, and a
      // dropped connection makes some of them true.
      ZStack {
        takeoverStage(
          display: display,
          session: session,
          safe: safe,
          rightRail: rightRail,
          isLaptopFold: isLaptopFold,
          chromeInControlHalf: chromeInControlHalf,
          previewControlling: nil
        )
        .overlay { controlRing }
        MacDesktopViewerStatusOverlay(
          session: session,
          hostError: desktop?.stream?.lastError,
          offline: !syncService.presentedLink.showsLive && !syncService.isLaneMachineConnected(laneId: laneId),
          onReconnect: { reconnect() }
        )
        .onReceive(session.$phase.receive(on: DispatchQueue.main)) { phase in
          guard case .failed = phase, self.session === session,
                let id = cloudMacInstanceId, failedNativeCloudID != id else { return }
          failedNativeCloudID = id
          updateLifecycle()
        }
      }
    } else if !syncService.supportsMacDesktopStream(laneId: laneId) {
      MacDesktopStageMessage(text: syncService.laneMachineShowsLive(laneId: laneId)
        ? "Live video isn't available from \(syncService.laneMachineName(laneId: laneId))."
        : "Waiting for the connection to \(syncService.laneMachineName(laneId: laneId))…")
    } else if desktop?.supported == false {
      MacDesktopStageMessage(text: "A lane screen can't run on \(syncService.laneMachineName(laneId: laneId)).")
    } else if desktop?.display != nil {
      if !syncService.laneMachineShowsLive(laneId: laneId) {
        MacDesktopStageMessage(text: "Waiting for the connection to \(syncService.laneMachineName(laneId: laneId))…")
      } else {
        ProgressView().tint(.white)
      }
    } else if desktop == nil {
      ProgressView().tint(.white)
    } else {
      offCard
    }
  }

  private func stageInsets(safe: EdgeInsets, rightRail: Bool, isLaptopFold: Bool) -> EdgeInsets {
    if isLaptopFold || presentation.isPane { return EdgeInsets() }
    if rightRail {
      return EdgeInsets(top: 0, leading: safe.leading, bottom: 0, trailing: 0)
    }
    return EdgeInsets(top: 0, leading: safe.leading, bottom: 0, trailing: safe.trailing)
  }

  private func takeoverStage(
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    safe: EdgeInsets,
    rightRail: Bool,
    isLaptopFold: Bool,
    chromeInControlHalf: Bool,
    previewControlling: Bool?
  ) -> some View {
    let insets = stageInsets(safe: safe, rightRail: rightRail, isLaptopFold: isLaptopFold)
    #if DEBUG
    return MacDesktopTakeoverStage(
      laneId: laneId,
      display: display,
      session: session,
      lease: lease,
      family: MacDesktopHostFamily(desktop),
      inputMode: inputMode,
      cornerRadius: cornerRadius,
      insets: insets,
      trailingDeckSafeInset: 0,
      externalKeyboardOn: $railKeyboardOn,
      externalShortcutsOpen: $railShortcutsOpen,
      externalLaptopCombinedPad: $laptopCombinedPad,
      laptopHeaderHandlesModes: isLaptopFold,
      showsControlHalfWhenWatching: chromeInControlHalf,
      onTap: { toggleMenu() },
      previewControlling: previewControlling,
      previewHeading: screenTitle,
      controlHalfHeader: {
        if isLaptopFold {
          VStack(spacing: 0) {
            laptopControlStrip
            hintBanner
          }
        } else if !rightRail && chromeInControlHalf {
          VStack(spacing: 0) {
            horizontalBar(safe: safe, inControlHalf: true)
            hintBanner
          }
        }
      },
      watchingControlHalf: { watchingHalfPanel }
    )
    #else
    return MacDesktopTakeoverStage(
      laneId: laneId,
      display: display,
      session: session,
      lease: lease,
      family: MacDesktopHostFamily(desktop),
      inputMode: inputMode,
      cornerRadius: cornerRadius,
      insets: insets,
      trailingDeckSafeInset: 0,
      externalKeyboardOn: $railKeyboardOn,
      externalShortcutsOpen: $railShortcutsOpen,
      externalLaptopCombinedPad: $laptopCombinedPad,
      laptopHeaderHandlesModes: isLaptopFold,
      showsControlHalfWhenWatching: chromeInControlHalf,
      onTap: { toggleMenu() },
      controlHalfHeader: {
        if isLaptopFold {
          VStack(spacing: 0) {
            laptopControlStrip
            hintBanner
          }
        } else if !rightRail && chromeInControlHalf {
          VStack(spacing: 0) {
            horizontalBar(safe: safe, inControlHalf: true)
            hintBanner
          }
        }
      },
      watchingControlHalf: { watchingHalfPanel }
    )
    #endif
  }

  /// Laptop posture split for DAEX Cloud Mac's NoMac viewer: full desktop until
  /// the fold midpoint in the top half, chrome and status in the lower half.
  private func cloudMacLaptopStage(_ display: WorkToolsMacDesktopDisplay) -> some View {
    GeometryReader { proxy in
      let direct = DuoFoldReading.fold(in: proxy).frame
      let fold: CGRect? = direct ?? duo.fold.frame.map { rect in
        let frame = proxy.frame(in: .global)
        return rect.offsetBy(dx: -frame.minX, dy: -frame.minY)
      }
      let splitY: CGFloat = min(proxy.size.height, max(0, (fold?.midY ?? proxy.size.height * 0.5).rounded()))
      let bottomHeight = max(0, proxy.size.height - splitY)
      let clearance: CGFloat = min(max(0, ((fold?.maxY ?? splitY) - splitY).rounded(.up)), max(0, bottomHeight - 44))
      ZStack(alignment: .topLeading) {
        cloudMacStage(display)
          .frame(width: proxy.size.width, height: splitY)
          .clipped()
        VStack(spacing: 0) {
          if clearance > 0 {
            Color.clear.frame(height: clearance)
          }
          VStack(spacing: 0) {
            laptopControlStrip
            hintBanner
          }
          .fixedSize(horizontal: false, vertical: true)
          .layoutPriority(2)
          MacDesktopWatchingHalfPanel(
            title: controlling ? "Controlling \(screenTitle)" : "Watching \(screenTitle)",
            subtitle: controlling
              ? "Touch the Mac screen above directly. Tap Return to agent when done."
              : macDesktopViewerRibbon(
                controlling: controlling,
                lease: desktop?.lease,
                machineName: syncService.laneMachineName(laneId: laneId)
              ),
            primaryTitle: controlling
              ? (cloudMac.switching ? "Returning…" : "Return to agent")
              : (cloudMac.phase == .ready ? (cloudMac.switching ? "Taking over…" : "Take over") : nil),
            primarySystemImage: controlling ? "arrow.uturn.backward" : "hand.point.up.left.fill",
            primaryDisabled: cloudMac.switching,
            onPrimary: controlling
              ? { stopControlFromChrome() }
              : (cloudMac.phase == .ready ? { startControlFromChrome() } : nil),
            secondaryTitle: cloudMac.phase == .ready ? "Reconnect" : nil,
            secondarySystemImage: "arrow.clockwise",
            onSecondary: cloudMac.phase == .ready ? { cloudMac.retry() } : nil
          )
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(width: proxy.size.width, height: bottomHeight, alignment: .top)
        .background(MacDesktopDeckStyle.panel)
        .overlay(alignment: .top) {
          Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5)
        }
        .clipped()
        .offset(y: splitY)
      }
    }
  }

  /// A DAEX Cloud Mac's screen in NoMac's viewer. Watching: a clear layer
  /// takes every touch (a tap opens the menu), so nothing reaches the Mac.
  /// Controlling: touches go straight to the Mac; the menu's Return to agent goes back.
  @ViewBuilder
  private func cloudMacStage(_ display: WorkToolsMacDesktopDisplay) -> some View {
    let ratio = display.width > 0 && display.height > 0 ? CGFloat(display.width) / CGFloat(display.height) : 16.0 / 10.0
    switch cloudMac.phase {
    case .ready:
      if let link = cloudMac.link, let url = URL(string: link.url), cloudMacViewURLAllowed(url) {
        NoMacViewerWebView(
          url: url,
          interactive: cloudMac.controls,
          // The link itself was checked; the page may move within NoMac's own site, never off it.
          allowsNavigation: cloudIsNoMacPage,
          onLoadError: { cloudMac.pageFailed($0) },
          onProcessEnded: { cloudMac.pageDied() },
          onStatus: { cloudMac.pageSaid($0) }
        )
          .background(Color.black)
          .frame(maxWidth: .infinity)
          .aspectRatio(ratio, contentMode: .fit)
          .liveStageReportsAspect(ratio)
          .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
          .overlay {
            if !cloudMac.controls {
              Color.clear
                .contentShape(Rectangle())
                .onTapGesture { toggleMenu() }
                .accessibilityLabel("Mac screen, watch only. Open the menu to take over.")
            }
          }
          .overlay { controlRing }
          .accessibilityIdentifier("MacDesktopViewer.CloudMacScreen")
      } else {
        ProgressView().tint(.white)
      }
    case .error(let message):
      VStack(spacing: 12) {
        MacDesktopStageMessage(text: message)
        Button {
          ADEHaptics.light()
          cloudMac.retry()
        } label: {
          Text("Retry")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 18)
            .padding(.vertical, 9)
            .background(Color.white.opacity(0.16), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("MacDesktopViewer.CloudMacRetry")
      }
    default:
      VStack(spacing: 10) {
        ProgressView().tint(.white)
        MacDesktopStageMessage(text: "Opening the Mac's screen…")
      }
    }
  }

  /// Over the pane, an orange edge says the finger belongs to the screen.
  /// Full screen the menu button's ring says it.
  @ViewBuilder
  private var controlRing: some View {
    if controlling, presentation.isPane {
      RoundedRectangle(cornerRadius: cornerRadius + 3, style: .continuous)
        .strokeBorder(ADEColor.warning, lineWidth: 3)
        .padding(-3)
        .allowsHitTesting(false)
    }
  }

  #if DEBUG
  /// The real takeover stage and deck over the drawn stand-in picture. No
  /// session, no lease and no sync call: input stays on the phone (the
  /// pointer's mark, latched keys and the trackpad's glow still answer).
  @ViewBuilder
  private func previewStage(
    safe: EdgeInsets,
    rightRail: Bool,
    isLaptopFold: Bool,
    chromeInControlHalf: Bool
  ) -> some View {
    if let display = desktop?.display {
      takeoverStage(
        display: display,
        session: previewSession,
        safe: safe,
        rightRail: rightRail,
        isLaptopFold: isLaptopFold,
        chromeInControlHalf: chromeInControlHalf,
        previewControlling: previewControlling
      )
      .overlay { controlRing }
    }
  }
  #endif

  // MARK: - Shared chrome (Vertical Rail / Laptop Strip / Horizontal Bar)

  private var isControlBusy: Bool {
    cloudMac.inUse ? cloudMac.switching : lease.busy
  }

  private var canTakeControlNow: Bool {
    cloudMac.inUse ? (cloudMac.phase == .ready) : (showsControl && controlBlocker == nil)
  }

  private func startControlFromChrome() {
    if cloudMac.inUse {
      cloudMacTakeOver()
    } else {
      takeControl()
    }
  }

  private func stopControlFromChrome() {
    if cloudMac.inUse {
      cloudMac.setControl(false)
    } else {
      returnControl()
    }
    handBackHold()
  }

  private var chromeModel: MachineDesktopPlayerChromeModel {
    let isBook = presentation.isFullScreen && !turned && !duo.fold.isStacked && duo.fold.frame != nil
    let detail = macDesktopViewerRibbon(
      controlling: controlling,
      lease: desktop?.lease,
      machineName: syncService.laneMachineName(laneId: laneId)
    )
    let secondary: MachineDesktopPlayerChromeModel.SecondaryAction? = canInspect
      ? .init(
        systemImage: "viewfinder",
        title: "Inspect",
        caption: "Inspect",
        accessibilityLabel: "Inspect",
        identifier: "MacDesktopViewer.Inspect",
        disabled: false,
        action: { beginInspect() }
      )
      : nil
    return MachineDesktopPlayerChromeModel(
      name: screenTitle,
      displayTitle: detail,
      isTemporaryDisplay: false,
      isPlaying: hasDisplayForStage,
      canControl: cloudMac.inUse ? (cloudMac.phase == .ready) : showsControl,
      isControlling: controlling,
      isControlBusy: isControlBusy,
      isLocked: false,
      closeBusy: false,
      actionBusy: stopping || starting,
      sendingFile: false,
      canSendFile: false,
      isBookFold: isBook,
      laptopMode: activeLaptopMode,
      showsClose: !embeddedInDrawer || stageClose != nil,
      closeAccessibilityLabel: "Close",
      closeIdentifier: "MacDesktopViewer.Close",
      secondaryAction: secondary,
      showsInputControls: !cloudMac.inUse && (isPreview || session != nil),
      isRecording: desktop?.recording?.running == true,
      controlDisabled: !cloudMac.inUse && controlBlocker != nil,
      onClose: { close() },
      onTakeControl: { startControlFromChrome() },
      onStopControl: { stopControlFromChrome() },
      onOpenShortcuts: { railShortcutsOpen = true },
      onSelectLaptopMode: { selectLaptopMode($0) },
      onSendFile: {},
      onOpenApp: { _ in }
    )
  }

  private var threadActionsMenuButton: some View {
    Button { toggleMenu() } label: {
      Image(systemName: "ellipsis")
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(.white.opacity(0.9))
        .frame(width: 32, height: 32)
        .background(menuOpen ? Color.white.opacity(0.22) : Color.white.opacity(0.10), in: Circle())
        .frame(minWidth: 34, minHeight: 40)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .popover(isPresented: $menuOpen) {
      menuPanel
        .presentationCompactAdaptation(.popover)
        .presentationBackground(.clear)
    }
    .accessibilityLabel("Screen actions")
    .accessibilityIdentifier("MacDesktopViewer.Actions")
  }

  private func verticalActionRail(safe: EdgeInsets, totalSize: CGSize) -> some View {
    let topPad = MacDesktopChromeLayout.railClockClearance(size: totalSize, safe: safe, duo: duo)
    return MachineDesktopVerticalRail(
      model: chromeModel,
      topPad: topPad,
      availableHeight: max(0, totalSize.height - topPad - safe.bottom)
    ) {
      threadActionsMenuButton
    }
  }

  private var laptopControlStrip: some View {
    MachineDesktopLaptopStrip(model: chromeModel) {
      threadActionsMenuButton
    }
  }

  private func horizontalBar(safe: EdgeInsets, inControlHalf: Bool = false) -> some View {
    let topPad: CGFloat = {
      if inControlHalf || duo.fold.isStacked { return 0 }
      if presentation.isPane { return embeddedInDrawer ? 0 : (chromeInsets?.top ?? 0) }
      return duo.hasFold ? 0 : safe.top
    }()
    return MachineDesktopHorizontalBar(
      model: chromeModel,
      topPad: topPad,
      leadingPad: (inControlHalf || presentation.isPane) ? 10 : max(10, safe.leading),
      trailingPad: presentation.isPane ? 10 : max(10, safe.trailing)
    ) {
      threadActionsMenuButton
    }
  }

  @ViewBuilder
  private var hintBanner: some View {
    if let hint {
      Button {
        hintTask?.cancel()
        self.hint = nil
      } label: {
        HStack(spacing: 8) {
          Text(hint)
            .font(.footnote)
            .foregroundStyle(.white.opacity(0.92))
            .lineLimit(2)
            .multilineTextAlignment(.leading)
          Spacer(minLength: 8)
          Image(systemName: "xmark")
            .font(.caption2.weight(.bold))
            .foregroundStyle(.white.opacity(0.55))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
      }
      .buttonStyle(.plain)
      .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    }
  }

  private var watchingHalfPanel: some View {
    let ribbon = macDesktopViewerRibbon(
      controlling: controlling,
      lease: desktop?.lease,
      machineName: syncService.laneMachineName(laneId: laneId)
    )
    return MacDesktopWatchingHalfPanel(
      title: "Watching \(screenTitle)",
      subtitle: controlBlocker ?? ribbon,
      primaryTitle: canTakeControlNow ? (isControlBusy ? "Taking over…" : "Take over") : nil,
      primaryDisabled: isControlBusy || stopping || starting,
      onPrimary: canTakeControlNow ? { startControlFromChrome() } : nil,
      secondaryTitle: canInspect ? "Inspect" : nil,
      secondarySystemImage: "viewfinder",
      onSecondary: canInspect ? { beginInspect() } : nil
    )
  }

  /// "The macOS desktop is off." and Start. The poll brings the display in once the host has made it.
  private var offCard: some View {
    let canStart = syncService.laneCommandDescriptor("macDesktop.start", laneId: laneId)?.policy.allowsPhone == true
    return MacDesktopOffCard(
      message: macDesktopOffCardMessage(
        starting: starting,
        error: startError,
        canStart: canStart,
        hostIsWindows: desktop?.windowsDesktop != nil,
        hostIsLinux: desktop?.linuxDesktop != nil,
        pcOperation: desktop?.windowsDesktop?.operation?.kind
      ),
      starting: starting,
      offersStart: canStart && desktop?.windowsDesktop?.operation == nil,
      connected: syncService.laneMachineShowsLive(laneId: laneId),
      onStart: startDesktop
    )
  }

  // MARK: - Menu

  private var menuPanel: some View {
    LiveStageMenuPanel {
      LiveStageMenuHeader(
        title: screenTitle,
        detail: macDesktopViewerRibbon(
          controlling: controlling,
          lease: desktop?.lease,
          machineName: syncService.laneMachineName(laneId: laneId)
        ),
        recording: desktop?.recording?.running == true
      )

      // A scout's screen is always its home's.
      if syncService.scoutId(forToolSession: chatSessionId) == nil {
        LiveStageSourceSwitcherRow(
          kind: .screen,
          sessionId: chatSessionId,
          laneId: laneId,
          currentLabel: syncService.laneMachineName(laneId: laneId),
          isAgentActive: desktop?.lease?.holder == "agent",
          onMenuDismiss: { menuOpen = false }
        )
      }

      // The view's own rows do both at once: one Take over, one Return to agent.
      if !controlling, !(controlRowTakesOver && screenHold?.isWaiting == true) {
        LiveStageHoldMenuRow(
          holdKind: "screen",
          sessionId: chatSessionId,
          laneId: laneId,
          onActionDone: { menuOpen = false }
        )
      }

      controlRows

      HStack(spacing: 6) {
        if canInspect {
          LiveStageMenuTile(title: "Inspect", systemImage: "viewfinder") {
            menuOpen = false
            beginInspect()
          }
          .accessibilityHint("Freezes the picture so you can pick an element and mark it up")
          .accessibilityIdentifier("MacDesktopViewer.Inspect")
        }
        LiveStageMenuTile(title: turned ? "Upright" : "Turn", systemImage: turned ? "rotate.left" : "rotate.right") {
          withAnimation(.spring(response: 0.34, dampingFraction: 0.82)) { turns.toggle(turnKey) }
        }
        .accessibilityHint("Turns the picture a quarter turn so it can fill the screen")
      }
      .padding(.vertical, 2)

      if let seat = stopSeat {
        LiveStageMenuRow(
          title: stopping ? "Stopping…" : laneScreenStopLabel(seat: seat),
          systemImage: "stop.fill",
          tint: ADEColor.danger,
          disabled: stopping
        ) {
          menuOpen = false
          stopLoss = laneScreenStopLoss(seat: seat, laneId: laneId, windows: readFailed ? nil : desktop?.windows)
          if stopLoss == nil { stopScreen() }
        }
      }
      if stageClose != nil, stageContext.choices.count > 1 {
        LiveStagePlacementMenu(context: stageContext) { menuOpen = false }
      }
      if let session {
        MacDesktopViewerReconnectRow(session: session) {
          menuOpen = false
          reconnect()
        }
      } else if cloudMac.phase == .ready {
        LiveStageMenuRow(title: "Reconnect", systemImage: "arrow.clockwise") {
          menuOpen = false
          if failedNativeCloudID != nil {
            failedNativeCloudID = nil
            updateLifecycle()
          } else {
            cloudMac.retry()
          }
        }
      }
      if !chromeModel.showsClose {
        LiveStageMenuRow(title: "Close", systemImage: "xmark") { close() }
          .accessibilityIdentifier("MacDesktopViewer.Close")
      }
    }
  }

  /// Take over, or Return to agent while this phone holds the screen.
  @ViewBuilder
  private var controlRows: some View {
    if cloudMac.inUse {
      // NoMac's viewer: Take over asks for a controlling link, Return to agent goes back.
      if cloudMac.link?.control == true {
        LiveStageMenuRow(title: cloudMac.switching ? "Returning…" : "Return to agent", systemImage: "arrow.uturn.backward", disabled: cloudMac.switching) {
          menuOpen = false
          cloudMac.setControl(false)
          handBackHold()
        }
        .accessibilityIdentifier("MacDesktopViewer.CloudMacWatchOnly")
      } else if cloudMac.phase == .ready {
        LiveStageMenuRow(
          title: cloudMac.switching ? "Taking over…" : "Take over",
          systemImage: "hand.point.up.left",
          detail: waitingReason,
          tint: ADEColor.warning,
          disabled: cloudMac.switching
        ) {
          menuOpen = false
          cloudMacTakeOver()
        }
        .accessibilityIdentifier("MacDesktopViewer.CloudMacTakeOver")
      }
    } else if controlling {
      LiveStageMenuRow(title: "Return to agent", systemImage: "arrow.uturn.backward", detail: "Esc") {
        menuOpen = false
        returnControl()
        handBackHold()
      }
      .accessibilityIdentifier("MacDesktopViewer.ReturnControl")
    } else if showsControl {
      LiveStageMenuRow(
        title: lease.busy ? "Taking over…" : "Take over",
        systemImage: "hand.point.up.left",
        detail: waitingReason,
        tint: ADEColor.warning,
        disabled: controlBlocker != nil || lease.busy
      ) {
        takeControl()
      }
      .accessibilityIdentifier("MacDesktopViewer.TakeControl")
      if let blocker = controlBlocker {
        Text(blocker)
          .font(.caption)
          .foregroundStyle(.white.opacity(0.55))
          .padding(.horizontal, 10)
          .padding(.bottom, 4)
      }
    }
  }

  /// The chat's hold on this screen: the agent asks for a person, or a person has it.
  private var screenHold: WorkToolHoldRecord? {
    chatSessionId.flatMap { chatHolds.hold(sessionId: $0, kind: "screen") }
  }

  /// What the agent wants done here, while it waits for someone to take over.
  private var waitingReason: String? {
    screenHold.flatMap { $0.isWaiting ? $0.reason : nil }
  }

  /// `controlRows` offers Take over now.
  private var controlRowTakesOver: Bool {
    cloudMac.inUse ? cloudMac.phase == .ready && cloudMac.link?.control != true : showsControl
  }

  /// The agent waits on this screen: the person's Take over answers it too, so
  /// Return to agent lets it go on. False, with the reason shown, when that failed.
  private func takeWaitingHold() async -> Bool {
    guard let chatSessionId, let hold = screenHold, hold.isWaiting else { return true }
    guard await chatHolds.takeOver(sessionId: chatSessionId, kind: "screen", laneId: laneId, using: syncService) else {
      if let error = chatHolds.lastError { flashHint(error, warning: true) }
      return false
    }
    holdRuns.noteTaken(hold.holdId)
    return true
  }

  /// The other half of Return to agent: the chat's hold goes back with the control,
  /// or the agent would wait on. A failure shows, and the menu offers the row again.
  private func handBackHold() {
    releaseServerToolHoldIfHeld(sessionId: chatSessionId, kind: "screen", laneId: laneId, using: syncService) {
      flashHint($0, warning: true)
    }
  }

  /// The host lets a phone drive the screen at all.
  private var showsControl: Bool {
    isPreview || syncService.supportsMacDesktopControl(laneId: laneId)
  }

  /// Why Take over is off right now, or nil when it is on.
  private var controlBlocker: String? {
    if isPreview { return nil }
    guard desktop?.display != nil, session != nil else { return macDesktopWaitingForPictureMessage }
    if macDesktopDisplayGeometry(desktop?.display) == nil { return macDesktopNoGeometryMessage }
    return nil
  }

  /// Set when the person already pressed Take over in the chat on this phone
  /// and the screen can take it: control then starts with the picture.
  private var givenControlKey: String? {
    guard !isPreview, showsControl,
          let hold = screenHold, hold.isHeld,
          holdRuns.tookOver(hold.holdId) else { return nil }
    let ready = cloudMac.inUse ? cloudMac.phase == .ready && cloudMac.canTakeOver : controlBlocker == nil
    return ready ? hold.holdId : nil
  }

  private func takeControl() {
    #if DEBUG
    if preview != nil {
      previewControlling = true
      menuOpen = false
      return
    }
    #endif
    guard controlBlocker == nil else { return }
    // Asked at the tap: the menu does not watch the session's phase.
    guard session?.phase == .live else {
      flashHint(macDesktopWaitingForPictureMessage, warning: true)
      return
    }
    ADEHaptics.success()
    Task {
      guard await takeWaitingHold() else { return }
      await lease.take(laneId: laneId, using: syncService)
      if lease.controlling {
        menuOpen = false
        flashHint("You have control. The menu returns it.", warning: false)
      }
    }
  }

  /// Take the lane's lease before asking NoMac for a controlling link so the
  /// agent pauses before interactive touches can reach the Mac.
  private func cloudMacTakeOver() {
    ADEHaptics.success()
    Task {
      guard await takeWaitingHold() else { return }
      await lease.take(laneId: laneId, using: syncService)
      guard lease.controlling else { return }
      guard cloudMac.canTakeOver else {
        lease.release(laneId: laneId, using: syncService)
        return
      }
      cloudMac.setControl(true)
    }
  }

  private func returnControl() {
    #if DEBUG
    if preview != nil {
      previewControlling = false
      return
    }
    #endif
    lease.release(laneId: laneId, using: syncService)
  }

  private var screenTitle: String {
    if desktop?.linuxDesktop != nil { return "Linux" }
    return windowsDesktopSeatLabel(windowsDesktopSeat(desktop?.windowsDesktop, display: desktop?.display))
      ?? (desktop?.windowsDesktop == nil ? "macOS" : "Windows")
  }

  /// The seat Stop acts on, when this phone can stop it.
  private var stopSeat: String? {
    guard !isPreview, let seat = laneScreenSeat(desktop),
          syncService.laneScreenStopCommand(seat: seat, laneId: laneId) != nil else { return nil }
    return seat
  }

  private func stopScreen() {
    guard let seat = stopSeat else { return }
    Task {
      stopping = true
      defer { stopping = false }
      do {
        try await syncService.stopLaneScreen(laneId: laneId, seat: seat)
        await refresh()
      } catch {
        flashHint(macDesktopVisibleMessage(for: error, hostIsWindows: seat == "private" || seat == "shared"), warning: true)
      }
    }
  }

  private var canInspect: Bool {
    inspect == nil
      && !isPreview
      && syncService.laneCommandDescriptor("macDesktop.observe", laneId: laneId)?.policy.allowsPhone == true
      && desktop?.display != nil
  }

  private func toggleMenu() {
    ADEHaptics.light()
    withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) { menuOpen.toggle() }
  }

  private func close() {
    menuOpen = false
    if let stageClose {
      stageClose()
    } else {
      stopSession()
      dismiss()
    }
  }

  private func flashHint(_ text: String, warning: Bool, seconds: Double = 2.4) {
    if warning { ADEHaptics.warning() }
    hint = text
    hintTask?.cancel()
    hintTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      hint = nil
      lease.notice = nil
      lease.errorText = nil
      cloudMac.notice = nil
    }
  }

  /// The screen stays awake while the desktop has it: full screen, or while
  /// controlling.
  private func updateIdleTimer() {
    guard !isPreview else { return }
    UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen || controlling
  }

  // MARK: - Data

  private var isLiveCapable: Bool {
    syncService.supportsMacDesktopStream(laneId: laneId)
      && desktop?.supported == true
      && desktop?.display != nil
  }

  /// Keeps the last good snapshot on a failed read, like the Apple viewer: a
  /// timeout must not blank the ribbon or tear down the picture.
  private func refresh() async {
    if let chatSessionId, syncService.supportsWorkToolHolds(sessionId: chatSessionId) {
      await chatHolds.refresh(sessionId: chatSessionId, laneId: laneId, using: syncService)
    }
    guard syncService.supportsWorkToolsState(laneId: laneId) else { return }
    let readStartedAt = Date()
    let next = try? await syncService.fetchWorkToolsLaneState(laneId: laneId)
    guard !Task.isCancelled else { return }
    readFailed = next == nil
    guard let next else { return }
    desktop = next.macDesktop
    // A Cloud Mac's page holds the same lease; only this view's video is reconciled here.
    if !cloudMac.inUse { lease.reconcile(next.macDesktop?.lease, readStartedAt: readStartedAt) }
    retryStoppedSessionIfNeeded()
  }

  private func startDesktop() {
    macDesktopStartDisplay(
      using: syncService,
      laneId: laneId,
      hostIsWindows: desktop?.windowsDesktop != nil,
      starting: $starting,
      errorText: $startError,
      refresh: { await refresh() }
    )
  }

  // MARK: - Orientation

  /// Only a phone shown full screen turns: never an iPad, never the Duo's
  /// large display, never a viewer over a pane.
  private var turnsPhone: Bool {
    UIDevice.current.userInterfaceIdiom == .phone
      && presentation.isFullScreen
      && !duo.isWide
  }

  private var inputMode: Binding<MacDesktopInputMode> {
    Binding(
      get: { MacDesktopInputMode(rawValue: inputModeRaw) ?? .trackpad },
      set: { inputModeRaw = $0.rawValue }
    )
  }

  /// Control in Touch mode (and a Cloud Mac's page, where the finger is
  /// always the pointer) wants the phone on its side. The trackpad deck sits
  /// under the picture, which an upright phone has room for.
  private var wantsLandscape: Bool {
    lease.controlling && (inputMode.wrappedValue == .touch || cloudMac.inUse)
  }

  /// Take over in Touch mode turns the phone to landscape and holds it there.
  /// Return (or switching to the trackpad) turns it back to the orientation
  /// from before.
  private func controlOrientationChanged(_ controlling: Bool) {
    guard UIDevice.current.userInterfaceIdiom == .phone else { return }
    if controlling {
      // A turned picture already runs the long way: the phone stays put.
      guard turnsPhone, !turned else { return }
      // The phone turns for Control, not because the person turned it: Turn
      // stays the one remembered for how they were holding it.
      controlTurnKey = turnKey
      let request = orientation.beginControl(current: MacDesktopViewerRotation.currentOrientation())
      MacDesktopViewerRotation.apply(lockLandscape: orientation.locksLandscape, request: request)
    } else {
      // Also when the lock already went (unfolded to the pane mid-control).
      controlTurnKey = nil
      guard orientation.locksLandscape else { return }
      let request = orientation.endControl()
      MacDesktopViewerRotation.apply(lockLandscape: false, request: turnsPhone ? request : nil)
    }
  }

  private var turnKey: String {
    controlTurnKey ?? LiveStageTurns.key("macDesktop", context: stageContext, isLandscape: windowIsLandscape)
  }
  private var turned: Bool { turns.isTurned(turnKey) }

  /// The lock always goes. A turn this viewer made is undone; a turn the
  /// person made with the device stays.
  private func restoreOrientationOnClose() {
    guard UIDevice.current.userInterfaceIdiom == .phone else { return }
    let request = orientation.close()
    MacDesktopViewerRotation.apply(lockLandscape: false, request: request)
  }

  // MARK: - Live stream lifecycle

  /// Same rule as the tools sheet: on screen, foreground, connected, and the
  /// lane has a display. A trip to the background, a dropped connection and an
  /// inspect only pause it: the last picture stays until a new one.
  private func updateLifecycle() {
    guard !isPreview else { return }
    // A connected Cloud Mac uses exactly the same picture, input and lease as
    // every other lane. Keep account video for older or disconnected hosts.
    let connected = syncService.isLaneMachineConnected(laneId: laneId)
    if let failedNativeCloudID, !connected || failedNativeCloudID != cloudMacInstanceId { self.failedNativeCloudID = nil }
    let nativeReady = isLiveCapable && connected && showsControl && failedNativeCloudID == nil
    cloudMac.setAway(scenePhase == .background)
    cloudMac.show(instanceId: inspect == nil && !nativeReady ? cloudMacInstanceId : nil, client: { [syncService] in
      await syncService.cloudServerClient()
    })
    // What the machine can do is known only while it is connected.
    guard desktop?.supported == true, desktop?.display != nil, !cloudMac.inUse,
          !connected || syncService.supportsMacDesktopStream(laneId: laneId) else {
      stopSession()
      return
    }
    // Control Center and the app switcher (inactive) keep the picture running.
    guard connected, scenePhase != .background, inspect == nil else {
      pauseSession()
      return
    }
    startSessionIfNeeded()
  }

  private func startSessionIfNeeded() {
    if let session {
      guard session.isPaused else { return }
      Task { await session.start(using: syncService) }
      return
    }
    // Distinct from the sheet's id so the two can never unsubscribe each other.
    let next = mountMacDesktopLiveSession(
      laneId: laneId,
      subscriptionId: workLiveStreamSubscriptionId(deviceId: syncService.deviceId, kind: "mac-desktop-viewer", laneId: laneId),
      hostName: syncService.laneMachineName(laneId: laneId),
      using: syncService
    )
    session = next
    Task { await next.start(using: syncService) }
  }

  /// Keeps the picture for the return and hands back any control. With no
  /// picture yet there is nothing to keep.
  private func pauseSession() {
    guard let current = session, current.hasFrame else {
      stopSession()
      return
    }
    current.pause(using: syncService)
    lease.release(laneId: laneId, using: syncService)
  }

  /// Unmounting the picture hands back any control it held.
  private func stopSession() {
    guard let current = session else { return }
    current.stop(using: syncService)
    session = nil
    lease.release(laneId: laneId, using: syncService)
  }

  // MARK: - Inspect

  /// Freezes the desktop for inspect: pauses the live subscription, then asks
  /// the host for one accessibility observation and its screenshot. The
  /// desktop itself keeps running.
  private func beginInspect() {
    guard inspect == nil, desktop?.display != nil else { return }
    ADEHaptics.light()
    let model = LiveInspectMarkupModel(surface: .macDesktop, laneId: laneId, chatSessionId: chatSessionId)
    model.begin(plan: .macDesktop, using: syncService)
    inspect = model
    pauseSession()
  }

  private func exitInspect() {
    guard inspect != nil else { return }
    inspect = nil
    updateLifecycle()
  }

  /// Re-subscribes on the same session rather than tearing it down: a stop
  /// sends an unsubscribe that could land after the new subscribe under the
  /// same id and cancel it.
  private func reconnect() {
    guard isLiveCapable, syncService.isLaneMachineConnected(laneId: laneId) else { return }
    guard let current = session else {
      startSessionIfNeeded()
      return
    }
    Task { await current.reconnect(using: syncService) }
  }

  /// A `stopped` stream is the encoder pausing, not the subscription dying.
  /// Same as the sheet: the next poll re-subscribes while the lane still has a
  /// display, which is what restarts the encoder.
  private func retryStoppedSessionIfNeeded() {
    guard let current = session else { return }
    guard case .ended(let reason, _) = current.phase, reason == "stopped" else { return }
    guard isLiveCapable,
          scenePhase == .active,
          syncService.isLaneMachineConnected(laneId: laneId)
    else { return }
    Task { await current.start(using: syncService) }
  }
}
