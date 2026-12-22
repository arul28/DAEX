import SwiftUI
import UIKit

/// The live view of the lane's Android emulator, with an opt-in Control mode.
///
/// Mirrors `AppleDeviceViewer`: always edge-to-edge (zero competing bars, side
/// rails, or Control Center) with one draggable, tuckable Liquid Glass Floating
/// Orb (`LiveStageMenuButton`) opening the unified 6-slot `LiveStageOrbMenu`.
struct AndroidDeviceViewer: View {
  let laneId: String
  /// The chat the viewer was opened from.
  var chatSessionId: String?
  /// The chip's last status, so the name and the aspect are right on the
  /// first frame.
  var initialStatus: AndroidDeviceStatus?
  /// Where the stage draws it. Changes without re-creating the viewer.
  var presentation: LiveStagePresentation = .fullScreen
  /// What the controls keep clear of; nil reads this view's safe area.
  var chromeInsets: EdgeInsets?
  #if DEBUG
  /// Fixture seam: a seeded model and a drawn stand-in for the picture, with
  /// no sync and no socket.
  var preview: AndroidDeviceViewerPreview?
  #endif

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveStageTransparentBackdrop) private var transparentBackdrop
  @Environment(\.liveCompareAction) private var compare
  @Environment(\.liveComparing) private var comparing
  @Environment(\.livePaneFocused) private var focusedPane
  @Environment(\.liveSecondary) private var secondary
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.duoLayout) private var duo
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @StateObject private var model = AndroidDeviceViewerModel()
  @StateObject private var actions = DeviceActions(platform: .android)
  @ObservedObject private var holds = WorkChatToolHoldsStore.shared
  @State private var hint: String?
  @State private var menuOpen = false
  @State private var showsLog = false
  /// A finger held on the picture while watching, filling toward Control.
  @State private var holdLocation: CGPoint?
  @State private var holdProgress: CGFloat = 0
  @State private var touchMarks: [AppleTouchMark] = []
  @State private var tracker = LiveStageTouchTracker()
  @State private var showsKeyboard = false
  @State private var typed = ""
  @FocusState private var keyboardFocused: Bool
  /// One switch for both viewers: the person asked for the readout, not for
  /// one kind of device.
  @AppStorage("ade.appleViewer.showsSpeed") private var showsSpeed = false
  /// The frozen inspect view, over everything, until its Close resumes the
  /// stream. The simulator viewer's Live Inspect, on the emulator's UI tree.
  @State private var inspect: LiveInspectMarkupModel?

  var body: some View {
    lifecycleModifiers(viewerBody)
  }

  private var controlling: Bool { model.mode == .controlling }
  /// Android video arrives upright (no persisted user-turn trap).
  private var rotation: AppleDisplayRotation { .upright }
  private var showsKeyboardBar: Bool { showsKeyboard && controlling }
  private var deviceName: String { androidDeviceDisplayName(model.status) }
  private var isRecording: Bool { model.status?.recording?.active == true }
  private var hasAttentionBadge: Bool { isRecording || hold.isWaiting || model.status?.appCrash?.id != nil }
  private var deviceBusyBooting: Bool { model.starting || androidDeviceState(model.status) == "starting" }

  private var hold: DeviceToolHold {
    DeviceToolHold(platform: .android, sessionId: chatSessionId, laneId: laneId, store: holds, syncService: syncService)
  }

  /// The hold-to-control, tap-for-orb-menu rules and the passing hint, shared
  /// with the simulator's viewer.
  private var stageTouch: LiveStageTouch {
    LiveStageTouch(
      hint: $hint,
      holdLocation: $holdLocation,
      holdProgress: $holdProgress,
      touchMarks: $touchMarks,
      menuOpen: $menuOpen,
      tracker: tracker,
      model: model
    )
  }

  /// The picture's shape as drawn.
  private var drawnAspect: CGFloat? {
    let size = model.contentPixelSize
    guard size.width > 0, size.height > 0 else { return nil }
    return size.width / size.height
  }

  private var viewerBody: some View {
    GeometryReader { proxy in
      let insets = DeviceControlLayout.stageInsets(chromeInsets ?? proxy.safeAreaInsets, typing: showsKeyboardBar)
      let stageRect = resolvedStageRect(container: proxy.size, insets: insets)
      let keyboardRect = CGRect(
        x: insets.leading,
        y: max(0, proxy.size.height - max(insets.bottom, 6) - DeviceControlLayout.fieldHeight),
        width: max(0, proxy.size.width - insets.leading - insets.trailing),
        height: DeviceControlLayout.fieldHeight
      )
      ZStack(alignment: .topLeading) {
        (transparentBackdrop ? Color.clear : Color.black)
          .ignoresSafeArea(.keyboard)
        stageView(size: proxy.size, stageRect: stageRect)
        overlays(stageRect: stageRect, insets: insets)
        if showsKeyboardBar {
          LiveStageKeyboardBar(
            placeholder: "Type on the emulator",
            text: $typed,
            shown: $showsKeyboard,
            focused: $keyboardFocused,
            onType: { model.type($0) }
          )
          .frame(width: keyboardRect.width, height: keyboardRect.height)
          .position(x: keyboardRect.midX, y: keyboardRect.midY)
          .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
        }
        LiveStageMenuButton(
          container: proxy.size,
          insets: insets,
          storageKey: LiveStageButtonSpot.storageKey(presentation: presentation, size: proxy.size),
          symbolName: controlling ? "hand.point.up.left.fill" : "ellipsis",
          alert: controlling,
          badge: hasAttentionBadge,
          defaultY: presentation.isPane ? 0.88 : 0.14,
          pictureAspect: hasRenderedPicture ? drawnAspect : nil,
          pictureGap: presentation.pictureGap,
          isOpen: $menuOpen
        ) {
          orbMenuPanel
        }
        .frame(width: proxy.size.width, height: proxy.size.height)
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .animation(.easeOut(duration: 0.18), value: hint)
      .animation(.easeOut(duration: 0.18), value: showsSpeed)
      .animation(.easeOut(duration: 0.2), value: showsKeyboardBar)
    }
    .ignoresSafeArea(.container, edges: comparing ? [] : (presentation.isPane ? .vertical : .all))
    .environment(\.colorScheme, .dark)
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
    .liveStageReportsAspect(drawnAspect)
    // While controlling, a swipe up from the bottom edge reaches the
    // emulator (its own gesture navigation), not this app.
    .defersSystemGestures(on: controlling ? .all : [])
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || !menuOpen) ? .hidden : .automatic)
    .deviceActionDialogs(actions, showsLog: $showsLog)
    .animation(.easeOut(duration: 0.18), value: inspect != nil)
    .fullScreenCover(isPresented: Binding(
      get: { inspect != nil },
      set: { presented in if !presented, inspect != nil { exitInspect() } }
    )) {
      if let inspect {
        LiveInspectStage(model: inspect, onClose: exitInspect)
      }
    }
  }

  /// Edge-to-edge picture frame; only shrinks at the bottom while the typing bar is open.
  private func resolvedStageRect(container: CGSize, insets: EdgeInsets) -> CGRect {
    let gap = presentation.pictureGap
    let base = CGRect(
      x: gap,
      y: gap,
      width: max(0, container.width - gap * 2),
      height: max(0, container.height - gap * 2)
    )
    guard showsKeyboardBar else { return base }
    let fieldTop = max(0, container.height - max(insets.bottom, 6) - DeviceControlLayout.fieldHeight - 6)
    return CGRect(x: base.minX, y: base.minY, width: base.width, height: max(0, fieldTop - base.minY))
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
        // The first-frame watchdog every second, and the status read every
        // 5 s (every 2 s while the emulator is off or starting, so the
        // picture comes as soon as it boots).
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
      }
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
          menuOpen = false
          if presentation.isFullScreen, let angle = foldAngle { model.mirrorFold(angle: angle) }
        }
      }
      // The phone in the hand folds: mirror it into a foldable emulator while
      // controlling in full screen.
      .onChange(of: duo.hasFold || duo.hingeAngle != nil, initial: true) { _, folds in
        if folds { PhoneInHand.folds = true }
      }
      .onChange(of: foldAngle) { _, angle in
        if presentation.isFullScreen, let angle { model.mirrorFold(angle: angle) }
      }
      .onChange(of: model.deviceFolds) { _, folds in
        if folds, presentation.isFullScreen, let angle = foldAngle { model.mirrorFold(angle: angle) }
      }
      .onChange(of: presentation) { _, _ in
        updateIdleTimer()
        menuOpen = false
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
      .notesLaneWatching(laneId: laneId, tool: "android", using: syncService)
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

  /// The hinge angle the phone in the hand asks for, or nil on a phone that
  /// does not fold.
  private var foldAngle: Double? {
    androidFoldAngle(
      isInnerDisplay: duo.hasFold,
      hingeAngle: duo.hingeAngle,
      phoneFolds: PhoneInHand.folds || duo.hasFold || duo.hingeAngle != nil
    )
  }

  /// The actions read the model at each call: the claim, the device and the
  /// app change under an open viewer.
  private func attachActions() {
    actions.attach(
      syncService: syncService,
      laneId: laneId,
      chatSessionId: { chatSessionId },
      // An app that just crashed is in front no more: its log says why.
      fallbackBundleId: { [weak model] in model?.status?.appCrash?.packageName },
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
    return "\(laneId)|\(model.status?.device?.avdName ?? "")"
  }

  /// The screen stays awake while the emulator has it: full screen, or while
  /// controlling.
  private func updateIdleTimer() {
    #if DEBUG
    if preview != nil { return }
    #endif
    if !secondary { UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen || controlling }
  }

  // MARK: - Stage

  private var hasRenderedPicture: Bool {
    #if DEBUG
    if preview != nil { return true }
    #endif
    return model.health.sawFrame && !model.deviceOff
  }

  /// The whole view takes the finger (a tap beside the picture counts as one
  /// on it); the picture fills `stageRect` edge-to-edge with zero crop.
  private func stageView(size: CGSize, stageRect: CGRect) -> some View {
    let turn = rotation
    let rect = hasRenderedPicture ? AppleDeviceTouchMapping.pictureRect(
      container: stageRect.size,
      content: model.contentPixelSize,
      rotation: turn
    )?.offsetBy(dx: stageRect.minX, dy: stageRect.minY) : nil
    return ZStack(alignment: .topLeading) {
      if let rect {
        let corners = presentation.cornerRadius(for: rect.size)
        picture(in: rect, rotation: turn, corners: corners)
        if controlling, presentation.isPane {
          RoundedRectangle(cornerRadius: corners, style: .continuous)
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
    .gesture(stageGesture(picture: rect, rotation: turn))
    .accessibilityElement()
    .accessibilityLabel(
      controlling
        ? "The Android emulator's screen. Your touches drive it."
        : "The Android emulator's screen. View only."
    )
    .accessibilityHint(controlling ? "" : (menuOpen ? "Double-tap to close stream controls." : "Double-tap to open stream controls."))
    .accessibilityAddTraits(controlling ? .allowsDirectInteraction : .isButton)
    .accessibilityAction { if !controlling { menuOpen.toggle() } }
    .accessibilityAction(named: "Take over") { takeOver() }
  }

  /// The layer, laid out at the picture's own (unturned) size and turned
  /// about its centre.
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
      AndroidViewerPreviewPicture()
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
          var next = AppleDeviceGesture(start: start, at: Date())
          next.isLive = true
          tracker.gesture = next
          stageTouch.addTouchMark(at: value.startLocation)
          model.touch(.begin, at: start)
        }
        if let point = model.devicePoint(for: value.location, in: rect, rotation: rotation),
           point != tracker.gesture?.last {
          tracker.gesture?.move(to: point)
          model.touch(.move, at: point)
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
        model.touch(.end, at: end ?? started.last)
      }
  }

  // MARK: - Overlays & Placeholders

  /// Speed readout when asked for, phone-shaped Off/Booting/Error placeholder,
  /// and compact passing hints.
  private func overlays(stageRect: CGRect, insets: EdgeInsets) -> some View {
    let showsPlaceholder = model.deviceOff || model.starting || (!hasRenderedPicture && model.overlayMessage != nil)
    return ZStack {
      if showsPlaceholder {
        stagePlaceholder
      }
      VStack(spacing: 0) {
        if showsSpeed, hasRenderedPicture {
          LiveStageSpeedOverlay(store: model.speedStore)
            .padding(.top, insets.top + 10)
            .transition(.opacity)
        }
        Spacer(minLength: 0)
        if !showsPlaceholder, let message = model.overlayMessage {
          statusOverlay(message)
        }
        Spacer(minLength: 0)
        if !menuOpen, let hint {
          LiveStageHintChip(text: hint)
            .padding(.bottom, max(insets.bottom, 10) + 12)
        }
      }
    }
    .frame(width: stageRect.width, height: stageRect.height)
    .position(x: stageRect.midX, y: stageRect.midY)
    .allowsHitTesting(showsPlaceholder || (model.overlayMessage != nil && model.health.offersReconnect))
  }

  @ViewBuilder
  private var stagePlaceholder: some View {
    if model.deviceOff || model.starting {
      let status = model.status
      let state = androidDeviceState(status)
      let busy = deviceBusyBooting || state == "stopping"
      let canStart = model.canStart && status?.device != nil && status?.unavailable == nil && state != "stopping"
      let startsAnyway = canStart && model.lowMemorySentence != nil
      DeviceStagePlaceholder(
        symbol: "smartphone",
        title: offTitle(status: status, state: state, busy: deviceBusyBooting),
        detail: offDetail(status: status, state: state, busy: deviceBusyBooting, canStart: canStart),
        busy: busy,
        actionTitle: canStart && !busy ? (startsAnyway ? "Start anyway" : "Start") : nil,
        actionSymbol: canStart && !busy ? "play.fill" : nil,
        actionIdentifier: "AndroidViewer.Start",
        onAction: canStart && !busy ? { Task { await model.startDevice(force: startsAnyway) } } : nil,
        aspect: drawnAspect ?? 0.46
      )
    } else if let message = model.overlayMessage {
      let busy = model.health.phase == .connecting
        || model.health.phase == .requestingTicket
        || model.health.phase == .reconnecting
      DeviceStagePlaceholder(
        symbol: "smartphone",
        title: busy ? message : "Couldn't reach \(deviceName)",
        detail: busy ? nil : message,
        busy: busy,
        actionTitle: model.health.offersReconnect ? "Try again" : nil,
        actionSymbol: model.health.offersReconnect ? "arrow.clockwise" : nil,
        actionIdentifier: "AndroidViewer.Reconnect",
        onAction: model.health.offersReconnect ? { Task { await model.reconnect() } } : nil,
        aspect: drawnAspect ?? 0.46
      )
    }
  }

  private func offTitle(status: AndroidDeviceStatus?, state: String?, busy: Bool) -> String {
    if let unavailable = status?.unavailable, !unavailable.isEmpty { return unavailable }
    guard status?.device != nil else { return "No emulator in this lane" }
    if busy { return "Starting \(deviceName)…" }
    if state == "stopping" { return "\(deviceName) is stopping…" }
    if state == "crashed" { return "\(deviceName) stopped" }
    return "\(deviceName) is off"
  }

  private func offDetail(status: AndroidDeviceStatus?, state: String?, busy: Bool, canStart: Bool) -> String? {
    if status?.unavailable?.isEmpty == false { return nil }
    guard status?.device != nil else {
      return "Set one up in \(Brand.name) on your computer."
    }
    if busy { return "The screen appears once it boots." }
    if canStart, let lowMemory = model.lowMemorySentence {
      return lowMemory
    }
    if let message = status?.error?.message, !message.isEmpty { return message }
    return canStart ? "Start it to watch." : "Start it on your computer to watch."
  }

  private func statusOverlay(_ message: String) -> some View {
    LiveStageStatusCard(message: message, health: model.health, onReconnect: { Task { await model.reconnect() } }) {
      if model.liveViewMissing, model.status?.device != nil {
        // Status only: what the brain can say without a picture.
        Text("\(deviceName) · \(androidDeviceStateLabel(androidDeviceState(model.status)))")
          .font(.caption)
          .foregroundStyle(.white.opacity(0.6))
      }
    }
  }

  // MARK: - Unified Floating Orb Menu

  private var orbStatusTone: LiveStageOrbStatusTone {
    if model.deviceOff || deviceBusyBooting { return .neutral }
    if isRecording || hold.isWaiting || model.status?.appCrash?.id != nil { return .attention }
    if controlling { return .controlling }
    return model.health.phase == .streaming ? .live : .neutral
  }

  private var orbSubtitle: String {
    if deviceBusyBooting { return "Starting…" }
    if model.deviceOff { return "Off" }
    if actions.isRunning(.build) { return "Building…" }
    var parts: [String] = []
    if controlling {
      parts.append("Controlling")
    } else if hold.isWaiting {
      parts.append("Agent waiting")
    } else if let owner = androidDeviceOwnerLabel(androidDeviceForeignOwner(model.status?.owner, viewerChatSessionId: chatSessionId)) {
      parts.append("Used by \(owner)")
    } else {
      parts.append("Watching")
    }
    if let host = model.machineName, !host.isEmpty { parts.append(host) }
    return parts.joined(separator: " · ")
  }

  private var orbHero: LiveStageOrbHero {
    if deviceBusyBooting {
      return .primary(title: "Starting…", symbol: "power", busy: true, identifier: "AndroidViewer.Start", action: {})
    }
    if model.deviceOff {
      let state = androidDeviceState(model.status)
      let canStart = model.canStart && model.status?.device != nil && model.status?.unavailable == nil && state != "stopping"
      let startsAnyway = canStart && model.lowMemorySentence != nil
      let reason = model.status?.unavailable
        ?? (model.status?.device == nil ? "No emulator in this lane." : (state == "stopping" ? "\(deviceName) is stopping." : "Start the emulator on your computer."))
      if canStart {
        return .primary(
          title: startsAnyway ? "Start anyway" : "Start emulator",
          symbol: "play.fill",
          identifier: "AndroidViewer.Start",
          hint: "Boots the emulator and opens its screen.",
          action: { Task { await model.startDevice(force: startsAnyway) } }
        )
      }
      return .notice(reason)
    }
    if model.health.offersReconnect {
      return .primary(
        title: "Reconnect",
        symbol: "arrow.clockwise",
        identifier: "AndroidViewer.Reconnect",
        hint: "Reconnects to the emulator stream.",
        action: { Task { await model.reconnect() } }
      )
    }
    if controlling {
      let heldByAgent = hold.isHeld
      return .controlling(
        title: heldByAgent ? "Return to agent" : "Stop control",
        symbol: heldByAgent ? "arrow.uturn.backward" : "hand.raised.slash",
        identifier: "AndroidViewer.StopControl",
        hint: "Your touches stop going to the emulator.",
        action: returnToAgent
      )
    }
    let waiting = hold.isWaiting
    if !waiting, let blocker = model.controlBlocker {
      return .notice(blocker)
    }
    return .primary(
      title: waiting ? "Take over · Agent waiting" : "Take over",
      symbol: waiting ? "hand.wave.fill" : "hand.point.up.left.fill",
      tint: waiting ? ADEColor.warning : ADEColor.accentBright,
      identifier: "AndroidViewer.TakeControl",
      hint: (waiting ? hold.reason : nil) ?? "Your touches go to the emulator.",
      action: takeOver
    )
  }

  private var orbTiles: [LiveStageOrbTile] {
    let unavailable = model.deviceOff || deviceBusyBooting
    if controlling, !unavailable {
      return [
        LiveStageOrbTile(id: "back", title: "Back", systemImage: "chevron.backward", dismissesMenu: false) { model.press(.back) },
        LiveStageOrbTile(id: "home", title: "Home", systemImage: "circle") { model.press(.home) },
        LiveStageOrbTile(id: "recents", title: "Recents", systemImage: "square.on.square") { model.press(.recents) },
        LiveStageOrbTile(id: "keyboard", title: "Keyboard", systemImage: "keyboard", isOn: showsKeyboard) {
          showsKeyboard = true
          keyboardFocused = true
        },
      ]
    }
    let inspectReason = inspectBlocker
    let rotateBlocked = model.actionBlocker ?? (unavailable ? "\(deviceName) is off." : nil)
    let logBlocked = model.actionBlocker ?? (unavailable ? "\(deviceName) is off." : nil)
    return [
      LiveStageOrbTile(
        id: "inspect",
        title: "Inspect",
        systemImage: "viewfinder",
        dimmed: inspectReason != nil,
        identifier: "AndroidViewer.Inspect",
        hint: inspectReason ?? "Freezes the picture so you can pick an element and add it to the chat."
      ) {
        if canInspect {
          beginInspect()
        } else {
          stageTouch.flashHint(inspectReason ?? "Inspect needs the live picture.", haptic: .warning)
        }
      },
      LiveStageOrbTile(
        id: "rotate",
        title: "Rotate",
        systemImage: "rectangle.landscape.rotate",
        busy: actions.isRunning(.rotate),
        dimmed: rotateBlocked != nil,
        dismissesMenu: false,
        hint: rotateBlocked ?? "Rotates the emulator."
      ) {
        if let rotateBlocked {
          stageTouch.flashHint(rotateBlocked, haptic: .warning)
        } else {
          actions.rotate(pictureIsWide: model.contentPixelSize.width > model.contentPixelSize.height)
        }
      },
      LiveStageOrbTile(
        id: "log",
        title: "App log",
        systemImage: "text.alignleft",
        dimmed: logBlocked != nil,
        hint: logBlocked ?? "View the emulator's app log."
      ) {
        if let logBlocked {
          stageTouch.flashHint(logBlocked, haptic: .warning)
        } else {
          showsLog = true
        }
      },
    ]
  }

  private var foldPoseDetail: String {
    if controlling, presentation.isFullScreen, foldAngle != nil {
      return "Follows this phone"
    }
    if hingeIs(.closed) { return "Closed" }
    if hingeIs(.half) { return "Half open" }
    return "Open"
  }

  private var orbMenuPanel: some View {
    LiveStageOrbMenu(
      title: deviceName,
      subtitle: orbSubtitle,
      statusTone: orbStatusTone,
      recording: isRecording,
      speedStore: model.speedStore,
      isStreaming: controlling && model.health.phase == .streaming,
      hero: orbHero,
      statusHint: hint,
      placementContext: stageContext,
      tiles: orbTiles,
      hasMoreBadge: hasAttentionBadge,
      closeID: "AndroidViewer.Close",
      onDismiss: { menuOpen = false },
      onClose: close
    ) {
      if controlling, model.deviceFolds {
        ADEMenu {
          choice("Open", on: hingeIs(.open)) { model.setHinge(.open) }
          choice("Half open", on: hingeIs(.half)) { model.setHinge(.half) }
          choice("Closed", on: hingeIs(.closed)) { model.setHinge(.closed) }
        } label: {
          LiveStageOrbRowLabel(title: "Fold pose", systemImage: "book", detail: foldPoseDetail)
        }
        .menuOrder(.fixed)
      }
      if !comparing {
        LiveStageSourceSwitcherRow(
          kind: .android,
          sessionId: chatSessionId,
          laneId: laneId,
          currentLabel: model.machineName,
          isAgentActive: model.status?.owner != nil,
          orbStyle: true,
          onMenuDismiss: { menuOpen = false }
        )
      }
    } more: {
      moreMenu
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
        stageTouch.flashHint(holds.lastError ?? "The agent still has the emulator. Try again.", haptic: .warning)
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

  /// Secondary actions tucked cleanly inside iOS's native stacked `More` menu.
  @ViewBuilder
  private var moreMenu: some View {
    let blocked = model.actionBlocker != nil || model.deviceOff || deviceBusyBooting
    Section("App") {
      Button("Build & run", systemImage: "hammer") {
        menuOpen = false
        actions.buildAndRun()
      }
      .disabled(model.actionBlocker != nil || deviceBusyBooting || actions.appIsBusy)
      Button("Relaunch app", systemImage: "arrow.clockwise") {
        menuOpen = false
        actions.relaunch()
      }
      .disabled(blocked || actions.appIsBusy)
      if controlling {
        Button("Rotate", systemImage: "rectangle.landscape.rotate") {
          actions.rotate(pictureIsWide: model.contentPixelSize.width > model.contentPixelSize.height)
        }
        .disabled(blocked || actions.isRunning(.rotate))
        if canInspect {
          Button("Inspect", systemImage: "viewfinder") {
            menuOpen = false
            beginInspect()
          }
        }
        Button("App log", systemImage: "text.alignleft") {
          menuOpen = false
          showsLog = true
        }
        .disabled(blocked)
      }
    }
    Section(menuTitle) {
      if let crash = model.status?.appCrash, crash.id != nil {
        Text(crashLine(crash))
      }
      if !controlling, hold.isHeld {
        Button("Return to agent", systemImage: "arrow.uturn.backward") {
          menuOpen = false
          returnToAgent()
        }
        .accessibilityIdentifier("LiveStage.HoldReturnToAgent")
      }
      if controlling {
        ADEMenu {
          Button("Power", systemImage: "power") { model.press(.power) }
          Button("Volume up", systemImage: "speaker.wave.2") { model.press(.volumeUp) }
          Button("Volume down", systemImage: "speaker.wave.1") { model.press(.volumeDown) }
        } label: {
          Label("Hardware buttons", systemImage: "smartphone")
        }
      }
      ADEMenu {
        choice("Light", on: actions.appearance == "light") { actions.setAppearance("light") }
        choice("Dark", on: actions.appearance == "dark") { actions.setAppearance("dark") }
      } label: {
        Label("Appearance", systemImage: "circle.lefthalf.filled")
      }
      .disabled(blocked)
      if syncService.supportsDeviceRecording(.android, laneId: laneId) {
        let recording = isRecording
        Button(recording ? "Stop recording" : "Record screen", systemImage: recording ? "stop.circle" : "record.circle") {
          menuOpen = false
          actions.setRecording(!recording)
        }
        .disabled(blocked || actions.isRunning(.recording))
      }
    }
    Section {
      choice("Stream speed", systemImage: "speedometer", on: showsSpeed) { showsSpeed.toggle() }
      if let compare, syncService.supportsAppleDeviceStream(laneId: laneId) {
        Button("Compare with iOS", systemImage: "rectangle.split.2x1") {
          menuOpen = false
          compare()
        }
      }
      if model.deviceOff, model.canStart, !deviceBusyBooting {
        let startsAnyway = model.lowMemorySentence != nil
        Button(startsAnyway ? "Start anyway" : "Start emulator", systemImage: "play.fill") {
          menuOpen = false
          Task { await model.startDevice(force: startsAnyway) }
        }
      }
      if model.health.offersReconnect {
        Button("Reconnect", systemImage: "arrow.clockwise") {
          menuOpen = false
          Task { await model.reconnect() }
        }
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
    var title = deviceName
    if let state = androidDeviceState(model.status), state != "booted" {
      title += " (\(androidDeviceStateLabel(state)))"
    }
    return model.machineName.map { "\(title) on \($0)" } ?? title
  }

  private func close() {
    if let stageClose {
      stageClose()
    } else {
      model.stop()
      dismiss()
    }
  }

  /// Whether the hinge reads as `pose` now.
  private func hingeIs(_ pose: AndroidHingePose) -> Bool {
    model.posture?.angle.map(pose.matches) ?? false
  }

  /// Inspect freezes the picture and hands it to the markup model. Kept apart
  /// from Control: inspecting is not a way to drive the emulator.
  private var canInspect: Bool {
    inspect == nil
      && model.health.phase == .streaming
      && !model.deviceOff
      && !deviceBusyBooting
      && syncService.supportsAndroidLiveInspect(laneId: laneId)
  }

  /// Why Inspect is currently disabled, or nil when available (including in
  /// debug preview fixtures so the 3×2 grid matches live layout).
  private var inspectBlocker: String? {
    #if DEBUG
    if preview != nil { return model.deviceOff ? "\(deviceName) is off." : nil }
    #endif
    if deviceBusyBooting { return "Starting \(deviceName)…" }
    if model.deviceOff { return "\(deviceName) is off." }
    if !syncService.supportsAndroidLiveInspect(laneId: laneId) {
      return model.actionBlocker ?? "Inspect isn't available on this connection."
    }
    if model.health.phase != .streaming { return "Inspect needs the live picture." }
    return nil
  }

  /// Freezes the live picture, then stops the stream: one still and the
  /// element list come from `android.inspectSnapshot`, and no frame moves
  /// under the finger while it is inspected.
  private func beginInspect() {
    guard canInspect else { return }
    ADEHaptics.light()
    let next = LiveInspectMarkupModel(surface: .android, laneId: laneId, chatSessionId: chatSessionId)
    next.begin(plan: .android, using: syncService)
    inspect = next
    model.endControl()
    model.stop()
  }

  /// Leaves inspect and reconnects the stream with a fresh ticket. Something
  /// added to the chat from full screen goes back to the chat, where it waits
  /// in the draft; over the pane the chat is already beside it.
  private func exitInspect() {
    guard let finished = inspect else { return }
    inspect = nil
    if finished.attachedCount > 0, presentation.isFullScreen, let stageClose {
      stageClose()
      return
    }
    Task { await model.start() }
  }

  private func crashLine(_ crash: AndroidDeviceStatusCrash) -> String {
    let app = crash.packageName?.trimmingCharacters(in: .whitespacesAndNewlines)
    let name = (app?.isEmpty == false) ? app! : "The app"
    if let summary = crash.summary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
      return "\(name) crashed: \(summary)"
    }
    return "\(name) crashed."
  }
}

#if DEBUG
/// What the fixture screen seeds the Android viewer with.
struct AndroidDeviceViewerPreview {
  var status: AndroidDeviceStatus
  var mode: AppleDeviceViewerMode
  var speed = AppleViewerSpeed(fps: 60, kbps: 1640, rttMs: 41, tapToFrameMs: 120, skipped: 0)

  /// A running Pixel in a fixture chat's lane.
  static let running = AndroidDeviceViewerPreview(
    status: AndroidDeviceStatus(
      laneId: "lane-preview",
      unavailable: nil,
      sdkFound: true,
      device: AndroidDeviceStatusDevice(
        avdName: "Pixel_9_API_36",
        origin: "created",
        profileId: "pixel_9",
        state: "booted",
        serial: "emulator-5554",
        width: 1080,
        height: 2424
      ),
      error: nil,
      appCrash: nil,
      liveView: true
    ),
    mode: .watching
  )
}

/// A drawn stand-in for the emulator's picture: a home screen with an app
/// grid, so a screenshot shows where the picture sits.
struct AndroidViewerPreviewPicture: View {
  var body: some View {
    GeometryReader { proxy in
      let unit = proxy.size.width / 412
      VStack(spacing: 24 * unit) {
        Text("12:30")
          .font(.system(size: 64 * unit, weight: .light))
          .padding(.top, 90 * unit)
        Spacer()
        LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 4), spacing: 24 * unit) {
          ForEach(0..<8, id: \.self) { index in
            Circle()
              .fill(Color(hue: Double(index) / 8, saturation: 0.45, brightness: 0.85))
              .frame(width: 56 * unit, height: 56 * unit)
          }
        }
        .padding(.horizontal, 24 * unit)
        Capsule()
          .fill(Color.white.opacity(0.85))
          .frame(width: 120 * unit, height: 5 * unit)
          .padding(.bottom, 14 * unit)
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .background(LinearGradient(colors: [Color(red: 0.12, green: 0.2, blue: 0.35), Color(red: 0.05, green: 0.08, blue: 0.16)], startPoint: .top, endPoint: .bottom))
      .foregroundStyle(.white)
    }
  }
}
#endif
