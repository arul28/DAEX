import Combine
import SwiftUI
import UIKit

// MARK: - Viewer

/// The live view of the lane's App Control app on the live stage: the app's
/// window edge to edge, the floating orb over it, and nothing else
/// (`LiveSurfaceStage`).
///
/// It opens to watch. Control is a deliberate act, Take over in the orb or a
/// finger held on the picture: the app runs on someone's computer. It ends with
/// Stop control, when the app or the picture goes away, when the pane loses
/// focus, and on every pause or stop of the stream.
///
/// A trip to the background, a dropped connection and an inspect pause the
/// stream: the last picture stays, marked as not live, until a new one.
///
/// The picture is live video where the computer sends it (`LiveSurfaceModel`),
/// with this phone's input on the same socket. An older computer sends a
/// picture at a time (`AppControlLiveSession`), and input as commands; the
/// person sees the same viewer either way.
///
/// Keys, shortcuts, the app's windows, page sizes, reload and the app's log
/// are in the orb and its More menu, each only where the host has it.
struct AppControlViewer: View {
  let laneId: String
  /// The chat this viewer was opened from, so an inspect handoff goes back to
  /// the right composer. Nil for a viewer opened without a chat.
  var chatSessionId: String?
  /// Where the stage draws it. Changes without re-creating the viewer.
  var presentation: LiveStagePresentation = .fullScreen
  /// What the controls keep clear of; nil reads this view's safe area.
  var chromeInsets: EdgeInsets?
  #if DEBUG
  /// Fixture seam (`-adePreviewScreen app-control-viewer`): a seeded state and
  /// a drawn stand-in for the picture, with no sync and no subscription.
  var preview: AppControlViewerPreview?
  #endif

