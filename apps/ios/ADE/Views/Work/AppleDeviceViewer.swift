import SwiftUI
import UIKit

/// The live view of the Mac's simulator, with an opt-in Control mode.
///
/// - Beside chat on a wide Duo / iPad: fills the full window height at the
///   phone's exact aspect width with zero bars and no separate vertical rail at
///   rest. A compact glass opener reveals a floating popover (including Expand)
///   without shrinking or disturbing the live stream.
/// - Expanded on a wide or folded Duo (flat landscape, Book, Laptop): portrait
///   phones sit full-height on the leading side (or top half on a laptop fold)
///   with a grouped, labeled Control Center on the trailing side (or bottom
///   half), keeping the physical fold completely clear.
/// - Compact phone: full-screen picture with a 52 pt bottom bar (or side bar in
///   landscape), collapsible to a single edge handle.
///
/// Video never rides the JSON sync envelope. The host mints a ticket over sync,
/// and this opens a second WebSocket to the address that ticket names —
/// directly to the brain when the phone can reach it, through the tunnel relay
/// when it cannot. Touches go the other way as `apple.input` commands, in
/// device points, to the machine that owns the lane.
struct AppleDeviceViewer: View {
  let laneId: String
  /// The chat the viewer was opened from; its own claim does not block it.
  var chatSessionId: String?
  /// The card's last status, so the ribbon and the aspect are right on the
  /// first frame rather than after the viewer's own first poll.
  var initialStatus: AppleDeviceStatus?
  /// Where the stage draws it. Changes without re-creating the viewer.
  var presentation: LiveStagePresentation = .fullScreen
  /// What the controls keep clear of; nil reads this view's safe area.
  var chromeInsets: EdgeInsets?
  #if DEBUG
  /// Fixture seam (`-adePreviewScreen apple-viewer`): a seeded model and a
  /// drawn stand-in for the picture, with no sync and no socket.
  var preview: AppleDeviceViewerPreview?
  #endif

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveStageCanDock) private var canDock
  @Environment(\.liveStageTransparentBackdrop) private var transparentBackdrop
  @Environment(\.liveCompareAction) private var compare
  @Environment(\.liveComparing) private var comparing
  @Environment(\.livePaneFocused) private var focusedPane
  @Environment(\.liveSecondary) private var secondary
  @Environment(\.liveStageSessionId) private var stageSessionId
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.duoLayout) private var duo
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @StateObject private var model = AppleDeviceViewerModel()
  @StateObject private var actions = DeviceActions(platform: .apple)
  @ObservedObject private var holds = WorkChatToolHoldsStore.shared
  @State private var hint: String?
  @ObservedObject private var turns = LiveStageTurns.shared
  /// Pane mode hides controls at rest (no second rail beside the Duo edge bar).
  @State private var paneControlsOpen = false
  /// Expanded mode shows the Control Center / bar immediately.
  @State private var fullScreenControlsShown = true
  @State private var showsLog = false
  /// A finger held on the picture while watching, filling toward Control.
  @State private var holdLocation: CGPoint?
  @State private var holdProgress: CGFloat = 0
  @State private var touchMarks: [AppleTouchMark] = []
  @State private var tracker = LiveStageTouchTracker()
  @State private var showsKeyboard = false
  @State private var typed = ""
  @FocusState private var keyboardFocused: Bool
  @AppStorage("ade.appleViewer.showsSpeed") private var showsSpeed = false
  /// The frozen inspect view, over everything, until its Close resumes the
  /// stream.
  @State private var inspect: LiveInspectMarkupModel?

  var body: some View {
    lifecycleModifiers(viewerBody)
  }

  private var controlling: Bool { model.mode == .controlling }
  private var controlsShown: Bool { presentation.isPane ? paneControlsOpen : fullScreenControlsShown }
  private var rotation: AppleDisplayRotation { model.guestRotation.adding(userTurn) }
  private var turnKey: String { LiveStageTurns.key("simulator", context: stageContext, layout: duo) }
  /// The person's own quarter turn, on top of the guest's, remembered per place.
  private var userTurn: AppleDisplayRotation { turns.isTurned(turnKey) ? .clockwise : .upright }
  private var showsKeyboardBar: Bool { showsKeyboard && controlling }
  private var deviceName: String { appleDeviceDisplayName(model.status) }
  private var isRecording: Bool { model.status?.recording?.active == true }
  private var hasAttentionBadge: Bool { isRecording || model.status?.stream?.lastError?.isEmpty == false }

  private var hold: DeviceToolHold {
    DeviceToolHold(platform: .apple, sessionId: chatSessionId, laneId: laneId, store: holds, syncService: syncService)
  }

  /// The hold-to-control, tap-for-controls rules and the passing hint, shared
  /// with the emulator's viewer.
  private var stageTouch: LiveStageTouch {
    LiveStageTouch(
      hint: $hint,
      holdLocation: $holdLocation,
      holdProgress: $holdProgress,
      touchMarks: $touchMarks,
      menuOpen: Binding(
        get: { controlsShown },
        set: { next in
          if presentation.isPane {
            setPaneControlsOpen(next)
          } else if next || !controlling {
            fullScreenControlsShown = next
          }
        }
      ),
      tracker: tracker,
      model: model
    )
  }

  /// The picture's shape as drawn, turned included.
  private var drawnAspect: CGFloat? {
    let size = model.contentPixelSize
    guard size.width > 0, size.height > 0 else { return nil }
    return rotation.isSideways ? size.height / size.width : size.width / size.height
  }

  private var viewerBody: some View {
    GeometryReader { proxy in
      // The system has already reduced the stage by the keyboard height.
      // A second subtraction can move the entire picture above the window.
      let insets = DeviceControlLayout.stageInsets(chromeInsets ?? proxy.safeAreaInsets, typing: showsKeyboardBar)
      let layout = DeviceControlLayout.resolve(
        container: proxy.size,
        insets: insets,
        fold: DuoFoldReading.fold(in: proxy),
        aspect: drawnAspect,
        showsControls: controlsShown,
        typing: showsKeyboardBar,
        isPane: presentation.isPane,
        prefersControlCenter: presentation.isFullScreen && !comparing
      )
      ZStack(alignment: .topLeading) {
        (transparentBackdrop ? Color.clear : Color.black)
          .ignoresSafeArea(.keyboard)
        stageView(size: proxy.size, layout: layout)
        overlays(layout: layout, insets: insets)
        controlsLayer(layout: layout, insets: insets, size: proxy.size)
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .animation(.easeOut(duration: 0.18), value: hint)
      .animation(.easeOut(duration: 0.18), value: showsSpeed)
      .animation(.easeOut(duration: 0.2), value: showsKeyboardBar)
    }
    // Over the pane it runs top to bottom but never sideways under the edge
    // bar; full screen it runs edge to edge.
    .ignoresSafeArea(.container, edges: comparing ? [] : (presentation.isPane ? .vertical : .all))
    .environment(\.colorScheme, .dark)
    .animation(.easeOut(duration: 0.18), value: inspect != nil)
    // The whole display belongs to the device: no clock, no home bar while
    // controlling, and a swipe up from the bottom reaches the simulator, not
    // this app. A second swipe up still leaves (iOS never gives that away).
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
    .liveStageReportsAspect(drawnAspect)
    .defersSystemGestures(on: controlling ? .all : [])
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || !fullScreenControlsShown) ? .hidden : .automatic)
    .deviceActionDialogs(actions, showsLog: $showsLog)
    .fullScreenCover(isPresented: Binding(
      get: { inspect != nil },
      set: { presented in if !presented, inspect != nil { exitInspect() } }
    )) {
      if let inspect {
        LiveInspectStage(model: inspect, onClose: exitInspect)
      }
    }
  }

  @ViewBuilder
  private func controlsLayer(layout: DeviceControlLayout, insets: EdgeInsets, size: CGSize) -> some View {
    if showsKeyboardBar, layout.placement != .controlCenter {
      LiveStageKeyboardBar(
        placeholder: "Type on the simulator",
        text: $typed,
        shown: $showsKeyboard,
        focused: $keyboardFocused,
        onType: { model.type($0) }
      )
      .frame(width: layout.field.width, height: layout.field.height)
      .position(x: layout.field.midX, y: layout.field.midY)
      .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
    } else if presentation == .pane(.beside) {
      // Beside chat: the Duo chat rail owns the opener button (zero floating
      // dot over the phone at rest). Tapping the rail button or the phone
      // while watching opens this trailing-anchored popover cleanly.
      DevicePanePopoverOverlay(
        isOpen: paneControlsOpen,
        container: size,
        insets: insets,
        onDismiss: { setPaneControlsOpen(false) }
      ) {
        DevicePaneControlsPopover(
          title: deviceName,
          subtitle: statusSubtitle,
          items: controlItems,
          recording: isRecording,
          hasBadge: hasAttentionBadge,
          statusHint: hint,
          canExpand: stageClose != nil && !comparing,
          onExpand: expandToFullScreen,
          onDismiss: { setPaneControlsOpen(false) },
          onClose: close,
          closeID: "AppleViewer.Close",
          more: { moreMenu }
        )
      }
    } else if presentation.isPane {
      DeviceControlsHandle(
        layout: layout,
        insets: insets,
        presentation: presentation,
        size: size,
        controlling: controlling,
        badge: hasAttentionBadge,
        defaultY: 0.90,
        aspect: hasRenderedPicture ? drawnAspect : nil,
        isOpen: Binding(get: { paneControlsOpen }, set: { setPaneControlsOpen($0) })
      ) {
        DevicePaneControlsPopover(
          title: deviceName,
          subtitle: statusSubtitle,
          items: controlItems,
          recording: isRecording,
          hasBadge: hasAttentionBadge,
          statusHint: hint,
          canExpand: stageClose != nil && !comparing,
          onExpand: expandToFullScreen,
          onDismiss: { setPaneControlsOpen(false) },
          onClose: close,
          closeID: "AppleViewer.Close",
          more: { moreMenu }
        )
      }
    } else if fullScreenControlsShown {
      DeviceControls(
        items: controlItems,
        layout: layout,
        onBlack: true,
        recording: isRecording,
        centerMeta: controlCenterMeta,
        focusInlineKeyboard: $showsKeyboard,
        onHide: { handleHideOrCollapse(layout: layout) },
        onClose: close,
        closeID: "AppleViewer.Close",
        more: { moreMenu }
      )
      .frame(width: layout.controls.width, height: layout.controls.height)
      .position(x: layout.controls.midX, y: layout.controls.midY)
      .transition(layout.controlsTransition(reduceMotion: reduceMotion))
    } else {
      DeviceControlsHandle(
        layout: layout,
        insets: insets,
        presentation: presentation,
        size: size,
        controlling: controlling,
        badge: hasAttentionBadge,
        aspect: hasRenderedPicture ? drawnAspect : nil
      ) {
        showControls(true)
      }
    }
  }

  /// The stream's lifetime.
  private func lifecycleModifiers<Content: View>(_ content: Content) -> some View {
    content
      .task(id: laneId) {
        #if DEBUG
        if let preview {
          model.installPreview(preview)
          return
        }
        #endif
        model.attach(
          syncService: syncService,
          laneId: laneId,
          chatSessionId: chatSessionId,
          status: initialStatus
        )
        attachActions()
        await model.start()
      }
      // What the menu marks as chosen, once per live picture and device.
      .task(id: settingsKey) {
        guard settingsKey != nil, model.actionBlocker == nil else { return }
        await actions.loadSettings()
      }
      .task(id: chatSessionId) {
        #if DEBUG
        if preview != nil { return }
        #endif
        await hold.refresh()
        if let chatSessionId, !chatSessionId.isEmpty {
          await WorkChatDeviceSourcesStore.shared.loadIfNeeded(sessionId: chatSessionId, using: syncService)
        }
      }
      .task(id: laneId) {
        #if DEBUG
        if preview != nil { return }
        #endif
        // Health watchdogs every 1 s; status poll every 2 s while off/starting
        // so the picture appears as soon as the simulator boots, else every 5 s.
        var tickCount = 0
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(1))
          guard !Task.isCancelled else { return }
          model.tick()
          tickCount += 1
          let waiting = model.deviceOff || model.starting
          if tickCount % (waiting ? 2 : 5) == 0 {
            await model.refreshStatus()
          }
          // An agent can begin to wait for the person at any time.
          if tickCount % 10 == 0 { Task { await hold.refresh() } }
        }
      }
      .onAppear {
        updateIdleTimer()
        reportStageDeviceState()
      }
      .onReceive(LiveStage.shared.$paneControlsOpen) { next in
        guard !secondary, stageSessionId == LiveStage.shared.session?.id else { return }
        if next && showsKeyboardBar {
          keyboardFocused = false
          showsKeyboard = false
        }
        if paneControlsOpen != next {
          withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.84)) {
            paneControlsOpen = next
          }
        }
      }
      .onChange(of: hasAttentionBadge) { _, _ in reportStageDeviceState() }
      .onChange(of: scenePhase) { _, phase in
        guard inspect == nil else { return }
        switch phase {
        case .background:
          cancelActiveTouchState()
          model.setVisible(false)
        case .inactive:
          // Keep the stream and control mode alive across brief `.inactive`
          // transitions (Duo fold/unfold, Control Center, system sheets), but
          // lift any held finger and cancel pending hold timers immediately.
          cancelActiveTouchState()
        case .active:
          model.setVisible(true)
        @unknown default:
          cancelActiveTouchState()
        }
      }
      .onChange(of: focusedPane) { _, focused in
        guard !focused else { return }
        tracker.cancelTasks()
        holdLocation = nil
        hint = nil
        model.endControl()
      }
      .onChange(of: comparing) { _, _ in updateIdleTimer() }
      .onChange(of: model.mode) { _, mode in
        updateIdleTimer()
        reportStageDeviceState()
        if mode == .watching {
          tracker.resetHold()
          holdLocation = nil
          holdProgress = 0
          showsKeyboard = false
          keyboardFocused = false
          // Control ended under a held finger: lift it, never leave it down.
          if let held = tracker.gesture, held.isLive {
            model.touch(.end, at: held.last)
          }
          tracker.gesture = nil
        } else {
          if presentation.isPane {
            setPaneControlsOpen(false)
          } else {
            showControls(true)
          }
          if let target = foldTarget { model.mirrorFold(target) }
        }
      }
      .onChange(of: presentation) { _, next in
        updateIdleTimer()
        adeWithoutAnimation {
          if next.isPane {
            setPaneControlsOpen(false)
          } else if next.isFullScreen {
            setPaneControlsOpen(false)
            fullScreenControlsShown = true
          }
        }
      }
      // The phone in the hand folds: mirror it into a Duo simulator while
      // controlling.
      .onChange(of: duo.hasFold || duo.hingeAngle != nil, initial: true) { _, folds in
        if folds { PhoneInHand.folds = true }
      }
      .onChange(of: foldTarget) { _, target in
        if let target { model.mirrorFold(target) }
      }
      .onChange(of: model.deviceFolds) { _, folds in
        if folds, let target = foldTarget { model.mirrorFold(target) }
      }
      .onChange(of: model.notice) { _, notice in
        if let notice { stageTouch.flashHint(notice, haptic: .warning) }
      }
      .onChange(of: actions.note) { _, note in
        if let note { stageTouch.flashHint(note.text, haptic: note.warning ? .warning : nil, seconds: 2.6) }
      }
      .onChange(of: hold.isWaiting, initial: true) { _, waiting in
        guard waiting else { return }
        stageTouch.flashHint(hold.reason.map { "The agent needs you: \($0)" } ?? "The agent needs you.", haptic: .warning, seconds: 4)
      }
      .notesLaneWatching(laneId: laneId, tool: "ios", using: syncService)
      .onDisappear {
        cancelActiveTouchState()
        model.stop()
        if !secondary { UIApplication.shared.isIdleTimerDisabled = false }
      }
  }

  /// Cancels pending hold timers and lifts any active live touch so a brief
  /// `.inactive` transition or view teardown never leaves a finger stuck down.
  private func cancelActiveTouchState() {
    tracker.cancelTasks()
    tracker.resetHold()
    holdLocation = nil
    holdProgress = 0
    if let held = tracker.gesture, held.isLive {
      model.touch(.end, at: held.last)
    }
    tracker.gesture = nil
    tracker.gestureIgnored = false
  }

  /// The actions read the model at each call: the claim, the device and the
  /// app change under an open viewer.
  private func attachActions() {
    actions.attach(
      syncService: syncService,
      laneId: laneId,
      chatSessionId: { [weak model] in model?.commandChatSessionId },
      deviceUdid: { [weak model] in model?.status?.device?.udid },
      fallbackBundleId: { [weak model] in model?.status?.app?.bundleId },
      onDone: { [weak model] in
        model?.noteControlActivity()
        await model?.refreshStatus()
      }
    )
  }

  /// Set while the picture is live, and new for another device.
  private var settingsKey: String? {
    #if DEBUG
    if preview != nil { return nil }
    #endif
    guard model.health.phase == .streaming else { return nil }
    return "\(laneId)|\(model.status?.device?.udid ?? "")"
  }

  private func showControls(_ shown: Bool) {
    if presentation.isPane {
      setPaneControlsOpen(shown)
      return
    }
    withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.86)) {
      fullScreenControlsShown = shown
    }
  }

  private func setPaneControlsOpen(_ open: Bool) {
    if !secondary, stageSessionId == LiveStage.shared.session?.id {
      LiveStage.shared.setPaneControlsOpen(open)
    }
    withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.84)) {
      paneControlsOpen = open
    }
  }

  private func reportStageDeviceState() {
    guard !secondary, let stageSessionId else { return }
    LiveStage.shared.reportActiveDeviceState(
      session: stageSessionId,
      controlling: controlling,
      needsAttention: hasAttentionBadge
    )
  }

  private func expandToFullScreen() {
    withAnimation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion)) {
      LiveStage.shared.setPlacement(.fullScreen, for: stageContext)
    }
  }

  private func handleHideOrCollapse(layout: DeviceControlLayout) {
    if layout.placement == .controlCenter, canDock, !comparing {
      let target = stageContext.defaultArrangement == .fullScreen ? .beside : stageContext.defaultArrangement
      withAnimation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion)) {
        LiveStage.shared.setPlacement(target, for: stageContext)
      }
      return
    }
    showControls(false)
  }

  /// The screen stays awake while the device has it: full screen, or while
  /// controlling.
  private func updateIdleTimer() {
    #if DEBUG
    if preview != nil { return }
    #endif
    if !secondary { UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen || controlling }
  }

  private var foldTarget: AppleFoldTarget? {
    AppleFoldTarget.mirroring(
      isInnerDisplay: duo.hasFold,
      isLandscape: duo.isLandscape,
      hingeAngle: duo.hingeAngle,
      phoneFolds: PhoneInHand.folds || duo.hasFold || duo.hingeAngle != nil
    )
  }

  // MARK: - Stage

  /// True once at least one real frame (or debug fixture) is ready to draw;
  /// suppresses an empty black handset silhouette while connecting, off, or failed.
  private var hasRenderedPicture: Bool {
    #if DEBUG
    if preview != nil { return true }
    #endif
    return model.health.sawFrame && !model.deviceOff
  }

  /// The whole view takes the finger (a tap beside the picture counts as one
  /// on it); the picture is fitted flush inside `layout.stage` with zero crop.
  private func stageView(size: CGSize, layout: DeviceControlLayout) -> some View {
    let turn = rotation
    let rect = hasRenderedPicture ? AppleDeviceTouchMapping.pictureRect(
      container: layout.stage.size,
      content: model.contentPixelSize,
      rotation: turn
    )?.offsetBy(dx: layout.stage.minX, dy: layout.stage.minY) : nil
    return ZStack(alignment: .topLeading) {
      if let rect {
        picture(in: rect, rotation: turn, corners: layout.corners(for: rect.size, in: presentation))
        if controlling, presentation.isPane {
          RoundedRectangle(cornerRadius: layout.corners(for: rect.size, in: presentation), style: .continuous)
            .strokeBorder(ADEColor.warning.opacity(0.85), lineWidth: 2)
            .frame(width: rect.width, height: rect.height)
            .position(x: rect.midX, y: rect.midY)
            .allowsHitTesting(false)
        }
        ForEach(touchMarks) { mark in
          Circle()
            .fill(Color.white.opacity(0.35))
            .overlay(Circle().strokeBorder(Color.white.opacity(0.8), lineWidth: 1.5))
            .frame(width: 34, height: 34)
            .position(mark.location)
            .transition(.scale(scale: 0.4).combined(with: .opacity))
            .allowsHitTesting(false)
        }
      }
      if let holdLocation {
        LiveStageHoldRing(progress: holdProgress)
          .position(holdLocation)
          .transition(.scale(scale: 0.6).combined(with: .opacity))
      }
    }
    .frame(width: size.width, height: size.height)
    .contentShape(Rectangle())
    .gesture(stageGesture(picture: rect, rotation: turn), isEnabled: !(controlling && model.usesMultiTouch))
    .overlay {
      if controlling, model.usesMultiTouch, let rect {
        SimulatorTouchSurface(model: model, rect: rect, rotation: turn, mark: { stageTouch.addTouchMark(at: $0) })
      }
    }
    .accessibilityElement()
    .accessibilityLabel(
      controlling
        ? "The simulator's screen. Your touches drive it."
        : "The simulator's screen. View only."
    )
    .accessibilityHint(controlling ? "" : (controlsShown ? "Double-tap to hide the controls." : "Double-tap to show the controls."))
    .accessibilityAddTraits(controlling ? .allowsDirectInteraction : .isButton)
    .accessibilityAction { if !controlling { showControls(!controlsShown) } }
    .accessibilityAction(named: "Take over") { takeOver() }
  }

  /// The layer, laid out at the picture's own (unturned) size and turned
  /// about its centre. Turning an aspect-fit view instead of laying it out
  /// turned leaves it overflowing the stage sideways.
  private func picture(in rect: CGRect, rotation: AppleDisplayRotation, corners: CGFloat) -> some View {
    let size = rotation.isSideways ? CGSize(width: rect.height, height: rect.width) : rect.size
    return pictureContent
      .frame(width: size.width, height: size.height)
      .clipShape(RoundedRectangle(cornerRadius: corners, style: .continuous))
      .rotationEffect(.degrees(rotation.degrees))
      .position(x: rect.midX, y: rect.midY)
      .opacity(model.health.phase == .streaming ? 1 : 0.4)
      .allowsHitTesting(false)
  }

  @ViewBuilder
  private var pictureContent: some View {
    #if DEBUG
    if preview != nil {
      AppleViewerPreviewPicture()
    } else {
      AppleStreamLayerView(layer: model.decoder.layer)
        .adeReplayMasked()
    }
    #else
    AppleStreamLayerView(layer: model.decoder.layer)
      .adeReplayMasked()
    #endif
  }

  private func stageGesture(picture rect: CGRect?, rotation: AppleDisplayRotation) -> some Gesture {
    DragGesture(minimumDistance: 0, coordinateSpace: .local)
      .onChanged { value in
        guard !tracker.holdFired else { return }
        guard model.mode == .controlling else {
          stageTouch.watchingChanged(value)
          return
        }
        guard let rect, !tracker.gestureIgnored else { return }
        if tracker.gesture == nil {
          guard rect.contains(value.startLocation),
                let start = model.devicePoint(for: value.startLocation, in: rect, rotation: rotation)
          else {
            tracker.gestureIgnored = true
            return
          }
          tracker.gesture = AppleDeviceGesture(start: start, at: Date())
          stageTouch.addTouchMark(at: value.startLocation)
          if model.usesLiveTouch {
            tracker.gesture?.isLive = true
            model.touch(.begin, at: start)
          }
        }
        if let point = model.devicePoint(for: value.location, in: rect, rotation: rotation),
           point != tracker.gesture?.last {
          tracker.gesture?.move(to: point)
          if tracker.gesture?.isLive == true { model.touch(.move, at: point) }
        }
      }
      .onEnded { value in
        defer {
          tracker.gesture = nil
          tracker.gestureIgnored = false
        }
        if stageTouch.liftAfterHold() { return }
        guard model.mode == .controlling else {
          stageTouch.watchingEnded(value)
          return
        }
        guard let started = tracker.gesture else { return }
        let end = rect.flatMap { model.devicePoint(for: value.location, in: $0, rotation: rotation) }
        if started.isLive {
          model.touch(.end, at: end ?? started.last)
        } else if let end {
          model.send(gesture: started, endingAt: end)
        }
      }
  }

  // MARK: - Overlays & Placeholders

  /// Speed readout when requested, phone-shaped Off/Booting/Error placeholder,
  /// and compact passing hints (moved out of the picture in Control Center and
  /// open pane popovers).
  private func overlays(layout: DeviceControlLayout, insets: EdgeInsets) -> some View {
    let margins = layout.insetsPicture ? EdgeInsets() : insets
    let showsPlaceholder = model.deviceOff || model.starting || (!hasRenderedPicture && model.overlayMessage != nil)
    let showsHintOnStage = hint != nil
      && layout.placement != .controlCenter
      && !(presentation.isPane && paneControlsOpen)
    return ZStack {
      if showsPlaceholder {
        stagePlaceholder
      }
      VStack(spacing: 0) {
        if showsSpeed, hasRenderedPicture {
          LiveStageSpeedOverlay(store: model.speedStore)
            .padding(.top, margins.top + 10)
            .transition(.opacity)
        }
        Spacer(minLength: 0)
        if !showsPlaceholder, let message = model.overlayMessage {
          statusOverlay(message)
        }
        Spacer(minLength: 0)
        if showsHintOnStage, let hint {
          LiveStageHintChip(text: hint)
            .padding(.bottom, max(margins.bottom, 10) + 8)
        }
      }
    }
    .frame(width: layout.stage.width, height: layout.stage.height)
    .position(x: layout.stage.midX, y: layout.stage.midY)
    .allowsHitTesting(showsPlaceholder || (model.overlayMessage != nil && model.health.offersReconnect))
  }

  @ViewBuilder
  private var stagePlaceholder: some View {
    if model.starting {
      DeviceStagePlaceholder(
        symbol: appleDeviceFamilySymbol(model.status?.device?.family),
        title: "Starting \(deviceName)…",
        detail: "The screen appears once it boots.",
        busy: true,
        aspect: drawnAspect ?? 0.46
      )
    } else if model.deviceOff {
      let unavailable = model.status?.unavailable
      let canStart = model.canStart && unavailable == nil
      DeviceStagePlaceholder(
        symbol: appleDeviceFamilySymbol(model.status?.device?.family),
        title: unavailable != nil ? appleDeviceUnavailableMessage(unavailable) : "\(deviceName) is off",
        detail: unavailable != nil ? nil : (canStart ? "Start it to watch." : "Start it on your Mac to watch."),
        busy: false,
        actionTitle: canStart ? "Start" : nil,
        actionSymbol: canStart ? "play.fill" : nil,
        actionIdentifier: "AppleViewer.Start",
        onAction: canStart ? { Task { await model.startDevice() } } : nil,
        aspect: drawnAspect ?? 0.46
      )
    } else if let message = model.overlayMessage {
      let busy = model.health.phase == .connecting
        || model.health.phase == .requestingTicket
        || model.health.phase == .reconnecting
      DeviceStagePlaceholder(
        symbol: appleDeviceFamilySymbol(model.status?.device?.family),
        title: busy ? message : "Couldn't reach \(deviceName)",
        detail: busy ? nil : message,
        busy: busy,
        actionTitle: model.health.offersReconnect ? "Try again" : nil,
        actionSymbol: model.health.offersReconnect ? "arrow.clockwise" : nil,
        actionIdentifier: "AppleViewer.Reconnect",
        onAction: model.health.offersReconnect ? { Task { await model.reconnect() } } : nil,
        aspect: drawnAspect ?? 0.46
      )
    }
  }

  private func statusOverlay(_ message: String) -> some View {
    LiveStageStatusCard(message: message, health: model.health, onReconnect: { Task { await model.reconnect() } }) {
      EmptyView()
    }
  }

  // MARK: - Controls

  private var statusSubtitle: String? {
    if model.starting { return "Starting…" }
    if model.deviceOff { return "Off" }
    if actions.isRunning(.build) { return "Building…" }
    if let runtime = appleRuntimeLabel(model.status?.device?.runtime) { return runtime }
    if controlling { return "Controlling" }
    if let owner = appleDeviceOwnerLabel(appleDeviceForeignOwner(model.status?.owner, viewerChatSessionId: chatSessionId)) {
      return "Used by \(owner)"
    }
    return nil
  }

  private var controlCenterMeta: DeviceControlCenterMeta {
    DeviceControlCenterMeta(
      title: deviceName,
      subtitle: statusSubtitle,
      hostLabel: model.machineName ?? "Mac",
      speedStore: model.speedStore,
      isStreaming: model.health.phase == .streaming,
      isBuilding: actions.isRunning(.build),
      isControlling: controlling,
      isOff: model.deviceOff,
      isBooting: model.starting,
      canCollapseToPane: canDock && !comparing,
      hasBadge: hasAttentionBadge,
      statusHint: hint,
      typePlaceholder: "Type on the simulator…",
      onType: { model.type($0) }
    )
  }

  /// Primary CTA in header/bar/popover: Start when off, Reconnect when dropped,
  /// Take over / Return to agent when live.
  private var leadItem: DeviceControlItem {
    if model.starting {
      return DeviceControlItem(
        id: "lead", title: "Starting…", symbol: "power",
        busy: true, showsTitle: true,
        identifier: "AppleViewer.Start",
        action: {}
      )
    }
    if model.deviceOff {
      let canStart = model.canStart && model.status?.unavailable == nil
      let reason = model.status?.unavailable ?? "Start the simulator on your Mac."
      return DeviceControlItem(
        id: "lead", title: canStart ? "Start" : "Device off",
        symbol: canStart ? "play.fill" : "power",
        dimmed: !canStart, showsTitle: true,
        hint: canStart ? "Boots the simulator and opens its screen." : reason,
        identifier: "AppleViewer.Start",
        action: {
          if canStart {
            Task { await model.startDevice() }
          } else {
            stageTouch.flashHint(reason, haptic: .warning)
          }
        }
      )
    }
    if model.health.offersReconnect {
      return DeviceControlItem(
        id: "lead", title: "Reconnect", symbol: "arrow.clockwise",
        showsTitle: true,
        hint: "Reconnects to the simulator stream.",
        identifier: "AppleViewer.Reconnect",
        action: { Task { await model.reconnect() } }
      )
    }
    if controlling {
      let heldByAgent = hold.isHeld
      return DeviceControlItem(
        id: "lead",
        title: heldByAgent ? "Return to agent" : "Stop control",
        symbol: heldByAgent ? "arrow.uturn.backward" : "hand.raised.slash",
        tint: ADEColor.warning,
        isControlling: true,
        hint: "Your touches stop going to the simulator.",
        identifier: "AppleViewer.StopControl",
        action: returnToAgent
      )
    }
    let blocker = model.controlBlocker
    let waiting = hold.isWaiting
    return DeviceControlItem(
      id: "lead", title: "Take over",
      symbol: waiting ? "hand.wave.fill" : "hand.point.up.left",
      tint: waiting ? ADEColor.warning : .white,
      dimmed: blocker != nil && !waiting,
      showsTitle: true,
      hint: (waiting ? hold.reason : blocker) ?? "Your touches go to the simulator.",
      identifier: "AppleViewer.TakeControl",
      action: takeOver
    )
  }

  private var controlItems: [DeviceControlItem] {
    var items = [leadItem]
    let unavailable = model.deviceOff || model.starting
    if controlling, !unavailable {
      items += [
        DeviceControlItem(id: "home", title: "Home", symbol: "house", priority: 1, group: .navigation) { model.press("home") },
        DeviceControlItem(id: "switcher", title: "Switcher", symbol: "square.on.square", priority: 3, group: .navigation) { model.press("app-switcher") },
        DeviceControlItem(id: "keyboard", title: "Keyboard", symbol: "keyboard", priority: 2, group: .navigation) {
          showsKeyboard = true
          keyboardFocused = true
        },
      ]
    }
    items += [
      action("rotate", "Rotate", "rectangle.landscape.rotate", busy: actions.isRunning(.rotate), extraDisabled: unavailable, priority: 5, group: .device) {
        actions.rotate(pictureIsWide: model.posture?.pictureIsWide ?? (model.contentPixelSize.width > model.contentPixelSize.height))
      },
      action("build", "Build", "hammer", busy: actions.isRunning(.build), extraDisabled: model.starting, priority: 2, inBar: !controlling, group: .device, hint: "Builds the lane's app and opens it.") {
        actions.buildAndRun()
      },
      action("relaunch", "Relaunch", "arrow.clockwise", busy: actions.isRunning(.relaunch), extraDisabled: unavailable, priority: 3, inBar: !controlling, group: .device, hint: "Closes the app in front and opens it again.") {
        actions.relaunch()
      },
    ]
    let inspectReason = inspectBlocker
    items.append(DeviceControlItem(
      id: "inspect", title: "Inspect", symbol: "viewfinder",
      dimmed: inspectReason != nil, priority: 4, inBar: !controlling, group: .inspect,
      hint: inspectReason ?? "Freezes the picture so you can pick an element and add it to the chat",
      identifier: "AppleViewer.Inspect"
    ) {
      if canInspect {
        beginInspect()
      } else {
        stageTouch.flashHint(inspectReason ?? "Inspect needs the live picture.", haptic: .warning)
      }
    })
    items.append(action("log", "App log", "text.alignleft", extraDisabled: unavailable, priority: 6, inBar: false, group: .inspect) { showsLog = true })
    return items
  }

  /// An action on the device that needs no control, only the right to drive
  /// it. When that is missing, the tap says why.
  private func action(
    _ id: String, _ title: String, _ symbol: String,
    busy: Bool = false, extraDisabled: Bool = false, priority: Int, inBar: Bool = true,
    group: DeviceControlGroup = .device, hint: String = "",
    run: @escaping () -> Void
  ) -> DeviceControlItem {
    let blocker = model.actionBlocker ?? (extraDisabled ? "\(deviceName) is off." : nil)
    return DeviceControlItem(
      id: id, title: title, symbol: symbol,
      dimmed: blocker != nil, busy: busy, priority: priority, inBar: inBar, group: group, hint: blocker ?? hint
    ) {
      if let blocker { stageTouch.flashHint(blocker, haptic: .warning) } else { run() }
    }
  }

  private func takeOver() {
    let hold = hold
    guard hold.isWaiting else {
      stageTouch.takeControl()
      return
    }
    // The agent waits for this: its claim ends first, then control can begin.
    Task {
      guard await hold.takeOver() else {
        stageTouch.flashHint(holds.lastError ?? "The agent still has the simulator. Try again.", haptic: .warning)
        return
      }
      await model.refreshStatus()
      stageTouch.takeControl()
    }
  }

  private func returnToAgent() {
    model.endControl()
    hold.handBack()
  }

  /// Everything that is not one tap away: who has the device, its settings,
  /// how the picture is shown, and Close.
  @ViewBuilder
  private var moreMenu: some View {
    let blocked = model.actionBlocker != nil || model.deviceOff || model.starting
    Section(menuTitle) {
      if let line = model.actionBlocker ?? appleDeviceOwnerLabel(model.status?.owner).map({ "Used by \($0)" }) {
        Text(line)
      }
      if !controlling, hold.isHeld {
        Button("Return to agent", systemImage: "arrow.uturn.backward", action: returnToAgent)
          .accessibilityIdentifier("LiveStage.HoldReturnToAgent")
      }
      ADEMenu {
        choice("Light", on: actions.appearance == "light") { actions.setAppearance("light") }
        choice("Dark", on: actions.appearance == "dark") { actions.setAppearance("dark") }
      } label: {
        Label("Appearance", systemImage: "circle.lefthalf.filled")
      }
      .disabled(blocked)
      ADEMenu {
        ForEach(DeviceTextSize.allCases) { size in
          choice(size.title, on: actions.textSize == size.rawValue) { actions.setTextSize(size) }
        }
      } label: {
        Label("Text size", systemImage: "textformat.size")
      }
      .disabled(blocked)
      if model.deviceFolds {
        ADEMenu {
          ForEach(["open", "book", "laptop", "tent", "closed"], id: \.self) { pose in
            Button(pose.capitalized) { actions.fold(to: pose) }
          }
        } label: {
          Label("Fold", systemImage: "book")
        }
        .disabled(blocked)
      }
      if controlling {
        ADEMenu {
          // Home and the app switcher have their own controls.
          Button("Lock", systemImage: "lock") { model.press("lock") }
          Button("Volume up", systemImage: "speaker.wave.2") { model.press("volume-up") }
          Button("Volume down", systemImage: "speaker.wave.1") { model.press("volume-down") }
          Button("Siri", systemImage: "mic") { model.press("siri") }
        } label: {
          Label("Hardware buttons", systemImage: "iphone.gen3")
        }
      }
      if syncService.supportsDeviceRecording(.apple, laneId: laneId) {
        let recording = isRecording
        Button(recording ? "Stop recording" : "Record screen", systemImage: recording ? "stop.circle" : "record.circle") {
          actions.setRecording(!recording)
        }
        .disabled(blocked || actions.isRunning(.recording))
      }
    }
    Section {
      choice("Turn picture", systemImage: "rotate.right", on: userTurn != .upright) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.82)) { turns.toggle(turnKey) }
      }
      choice("Stream speed", systemImage: "speedometer", on: showsSpeed) { showsSpeed.toggle() }
      if let compare, syncService.supportsAndroidDevice(laneId: laneId) {
        Button("Compare with Android", systemImage: "rectangle.split.2x1") { compare() }
      }
      if !comparing {
        LiveStageSourceSwitcherRow(
          kind: .ios,
          sessionId: chatSessionId,
          laneId: laneId,
          currentLabel: model.machineName,
          isAgentActive: model.status?.owner != nil
        )
        if stageClose != nil, stageContext.choices.count > 1 {
          LiveStagePlacementMenu(context: stageContext) {}
        }
      }
    }
    Section {
      if model.deviceOff, model.canStart, !model.starting {
        Button("Start simulator", systemImage: "play.fill") { Task { await model.startDevice() } }
      }
      if model.health.offersReconnect {
        Button("Reconnect", systemImage: "arrow.clockwise") { Task { await model.reconnect() } }
      }
    }
  }

  /// A menu row with the system's own check mark.
  private func choice(_ title: String, systemImage: String? = nil, on: Bool, pick: @escaping () -> Void) -> some View {
    Toggle(isOn: Binding(get: { on }, set: { _ in pick() })) {
      if let systemImage { Label(title, systemImage: systemImage) } else { Text(title) }
    }
  }

  private var menuTitle: String {
    model.machineName.map { "\(deviceName) on \($0)" } ?? deviceName
  }

  private func close() {
    if let stageClose {
      stageClose()
    } else {
      model.stop()
      dismiss()
    }
  }

  /// Inspect freezes the picture and hands it to the markup model. Kept apart
  /// from Control: inspecting is not a way to drive the device.
  private var canInspect: Bool {
    inspect == nil
      && model.health.phase == .streaming
      && !model.deviceOff
      && !model.starting
      && syncService.supportsAppleDeviceControl(laneId: laneId)
  }

  /// Why Inspect is currently disabled, or nil when available (including in
  /// debug preview fixtures so the 3×2 grid matches live layout).
  private var inspectBlocker: String? {
    #if DEBUG
    if preview != nil { return model.deviceOff ? "\(deviceName) is off." : nil }
    #endif
    if model.starting { return "Starting \(deviceName)…" }
    if model.deviceOff { return "\(deviceName) is off." }
    if !syncService.supportsAppleDeviceControl(laneId: laneId) {
      return model.actionBlocker ?? "Inspect isn't available on this connection."
    }
    if model.health.phase != .streaming { return "Inspect needs the live picture." }
    return nil
  }

  /// Freezes the live picture, then stops the stream: one still and the element
  /// list come from `getScreenSnapshot`, and no frame moves under the finger
  /// while it is being inspected.
  private func beginInspect() {
    guard canInspect else { return }
    ADEHaptics.light()
    let next = LiveInspectMarkupModel(
      surface: .simulator,
      laneId: laneId,
      chatSessionId: chatSessionId
    )
    next.begin(plan: .simulator, using: syncService)
    inspect = next
    model.endControl()
    model.stop()
  }

  /// Leaves inspect and reconnects the stream with a fresh ticket. Something
  /// added to the chat from full screen goes back to the chat, where it is
  /// waiting in the draft; over the pane the chat is already beside it.
  private func exitInspect() {
    guard let finished = inspect else { return }
    inspect = nil
    if finished.attachedCount > 0, presentation.isFullScreen, let stageClose {
      stageClose()
      return
    }
    Task { await model.start() }
  }
}

