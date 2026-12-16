import Combine
import SwiftUI
import UIKit

// MARK: - Viewer

/// The live view of the lane's App Control app on the live stage, laid out
/// like the simulator's and the emulator's viewers (`DeviceControlLayout`):
/// the picture never sits under a control. A bar stands under or beside it,
/// a half-folded Duo gives the controls the flat half, and hidden controls
/// leave one small button.
///
/// It opens to watch. Watching, a tap shows or hides the controls, a double
/// tap zooms, one finger moves a zoomed picture, two fingers pinch. Control
/// is a deliberate act, Take control in the bar, never a touch on the picture:
/// the app runs on someone's computer. Controlling, a tap clicks, a quick
/// second tap double-clicks, one finger scrolls, a held finger right-clicks
/// or, moved, drags. Two fingers still zoom the phone's picture and never
/// reach the app, so a zoomed-in picture is a precise one. Control ends with
/// Stop control, when the app or the picture goes away, when the pane loses
/// focus, and on every stop of the stream.
///
/// Keys, shortcuts, the app's windows, window sizes, reload and the app's log
/// are in the bar and its More menu, each only where the host has it.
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

  @State private var appControl: WorkToolsAppControlState?
  @State private var loaded: Bool
  @State private var session: AppControlLiveSession?
  /// The session's slow-changing state, mirrored so a frame does not redraw
  /// the whole viewer (`AppControlSessionMirror`).
  @State private var mirror = AppControlSessionSnapshot()
  @ObservedObject private var turns = LiveStageTurns.shared
  /// Off each time the viewer opens, and after every stop of the stream.
  @StateObject private var control = AppControlInputController()
  @State private var controlsShown = true
  @State private var keyboardOn = false
  @State private var hint: String?
  @State private var hintTask: Task<Void, Never>?
  /// The frozen inspect view, over everything, until its Close resumes the
  /// live subscription.
  @State private var inspect: LiveInspectMarkupModel?
  @State private var showsLog = false

  // The stage's finger.
  @State private var zoom = MacDesktopZoom.identity
  @State private var touches = AppControlTouchInterpreter()
  @State private var pinchBase: (zoom: MacDesktopZoom, distance: CGFloat, centroid: CGPoint)?
  @State private var holdTask: Task<Void, Never>?
  @State private var pendingTap: Task<Void, Never>?
  @State private var holdMark: (point: CGPoint, armed: Bool)?
  @State private var dragTrail: [CGPoint] = []
  @State private var touchMarks: [AppleTouchMark] = []

  // The host's extras.
  @State private var hostPlatform: String?
  @State private var windows: [AppControlSyncWindow] = []
  @State private var resized = false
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
  private var machineName: String { syncService.laneMachineName(laneId: laneId) }
  private var turnKey: String { LiveStageTurns.key("appControl", context: stageContext, layout: duo) }
  private var turned: Bool { turns.isTurned(turnKey) }
  private var primaryModifier: String { appControlPrimaryModifier(platform: hostPlatform) }
  private var primaryIsCommand: Bool { primaryModifier == "Meta" }

  /// The picture's shape as drawn, turned included.
  private var drawnAspect: CGFloat {
    let aspect = mirror.aspect > 0 ? mirror.aspect : 16.0 / 10.0
    return turned ? 1 / aspect : aspect
  }

  var body: some View {
    lifecycle(viewerBody)
  }

  private var viewerBody: some View {
    GeometryReader { proxy in
      // The system has already reduced the stage by the keyboard height.
      // A second subtraction can move the entire picture above the window.
      let insets = DeviceControlLayout.stageInsets(chromeInsets ?? proxy.safeAreaInsets, typing: keyboardOn)
      let layout = DeviceControlLayout.resolve(
        container: proxy.size,
        insets: insets,
        fold: DuoFoldReading.fold(in: proxy),
        aspect: drawnAspect,
        showsControls: controlsShown,
        typing: false
      )
      ZStack(alignment: .topLeading) {
        LiveStageBackdrop(presentation: presentation)
          .ignoresSafeArea(.keyboard)
        stage(layout: layout)
        hintOverlay(layout: layout, insets: insets)
        if controlsShown {
          DeviceControls(
            items: controlItems,
            layout: layout,
            onBlack: presentation.isFullScreen,
            onHide: { showControls(false) },
            onClose: close, closeID: "AppControlViewer.Close",
            more: { moreMenu }
          )
          .frame(width: layout.controls.width, height: layout.controls.height)
          .position(x: layout.controls.midX, y: layout.controls.midY)
          .transition(layout.controlsTransition(reduceMotion: reduceMotion))
        } else {
          DeviceControlsHandle(
            layout: layout, insets: insets, presentation: presentation, size: proxy.size,
            controlling: controlling, aspect: drawnAspect
          ) {
            showControls(true)
          }
        }
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .animation(.easeOut(duration: 0.18), value: hint)
    }
    // Over the pane it runs top to bottom but never sideways under the edge
    // bar; full screen it runs edge to edge.
    .ignoresSafeArea(.container, edges: presentation.isPane ? .vertical : .all)
    .environment(\.colorScheme, .dark)
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
    .liveStageReportsAspect(drawnAspect)
    .defersSystemGestures(on: controlling ? .all : [])
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || !controlsShown) ? .hidden : .automatic)
    .background {
      if controlling {
        MacDesktopKeyCapture(
          wantsKeyboard: keyboardOn,
          onText: { control.type($0) },
          onKey: { name, modifiers in control.key(name, modifiers: modifiers) },
          onEscape: { control.pressEscape() },
          onFocusChange: { focused in if !focused, keyboardOn { keyboardOn = false } }
        )
        .frame(width: 1, height: 1)
        .opacity(0.01)
        .accessibilityHidden(true)
      }
      if let session {
        AppControlSessionMirror(session: session) { mirror = $0 }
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

  private func lifecycle<Content: View>(_ content: Content) -> some View {
    content
      .onChange(of: control.active) { _, active in
        touches.controlling = active
        touches.canDrag = control.supportsDrag
        if active {
          showControls(true)
          Task { await loadWindows() }
        } else {
          keyboardOn = false
          clearTouchState()
        }
        updateIdleTimer()
      }
      .onChange(of: control.notice) { _, notice in
        if let notice { flashHint(notice) }
      }
      .onChange(of: isLive) { _, live in
        if !live { control.end(notice: "Control ended. The app is no longer connected.") }
      }
      .onChange(of: mirror.phase) { _, phase in
        if phase != .live { control.end(notice: "Control ended. The picture stopped.") }
      }
      // A new window size or a turn changes what a point on the picture means.
      .onChange(of: mirror.aspect) { _, _ in zoom = .identity }
      .onChange(of: turned) { _, _ in zoom = .identity }
      .onChange(of: focusedPane) { _, focused in
        if !focused { control.end(notice: "Control ended.") }
      }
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
      .onAppear {
        touches.controlling = controlling
        touches.canDrag = isPreview || control.supportsDrag
        updateLifecycle()
        updateIdleTimer()
      }
      .notesLaneWatching(laneId: laneId, tool: "app-control", using: syncService)
      .onDisappear {
        hintTask?.cancel()
        clearTouchState()
        stopSession()
        if !isPreview, !secondary { UIApplication.shared.isIdleTimerDisabled = false }
      }
      .onChange(of: presentation) { _, _ in updateIdleTimer() }
      .onChange(of: scenePhase) { _, _ in updateLifecycle() }
      // Every transition, from the service itself: through the menu-safe
      // publisher a drop and reconnect under an open menu could coalesce
      // into no change, and the stream would not restart.
      .onReceive(syncService.$connectionState.removeDuplicates().receive(on: DispatchQueue.main)) { _ in updateLifecycle() }
      .onChange(of: isLiveCapable) { _, _ in updateLifecycle() }
  }

  // MARK: - Stage

  /// The picture fitted in the layout's stage, zoomed and turned, with one
  /// touch surface over the whole stage that maps every finger back through
  /// the zoom and the turn.
  private func stage(layout: DeviceControlLayout) -> some View {
    let area = layout.stage
    let gap = presentation.pictureGap
    let box = CGSize(width: max(0, area.width - gap * 2), height: max(0, area.height - gap * 2))
    let fitted = LiveStageFit.rect(aspect: drawnAspect, in: box).offsetBy(dx: gap, dy: gap)
    let mapping = AppControlStageMapping(rect: fitted, turned: turned, zoom: zoom)
    let corners = layout.corners(for: fitted.size, in: presentation)
    let viewport = area.size
    return ZStack(alignment: .topLeading) {
      if hasPicture {
        picture(mapping: mapping, corners: corners)
        if controlling, presentation.isPane {
          RoundedRectangle(cornerRadius: corners * zoom.scale + 3, style: .continuous)
            .strokeBorder(ADEColor.warning, lineWidth: 3)
            .frame(width: fitted.width * zoom.scale + 6, height: fitted.height * zoom.scale + 6)
            .position(x: fitted.midX + zoom.offset.width, y: fitted.midY + zoom.offset.height)
            .allowsHitTesting(false)
        }
        ForEach(touchMarks) { mark in
          Circle()
            .fill(Color.white.opacity(0.35))
            .overlay(Circle().strokeBorder(Color.white.opacity(0.8), lineWidth: 1.5))
            .frame(width: 30, height: 30)
            .position(mark.location)
            .transition(.scale(scale: 0.4).combined(with: .opacity))
            .allowsHitTesting(false)
        }
        if dragTrail.count >= 2 {
          AppControlDragTrail(points: dragTrail)
        }
        if let holdMark {
          AppControlHoldMark(armed: holdMark.armed)
            .position(holdMark.point)
            .animation(.easeOut(duration: 0.15), value: holdMark.armed)
        }
        MacDesktopTouchSurface(
          onBegan: { samples, time in touchBegan(samples, at: time, mapping: mapping) },
          onMoved: { samples, time in apply(touches.moved(samples, at: time), mapping: mapping, viewport: viewport) },
          onEnded: { ids, time in
            holdTask?.cancel()
            apply(touches.ended(ids, at: time), mapping: mapping, viewport: viewport)
            if !touches.isActive { holdMark = nil }
          },
          onCancelled: {
            holdTask?.cancel()
            apply(touches.cancelled(), mapping: mapping, viewport: viewport)
            holdMark = nil
          }
        )
        .frame(width: area.width, height: area.height)
      }
      stageMessage
        .frame(width: area.width, height: area.height)
    }
    .frame(width: area.width, height: area.height)
    .clipped()
    .position(x: area.midX, y: area.midY)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(controlling ? "The app's window. Your touches drive it." : "The app's window. View only.")
    .accessibilityAddTraits(controlling ? .allowsDirectInteraction : [])
    .accessibilityAction(named: controlling ? "Stop control" : "Take control") {
      if controlling { stopControl() } else { takeControl() }
    }
    .accessibilityAction(named: controlsShown ? "Hide controls" : "Show controls") { showControls(!controlsShown) }
  }

  /// A picture to draw: a session (it draws its own waiting line until the
  /// first frame), or the fixture's stand-in.
  private var hasPicture: Bool { isPreview || session != nil }

  private func picture(mapping: AppControlStageMapping, corners: CGFloat) -> some View {
    let content = mapping.contentSize
    return pictureContent
      .frame(width: content.width, height: content.height)
      .clipShape(RoundedRectangle(cornerRadius: corners, style: .continuous))
      .rotationEffect(.degrees(mapping.turned ? 90 : 0))
      .frame(width: mapping.rect.width, height: mapping.rect.height)
      .scaleEffect(zoom.scale)
      .offset(zoom.offset)
      .position(x: mapping.rect.midX, y: mapping.rect.midY)
      .allowsHitTesting(false)
  }

  @ViewBuilder
  private var pictureContent: some View {
    #if DEBUG
    if preview != nil {
      AppControlPreviewPicture()
    } else if let session {
      AppControlStageImage(session: session, live: isLive)
    }
    #else
    if let session {
      AppControlStageImage(session: session, live: isLive)
    }
    #endif
  }

  /// Why there is no picture, centred on the stage.
  @ViewBuilder
  private var stageMessage: some View {
    if isPreview {
      EmptyView()
    } else if !syncService.supportsAppControlStream {
      stageText("Live App Control isn't available from this computer.")
    } else if appControl == nil {
      if loaded {
        stageText("No app is attached in this lane.")
      } else {
        ProgressView().tint(.white)
      }
    } else if session == nil {
      if syncService.connectionState != .connected {
        stageText("Waiting for the connection to your computer…")
      } else {
        ProgressView().tint(.white)
      }
    } else if !mirror.hasFrame || mirror.offersReconnect {
      VStack(spacing: 12) {
        AppControlWaitingLine(phase: mirror.phase, live: isLive, onDark: true)
        if mirror.offersReconnect {
          Button {
            ADEHaptics.light()
            reconnect()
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
      .padding(.vertical, 14)
      .padding(.horizontal, 10)
      .background(.black.opacity(mirror.hasFrame ? 0.55 : 0), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
  }

  private func stageText(_ text: String) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(.white.opacity(0.85))
      .multilineTextAlignment(.center)
      .padding(.horizontal, 32)
  }

  /// The passing hint, near the bottom of the stage.
  private func hintOverlay(layout: DeviceControlLayout, insets: EdgeInsets) -> some View {
    let margins = layout.insetsPicture ? EdgeInsets() : insets
    return VStack(spacing: 0) {
      Spacer(minLength: 0)
      if let hint {
        LiveStageHintChip(text: hint)
          .padding(.bottom, margins.bottom + 14)
      }
    }
    .frame(width: layout.stage.width, height: layout.stage.height)
    .position(x: layout.stage.midX, y: layout.stage.midY)
    .allowsHitTesting(false)
  }

  // MARK: - Touches

  private func touchBegan(_ samples: [MacDesktopTouchSample], at time: TimeInterval, mapping: AppControlStageMapping) {
    let first = !touches.isActive
    if first { control.gestureBegan() }
    apply(touches.began(samples, at: time), mapping: mapping, viewport: nil)
    guard first, controlling, samples.count == 1, let point = samples.first?.location,
          mapping.contentPoint(fromStage: point) != nil else {
      holdTask?.cancel()
      if !first { holdMark = nil }
      return
    }
    holdMark = (point, false)
    holdTask?.cancel()
    holdTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(AppControlTouchInterpreter.holdDuration))
      guard !Task.isCancelled else { return }
      apply(touches.holdTick(at: ProcessInfo.processInfo.systemUptime), mapping: mapping, viewport: nil)
    }
  }

  private func apply(_ intents: [AppControlTouchInterpreter.Intent], mapping: AppControlStageMapping, viewport: CGSize?) {
    let stageSize = viewport
    for intent in intents {
      switch intent {
      case .tap(let point):
        if controlling {
          guard let content = mapping.contentPoint(fromStage: point) else { continue }
          addTouchMark(at: point)
          control.tap(at: content, in: mapping.contentSize)
        } else {
          // Waits out a second tap, which zooms instead.
          pendingTap?.cancel()
          pendingTap = Task { @MainActor in
            try? await Task.sleep(for: .seconds(AppControlTouchInterpreter.doubleTapGap))
            guard !Task.isCancelled else { return }
            showControls(!controlsShown)
          }
        }
      case .doubleTap(let point):
        if controlling {
          guard let content = mapping.contentPoint(fromStage: point) else { continue }
          addTouchMark(at: point)
          control.doubleTap(at: content, in: mapping.contentSize)
        } else {
          pendingTap?.cancel()
          withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.86)) {
            zoom = zoom.toggled(at: mapping.rectLocal(point), in: mapping.rect.size, viewport: stageSize)
          }
        }
      case .secondaryTap(let point):
        holdMark = nil
        guard controlling, let content = mapping.contentPoint(fromStage: point) else { continue }
        if control.secondaryTap(at: content, in: mapping.contentSize) { addTouchMark(at: point) }
      case .holdArmed(let point):
        ADEHaptics.medium()
        holdMark = (point, true)
      case .scroll(let from, let delta):
        holdMark = nil
        guard controlling, let content = mapping.contentPoint(fromStage: from) else { continue }
        control.scroll(at: content, by: mapping.contentDelta(fromStage: delta), in: mapping.contentSize)
      case .dragMoved(let points):
        holdMark = nil
        dragTrail = points
      case .dragEnded(let points):
        dragTrail = []
        guard controlling, let start = points.first, mapping.contentPoint(fromStage: start) != nil else { continue }
        control.drag(along: points.map { mapping.clampedContentPoint(fromStage: $0) }, in: mapping.contentSize)
      case .dragCancelled:
        dragTrail = []
        holdMark = nil
      case .pinchBegan(let distance, let centroid):
        holdTask?.cancel()
        holdMark = nil
        dragTrail = []
        pendingTap?.cancel()
        pinchBase = (zoom, distance, centroid)
      case .pinchChanged(let distance, let centroid):
        guard let base = pinchBase else { continue }
        let scaled = base.zoom.magnified(
          by: distance / base.distance,
          around: mapping.rectLocal(base.centroid),
          in: mapping.rect.size,
          viewport: stageSize
        )
        zoom = MacDesktopZoom(
          scale: scaled.scale,
          offset: MacDesktopZoom.clampOffset(
            CGSize(
              width: scaled.offset.width + centroid.x - base.centroid.x,
              height: scaled.offset.height + centroid.y - base.centroid.y
            ),
            scale: scaled.scale, in: mapping.rect.size, viewport: stageSize
          )
        )
      case .pinchEnded:
        pinchBase = nil
        settleZoom(in: mapping.rect.size, viewport: stageSize)
      case .pan(let delta):
        zoom = zoom.panned(by: delta, in: mapping.rect.size, viewport: stageSize)
      case .panEnded:
        settleZoom(in: mapping.rect.size, viewport: stageSize)
      }
    }
  }

  private func settleZoom(in size: CGSize, viewport: CGSize?) {
    withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.86)) {
      zoom = zoom.settled(in: size, viewport: viewport)
    }
  }

  private func addTouchMark(at point: CGPoint) {
    let mark = AppleTouchMark(location: point)
    withAnimation(.easeOut(duration: 0.12)) { touchMarks.append(mark) }
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(360))
      withAnimation(.easeOut(duration: 0.2)) { touchMarks.removeAll { $0.id == mark.id } }
    }
  }

  private func clearTouchState() {
    holdTask?.cancel()
    pendingTap?.cancel()
    _ = touches.cancelled()
    holdMark = nil
    dragTrail = []
    pinchBase = nil
  }

  // MARK: - Controls

  /// Why Take control cannot be offered now, or nil when it can.
  private var controlBlocker: String? {
    if isPreview { return nil }
    guard syncService.supportsAppControlInput else {
      return "Update \(Brand.name) on \(machineName) to control this app from here."
    }
    guard isLive else { return "The app isn't attached." }
    guard session != nil, mirror.phase == .live else { return "Waiting for the app's picture." }
    return nil
  }

  /// Take control and Stop control are one control, first in every pose.
  private var leadItem: DeviceControlItem {
    if controlling {
      return DeviceControlItem(
        id: "lead", title: "Stop control", symbol: "hand.raised.slash", tint: ADEColor.warning,
        showsTitle: true,
        hint: "Your touches stop going to the app.",
        identifier: "AppControlViewer.StopControl",
        action: stopControl
      )
    }
    let blocker = controlBlocker
    return DeviceControlItem(
      id: "lead", title: "Take control", symbol: "hand.point.up.left",
      dimmed: blocker != nil,
      showsTitle: true,
      hint: blocker ?? "Your taps, scrolls and typing go to the app.",
      identifier: "AppControlViewer.Control",
      action: takeControl
    )
  }

  private var controlItems: [DeviceControlItem] {
    var items = [leadItem]
    if controlling {
      items.append(DeviceControlItem(
        id: "keyboard", title: "Keyboard", symbol: "keyboard", isOn: keyboardOn, priority: 1,
        hint: "Types into the field you tapped in the app.", identifier: "AppControlViewer.Keyboard"
      ) {
        keyboardOn.toggle()
      })
      items.append(DeviceControlItem(id: "escape", title: "Esc", symbol: "escape", priority: 2, hint: "Presses Escape.") {
        control.pressEscape()
      })
      if zoom.isZoomed {
        items.append(DeviceControlItem(id: "fit", title: "Fit", symbol: "arrow.down.right.and.arrow.up.left", priority: 3, hint: "Shows the whole window again.") {
          resetZoom()
        })
      }
      if supportsReload {
        items.append(DeviceControlItem(
          id: "reload", title: "Reload", symbol: "arrow.clockwise", busy: working.contains("reload"), priority: 4,
          hint: "Reloads the app's page.", identifier: "AppControlViewer.Reload"
        ) {
          reload(ignoreCache: false)
        })
      }
    }
    if offersInspect {
      // Inspect stops the stream, so while controlling it waits in More.
      items.append(DeviceControlItem(
        id: "inspect", title: "Inspect", symbol: "viewfinder",
        dimmed: !mirror.hasFrame, priority: 5, inBar: !controlling,
        hint: "Freezes the picture so you can pick an element and mark it up.",
        identifier: "AppControlViewer.Inspect"
      ) {
        if mirror.hasFrame { beginInspect() } else { flashHint("Inspect needs the live picture.") }
      })
    }
    if supportsLogs {
      items.append(DeviceControlItem(
        id: "log", title: "App log", symbol: "text.alignleft",
        dimmed: session?.shownFrame == nil && !isPreview, priority: 6, inBar: !controlling,
        hint: "The app's console and failed requests.", identifier: "AppControlViewer.Log"
      ) {
        if session?.shownFrame != nil || isPreview { showsLog = true } else { flashHint("The log opens once the app is live.") }
      })
    }
    return items
  }

  /// Everything that is not one tap away.
  @ViewBuilder
  private var moreMenu: some View {
    Section(menuTitle) {
      Text(controlling ? "Controlling from this iPhone" : "Watching")
      if controlling {
        shortcutsMenu
        Button("Paste from iPhone", systemImage: "doc.on.clipboard") { control.pasteFromPhone() }
          .accessibilityHint("Types the iPhone's copied text into the app.")
        if supportsWindows, !windows.isEmpty {
          ADEMenu {
            ForEach(windows) { window in
              choice(window.title ?? "Untitled window", on: window.active) { switchWindow(to: window) }
            }
          } label: {
            Label("Windows", systemImage: "macwindow.on.rectangle")
          }
          .disabled(working.contains("window"))
        }
        if supportsResize {
          ADEMenu {
            ForEach(AppControlSizePreset.all) { preset in
              Button { resize(to: preset) } label: {
                Label(preset.title, systemImage: preset.symbol)
                Text(preset.detail)
              }
            }
            if resized {
              Button("Original size", systemImage: "arrow.uturn.backward") { resize(to: nil) }
            }
          } label: {
            Label("Window size", systemImage: "arrow.up.left.and.arrow.down.right")
          }
          .disabled(working.contains("resize"))
        }
        if supportsReload {
          Button("Reload without cache", systemImage: "arrow.clockwise.circle") { reload(ignoreCache: true) }
            .disabled(working.contains("reload"))
        }
      } else if !syncService.supportsAppControlInput, !isPreview, appControl != nil {
        Text("Update \(Brand.name) on \(machineName) to control this app from here.")
      }
    }
    Section {
      choice("Turn picture", systemImage: "rotate.right", on: turned) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.82)) { turns.toggle(turnKey) }
      }
      if zoom.isZoomed, !controlling {
        Button("Fit picture", systemImage: "arrow.down.right.and.arrow.up.left") { resetZoom() }
      }
      LiveStageSourceSwitcherRow(
        kind: .app,
        sessionId: chatSessionId,
        laneId: laneId,
        currentLabel: machineName,
        isAgentActive: LiveStage.shared.session?.sourceContext?.isAgentTurnActive == true
      )
      if stageClose != nil, stageContext.choices.count > 1 {
        LiveStagePlacementMenu(context: stageContext) {}
      }
    }
    Section {
      if mirror.offersReconnect {
        Button("Reconnect", systemImage: "arrow.clockwise") { reconnect() }
      }
    }
  }

  /// Editing shortcuts, then keys the phone's keyboard lacks, then arrows. The
  /// computer's own command key: ⌘ on a Mac, Control elsewhere.
  private var shortcutsMenu: some View {
    ADEMenu {
      Section {
        ForEach(AppControlShortcut.editing) { shortcutRow($0) }
      }
      Section {
        ForEach(AppControlShortcut.keys) { shortcutRow($0) }
      }
      Section {
        ForEach(AppControlShortcut.arrows) { shortcutRow($0) }
      }
    } label: {
      Label("Shortcuts", systemImage: "command")
    }
    .menuOrder(.fixed)
  }

  private func shortcutRow(_ shortcut: AppControlShortcut) -> some View {
    Button {
      control.press(shortcut, primary: primaryModifier)
    } label: {
      Label(shortcut.title, systemImage: shortcut.symbol)
      Text(shortcut.keyLabel(primaryIsCommand: primaryIsCommand))
    }
    .disabled(!shortcut.available(with: mirror.capabilities))
  }

  /// A menu row with the system's own check mark.
  private func choice(_ title: String, systemImage: String? = nil, on: Bool, pick: @escaping () -> Void) -> some View {
    Toggle(isOn: Binding(get: { on }, set: { _ in pick() })) {
      if let systemImage { Label(title, systemImage: systemImage) } else { Text(title) }
    }
  }

  private var menuTitle: String { "App on \(machineName)" }

  private var offersInspect: Bool {
    isPreview || (session != nil && syncService.supportsViewerRemoteAction("appControl.inspectPoint"))
  }

  private var supportsWindows: Bool { isPreview || syncService.supportsAppControlWindows }
  private var supportsReload: Bool { isPreview || syncService.supportsAppControlReload }
  private var supportsResize: Bool { isPreview || syncService.supportsAppControlResize }
  private var supportsLogs: Bool { isPreview || syncService.supportsAppControlLogs }

  private func showControls(_ shown: Bool) {
    withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.86)) { controlsShown = shown }
  }

  private func resetZoom() {
    withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.86)) { zoom = .identity }
  }

  private func takeControl() {
    if let blocker = controlBlocker {
      ADEHaptics.warning()
      flashHint(blocker)
      return
    }
    guard let session else { return }
    control.begin(session: session, using: syncService)
  }

  private func stopControl() {
    control.end(notice: "Control is off. You're watching.")
  }

  private func close() {
    if let stageClose {
      stageClose()
    } else {
      stopSession()
      dismiss()
    }
  }

  /// The screen stays awake while the app has the whole display, or while this
  /// phone controls it.
  private func updateIdleTimer() {
    guard !isPreview, !secondary else { return }
    UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen || control.active
  }

  private func flashHint(_ text: String) {
    hint = text
    hintTask?.cancel()
    hintTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(2.4))
      guard !Task.isCancelled else { return }
      hint = nil
      control.notice = nil
    }
  }

  // MARK: - The host's extras

  /// The app session control is tied to and this phone's subscription, for a
  /// command that changes the app. Nil unless controlling.
  private var controlTarget: (session: AppControlLiveSession, appSessionId: String)? {
    guard let session, let appSessionId = control.controlledAppSessionId else { return nil }
    return (session, appSessionId)
  }

  private func reload(ignoreCache: Bool) {
    guard !isPreview else { return flashHint(ignoreCache ? "Reloaded without cache." : "Reloaded.") }
    guard let target = controlTarget, !working.contains("reload") else { return }
    working.insert("reload")
    Task {
      defer { working.remove("reload") }
      do {
        try await syncService.appControlReload(
          laneId: target.session.laneId,
          subscriptionId: target.session.subscriptionId,
          sessionId: target.appSessionId,
          ignoreCache: ignoreCache
        )
        flashHint(ignoreCache ? "Reloaded without cache." : "Reloaded.")
      } catch {
        control.refused(error)
      }
    }
  }

  /// A preset size, or nil for the window's own size from before.
  private func resize(to preset: AppControlSizePreset?) {
    guard !isPreview else {
      resized = preset != nil
      return flashHint(preset.map { "Window set to \($0.detail)." } ?? "Window back to its own size.")
    }
    guard let target = controlTarget, !working.contains("resize") else { return }
    working.insert("resize")
    Task {
      defer { working.remove("resize") }
      do {
        let result = try await syncService.appControlResizeWindow(
          laneId: target.session.laneId,
          subscriptionId: target.session.subscriptionId,
          sessionId: target.appSessionId,
          size: preset?.size
        )
        resized = result.resized
        flashHint(preset.map { "Window set to \($0.detail)." } ?? "Window back to its own size.")
      } catch {
        control.refused(error)
      }
    }
  }

  private func loadWindows() async {
    guard !isPreview, syncService.supportsAppControlWindows, let session, control.active else { return }
    guard let result = try? await syncService.appControlWindows(
      laneId: session.laneId,
      subscriptionId: session.subscriptionId
    ) else { return }
    guard control.active else { return }
    windows = result.windows
  }

  private func switchWindow(to window: AppControlSyncWindow) {
    guard !window.active else { return }
    guard !isPreview else {
      windows = windows.map { AppControlSyncWindow(id: $0.id, title: $0.title, active: $0.id == window.id) }
      return flashHint("Switched to \(window.title ?? "the window").")
    }
    guard let target = controlTarget, !working.contains("window") else { return }
    working.insert("window")
    Task {
      defer { working.remove("window") }
      do {
        let result = try await syncService.appControlSwitchWindow(
          laneId: target.session.laneId,
          subscriptionId: target.session.subscriptionId,
          sessionId: target.appSessionId,
          targetId: window.id
        )
        windows = result.windows
        resetZoom()
        flashHint("Switched to \(window.title ?? "the window").")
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
      AppControlLogSheet(read: logReader)
    }
    #else
    AppControlLogSheet(read: logReader)
    #endif
  }

  /// One log read, on this phone's subscription and the app it shows.
  private var logReader: (@MainActor () async throws -> AppControlLogsResult)? {
    guard let session else { return nil }
    let service = syncService
    return { @MainActor [weak session] in
      guard let session, let appSessionId = session.shownFrame?.sessionId else {
        throw NSError(domain: "ADE", code: 6, userInfo: [
          NSLocalizedDescriptionKey: "The app is no longer connected.",
          "ADEErrorCode": "app_control_input_not_connected",
        ])
      }
      return try await service.appControlLogs(
        laneId: session.laneId,
        subscriptionId: session.subscriptionId,
        sessionId: appSessionId
      )
    }
  }

  // MARK: - Data

  private var isLiveCapable: Bool {
    syncService.supportsAppControlStream && appControl != nil
  }

  /// Keeps the last good state on a failed read.
  private func refresh() async {
    guard syncService.supportsWorkToolsState else {
      loaded = true
      return
    }
    guard let next = try? await syncService.fetchWorkToolsLaneState(laneId: laneId) else { return }
    guard !Task.isCancelled else { return }
    appControl = next.appControl
    loaded = true
    if hostPlatform == nil, syncService.supportsViewerRemoteAction("appControl.status"),
       let status = try? await syncService.appControlStatus(laneId: laneId) {
      hostPlatform = status.platform
    }
    if let session {
      switch session.phase {
      case .ended, .failed:
        if isLiveCapable, scenePhase == .active, syncService.connectionState == .connected {
          Task { await session.start(using: syncService) }
        }
      default: break
      }
    }
  }

  private func updateLifecycle() {
    guard !isPreview else { return }
    let shouldRun = isLiveCapable
      && inspect == nil
      && scenePhase == .active
      && syncService.connectionState == .connected
    if shouldRun {
      guard session == nil else { return }
      // Distinct from the card's id so the two cannot unsubscribe each other.
      let next = mountAppControlLiveSession(
        laneId: laneId,
        subscriptionId: workLiveStreamSubscriptionId(deviceId: syncService.deviceId, kind: "app-control-viewer", laneId: laneId),
        using: syncService
      )
      session = next
      Task { await next.start(using: syncService) }
    } else {
      stopSession()
    }
  }

  private func stopSession() {
    control.end(notice: "Control ended. The picture stopped.")
    guard let current = session else { return }
    current.stop(using: syncService)
    session = nil
    mirror = AppControlSessionSnapshot()
    windows = []
  }

  /// Subscribes again on the same session, as the poll does after an end.
  private func reconnect() {
    guard isLiveCapable, syncService.connectionState == .connected else { return }
    guard let session else {
      updateLifecycle()
      return
    }
    control.end()
    Task { await session.start(using: syncService) }
  }

  // MARK: - Inspect

  /// Freezes the last frame, then stops the subscription. The app itself keeps
  /// running on the computer — only the stream stops, which is what makes a
  /// hit-test a still picture rather than one that moves under the finger.
  private func beginInspect() {
    guard inspect == nil, let session, let image = session.image else { return }
    ADEHaptics.light()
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
    stopSession()
  }

  private func exitInspect() {
    guard inspect != nil else { return }
    inspect = nil
    updateLifecycle()
  }
}