  private static let refreshInterval: Duration = .seconds(3)

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.livePaneFocused) private var focusedPane
  @Environment(\.liveSecondary) private var secondary
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.duoLayout) private var duo
  @Environment(\.windowIsLandscape) private var windowIsLandscape

  @State private var appControl: WorkToolsAppControlState?
  @State private var loaded: Bool
  /// The app as live video, with its input. `session` shows the pictures when
  /// the host has none.
  @StateObject private var live = LiveSurfaceModel()
  @State private var session: AppControlLiveSession?
  /// The session's slow-changing state, mirrored so a frame does not redraw
  /// the whole viewer (`AppControlSessionMirror`).
  @State private var mirror = AppControlSessionSnapshot()
  /// An older host subscribed but sent no picture for a while: offer a retry.
  @State private var waitingTooLong = false
  @ObservedObject private var turns = LiveStageTurns.shared
  /// Off each time the viewer opens, and after every stop of the stream.
  @StateObject private var control = AppControlInputController()
  @State private var menuOpen = liveSurfacePreviewOpensMenu
  @State private var keyboardOn = false
  @StateObject private var hint = LiveSurfaceHint()
  @State private var zoom = MacDesktopZoom.identity
  @State private var stageSize = CGSize.zero
  @SavedSetting("ade.appleViewer.showsSpeed") private var showsSpeed = false
  /// The frozen inspect view, over everything, until its Close resumes the
  /// live view.
  @State private var inspect: LiveInspectMarkupModel?
  @State private var preparesInspect = false
  @State private var showsLog = false

  // The host's extras.
  @State private var hostPlatform: String?
  @State private var windows: [AppControlSyncWindow] = []
  /// The host's own answer, read again each time control starts.
  @State private var pageSize: AppControlPageSize?
  @State private var working: Set<String> = []

  #if DEBUG
  init(
    laneId: String,
    initialState: WorkToolsAppControlState?,
    chatSessionId: String? = nil,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil,
    preview: AppControlViewerPreview? = nil
  ) {
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    self.preview = preview
    let state = preview?.appControl ?? initialState
    _appControl = State(initialValue: state)
    _loaded = State(initialValue: state != nil)
    if let preview {
      _mirror = State(initialValue: AppControlSessionSnapshot(
        aspect: 16.0 / 10.0, phase: .live, hasFrame: true, capabilities: preview.capabilities
      ))
      _windows = State(initialValue: preview.windows)
      _pageSize = State(initialValue: AppControlPageSize(supported: true, resized: false))
      _hostPlatform = State(initialValue: "darwin")
    }
  }
  #else
  init(
    laneId: String,
    initialState: WorkToolsAppControlState?,
    chatSessionId: String? = nil,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil
  ) {
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    _appControl = State(initialValue: initialState)
    _loaded = State(initialValue: initialState != nil)
  }
  #endif

  private var isPreview: Bool {
    #if DEBUG
    preview != nil
    #else
    false
    #endif
  }

  /// This phone drives the app. The fixture fakes it; a real viewer asks the
  /// controller, which is tied to one subscription and one app session.
  private var controlling: Bool {
    #if DEBUG
    if let preview { return preview.controlling }
    #endif
    return control.active
  }

  private var isLive: Bool { appControlIsLive(appControl) }
  /// The picture is there: live video, an older host's pictures, or a fixture.
  private var hasPicture: Bool {
    isPreview || live.showsLive || (live.needsFallback && mirror.hasFrame)
  }
  private var appName: String {
    let name = appControl?.appName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return name.isEmpty ? "App" : name
  }
  private var machineName: String { syncService.laneMachineName(laneId: laneId) }
  private var turnKey: String { LiveStageTurns.key("appControl", context: stageContext, isLandscape: windowIsLandscape) }
  private var turned: Bool { turns.isTurned(turnKey) }
  private var primaryModifier: String { appControlPrimaryModifier(platform: hostPlatform) }

  /// The unturned picture's shape, once there is a picture.
  private var pictureAspect: CGFloat? {
    guard hasPicture else { return nil }
    if !isPreview, live.showsLive { return live.aspect }
    return mirror.aspect > 0 ? mirror.aspect : 16.0 / 10.0
  }

  /// The picture's shape as drawn, turned included.
  private var drawnAspect: CGFloat? {
    pictureAspect.map { turned ? 1 / $0 : $0 }
  }

  var body: some View {
    lifecycle(viewerBody)
  }

  private var viewerBody: some View {
    LiveSurfaceStage(
      presentation: presentation,
      chromeInsets: chromeInsets,
      aspect: pictureAspect,
      turned: turned,
      rules: LiveSurfaceTouchRules(
        controlling: controlling,
        canDrag: isPreview || control.supportsDrag,
        liveDrag: control.isLive
      ),
      noun: "app",
      hint: hint.text,
      speedStore: showsSpeed && live.showsLive ? live.speedStore : nil,
      zoom: $zoom,
      menuOpen: $menuOpen,
      keyboardOn: $keyboardOn,
      keys: LiveSurfaceKeys(
        text: { control.type($0) },
        key: { name, modifiers in control.key(name, modifiers: modifiers) }
      ),
      act: { control.perform($0) },
      onTakeOver: takeControl,
      onStopControl: stopControl,
      onStageSize: { stageSize = $0 },
      picture: { pictureContent },
      placeholder: { stagePlaceholder },
      panel: { orbMenuPanel }
    )
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
    .liveStageReportsAspect(drawnAspect)
    .background {
      if let session {
        AppControlSessionMirror(session: session, attached: isLive) { mirror = $0 }
      }
    }
    .sheet(isPresented: $showsLog) { logSheet }
    .fullScreenCover(isPresented: Binding(
      get: { inspect != nil },
      set: { presented in if !presented, inspect != nil { exitInspect() } }
    )) {
      if let inspect {
        LiveInspectStage(model: inspect, onClose: exitInspect)
      }
    }
  }

  // MARK: - Lifecycle

  // Two chains: as one, the compiler gives up on it (Xcode 26).
  private func lifecycle<Content: View>(_ content: Content) -> some View {
    followsStream(followsControl(content))
  }

  private func followsControl<Content: View>(_ content: Content) -> some View {
    content
      .onChange(of: control.active) { _, active in
        if active { Task { await loadWindows() } }
        updateIdleTimer()
      }
      .onChange(of: live.control) { _, state in
        switch state {
        case .on: control.begin(live: live)
        case .off: if control.isLive { control.end() }
        case .asking: break
        }
      }
      // The host's own video, or its pictures: each has its own subscription.
      .onChange(of: live.needsFallback) { _, fallback in
        // The video is back: control of the pictures becomes control of it.
        // Of the same app only: the video may already show another one.
        let carries = !fallback && !control.isLive && control.controlledAppSessionId.map { $0 == live.appSessionId } == true
        if !fallback, !control.isLive { control.end(notice: carries ? nil : "Control ended. The app changed.") }
        updateLifecycle()
        if carries { live.takeControl() }
      }
      .onChange(of: control.notice) { _, notice in
        guard let notice else { return }
        hint.flash(notice)
        // Said: the same notice again is a new one.
        control.notice = nil
      }
      .onChange(of: isLive) { _, connected in
        guard !connected else { return }
        // Also an ask that is still open: the app may come back much later.
        live.endControl()
        control.end(notice: "Control ended. The app is no longer connected.")
      }
      .onChange(of: mirror.phase) { _, phase in
        // Live video watches its own socket.
        if phase != .live, !control.isLive { control.end(notice: "Control ended. The picture stopped.") }
      }
      .onChange(of: focusedPane) { _, focused in
        guard !focused else { return }
        live.endControl()
        control.end(notice: "Control ended.")
      }
  }

  private func followsStream<Content: View>(_ content: Content) -> some View {
    content
      .task(id: laneId) {
        guard !isPreview else { return }
        await refresh()
        var tick = 0
        while !Task.isCancelled {
          try? await Task.sleep(for: Self.refreshInterval)
          guard !Task.isCancelled else { return }
          await refresh()
          tick += 1
          // The app may open or close a window while it is driven.
          if tick % 2 == 0, control.active { await loadWindows() }
        }
      }
      .task(id: waitsForFirstPicture) {
        waitingTooLong = false
        guard waitsForFirstPicture else { return }
        try? await Task.sleep(for: .seconds(8))
        if !Task.isCancelled { waitingTooLong = true }
      }
      .onAppear {
        #if DEBUG
        if let preview {
          live.installPreview(size: CGSize(width: 1_600, height: 1_000), controlling: preview.controlling)
        }
        #endif
        live.onControlLost = { loss in hint.flash(loss.message) }
        updateLifecycle()
        updateIdleTimer()
      }
      .notesLaneWatching(laneId: laneId, tool: "app-control", using: syncService)
      .onDisappear {
        hint.stop()
        stopSession()
        live.stop()
        // The closure holds this view, and with it the model.
        live.onControlLost = nil
        if !isPreview, !secondary { UIApplication.shared.isIdleTimerDisabled = false }
      }
      .onChange(of: presentation) { _, _ in
        menuOpen = false
        updateIdleTimer()
      }
      .onChange(of: scenePhase) { _, _ in updateLifecycle() }
      // Every transition, from the service itself: through the menu-safe
      // publisher a drop and reconnect under an open menu could coalesce
      // into no change, and the stream would not restart.
      .onReceive(syncService.$connectionState.removeDuplicates().receive(on: DispatchQueue.main)) { _ in
        updateLifecycle()
      }
      .onChange(of: syncService.isLaneMachineConnected(laneId: laneId)) { _, _ in updateLifecycle() }
      .onChange(of: isLiveCapable) { _, _ in updateLifecycle() }
      .dropsHeldPicture(using: syncService) {
        guard session?.phase == .paused || holdsOldPicture || scenePhase == .background else { return }
        live.stop()
        stopSession()
        updateLifecycle()
      }
  }

  // MARK: - Stage

  @ViewBuilder
  private var pictureContent: some View {
    #if DEBUG
    if preview != nil {
      AppControlPreviewPicture()
    } else {
      livePicture
    }
    #else
    livePicture
    #endif
  }

  @ViewBuilder
  private var livePicture: some View {
    Group {
      if live.showsLive {
        LiveSurfacePicture(surface: live)
      } else if let session {
        AppControlStageImage(session: session, live: isLive)
      }
    }
    .liveSurfaceDims(holdsOldPicture || !isLive, note: holdsOldPicture, offline: !syncService.laneMachineShowsLive(laneId: laneId))
  }

  /// The picture on show is the last one from before a pause or a drop.
  private var holdsOldPicture: Bool {
    live.showsLive ? !live.isLive : mirror.holdsOldPicture
  }

  @ViewBuilder
  private var stagePlaceholder: some View {
    let state = placeholderState
    DeviceStagePlaceholder(
      symbol: "macwindow",
      title: state.title,
      detail: state.detail,
      busy: state.busy,
      actionTitle: state.reconnects ? "Reconnect" : nil,
      actionSymbol: state.reconnects ? "arrow.clockwise" : nil,
      actionIdentifier: "AppControlViewer.Reconnect",
      onAction: state.reconnects ? reconnect : nil,
      aspect: 1.6
    )
  }

  /// What stands in the picture's place, and whether trying again can help.
  private var placeholderState: (title: String, detail: String?, busy: Bool, reconnects: Bool) {
    if !syncService.supportsAppControlStream(laneId: laneId), loaded {
      return ("No live view", "Live App Control isn't available from this computer.", false, false)
    }
    guard appControl != nil else {
      return loaded
        ? ("No app in this lane", "Open one with App Control in \(Brand.name) on your computer.", false, false)
        : ("Connecting…", nil, true, false)
    }
    if !isLive || live.notRunning {
      return ("\(appName) isn't connected", "The picture appears when it runs again.", false, false)
    }
    if !syncService.laneMachineShowsLive(laneId: laneId) {
      return ("Waiting for \(machineName)…", nil, true, false)
    }
    if live.needsFallback {
      switch mirror.phase {
      case .failed(let message): return ("Couldn't show \(appName)", message, false, true)
      case .ended: return ("The picture stopped", nil, false, true)
      default: break
      }
      if waitingTooLong { return ("Still waiting for \(appName)", "The first picture hasn't come yet.", false, true) }
    }
    return ("Connecting to \(appName)…", nil, true, false)
  }

  private var offersReconnect: Bool {
    !isPreview && live.needsFallback && (mirror.offersReconnect || waitingTooLong)
  }

  private var waitsForFirstPicture: Bool {
    !isPreview && isLive && live.needsFallback && mirror.phase == .waitingForFrame
  }

  // MARK: - The orb

  /// Why Take over cannot be offered now, or nil when it can.
  private var controlBlocker: String? {
    if isPreview { return nil }
    if live.showsLive {
      guard live.canControl else { return "This phone can only watch \(machineName)." }
    } else {
      guard syncService.supportsAppControlInput(laneId: laneId) else {
        return "Update \(Brand.name) on \(machineName) to control this app from here."
      }
    }
    guard isLive else { return "The app isn't connected." }
    guard hasPicture, live.showsLive || mirror.phase == .live else { return "Waiting for the app's picture." }
    return nil
  }

  private var orbHero: LiveStageOrbHero {
    if offersReconnect {
      return .primary(
        title: "Reconnect", symbol: "arrow.clockwise", identifier: "AppControlViewer.Reconnect",
        hint: "Connects to the app's picture again.", action: reconnect
      )
    }
    if controlling {
      return .controlling(
        title: "Stop control", symbol: "hand.raised.slash", identifier: "AppControlViewer.StopControl",
        hint: "Your touches stop going to the app.", action: stopControl
      )
    }
    if let controlBlocker { return .notice(controlBlocker) }
    return .primary(
      title: live.control == .asking ? "Taking over…" : "Take over", symbol: "hand.point.up.left.fill",
      busy: live.control == .asking, identifier: "AppControlViewer.Control",
      hint: "Your taps, scrolls and typing go to the app.", action: takeControl
    )
  }

  private var orbSubtitle: String {
    "\(controlling ? "Controlling" : "Watching") · \(machineName)"
  }

  private var orbTone: LiveStageOrbStatusTone {
    guard hasPicture, isLive else { return .neutral }
    return controlling ? .controlling : .live
  }

  private var orbTiles: [LiveStageOrbTile] {
    var tiles: [LiveStageOrbTile] = []
    if controlling {
      tiles.append(LiveStageOrbTile(
        id: "keyboard", title: "Keyboard", systemImage: "keyboard", isOn: keyboardOn,
        identifier: "AppControlViewer.Keyboard", hint: "Types into the field you tapped in the app."
      ) { keyboardOn.toggle() })
      tiles.append(LiveStageOrbTile(
        id: "escape", title: "Esc", systemImage: "escape", dismissesMenu: false, hint: "Presses Escape."
      ) { control.pressEscape() })
    } else if offersInspect {
      tiles.append(inspectTile)
    }
    if supportsReload {
      tiles.append(LiveStageOrbTile(
        id: "reload", title: "Reload", systemImage: "arrow.clockwise", busy: working.contains("reload"),
        dimmed: !controlling,
        identifier: "AppControlViewer.Reload", hint: "Reloads the app's page."
      ) {
        if controlling { reload(ignoreCache: false) } else { hint.flash("Take over to reload the app.") }
      })
    }
    if zoom.isZoomed {
      tiles.append(.fit("window") { $zoom.reset(reduceMotion: reduceMotion) })
    } else if controlling, offersInspect {
      tiles.append(inspectTile)
    }
    if !controlling, supportsLogs {
      tiles.append(LiveStageOrbTile(
        id: "log", title: "App log", systemImage: "text.alignleft", dimmed: !canReadLog,
        identifier: "AppControlViewer.Log", hint: "The app's console and failed requests."
      ) { openLog() })
    }
    return tiles
  }

  private var inspectTile: LiveStageOrbTile {
    LiveStageOrbTile(
      id: "inspect", title: "Inspect", systemImage: "viewfinder", busy: preparesInspect, dimmed: !hasPicture,
      identifier: "AppControlViewer.Inspect",
      hint: "Freezes the picture so you can pick an element and mark it up."
    ) {
      if hasPicture { beginInspect() } else { hint.flash("Inspect needs the live picture.") }
    }
  }

  private var orbMenuPanel: some View {
    LiveStageOrbMenu(
      title: appName,
      subtitle: orbSubtitle,
      statusTone: orbTone,
      speedStore: live.speedStore,
      isStreaming: live.showsLive && live.isLive,
      hero: orbHero,
      statusHint: hint.text,
      placementContext: stageContext,
      tiles: orbTiles,
      closeID: "AppControlViewer.Close",
      onDismiss: { menuOpen = false },
      onClose: close
    ) {
      if controlling, supportsWindows, windows.count > 1 {
        ADEMenu {
          ForEach(windows) { window in
            LiveSurfaceChoice(title: window.title ?? "Untitled window", on: window.active) { switchWindow(to: window) }
          }
        } label: {
          LiveStageOrbRowLabel(
            title: "Window", systemImage: "macwindow.on.rectangle",
            detail: windows.first { $0.active }?.title
          )
        }
        .menuOrder(.fixed)
        .disabled(working.contains("window"))
      }
      LiveStageSourceSwitcherRow(
        kind: .app,
        sessionId: chatSessionId,
        laneId: laneId,
        currentLabel: machineName,
        isAgentActive: LiveStage.shared.session?.sourceContext?.isAgentTurnActive == true,
        orbStyle: true,
        onMenuDismiss: { menuOpen = false }
      )
    } more: {
      moreMenu
    }
  }

  /// Everything that is not one tap away, in iOS's own stacked menus.
  @ViewBuilder
  private var moreMenu: some View {
    if controlling {
      Section {
        AppControlShortcutsMenu(
          control: control, primaryModifier: primaryModifier,
          capabilities: isPreview ? mirror.capabilities : control.capabilities
        )
        Button("Paste from iPhone", systemImage: "doc.on.clipboard") {
          menuOpen = false
          control.pasteFromPhone()
        }
        .accessibilityHint("Types the iPhone's copied text into the app.")
        if supportsResize {
          AppControlSizeMenu(resized: pageSize?.resized == true, pick: resize)
            .disabled(working.contains("resize"))
        }
        if supportsReload {
          Button("Reload without cache", systemImage: "arrow.clockwise.circle") {
            menuOpen = false
            reload(ignoreCache: true)
          }
          .disabled(working.contains("reload"))
        }
      }
      Section {
        if offersInspect, zoom.isZoomed {
          Button("Inspect", systemImage: "viewfinder") {
            menuOpen = false
            beginInspect()
          }
          .disabled(!hasPicture || preparesInspect)
        }
        if supportsLogs {
          Button("App log", systemImage: "text.alignleft") {
            menuOpen = false
            openLog()
          }
          .disabled(!canReadLog)
        }
      }
    }
    Section {
      LiveSurfaceViewRows(
        aspect: pictureAspect, stageSize: stageSize, turnKey: turnKey, offersSpeed: isPreview || live.showsLive
      )
      Button("Reconnect", systemImage: "arrow.clockwise") {
        menuOpen = false
        reconnect()
      }
      .disabled(!isLiveCapable)
    }
  }

  private var offersInspect: Bool {
    isPreview || (appControl != nil && syncService.laneCommandDescriptor("appControl.inspectPoint", laneId: laneId)?.policy.allowsPhone == true)
  }

  private var supportsWindows: Bool { isPreview || syncService.supportsAppControlWindows(laneId: laneId) }
  private var supportsReload: Bool { isPreview || syncService.supportsAppControlReload(laneId: laneId) }
  private var supportsResize: Bool {
    (isPreview || syncService.supportsAppControlResize(laneId: laneId)) && pageSize?.supported == true
  }
  private var supportsLogs: Bool { isPreview || syncService.supportsAppControlLogs(laneId: laneId) }

  /// The app session the log is of: the live picture's, else the last picture's.
  private var canReadLog: Bool {
    isPreview || (session != nil && (shownAppSessionId ?? session?.shownFrame?.sessionId) != nil)
  }

  private var shownAppSessionId: String? { live.showsLive ? live.appSessionId : nil }

  private func openLog() {
    if canReadLog { showsLog = true } else { hint.flash("The log opens once the app is live.") }
  }

  private func takeControl() {
    if let blocker = controlBlocker {
      ADEHaptics.warning()
      hint.flash(blocker)
      return
    }
    if live.showsLive {
      live.takeControl()
    } else if let session {
      control.begin(session: session, using: syncService)
    }
  }

  private func stopControl() {
    live.endControl()
    control.end(notice: "Control is off. You're watching.")
  }

  private func close() {
    if let stageClose {
      stageClose()
    } else {
      stopSession()
      live.stop()
      dismiss()
    }
  }

  /// The screen stays awake while the app has the whole display, or while this
  /// phone controls it.
  private func updateIdleTimer() {
    guard !isPreview, !secondary else { return }
    UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen || control.active
  }

  // MARK: - The host's extras

  /// The app session control is tied to, and this phone's subscription, for a
  /// command that changes the app. Nil unless controlling.
  private var controlTarget: (session: AppControlLiveSession, appSessionId: String)? {
    guard let session, let appSessionId = control.controlledAppSessionId else { return nil }
    return (session, appSessionId)
  }

  /// `controlTarget` for a command the person asked for, one of a kind at a
  /// time. It counts as use of the app, as a touch does.
  private func begin(_ command: String) -> (session: AppControlLiveSession, appSessionId: String)? {
    guard let target = controlTarget, !working.contains(command) else { return nil }
    working.insert(command)
    live.noteControlActivity()
    return target
  }

  private func reload(ignoreCache: Bool) {
    guard !isPreview else { return hint.flash(ignoreCache ? "Reloaded without cache." : "Reloaded.") }
    guard let target = begin("reload") else { return }
    Task {
      defer { working.remove("reload") }
      do {
        try await syncService.appControlReload(
          laneId: target.session.laneId,
          subscriptionId: target.session.subscriptionId,
          sessionId: target.appSessionId,
          ignoreCache: ignoreCache
        )
        hint.flash(ignoreCache ? "Reloaded without cache." : "Reloaded.")
      } catch {
        control.refused(error)
      }
    }
  }

  /// A preset size, or nil for the page's own size.
  private func resize(to preset: AppControlSizePreset?) {
    let done = preset.map { "Page set to \($0.detail)." } ?? "Page back to its own size."
    guard !isPreview else {
      pageSize?.resized = preset != nil
      return hint.flash(done)
    }
    // Until the video is back, its last picture may be of another window.
    guard !control.isLive || live.isLive else { return hint.flash("Reconnecting. Try again in a moment.") }
    guard let target = begin("resize") else { return }
    let window = windows.first(where: \.active)?.id
    Task {
      defer { working.remove("resize") }
      do {
        let result = try await syncService.appControlResizeWindow(
          laneId: target.session.laneId,
          subscriptionId: target.session.subscriptionId,
          sessionId: target.appSessionId,
          targetId: window,
          size: preset?.size
        )
        guard stillControls(target) else { return }
        pageSize = AppControlPageSize(
          supported: true, resized: result.resized, width: result.width, height: result.height
        )
        hint.flash(done)
      } catch {
        guard stillControls(target) else { return }
        control.refused(error)
        // The host dropped the size, or learned that the app takes none.
        working.remove("resize")
        await loadWindows()
      }
    }
  }

  /// A reply is about the app it was sent for, not one attached since.
  private func stillControls(_ target: (session: AppControlLiveSession, appSessionId: String)) -> Bool {
    controlTarget.map { $0.session === target.session && $0.appSessionId == target.appSessionId } ?? false
  }

  private func loadWindows() async {
    guard !isPreview, syncService.supportsAppControlWindows(laneId: laneId), let target = controlTarget else { return }
    guard let result = try? await syncService.appControlWindows(
      laneId: target.session.laneId,
      subscriptionId: target.session.subscriptionId
    ) else { return }
    guard stillControls(target), result.sessionId == target.appSessionId else { return }
    windows = result.windows
    // A read that a resize overtook carries the size from before it.
    if !working.contains("resize") { pageSize = result.pageSize }
  }

  private func switchWindow(to window: AppControlSyncWindow) {
    guard !window.active else { return }
    guard !isPreview else {
      windows = windows.map { AppControlSyncWindow(id: $0.id, title: $0.title, active: $0.id == window.id) }
      return hint.flash("Switched to \(window.title ?? "the window").")
    }
    guard let target = begin("window") else { return }
    Task {
      defer { working.remove("window") }
      do {
        let result = try await syncService.appControlSwitchWindow(
          laneId: target.session.laneId,
          subscriptionId: target.session.subscriptionId,
          sessionId: target.appSessionId,
          targetId: window.id
        )
        guard stillControls(target) else { return }
        windows = result.windows
        pageSize = result.pageSize
        $zoom.reset(reduceMotion: reduceMotion)
        hint.flash("Switched to \(window.title ?? "the window").")
      } catch {
        control.refused(error)
      }
    }
  }

  @ViewBuilder
  private var logSheet: some View {
    #if DEBUG
    if isPreview {
      AppControlLogSheet(read: nil, preview: .preview)
    } else {
      AppControlLogSheet(read: session?.logReader(service: syncService) { shownAppSessionId })
    }
    #else
    AppControlLogSheet(read: session?.logReader(service: syncService) { shownAppSessionId })
    #endif
  }

  // MARK: - Data

  private var isLiveCapable: Bool {
    syncService.supportsAppControlStream(laneId: laneId) && appControl != nil
  }

  /// Keeps the last good state on a failed read.
  private func refresh() async {
    guard syncService.supportsWorkToolsState(laneId: laneId) else {
      loaded = true
      return
    }
    guard let next = try? await syncService.fetchWorkToolsLaneState(laneId: laneId) else { return }
    guard !Task.isCancelled else { return }
    appControl = next.appControl
    loaded = true
    if hostPlatform == nil, syncService.laneCommandDescriptor("appControl.status", laneId: laneId)?.policy.allowsPhone == true,
       let status = try? await syncService.appControlStatus(laneId: laneId) {
      hostPlatform = status.platform
    }
    if let session {
      switch session.phase {
      case .ended, .failed:
        if isLiveCapable, canStream {
          Task { await session.start(using: syncService) }
        }
      default: break
      }
    }
  }

  /// Live video while the app is there and someone looks. The subscription
  /// beside it backs the app's commands and log, and carries the pictures
  /// itself for a host without video.
  private func updateLifecycle() {
    guard !isPreview else { return }
    let connected = syncService.isLaneMachineConnected(laneId: laneId)
    // What the computer can do is known only while it is connected.
    guard appControl != nil, !connected || syncService.supportsAppControlStream(laneId: laneId) else {
      live.stop()
      stopSession()
      return
    }
    guard scenePhase != .background, inspect == nil else {
      live.setVisible(false)
      pauseSession()
      return
    }
    live.setVisible(true)
    guard connected else {
      pauseSession()
      return
    }
    live.start(.appControl(laneId: laneId), using: syncService)
    let pictures = live.needsFallback
    if let session, session.pictures != pictures { stopSession() }
    if let session {
      guard session.phase == .paused else { return }
      Task { await session.start(using: syncService) }
      return
    }
    let next = AppControlLiveSession(laneId: laneId, pictures: pictures)
    session = next
    Task { await next.start(using: syncService) }
  }

  /// Frames can arrive now. Control Center only covers the app, so the picture
  /// keeps running under it.
  private var canStream: Bool {
    scenePhase != .background && inspect == nil && syncService.isLaneMachineConnected(laneId: laneId)
  }

  /// Keeps an older computer's picture for the return. Live video keeps its
  /// own, and with no picture yet there is nothing to keep.
  private func pauseSession() {
    guard let current = session, current.hasFrame else {
      stopSession()
      return
    }
    if !control.isLive { control.end(notice: "Control ended. The picture stopped.") }
    current.pause(using: syncService)
    windows = []
    pageSize = nil
  }

  private func stopSession() {
    // Live control is the video socket's, not this subscription's.
    if !control.isLive { control.end(notice: "Control ended. The picture stopped.") }
    guard let current = session else { return }
    current.stop(using: syncService)
    session = nil
    mirror = AppControlSessionSnapshot()
    windows = []
    pageSize = nil
  }

  /// Asks for live video again, and subscribes again as the poll does.
  private func reconnect() {
    guard isLiveCapable, syncService.isLaneMachineConnected(laneId: laneId) else { return }
    stopSession()
    live.reconnect()
    updateLifecycle()
  }

  // MARK: - Inspect

  /// Freezes one picture, then pauses the live view. The app itself keeps
  /// running on the computer: a hit-test needs a still picture, not one that
  /// moves under the finger.
  private func beginInspect() {
    guard inspect == nil, !preparesInspect else { return }
    ADEHaptics.light()
    if let session, session.image != nil, !session.holdsOldPicture, !live.showsLive {
      showInspect(of: session)
      return
    }
    guard !isPreview else { return }
    // Video keeps no picture to draw on: ask the host for one still frame.
    preparesInspect = true
    Task {
      defer { preparesInspect = false }
      let still = AppControlLiveSession(laneId: laneId)
      await still.start(using: syncService)
      for _ in 0..<60 where still.image == nil {
        try? await Task.sleep(for: .milliseconds(50))
      }
      if still.image != nil, scenePhase != .background {
        showInspect(of: still)
      } else {
        hint.flash("Couldn't freeze the picture. Try again.")
      }
      still.stop(using: syncService)
    }
  }

  private func showInspect(of session: AppControlLiveSession) {
    guard let image = session.image else { return }
    let model = LiveInspectMarkupModel(surface: .appControl, laneId: laneId, chatSessionId: chatSessionId)
    model.begin(
      plan: .appControl(
        image: image,
        scaleX: session.frameScaleX.map { CGFloat($0) },
        viewportWidth: session.frameViewportWidth.map { CGFloat($0) },
        viewportHeight: session.frameViewportHeight.map { CGFloat($0) }
      ),
      using: syncService
    )
    inspect = model
    updateLifecycle()
  }

  private func exitInspect() {
    guard inspect != nil else { return }
    inspect = nil
    updateLifecycle()
  }
}