#if DEBUG
/// What the fixture screen seeds the viewer with.
struct AppleDeviceViewerPreview {
  var status: AppleDeviceStatus
  var mode: AppleDeviceViewerMode
  var speed = AppleViewerSpeed(fps: 60, kbps: 1840, rttMs: 38, tapToFrameMs: 142, skipped: 0)
}

/// A drawn stand-in for the simulator's picture: a Settings-like list, so a
/// screenshot shows where the picture sits and how the bars cover it.
struct AppleViewerPreviewPicture: View {
  var body: some View {
    GeometryReader { proxy in
      let unit = proxy.size.width / 402
      VStack(alignment: .leading, spacing: 10 * unit) {
        Text("Settings")
          .font(.system(size: 34 * unit, weight: .bold))
          .padding(.top, 70 * unit)
        ForEach(["General", "Accessibility", "Appearance", "Camera", "Control Center", "Display"], id: \.self) { row in
          HStack {
            RoundedRectangle(cornerRadius: 7 * unit)
              .fill(Color.gray.opacity(0.5))
              .frame(width: 30 * unit, height: 30 * unit)
            Text(row).font(.system(size: 17 * unit))
            Spacer()
            Image(systemName: "chevron.right")
              .font(.system(size: 13 * unit))
              .foregroundStyle(.secondary)
          }
          .padding(.horizontal, 16 * unit)
          .frame(height: 44 * unit)
          .background(Color.white, in: RoundedRectangle(cornerRadius: 12 * unit))
        }
        Spacer()
      }
      .padding(.horizontal, 16 * unit)
      .frame(width: proxy.size.width, height: proxy.size.height, alignment: .top)
      .background(Color(white: 0.95))
      .foregroundStyle(.black)
    }
  }
}
#endif

