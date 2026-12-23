import Combine
import SwiftUI
import UIKit

/// The live view of the lane's private macOS (or Windows) screen, on the live
/// stage like the simulator (`LiveStage`).
///
/// The picture is the whole surface: full screen on a phone (and the Duo's
/// front screen), or the whole tools pane beside or above the chat on a large
/// display. Nothing is drawn over it but one floating menu button, which the
/// person can drag out of the way; every control is in its menu: Take over
/// and Return to agent, Inspect, Turn, Stop, Placement,
/// Reconnect, Close. Turn draws the picture a quarter turn round, so a wide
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
  @Environment(\.duoLayout) private var duo

  /// Seeded with the caller's last snapshot so the ribbon and the picture's
  /// geometry are right on the first frame rather than after the first poll.
  @State private var desktop: WorkToolsMacDesktopState?
  @State private var session: MacDesktopLiveSession?
  @StateObject private var lease = MacDesktopControlHolder()
  /// A DAEX Cloud Mac's screen through NoMac's own viewer, instead of this view's video.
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
  /// This view's own safe area, read outside the stage (which ignores it).
  /// Used for the deck when no `chromeInsets` came in.
  @State private var ownSafeArea = EdgeInsets()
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
  /// Trackpad (the deck drives a pointer) or Touch (the finger is the pointer).
  @AppStorage(MacDesktopInputMode.storageKey) private var inputModeRaw = MacDesktopInputMode.trackpad.rawValue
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

  /// The DAEX Cloud Mac this lane runs on, while its screen is on: NoMac's
  /// viewer shows it (an account call, no wake). Nil for a local or paired
  /// Mac, a PC or Linux, and a Cloud Mac whose older DAEX keeps the lane on a
  /// second display, which keep this view's own video.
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

  private var viewerBody: some View {
    LiveStageScreenFrame(
      presentation: presentation,
      chromeInsets: chromeInsets,
      turned: turned,
      hint: hint,
      symbolName: controlling ? "cursorarrow.rays" : "ellipsis",
      alert: controlling,
      menuOpen: $menuOpen,
      onBackdropTap: { toggleMenu() },
      picture: { stageContent },
      panel: { menuPanel }
    )
    .background(
      GeometryReader { proxy in
        Color.clear
          .onAppear { ownSafeArea = proxy.safeAreaInsets }
          .onChange(of: proxy.safeAreaInsets) { _, next in ownSafeArea = next }
      }
    )
    .persistentSystemOverlays(presentation.isFullScreen && controlling ? .hidden : .automatic)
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
    content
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
        if cloudMac.inUse { cloudMacTakeOver() } else { takeControl() }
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
      }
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
  }

  private var machineListChanges: AnyPublisher<Void, Never> {
    syncService.machineFleet?.$machines.map { _ in () }.receive(on: DispatchQueue.main).eraseToAnyPublisher()
      ?? Empty().eraseToAnyPublisher()
  }

  // MARK: - Stage

  private var cornerRadius: CGFloat { presentation.screenCornerRadius }

  @ViewBuilder
  private var stageContent: some View {
    #if DEBUG
    if preview != nil {
      previewStage
    } else {
      liveStage
    }
    #else
    liveStage
    #endif
  }

  @ViewBuilder
  private var liveStage: some View {
    if cloudMac.inUse, let display = desktop?.display {
      // NoMac's picture needs no connection to the lane's machine; only control does.
      cloudMacStage(display)
    } else if !syncService.supportsMacDesktopStream(laneId: laneId) {
      stageMessage(syncService.isLaneMachineConnected(laneId: laneId)
        ? "Live video isn't available from \(syncService.laneMachineName(laneId: laneId))."
        : "Waiting for the connection to \(syncService.laneMachineName(laneId: laneId))…")
    } else if desktop?.supported == false {
      stageMessage("A lane screen can't run on \(syncService.laneMachineName(laneId: laneId)).")
    } else if let display = desktop?.display {
      if let session {
        ZStack {
          MacDesktopTakeoverStage(
            laneId: laneId,
            display: display,
            session: session,
            lease: lease,
            family: MacDesktopHostFamily(desktop),
            inputMode: inputMode,
            cornerRadius: cornerRadius,
            insets: deckInsets,
            onTap: { toggleMenu() }
          )
          .overlay { controlRing }
          MacDesktopViewerStatusOverlay(
            session: session,
            hostError: desktop?.stream?.lastError,
            onReconnect: { reconnect() }
          )
        }
      } else if !syncService.isLaneMachineConnected(laneId: laneId) {
        stageMessage("Waiting for the connection to \(syncService.laneMachineName(laneId: laneId))…")
      } else {
        ProgressView().tint(.white)
      }
    } else if desktop == nil {
      ProgressView().tint(.white)
    } else {
      offCard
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
        stageMessage(message)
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
        stageMessage("Opening the Mac's screen…")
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

  /// What the deck keeps clear of: the stage's insets when it passed them,
  /// else this view's own safe area. The stage ignores the safe area, so the
  /// deck cannot read it from inside.
  private var deckInsets: EdgeInsets { chromeInsets ?? ownSafeArea }

  #if DEBUG
  /// The real takeover stage and deck over the drawn stand-in picture. No
  /// session, no lease and no sync call: input stays on the phone (the
  /// pointer's mark, latched keys and the trackpad's glow still answer).
  @ViewBuilder
  private var previewStage: some View {
    if let display = desktop?.display {
      MacDesktopTakeoverStage(
        laneId: laneId,
        display: display,
        session: previewSession,
        lease: lease,
        family: MacDesktopHostFamily(desktop),
        inputMode: inputMode,
        cornerRadius: cornerRadius,
        insets: deckInsets,
        onTap: { toggleMenu() },
        previewControlling: previewControlling
      )
      .overlay { controlRing }
    }
  }
  #endif

  /// "The macOS desktop is off." and Start, like the Apple Off card. The poll brings
  /// the display in once the host has made it.
  private var offCard: some View {
    VStack(spacing: 12) {
      if starting {
        ProgressView().tint(.white)
      }
      stageMessage(macDesktopOffCardMessage(
        starting: starting,
        error: startError,
        canStart: syncService.laneCommandDescriptor("macDesktop.start", laneId: laneId)?.policy.allowsPhone == true,
        hostIsWindows: desktop?.windowsDesktop != nil,
        hostIsLinux: desktop?.linuxDesktop != nil,
        pcOperation: desktop?.windowsDesktop?.operation?.kind
      ))
      if !starting && syncService.laneCommandDescriptor("macDesktop.start", laneId: laneId)?.policy.allowsPhone == true && desktop?.windowsDesktop?.operation == nil {
        Button {
          ADEHaptics.light()
          startDesktop()
        } label: {
          Text("Start")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 18)
            .padding(.vertical, 9)
            .background(Color.white.opacity(0.16), in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(!syncService.isLaneMachineConnected(laneId: laneId))
        .accessibilityHint("Starts this lane's screen on its machine")
      }
    }
  }

  private func stageMessage(_ text: String) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(.white.opacity(0.85))
      .multilineTextAlignment(.center)
      .padding(.horizontal, 32)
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
          cloudMac.retry()
        }
      }
      Divider()
        .overlay(Color.white.opacity(0.1))
        .padding(.vertical, 2)
      LiveStageMenuRow(title: "Close", systemImage: "xmark") {
        close()
      }
      .accessibilityIdentifier("MacDesktopViewer.Close")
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
    guard desktop?.display != nil, session != nil else { return "Waiting for the picture." }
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
    controlTurnKey ?? LiveStageTurns.key("macDesktop", context: stageContext, layout: duo)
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
  /// lane has a display.
  private func updateLifecycle() {
    guard !isPreview else { return }
    // A Cloud Mac's screen comes from NoMac; its own video stays off meanwhile.
    cloudMac.setAway(scenePhase == .background)
    cloudMac.show(instanceId: inspect == nil ? cloudMacInstanceId : nil, client: { [syncService] in
      await syncService.cloudServerClient()
    })
    let shouldRun = isLiveCapable
      && !cloudMac.inUse
      && inspect == nil
      // Control Center and the app switcher (inactive) keep the picture.
      && scenePhase != .background
      && syncService.isLaneMachineConnected(laneId: laneId)
    if shouldRun {
      startSessionIfNeeded()
    } else {
      stopSession()
    }
  }

  private func startSessionIfNeeded() {
    guard session == nil else { return }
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

  /// Unmounting the picture hands back any control it held.
  private func stopSession() {
    guard let current = session else { return }
    current.stop(using: syncService)
    session = nil
    lease.release(laneId: laneId, using: syncService)
  }

  // MARK: - Inspect

  /// Freezes the desktop for inspect: stops the live subscription, then asks
  /// the host for one accessibility observation and its screenshot. The
  /// desktop itself keeps running.
  private func beginInspect() {
    guard inspect == nil, desktop?.display != nil else { return }
    ADEHaptics.light()
    let model = LiveInspectMarkupModel(surface: .macDesktop, laneId: laneId, chatSessionId: chatSessionId)
    model.begin(plan: .macDesktop, using: syncService)
    inspect = model
    stopSession()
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

/// Reconnect in the menu, shown only when the status card offers one. Its own
/// view so it observes the session's phase.
private struct MacDesktopViewerReconnectRow: View {
  @ObservedObject var session: MacDesktopLiveSession
  let onReconnect: () -> Void

  var body: some View {
    if macDesktopViewerOverlay(phase: session.phase, hasFrame: session.hasFrame, hostError: nil)?.offersReconnect == true {
      LiveStageMenuRow(title: "Reconnect", systemImage: "arrow.clockwise", action: onReconnect)
    }
  }
}

/// The status card over the picture: connecting, stopped, or failed.
struct MacDesktopViewerStatusOverlay: View {
  @ObservedObject var session: MacDesktopLiveSession
  let hostError: String?
  let onReconnect: () -> Void

  var body: some View {
    if let overlay = macDesktopViewerOverlay(phase: session.phase, hasFrame: session.hasFrame, hostError: hostError, hostName: session.hostName) {
      VStack(spacing: 12) {
        if overlay.busy {
          ProgressView().tint(.white)
        }
        Text(overlay.message)
          .font(.footnote)
          .foregroundStyle(.white.opacity(0.85))
          .multilineTextAlignment(.center)
          .padding(.horizontal, 32)
        if overlay.offersReconnect {
          Button {
            ADEHaptics.light()
            onReconnect()
          } label: {
            Text("Reconnect")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 18)
              .padding(.vertical, 9)
              .background(Color.white.opacity(0.16), in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.vertical, 18)
      .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
      .padding(.horizontal, 24)
    }
  }
}
