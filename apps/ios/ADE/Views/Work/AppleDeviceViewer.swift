import SwiftUI
import UIKit

/// The live view of the Mac's simulator, with an opt-in Control mode.
///
/// Always edge-to-edge (zero competing bars, side rails, or Control Center)
/// with one draggable, tuckable Liquid Glass Floating Orb (`LiveStageMenuButton`)
/// that opens the unified 6-slot `LiveStageOrbMenu`.
///
/// Video never rides the JSON sync envelope. The host mints a ticket over sync,
/// and this opens a second WebSocket to the address that ticket names —
/// directly to the brain when the phone can reach it, through the tunnel relay
/// when it cannot. Touches and the phone's own fold go the other way on that
/// socket while the host allows it (`AppleLiveInput`), else as `apple.input`
/// commands, in device points, to the machine that owns the lane.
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
  @Environment(\.liveStageTransparentBackdrop) private var transparentBackdrop
  @Environment(\.liveCompareAction) private var compare
  @Environment(\.liveComparing) private var comparing
  @Environment(\.livePaneFocused) private var focusedPane
  @Environment(\.liveSecondary) private var secondary
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.duoLayout) private var duo
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @StateObject private var model = AppleDeviceViewerModel()
  @StateObject private var actions = DeviceActions(platform: .apple)
  @StateObject private var gravityOrientation = LiveStageGravityOrientationObserver()
  @StateObject private var glass = LiveStageGlass()
  @ObservedObject private var holds = WorkChatToolHoldsStore.shared
  @State private var hint: String?
  @State private var menuOpen = false
  @State private var showsLog = false
  /// Soft cross-morph blur across a Duo cover <-> inner panel handoff.
  @State private var panelMorphing = false
  @State private var panelMorphTask: Task<Void, Never>?
  /// Debounce intermediate fold/tent angles so rapid open/close commits cleanly.
  @State private var foldDebounceTask: Task<Void, Never>?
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
  /// Simulators orient from the guest's own display orientation (never a
  /// persisted user-turn trap), except while the picture is pinned to the
  /// phone's glass.
  private var rotation: AppleDisplayRotation { pinsToGlass ? glass.turn : model.guestRotation }
  /// The phone's own display that is on, named as the stream names a Duo's.
  private var phonePanel: String { duo.hasFold ? "inner" : "cover" }
  private var phoneFolds: Bool { PhoneInHand.folds || duo.hasFold || duo.hingeAngle != nil }
  /// This Duo drives a Duo simulator, panel for panel.
  private var mirrorsPhone: Bool {
    controlling && presentation.isFullScreen && phoneFolds && model.deviceFolds
  }
  /// The same panel is on in the hand and on the Mac, so each pixel of the raw
  /// frame has its own place on this glass. The picture goes there and stays,
  /// whichever way the window stands: an app that ignores a turn of the phone
  /// then still fills the glass, as it does on a real Duo.
  private var pinsToGlass: Bool {
    let frame = model.contentPixelSize
    return mirrorsPhone && model.activeScreenName == phonePanel && frame.height > frame.width
  }
  /// The way the window stands while it follows the guest; nil leaves it to
  /// the phone. Between two panels the guest is about to turn, so the window
  /// waits for it unlocked.
  private var windowMask: UIInterfaceOrientationMask? {
    guard controlling, presentation.isFullScreen, hasRenderedPicture else { return nil }
    if mirrorsPhone, let panel = model.activeScreenName, panel != phonePanel { return nil }
    return model.guestRotation.windowMask(framePixels: model.contentPixelSize)
  }
  private var showsKeyboardBar: Bool { showsKeyboard && controlling }
  private var deviceName: String { appleDeviceDisplayName(model.status, folds: model.deviceFolds) }
  private var isRecording: Bool { model.status?.recording?.active == true }
  private var hasAttentionBadge: Bool { isRecording || hold.isWaiting || model.status?.stream?.lastError?.isEmpty == false }

  private var hold: DeviceToolHold {
    DeviceToolHold(platform: .apple, sessionId: chatSessionId, laneId: laneId, store: holds, syncService: syncService)
  }

  /// The hold-to-control, tap-for-orb-menu rules and the passing hint, shared
  /// with the emulator's viewer.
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
    return rotation.isSideways ? size.height / size.width : size.width / size.height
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
            placeholder: "Type on the simulator",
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
    .background { LiveStageGlassProbe(glass: glass).allowsHitTesting(false).accessibilityHidden(true) }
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
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || !menuOpen) ? .hidden : .automatic)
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

  /// The phone in the hand: its hinge at the sensor's own rate, how it is
  /// held, and the window that follows the guest.
  private func phoneModifiers<Content: View>(_ content: Content) -> some View {
    content
      .duoRawHinge(isEnabled: mirrorsPhone) { [model] angle in model.phoneHinge(angle) }
      .onChange(of: phoneState, initial: true) { _, next in
        model.phoneHeld(
          inner: next.inner,
          orientation: next.orientation,
          roundedAngle: duo.hingeAngle,
          mirrors: next.mirrors
        )
      }
      .onChange(of: pinsToGlass, initial: true) { _, pinned in glass.pinned = pinned }
      .onChange(of: windowMask, initial: true) { _, mask in glass.holdWindow(mask) }
      // The host would not take live input: fold the simulator by command.
      .onChange(of: model.liveInput) { _, input in
        if input == .unavailable, mirrorsPhone, let target = foldTarget { dispatchFoldTarget(target, immediate: true) }
      }
  }

  private struct PhoneState: Equatable {
    var inner: Bool
    var orientation: String
    var mirrors: Bool
  }

  private var phoneState: PhoneState {
    PhoneState(inner: duo.hasFold, orientation: physicalOrientation.rawValue, mirrors: mirrorsPhone)
  }

  /// The stream's lifetime.
  private func lifecycleModifiers<Content: View>(_ content: Content) -> some View {
    phoneModifiers(content)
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
        gravityOrientation.update(active: presentation.isFullScreen, isInnerDisplay: duo.hasFold)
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
          if presentation.isFullScreen, let target = foldTarget { dispatchFoldTarget(target, immediate: true) }
        }
      }
      .onChange(of: presentation) { _, next in
        updateIdleTimer()
        menuOpen = false
        gravityOrientation.update(active: next.isFullScreen, isInnerDisplay: duo.hasFold)
      }
      .onChange(of: duo.hasFold) { _, inner in
        gravityOrientation.update(active: presentation.isFullScreen, isInnerDisplay: inner)
      }
      // The phone in the hand folds: mirror it into a Duo simulator while
      // controlling in full screen (never ambush-unfold while docked beside chat).
      .onChange(of: duo.hasFold || duo.hingeAngle != nil, initial: true) { _, folds in
        if folds { PhoneInHand.folds = true }
      }
      .onChange(of: foldTarget) { _, target in
        if presentation.isFullScreen, let target { dispatchFoldTarget(target, immediate: false) }
      }
      .onChange(of: model.deviceFolds) { _, folds in
        if folds, presentation.isFullScreen, let target = foldTarget { dispatchFoldTarget(target, immediate: true) }
      }
      .onChange(of: model.activeScreenName) { old, next in
        // A fold in the hand needs no effect: the last picture of the old
        // panel holds until the first frame of the new one.
        guard hasRenderedPicture, !mirrorsPhone, let old, let next, old != next else { return }
        triggerPanelMorph()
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
        foldDebounceTask?.cancel()
        foldDebounceTask = nil
        panelMorphTask?.cancel()
        panelMorphTask = nil
        gravityOrientation.stop()
        glass.holdWindow(nil)
        model.stop(allowWarmPark: true)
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

  /// The screen stays awake while the device has it: full screen, or while
  /// controlling.
  private func updateIdleTimer() {
    #if DEBUG
    if preview != nil { return }
    #endif
    if !secondary { UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen || controlling }
  }

  private var physicalOrientation: ApplePhysicalOrientation {
    gravityOrientation.orientation ?? ApplePhysicalOrientation.from(
      interfaceOrientation: LiveStageSceneOrientation.currentInterfaceOrientation(),
      isInnerDisplay: duo.hasFold
    )
  }

  private var foldTarget: AppleFoldTarget? {
    AppleFoldTarget.mirroring(
      isInnerDisplay: duo.hasFold,
      physicalOrientation: physicalOrientation,
      hingeAngle: duo.hingeAngle,
      phoneFolds: phoneFolds
    )
  }

  /// The fold as commands, for a host without live input. Sends crisp open
  /// (180°) / closed (0°) commits right away; debounces partial hinge angles
  /// and Tent by 320 ms so fast folding never triggers transient intermediate
  /// poses.
  private func dispatchFoldTarget(_ target: AppleFoldTarget, immediate: Bool) {
    foldDebounceTask?.cancel()
    foldDebounceTask = nil
    // The hinge itself is on the socket, or is about to be.
    guard model.liveInput == .unavailable else { return }
    if immediate || !target.isPartialOrTent {
      model.mirrorFold(target)
      return
    }
    foldDebounceTask = Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(320))
      guard !Task.isCancelled, model.liveInput == .unavailable else { return }
      model.mirrorFold(target)
    }
  }

  private func triggerPanelMorph() {
    guard !reduceMotion else { return }
    panelMorphTask?.cancel()
    panelMorphing = true
    panelMorphTask = Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(260))
      guard !Task.isCancelled else { return }
      panelMorphing = false
    }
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
  /// on it); the picture fills `stageRect` edge-to-edge with zero crop.
  private func stageView(size: CGSize, stageRect: CGRect) -> some View {
    let turn = rotation
    let rect = hasRenderedPicture ? AppleDeviceTouchMapping.pictureRect(
      container: stageRect.size,
      content: model.contentPixelSize,
      rotation: turn,
      snapsToFill: presentation.isFullScreen
    )?.offsetBy(dx: stageRect.minX, dy: stageRect.minY) : nil
    return ZStack(alignment: .topLeading) {
      if let rect {
        let corners = presentation.cornerRadius(for: rect.size)
        picture(in: rect, rotation: turn, corners: corners, fills: rect.size == stageRect.size)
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
    .gesture(stageGesture(picture: rect, rotation: turn), isEnabled: !(controlling && model.usesTouchSurface))
    .overlay {
      if controlling, model.usesTouchSurface, let rect {
        SimulatorTouchSurface(
          model: model,
          rect: rect,
          rotation: turn,
          panel: model.activeScreenName,
          mark: { stageTouch.addTouchMark(at: $0) }
        )
      }
    }
    .accessibilityElement()
    .accessibilityLabel(
      controlling
        ? "The simulator's screen. Your touches drive it."
        : "The simulator's screen. View only."
    )
    .accessibilityHint(controlling ? "" : (menuOpen ? "Double-tap to close stream controls." : "Double-tap to open stream controls."))
    .accessibilityAddTraits(controlling ? .allowsDirectInteraction : .isButton)
    .accessibilityAction { if !controlling { menuOpen.toggle() } }
    .accessibilityAction(named: "Take over") { takeOver() }
  }

  /// The layer, laid out at the picture's own (unturned) size and turned
  /// about its centre. Turning an aspect-fit view instead of laying it out
  /// turned leaves it overflowing the stage sideways.
  ///
  /// While the phone drives the simulator, each new place is taken at once: an
  /// animated turn would swing the picture off the glass and back.
  private func picture(in rect: CGRect, rotation: AppleDisplayRotation, corners: CGFloat, fills: Bool) -> some View {
    let size = rotation.isSideways ? CGSize(width: rect.height, height: rect.width) : rect.size
    let still = controlling && presentation.isFullScreen
    return pictureContent(fills: fills)
      .frame(width: size.width, height: size.height)
      .clipShape(RoundedRectangle(cornerRadius: corners, style: .continuous))
      .blur(radius: panelMorphing && !reduceMotion ? 5 : 0)
      .animation(.easeOut(duration: 0.24), value: panelMorphing)
      .rotationEffect(.degrees(rotation.degrees))
      .position(x: rect.midX, y: rect.midY)
      .transaction { transaction in
        guard still else { return }
        transaction.animation = nil
        transaction.disablesAnimations = true
      }
      .opacity(model.health.phase == .streaming || model.health.phase == .reconnecting ? 1 : 0.45)
      .allowsHitTesting(false)
  }

  @ViewBuilder
  private func pictureContent(fills: Bool) -> some View {
    #if DEBUG
    if preview != nil {
      AppleViewerPreviewPicture()
    } else {
      AppleStreamLayerView(layer: model.decoder.layer, fills: fills)
        .adeReplayMasked()
    }
    #else
    AppleStreamLayerView(layer: model.decoder.layer, fills: fills)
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

  // MARK: - Unified Floating Orb Menu

  private var orbStatusTone: LiveStageOrbStatusTone {
    if model.deviceOff || model.starting { return .neutral }
    if isRecording || hold.isWaiting || model.status?.stream?.lastError?.isEmpty == false { return .attention }
    if controlling { return .controlling }
    return model.health.phase == .streaming ? .live : .neutral
  }

  private var orbSubtitle: String {
    if model.starting { return "Starting…" }
    if model.deviceOff { return "Off" }
    if actions.isRunning(.build) { return "Building…" }
    var parts: [String] = []
    if controlling {
      parts.append("Controlling")
    } else if hold.isWaiting {
      parts.append("Agent waiting")
    } else if let owner = appleDeviceOwnerLabel(appleDeviceForeignOwner(model.status?.owner, viewerChatSessionId: chatSessionId)) {
      parts.append("Used by \(owner)")
    } else {
      parts.append("Watching")
    }
    if let host = model.machineName, !host.isEmpty { parts.append(host) }
    if !controlling, let runtime = appleRuntimeLabel(model.status?.device?.runtime) { parts.append(runtime) }
    return parts.joined(separator: " · ")
  }

  private var orbHero: LiveStageOrbHero {
    if model.starting {
      return .primary(title: "Starting…", symbol: "power", busy: true, identifier: "AppleViewer.Start", action: {})
    }
    if model.deviceOff {
      let canStart = model.canStart && model.status?.unavailable == nil
      let reason = model.status?.unavailable ?? "Start the simulator on your Mac."
      if canStart {
        return .primary(
          title: "Start simulator",
          symbol: "play.fill",
          identifier: "AppleViewer.Start",
          hint: "Boots the simulator and opens its screen.",
          action: { Task { await model.startDevice() } }
        )
      }
      return .notice(reason)
    }
    if model.health.offersReconnect {
      return .primary(
        title: "Reconnect",
        symbol: "arrow.clockwise",
        identifier: "AppleViewer.Reconnect",
        hint: "Reconnects to the simulator stream.",
        action: { Task { await model.reconnect() } }
      )
    }
    if controlling {
      let heldByAgent = hold.isHeld
      return .controlling(
        title: heldByAgent ? "Return to agent" : "Stop control",
        symbol: heldByAgent ? "arrow.uturn.backward" : "hand.raised.slash",
        identifier: "AppleViewer.StopControl",
        hint: "Your touches stop going to the simulator.",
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
      identifier: "AppleViewer.TakeControl",
      hint: (waiting ? hold.reason : nil) ?? "Your touches go to the simulator.",
      action: takeOver
    )
  }

  private var orbTiles: [LiveStageOrbTile] {
    let unavailable = model.deviceOff || model.starting
    let rotateBlocked = model.actionBlocker ?? (unavailable ? "\(deviceName) is off." : nil)
    let rotateTile = LiveStageOrbTile(
      id: "rotate",
      title: "Rotate",
      systemImage: "rectangle.landscape.rotate",
      busy: actions.isRunning(.rotate),
      dimmed: rotateBlocked != nil,
      dismissesMenu: false,
      hint: rotateBlocked ?? "Rotates the simulator."
    ) {
      if let rotateBlocked {
        stageTouch.flashHint(rotateBlocked, haptic: .warning)
      } else {
        rotateDevice()
      }
    }
    if controlling, !unavailable {
      return [
        LiveStageOrbTile(id: "home", title: "Home", systemImage: "house") { model.press("home") },
        LiveStageOrbTile(id: "switcher", title: "Switcher", systemImage: "square.on.square") { model.press("app-switcher") },
        LiveStageOrbTile(id: "keyboard", title: "Keyboard", systemImage: "keyboard", isOn: showsKeyboard) {
          showsKeyboard = true
          keyboardFocused = true
        },
        rotateTile,
      ]
    }
    let inspectReason = inspectBlocker
    let logBlocked = model.actionBlocker ?? (unavailable ? "\(deviceName) is off." : nil)
    return [
      LiveStageOrbTile(
        id: "inspect",
        title: "Inspect",
        systemImage: "viewfinder",
        dimmed: inspectReason != nil,
        identifier: "AppleViewer.Inspect",
        hint: inspectReason ?? "Freezes the picture so you can pick an element and add it to the chat."
      ) {
        if canInspect {
          beginInspect()
        } else {
          stageTouch.flashHint(inspectReason ?? "Inspect needs the live picture.", haptic: .warning)
        }
      },
      rotateTile,
      LiveStageOrbTile(
        id: "log",
        title: "App log",
        systemImage: "text.alignleft",
        dimmed: logBlocked != nil,
        hint: logBlocked ?? "View the simulator's app log."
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
    if controlling, presentation.isFullScreen, foldTarget != nil {
      return "Follows this phone"
    }
    if let pose = model.posture?.pose, !pose.isEmpty {
      return pose.capitalized
    }
    return "Open"
  }

  private func rotateDevice() {
    actions.rotate(
      pictureIsWide: model.posture?.pictureIsWide ?? (model.contentPixelSize.width > model.contentPixelSize.height),
      isDuoInnerPanel: model.activeScreenName == "inner"
    )
  }

  private var orbMenuPanel: some View {
    let blocked = model.actionBlocker != nil || model.deviceOff || model.starting
    return LiveStageOrbMenu(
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
      closeID: "AppleViewer.Close",
      onDismiss: { menuOpen = false },
      onClose: close
    ) {
      if model.deviceFolds {
        ADEMenu {
          ForEach(["open", "book", "laptop", "tent", "closed"], id: \.self) { pose in
            let current = model.posture?.pose?.lowercased() == pose
            Button {
              menuOpen = false
              actions.fold(to: pose)
            } label: {
              if current {
                Label(pose.capitalized, systemImage: "checkmark")
              } else {
                Text(pose.capitalized)
              }
            }
          }
        } label: {
          LiveStageOrbRowLabel(
            title: "Fold pose",
            systemImage: "book",
            detail: foldPoseDetail
          )
        }
        .menuOrder(.fixed)
        .disabled(blocked)
        .opacity(blocked ? 0.42 : 1)
        .accessibilityIdentifier("AppleViewer.FoldPose")
      }
      if !comparing {
        LiveStageSourceSwitcherRow(
          kind: .ios,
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

  /// Secondary actions tucked cleanly inside iOS's native stacked `More` menu.
  @ViewBuilder
  private var moreMenu: some View {
    let blocked = model.actionBlocker != nil || model.deviceOff || model.starting
    Section("App") {
      Button("Build & run", systemImage: "hammer") {
        menuOpen = false
        actions.buildAndRun()
      }
      .disabled(model.actionBlocker != nil || model.starting || actions.appIsBusy)
      Button("Relaunch app", systemImage: "arrow.clockwise") {
        menuOpen = false
        actions.relaunch()
      }
      .disabled(blocked || actions.appIsBusy)
      if controlling {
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
      if !controlling, hold.isHeld {
        Button("Return to agent", systemImage: "arrow.uturn.backward") {
          menuOpen = false
          returnToAgent()
        }
        .accessibilityIdentifier("LiveStage.HoldReturnToAgent")
      }
      if controlling {
        ADEMenu {
          Button("Lock", systemImage: "lock") { model.press("lock") }
          Button("Volume up", systemImage: "speaker.wave.2") { model.press("volume-up") }
          Button("Volume down", systemImage: "speaker.wave.1") { model.press("volume-down") }
          Button("Siri", systemImage: "mic") { model.press("siri") }
        } label: {
          Label("Hardware buttons", systemImage: "iphone.gen3")
        }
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
      if syncService.supportsDeviceRecording(.apple, laneId: laneId) {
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
      if let compare, syncService.supportsAndroidDevice(laneId: laneId) {
        Button("Compare with Android", systemImage: "rectangle.split.2x1") {
          menuOpen = false
          compare()
        }
      }
      if model.deviceOff, model.canStart, !model.starting {
        Button("Start simulator", systemImage: "play.fill") {
          menuOpen = false
          Task { await model.startDevice() }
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
///
/// Each sample keeps the time that the screen took it, the lift's included: a
/// flick is the speed of its last few samples.
private struct SimulatorTouchSurface: View {
  let model: AppleDeviceViewerModel
  let rect: CGRect
  let rotation: AppleDisplayRotation
  /// The simulator's display that is on. A gesture stays on the one it began on.
  let panel: String?
  let mark: (CGPoint) -> Void
  @Environment(\.scenePhase) private var scenePhase
  @State private var contacts = Contacts()

  /// How far beside the picture a finger may land and still count as on its
  /// edge: a swipe from the edge of the glass starts on the bezel.
  private static let edgeReach: CGFloat = 22

  private final class Contacts {
    var ids: [Int] = []
    /// Where each finger is, as a fraction of the raw frame.
    var points: [Int: CGPoint] = [:]
    var blocked: Set<Int> = []
  }

  var body: some View {
    MacDesktopTimedTouchSurface { phase, touches in
      switch phase {
      case .began: began(touches)
      case .moved: model.moveTouch(track(touches))
      case .ended: ended(touches)
      case .cancelled:
        finish()
        contacts.blocked.removeAll()
      }
    }
    .onChange(of: panel) { _, _ in finish() }
    .onChange(of: scenePhase) { _, phase in
      if phase != .active {
        finish()
        contacts.blocked.removeAll()
      }
    }
    .onDisappear { finish() }
  }

  private func began(_ touches: [MacDesktopTimedTouch]) {
    for touch in touches {
      if contacts.ids.contains(touch.id) {
        model.moveTouch(track([touch]))
        continue
      }
      guard contacts.blocked.isEmpty, contacts.ids.count < (model.usesMultiTouch ? 2 : 1),
            rect.insetBy(dx: -Self.edgeReach, dy: -Self.edgeReach).contains(touch.location)
      else {
        contacts.blocked.insert(touch.id)
        continue
      }
      contacts.ids.append(touch.id)
      let samples = track([touch])
      if contacts.ids.count == 1, let first = samples.first {
        model.beginTouch(first)
      } else {
        model.moveTouch(samples)
      }
      mark(touch.location)
    }
  }

  private func ended(_ touches: [MacDesktopTimedTouch]) {
    let lifted = Set(touches.map(\.id))
    if !lifted.isDisjoint(with: contacts.ids) {
      model.endTouch(track(touches), cancelled: false)
      forget()
    }
    contacts.blocked.subtract(lifted)
  }

  /// Ends the gesture where it is, without a tap or a flick.
  private func finish() {
    if let sample = sample(at: ProcessInfo.processInfo.systemUptime) {
      model.endTouch([sample], cancelled: true)
    }
    forget()
  }

  private func forget() {
    contacts.blocked.formUnion(contacts.ids)
    contacts.ids.removeAll()
    contacts.points.removeAll()
  }

  /// Moves the fingers through `touches`, oldest first. Two fingers that the
  /// screen took at the same moment make one sample.
  private func track(_ touches: [MacDesktopTimedTouch]) -> [AppleLiveTouchSample] {
    var samples: [AppleLiveTouchSample] = []
    for touch in touches where contacts.ids.contains(touch.id) {
      guard let point = AppleDeviceTouchMapping.frameFraction(of: touch.location, in: rect, rotation: rotation) else { continue }
      contacts.points[touch.id] = point
      guard let next = sample(at: touch.timestamp) else { continue }
      if samples.last?.at == next.at { samples.removeLast() }
      samples.append(next)
    }
    return samples
  }

  private func sample(at time: TimeInterval) -> AppleLiveTouchSample? {
    let points = contacts.ids.compactMap { contacts.points[$0] }
    guard let first = points.first else { return nil }
    return AppleLiveTouchSample(at: time, first: first, second: points.count == 2 ? points[1] : nil)
  }
}