/// Contacts keep their original identities. Adding a second finger upgrades
/// the held gesture in place. Lifting either ends the pair, so the remaining
/// finger cannot become an accidental tap or drag.
private struct SimulatorTouchSurface: View {
  let model: AppleDeviceViewerModel
  let rect: CGRect
  let rotation: AppleDisplayRotation
  let mark: (CGPoint) -> Void
  @Environment(\.scenePhase) private var scenePhase
  @State private var contacts = Contacts()

  private final class Contacts {
    var ids: [Int] = []
    var positions: [Int: CGPoint] = [:]
    var blocked: Set<Int> = []
  }

  var body: some View {
    MacDesktopTouchSurface(
      onBegan: { samples, _ in
        let starting = contacts.ids.isEmpty
        for sample in samples {
          guard contacts.blocked.isEmpty, contacts.ids.count < 2,
                rect.contains(sample.location), let point = map(sample.location) else {
            contacts.blocked.insert(sample.id)
            continue
          }
          contacts.ids.append(sample.id)
          contacts.positions[sample.id] = point
          mark(sample.location)
        }
        emit(starting ? .begin : .move)
      },
      onMoved: { samples, _ in
        for sample in samples where contacts.ids.contains(sample.id) {
          if let next = map(sample.location) { contacts.positions[sample.id] = next }
        }
        emit(.move)
      },
      onEnded: { ids, _ in
        if !Set(ids).isDisjoint(with: contacts.ids) { finish() }
        contacts.blocked.subtract(ids)
      },
      onCancelled: { finish(); contacts.blocked.removeAll() }
    )
    .onChange(of: rect) { _, _ in finish() }
    .onChange(of: rotation) { _, _ in finish() }
    .onChange(of: scenePhase) { _, phase in
      if phase != .active {
        finish()
        contacts.blocked.removeAll()
      }
    }
    .onDisappear { finish() }
  }

  private func map(_ location: CGPoint) -> CGPoint? {
    model.devicePoint(for: location, in: rect, rotation: rotation)
  }

  private func emit(_ phase: AppleTouchPhase) {
    let points = contacts.ids.compactMap { contacts.positions[$0] }
    guard let first = points.first else { return }
    model.touch(phase, at: first, second: points.count == 2 ? points[1] : nil)
  }

  private func finish() {
    emit(.end)
    contacts.blocked.formUnion(contacts.ids)
    contacts.ids.removeAll()
    contacts.positions.removeAll()
  }
}
