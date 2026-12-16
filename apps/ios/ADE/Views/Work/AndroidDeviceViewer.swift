import SwiftUI
import UIKit

/// The live view of the lane's Android emulator, with an opt-in Control mode.
///
/// The Apple simulator viewer's layout and rules (`AppleDeviceViewer`): the
/// controls stand beside the picture and never over it, a tap on the picture
/// shows or hides them while watching, and holding the picture takes control.
/// Watching is the default, and Control is a deliberate act that the viewer
/// hands back when the app leaves the screen, the picture stops, or the
/// emulator goes down.
///
/// While controlling, every touch goes to the emulator as a live finger (down,
/// moves, up), and the controls have Back, Home and Recents, with Power and
/// volume in More. The video is the brain's stream relay, on the same socket
/// as the simulator's; input goes the other way as `android.input` commands to
/// the machine that owns the lane.
///
/// Watching never boots the emulator. When it is off, the viewer says so and
/// offers Start (only to a phone that may drive it), then connects once it is
/// booted.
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
  @ObservedObject private var turns = LiveStageTurns.shared
  /// The controls are on screen. Kept through a fold and a change of place.
  @State private var controlsShown = true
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
  private var turnKey: String { LiveStageTurns.key("android", context: stageContext, layout: duo) }
  /// The person's own quarter turn, remembered per place. The video arrives
  /// the right way up, so there is no turn of the device's own.
  private var rotation: AppleDisplayRotation { turns.isTurned(turnKey) ? .clockwise : .upright }
  private var showsKeyboardBar: Bool { showsKeyboard && controlling }
  private var deviceName: String { androidDeviceDisplayName(model.status) }

  private var hold: DeviceToolHold {
    DeviceToolHold(platform: .android, sessionId: chatSessionId, laneId: laneId, store: holds, syncService: syncService)
  }

  /// The hold-to-control, tap-for-controls rules and the passing hint, shared
  /// with the simulator's viewer.
  private var stageTouch: LiveStageTouch {
    LiveStageTouch(
      hint: $hint,
      holdLocation: $holdLocation,
      holdProgress: $holdProgress,
      touchMarks: $touchMarks,
      // Taking control puts a menu away. These controls stay: they hold the
      // way back.
      menuOpen: Binding(
        get: { controlsShown },
        set: { next in if next || !controlling { controlsShown = next } }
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
        typing: showsKeyboardBar
      )
      ZStack(alignment: .topLeading) {
        LiveStageBackdrop(presentation: presentation)
        stageView(size: proxy.size, layout: layout)
        overlays(layout: layout, insets: insets)
        if showsKeyboardBar {
          LiveStageKeyboardBar(
            placeholder: "Type on the emulator",
            text: $typed,
            shown: $showsKeyboard,
            focused: $keyboardFocused,
            onType: { model.type($0) }
          )
            .frame(width: layout.field.width, height: layout.field.height)
            .position(x: layout.field.midX, y: layout.field.midY)
            .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
        } else if controlsShown {
          DeviceControls(
            items: controlItems,
            layout: layout,
            onBlack: presentation.isFullScreen,
            recording: model.status?.recording?.active == true,
            onHide: { showControls(false) },
            onClose: close, closeID: "AndroidViewer.Close",
            more: { moreMenu }
          )
            .frame(width: layout.controls.width, height: layout.controls.height)
            .position(x: layout.controls.midX, y: layout.controls.midY)
            .transition(layout.controlsTransition(reduceMotion: reduceMotion))
        } else {
          DeviceControlsHandle(layout: layout, insets: insets, presentation: presentation, size: proxy.size, controlling: controlling, aspect: hasRenderedPicture ? drawnAspect : nil) {
            controlsShown = true
          }
        }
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
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || !controlsShown) ? .hidden : .automatic)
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
        stageTouch.flashHint("Tap to hide the controls. Hold to take over.", haptic: nil, seconds: 2.6)
        updateIdleTimer()
      }
      .onChange(of: scenePhase) { _, phase in
        // `.inactive` counts as away, as on the simulator viewer: nobody is
        // looking, so the stream pauses and Control ends. While inspecting
        // the stream is already stopped: coming back must not restart it
        // behind the frozen picture.
        guard inspect == nil else { return }
        model.setVisible(phase == .active)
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
          // The way back is on screen, also when the hold began without it.
          showControls(true)
          if let angle = foldAngle { model.mirrorFold(angle: angle) }
        }
      }
      // The phone in the hand folds: mirror it into a foldable emulator while
      // controlling, as the simulator viewer does for a Duo.
      .onChange(of: duo.hasFold || duo.hingeAngle != nil, initial: true) { _, folds in
        if folds { PhoneInHand.folds = true }
      }
      .onChange(of: foldAngle) { _, angle in
        if let angle { model.mirrorFold(angle: angle) }
      }
      .onChange(of: model.deviceFolds) { _, folds in
        if folds, let angle = foldAngle { model.mirrorFold(angle: angle) }
      }
      .onChange(of: presentation) { _, _ in updateIdleTimer() }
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
        tracker.cancelTasks()
        if let held = tracker.gesture, held.isLive {
          model.touch(.end, at: held.last)
          tracker.gesture = nil
        }
        model.stop()
        if !secondary { UIApplication.shared.isIdleTimerDisabled = false }
      }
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

  private func showControls(_ shown: Bool) {
    withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.86)) { controlsShown = shown }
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
  /// on it); the picture is fitted in the layout's stage.
  private func stageView(size: CGSize, layout: DeviceControlLayout) -> some View {
    // Over the pane the device keeps a little room; full screen with no
    // controls it runs edge to edge.
    let gap = presentation.pictureGap
    let turn = rotation
    let rect = hasRenderedPicture ? AppleDeviceTouchMapping.pictureRect(
      container: CGSize(width: max(0, layout.stage.width - gap * 2), height: max(0, layout.stage.height - gap * 2)),
      content: model.contentPixelSize,
      rotation: turn
    )?.offsetBy(dx: layout.stage.minX + gap, dy: layout.stage.minY + gap) : nil
    return ZStack(alignment: .topLeading) {
      if let rect {
        picture(in: rect, rotation: turn, corners: layout.corners(for: rect.size, in: presentation))
        if controlling, presentation.isPane {
          RoundedRectangle(cornerRadius: layout.corners(for: rect.size, in: presentation) + 3, style: .continuous)
            .strokeBorder(ADEColor.warning, lineWidth: 3)
            .frame(width: rect.width + 6, height: rect.height + 6)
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
    .accessibilityHint(controlling ? "" : (controlsShown ? "Double-tap to hide the controls." : "Double-tap to show the controls."))
    .accessibilityAddTraits(controlling ? .allowsDirectInteraction : .isButton)
    .accessibilityAction { if !controlling { showControls(!controlsShown) } }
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
      .opacity(model.health.phase == .streaming ? 1 : 0.35)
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
          // A touch that starts outside the picture is not on the device:
          // the whole gesture is ignored rather than clamped onto its edge.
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
        // The finger that took control lifts: it is not a touch on the device.
        if stageTouch.liftAfterHold() { return }
        guard model.mode == .controlling else {
          stageTouch.watchingEnded(value)
          return
        }
        guard let started = tracker.gesture else { return }
        let end = rect.flatMap { model.devicePoint(for: value.location, in: $0, rotation: rotation) }
        // Even with nothing left to map against, the finger comes up where it
        // last was.
        model.touch(.end, at: end ?? started.last)
      }
  }

  // MARK: - Overlays

  /// The speed readout when asked for, the stream's status while it is not
  /// live (or the emulator's, while it is off), and a passing hint.
  private func overlays(layout: DeviceControlLayout, insets: EdgeInsets) -> some View {
    // Edge to edge, the picture runs under the system's margins; its
    // overlays do not.
    let margins = layout.insetsPicture ? EdgeInsets() : insets
    return VStack(spacing: 0) {
      if showsSpeed {
        LiveStageSpeedOverlay(store: model.speedStore)
          .padding(.top, margins.top + 10)
          .transition(.opacity)
      }
      Spacer(minLength: 0)
      if model.deviceOff {
        offCard
      } else if let message = model.overlayMessage {
        statusOverlay(message)
      }
      Spacer(minLength: 0)
      if let hint {
        LiveStageHintChip(text: hint)
          .padding(.bottom, margins.bottom + 14)
      }
    }
    .frame(width: layout.stage.width, height: layout.stage.height)
    .position(x: layout.stage.midX, y: layout.stage.midY)
    .allowsHitTesting(model.deviceOff || (model.overlayMessage != nil && model.health.offersReconnect))
  }

  /// What the person can do while the emulator is not running.
  private var offCard: some View {
    let status = model.status
    let state = androidDeviceState(status)
    let busy = model.starting || state == "starting"
    let canStart = model.canStart && status?.device != nil && status?.unavailable == nil && state != "stopping"
    // The host's memory guard refused the last Start: the person's way past
    // it, as on the desktop.
    let startsAnyway = canStart && model.lowMemorySentence != nil
    let startTitle: LocalizedStringKey = startsAnyway ? "Start anyway" : "Start"
    return VStack(spacing: 12) {
      if busy || state == "stopping" {
        ProgressView().tint(.white)
      }
      Text(offTitle(status: status, state: state, busy: busy))
        .font(.footnote.weight(.semibold))
        .foregroundStyle(.white)
        .multilineTextAlignment(.center)
      if let detail = offDetail(status: status, state: state, busy: busy, canStart: canStart) {
        Text(detail)
          .font(.footnote)
          .foregroundStyle(.white.opacity(0.75))
          .multilineTextAlignment(.center)
      }
      if canStart, !busy {
        Button {
          ADEHaptics.light()
          Task { await model.startDevice(force: startsAnyway) }
        } label: {
          Label(startTitle, systemImage: "play.fill")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 18)
            .padding(.vertical, 9)
            .background(Color.white.opacity(0.16), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("AndroidViewer.Start")
      }
    }
    .padding(.horizontal, 32)
    .padding(.vertical, 18)
    .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .padding(.horizontal, 24)
  }

  private func offTitle(status: AndroidDeviceStatus?, state: String?, busy: Bool) -> String {
    if let unavailable = status?.unavailable, !unavailable.isEmpty { return unavailable }
    guard status?.device != nil else { return "No Android emulator in this lane" }
    if busy { return "Starting \(deviceName)…" }
    if state == "stopping" { return "\(deviceName) is stopping…" }
    if state == "crashed" { return "\(deviceName) stopped unexpectedly" }
    return "\(deviceName) is off"
  }

  private func offDetail(status: AndroidDeviceStatus?, state: String?, busy: Bool, canStart: Bool) -> String? {
    if status?.unavailable?.isEmpty == false { return nil }
    guard status?.device != nil else {
      return "Set one up in \(Brand.name) on the computer to watch it here."
    }
    if busy { return "The picture comes when it has booted." }
    if canStart, let lowMemory = model.lowMemorySentence {
      return "\(lowMemory) A start now can slow the machine down while it swaps."
    }
    if let message = status?.error?.message, !message.isEmpty { return message }
    return canStart ? "Watching never starts it." : "Start it in \(Brand.name) on the computer to watch it here."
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

  // MARK: - Controls

  /// Take over and Return to agent are one control: it is first in every pose.
  private var leadItem: DeviceControlItem {
    if controlling {
      return DeviceControlItem(
        id: "lead", title: "Return to agent", symbol: "arrow.uturn.backward", tint: ADEColor.warning,
        hint: "Your touches stop going to the emulator.", identifier: "AndroidViewer.StopControl",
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
      hint: (waiting ? hold.reason : blocker) ?? "Your touches go to the emulator.",
      identifier: "AndroidViewer.TakeControl",
      action: takeOver
    )
  }

  private var controlItems: [DeviceControlItem] {
    // Off: its card has the one thing to do, Start.
    if model.deviceOff { return [] }
    var items = [leadItem]
    if controlling {
      items += [
        DeviceControlItem(id: "back", title: "Back", symbol: "chevron.backward", priority: 2) { model.press(.back) },
        DeviceControlItem(id: "home", title: "Home", symbol: "circle", priority: 1) { model.press(.home) },
        DeviceControlItem(id: "recents", title: "Recents", symbol: "square.on.square", priority: 4) { model.press(.recents) },
        DeviceControlItem(id: "keyboard", title: "Keyboard", symbol: "keyboard", priority: 3) {
          showsKeyboard = true
          keyboardFocused = true
        },
      ]
    }
    // A build next to the device's own keys is one slip away: while
    // controlling, the app's actions are in More or on the folded half.
    items += [
      action("rotate", "Rotate", "rectangle.landscape.rotate", busy: actions.isRunning(.rotate), priority: 5) {
        actions.rotate(pictureIsWide: model.contentPixelSize.width > model.contentPixelSize.height)
      },
      action("build", "Build", "hammer", busy: actions.isRunning(.build), priority: 2, inBar: !controlling, hint: "Builds the lane's app and opens it.") {
        actions.buildAndRun()
      },
      action("relaunch", "Relaunch", "arrow.clockwise", busy: actions.isRunning(.relaunch), priority: 3, inBar: !controlling, hint: "Closes the app in front and opens it again.") {
        actions.relaunch()
      },
    ]
    if syncService.supportsAndroidLiveInspect(laneId: laneId) {
      items.append(DeviceControlItem(
        id: "inspect", title: "Inspect", symbol: "viewfinder",
        dimmed: !canInspect, priority: 4, inBar: !controlling,
        hint: "Freezes the picture so you can pick an element and add it to the chat",
        identifier: "AndroidViewer.Inspect"
      ) {
        if canInspect { beginInspect() } else { stageTouch.flashHint("Inspect needs the live picture.", haptic: .warning) }
      })
    }
    items.append(action("log", "App log", "text.alignleft", priority: 6, inBar: false) { showsLog = true })
    return items
  }

  /// An action on the device that needs no control, only the right to drive
  /// it. When that is missing, the tap says why.
  private func action(
    _ id: String, _ title: String, _ symbol: String,
    busy: Bool = false, priority: Int, inBar: Bool = true, hint: String = "",
    run: @escaping () -> Void
  ) -> DeviceControlItem {
    let blocker = model.actionBlocker
    return DeviceControlItem(
      id: id, title: title, symbol: symbol,
      dimmed: blocker != nil, busy: busy, priority: priority, inBar: inBar, hint: blocker ?? hint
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

  /// Everything that is not one tap away: who has the emulator, its
  /// settings, how the picture is shown, and Close.
  @ViewBuilder
  private var moreMenu: some View {
    let blocked = model.actionBlocker != nil || model.deviceOff
    Section(menuTitle) {
      if let line = model.actionBlocker ?? androidDeviceOwnerLabel(model.status?.owner).map({ "Used by \($0)" }) {
        Text(line)
      }
      if let crash = model.status?.appCrash, crash.id != nil {
        Text(crashLine(crash))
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
      if controlling, model.deviceFolds {
        ADEMenu {
          choice("Open", on: hingeIs(.open)) { model.setHinge(.open) }
          choice("Half open", on: hingeIs(.half)) { model.setHinge(.half) }
          choice("Closed", on: hingeIs(.closed)) { model.setHinge(.closed) }
        } label: {
          Label("Fold", systemImage: "book")
        }
      }
      if controlling {
        ADEMenu {
          // Back, Home and Recents have their own controls.
          Button("Power", systemImage: "power") { model.press(.power) }
          Button("Volume up", systemImage: "speaker.wave.2") { model.press(.volumeUp) }
          Button("Volume down", systemImage: "speaker.wave.1") { model.press(.volumeDown) }
        } label: {
          Label("Hardware buttons", systemImage: "smartphone")
        }
      }
      if syncService.supportsDeviceRecording(.android, laneId: laneId) {
        let recording = model.status?.recording?.active == true
        Button(recording ? "Stop recording" : "Record screen", systemImage: recording ? "stop.circle" : "record.circle") {
          actions.setRecording(!recording)
        }
        .disabled(blocked || actions.isRunning(.recording))
      }
    }
    Section {
      choice("Turn picture", systemImage: "rotate.right", on: rotation != .upright) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.82)) { turns.toggle(turnKey) }
      }
      choice("Stream speed", systemImage: "speedometer", on: showsSpeed) { showsSpeed.toggle() }
      if let compare, syncService.supportsAppleDeviceStream(laneId: laneId) {
        Button("Compare with iOS", systemImage: "rectangle.split.2x1") { compare() }
      }
      if !comparing {
        LiveStageSourceSwitcherRow(
          kind: .android,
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
      && syncService.supportsAndroidLiveInspect(laneId: laneId)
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
