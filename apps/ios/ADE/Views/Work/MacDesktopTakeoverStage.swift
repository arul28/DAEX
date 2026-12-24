import SwiftUI
import UIKit

// The lane screen's takeover surface on the phone: the picture, zoomable in
// every mode, and below it (or beside it, or across the Duo's fold) the deck:
// a precision trackpad with its two buttons, keys, modifiers, shortcuts and
// the phone's keyboard. The rules are `MacDesktopInput.swift`.

// MARK: - The stage

/// The picture and, while this phone holds the screen, the deck.
///
/// Watching, the picture zooms (pinch, pan, double-tap) and a tap opens the
/// menu, as before. Taking over keeps the zoom: two fingers on the picture
/// still pinch and pan, and every touch maps through the zoom to the point
/// the person sees. In Trackpad mode one finger on the picture pans it and a
/// tap puts the pointer there; in Touch mode the finger is the pointer, a
/// hold right-clicks. The pointer's mark follows the trackpad, and a zoomed
/// picture pans to keep it in view.
///
/// A lost lease (renew refused, input refused, Return to agent, the app
/// leaving the foreground, the connection dropping) takes the deck away and
/// drops whatever was queued.
struct MacDesktopTakeoverStage<ControlHalfHeader: View, WatchingControlHalf: View>: View {
  let laneId: String
  let display: WorkToolsMacDesktopDisplay
  @ObservedObject var session: MacDesktopLiveSession
  @ObservedObject var lease: MacDesktopControlHolder
  let family: MacDesktopHostFamily
  @Binding var inputMode: MacDesktopInputMode
  var cornerRadius: CGFloat
  /// What the deck keeps clear of (notch, home indicator, the pane's system
  /// edge), in the window's orientation. The stage above ignores the safe
  /// area, so the viewer passes it; nil reads this view's own.
  var insets: EdgeInsets?
  /// Trailing safe-area clearance (only when no outer vertical rail owns it).
  var trailingDeckSafeInset: CGFloat = 0
  /// True on Duo when the right vertical rail hosts Touch↔Trackpad, Keyboard &
  /// Shortcuts so flat Touch mode gives 100% full-height picture with zero dock.
  var hidesTouchDock: Bool = false
  /// True when the Duo right vertical rail hosts Keyboard & Hide controls.
  var railHandlesChrome: Bool = false
  var externalKeyboardOn: Binding<Bool>? = nil
  var externalDeckHidden: Binding<Bool>? = nil
  var externalShortcutsOpen: Binding<Bool>? = nil
  var showsControlHalfWhenWatching: Bool = false
  var onTap: () -> Void
  @ViewBuilder var controlHalfHeader: () -> ControlHalfHeader
  @ViewBuilder var watchingControlHalf: () -> WatchingControlHalf
  #if DEBUG
  var previewControlling: Bool?
  var previewHeading: String = "Lane screen"

  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    trailingDeckSafeInset: CGFloat = 0,
    hidesTouchDock: Bool = false,
    railHandlesChrome: Bool = false,
    externalKeyboardOn: Binding<Bool>? = nil,
    externalDeckHidden: Binding<Bool>? = nil,
    externalShortcutsOpen: Binding<Bool>? = nil,
    showsControlHalfWhenWatching: Bool = false,
    onTap: @escaping () -> Void,
    previewControlling: Bool? = nil,
    previewHeading: String = "Lane screen",
    @ViewBuilder controlHalfHeader: @escaping () -> ControlHalfHeader,
    @ViewBuilder watchingControlHalf: @escaping () -> WatchingControlHalf
  ) {
    self.laneId = laneId
    self.display = display
    self._session = ObservedObject(wrappedValue: session)
    self._lease = ObservedObject(wrappedValue: lease)
    self.family = family
    self._inputMode = inputMode
    self.cornerRadius = cornerRadius
    self.insets = insets
    self.trailingDeckSafeInset = trailingDeckSafeInset
    self.hidesTouchDock = hidesTouchDock
    self.railHandlesChrome = railHandlesChrome
    self.externalKeyboardOn = externalKeyboardOn
    self.externalDeckHidden = externalDeckHidden
    self.externalShortcutsOpen = externalShortcutsOpen
    self.showsControlHalfWhenWatching = showsControlHalfWhenWatching
    self.onTap = onTap
    self.previewControlling = previewControlling
    self.previewHeading = previewHeading
    self.controlHalfHeader = controlHalfHeader
    self.watchingControlHalf = watchingControlHalf
  }
  #else
  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    trailingDeckSafeInset: CGFloat = 0,
    hidesTouchDock: Bool = false,
    railHandlesChrome: Bool = false,
    externalKeyboardOn: Binding<Bool>? = nil,
    externalDeckHidden: Binding<Bool>? = nil,
    externalShortcutsOpen: Binding<Bool>? = nil,
    showsControlHalfWhenWatching: Bool = false,
    onTap: @escaping () -> Void,
    @ViewBuilder controlHalfHeader: @escaping () -> ControlHalfHeader,
    @ViewBuilder watchingControlHalf: @escaping () -> WatchingControlHalf
  ) {
    self.laneId = laneId
    self.display = display
    self._session = ObservedObject(wrappedValue: session)
    self._lease = ObservedObject(wrappedValue: lease)
    self.family = family
    self._inputMode = inputMode
    self.cornerRadius = cornerRadius
    self.insets = insets
    self.trailingDeckSafeInset = trailingDeckSafeInset
    self.hidesTouchDock = hidesTouchDock
    self.railHandlesChrome = railHandlesChrome
    self.externalKeyboardOn = externalKeyboardOn
    self.externalDeckHidden = externalDeckHidden
    self.externalShortcutsOpen = externalShortcutsOpen
    self.showsControlHalfWhenWatching = showsControlHalfWhenWatching
    self.onTap = onTap
    self.controlHalfHeader = controlHalfHeader
    self.watchingControlHalf = watchingControlHalf
  }
  #endif

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.duoLayout) private var duo
  @Environment(\.liveStagePictureTurned) private var turned
  @SavedSetting(MacDesktopPointerSpeed.storageKey) private var speedRaw = MacDesktopPointerSpeed.normal.rawValue

  @StateObject private var input = MacDesktopTakeoverInput()
  @State private var zoom = MacDesktopZoom.identity
  @State private var box: CGSize = .zero
  @State private var region: CGSize = .zero
  @State private var keyboardOn = false
  @State private var deckHidden = false
  @State private var shortcutsOpen = false
  @State private var composingText = false
  @State private var controlEntryFlash = false
  @State private var flashTask: Task<Void, Never>?
  @State private var pictureTouch = MacDesktopPictureTouchState()
  @FocusState private var hardwareFocus: Bool

  private var keyboardBinding: Binding<Bool> { externalKeyboardOn ?? $keyboardOn }
  private var deckHiddenBinding: Binding<Bool> { externalDeckHidden ?? $deckHidden }
  private var shortcutsBinding: Binding<Bool> { externalShortcutsOpen ?? $shortcutsOpen }
  private var isKeyboardOn: Bool { keyboardBinding.wrappedValue }
  private var isDeckHidden: Bool { deckHiddenBinding.wrappedValue }

  private var controlling: Bool {
    #if DEBUG
    if let previewControlling { return previewControlling }
    #endif
    return lease.controlling && (lease.machineDesktop == nil || session.phase == .live)
  }

  /// A keyboard's keys go to the computer, but not while the phone's own
  /// keyboard or the Send text field takes them.
  private var takesHardwareKeys: Bool { controlling && !isKeyboardOn && !composingText }

  private var isPreview: Bool {
    #if DEBUG
    previewControlling != nil
    #else
    false
    #endif
  }

  /// The insets in the stage's own frame. A picture turned a quarter
  /// (clockwise) has its top along the window's trailing edge.
  private func stageInsets(_ proxy: GeometryProxy) -> EdgeInsets {
    var window = insets ?? proxy.safeAreaInsets
    if isKeyboardOn { window.bottom = 0 }
    guard turned else { return window }
    return EdgeInsets(top: window.trailing, leading: window.top, bottom: window.leading, trailing: window.bottom)
  }
  private var speed: MacDesktopPointerSpeed { MacDesktopPointerSpeed(rawValue: speedRaw) ?? .normal }
  private var geometry: MacDesktopDisplayGeometry? { macDesktopDisplayGeometry(display) }
  private var mapping: MacDesktopZoomMapping { MacDesktopZoomMapping(region: region, box: box, zoom: zoom) }
  private static var settle: Animation { .spring(response: 0.30, dampingFraction: 0.88) }

  var body: some View {
    GeometryReader { proxy in
      let insets = stageInsets(proxy)
      let hasFold = !turned && duo.fold.frame != nil
      let keepsFoldHalf = showsControlHalfWhenWatching && hasFold
      let showsDeckRegion = (controlling && (!isDeckHidden || keepsFoldHalf)) || keepsFoldHalf
      let usesSafeBounds = controlling || showsDeckRegion
      let safe = CGSize(
        width: max(0, proxy.size.width - (usesSafeBounds ? insets.leading + insets.trailing : 0)),
        height: max(0, proxy.size.height - (usesSafeBounds ? insets.top + insets.bottom : 0))
      )
      let layout = MacDesktopDeckLayout.make(
        container: usesSafeBounds ? safe : proxy.size,
        aspect: session.aspectRatio,
        showsDeck: showsDeckRegion,
        wantsTrackpad: inputMode == .trackpad,
        keyboardUp: isKeyboardOn,
        fold: localFold(proxy, insets: usesSafeBounds ? insets : EdgeInsets()),
        trailingInset: trailingDeckSafeInset,
        hidesTouchDock: hidesTouchDock
      )
      let origin = usesSafeBounds ? CGPoint(x: insets.leading, y: insets.top) : .zero
      let pictureTrailingInset: CGFloat = (layout.placement != .trailing && !layout.isLaptopFold) ? trailingDeckSafeInset : 0
      let pictureSize = CGSize(
        width: max(0, layout.picture.width - pictureTrailingInset),
        height: layout.picture.height
      )
      let embedsLaptopHeader = layout.isLaptopFold && controlling && !layout.compact && layout.deck.width >= 460
      ZStack(alignment: .topLeading) {
        pictureRegion(size: pictureSize)
          .offset(x: origin.x + layout.picture.minX, y: origin.y + layout.picture.minY)
        if layout.placement != .none {
          VStack(spacing: 0) {
            if !embedsLaptopHeader && !railHandlesChrome && (layout.isFoldSplit || (showsControlHalfWhenWatching && hasFold)) {
              controlHalfHeader()
            }
            if controlling {
              MacDesktopInputDeck(
                input: input,
                family: family,
                inputMode: $inputMode,
                speed: Binding(get: { speed }, set: { speedRaw = $0.rawValue }),
                keyboardOn: keyboardBinding,
                compact: layout.compact,
                isTouchBar: layout.isTouchBar,
                trailing: layout.placement == .trailing,
                laptopSplit: layout.isLaptopFold,
                bookFold: layout.isBookFold,
                railHandlesChrome: railHandlesChrome,
                trailingContentInset: layout.placement == .trailing ? trailingDeckSafeInset : 0,
                laptopRightHeader: embedsLaptopHeader ? AnyView(controlHalfHeader()) : nil,
                onOpenShortcuts: { shortcutsBinding.wrappedValue = true },
                onSendText: { keyboardBinding.wrappedValue = false; composingText = true },
                onHide: (layout.isFoldSplit || railHandlesChrome) ? nil : { withAnimation(Self.settle) { deckHiddenBinding.wrappedValue = true } }
              )
              .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if layout.isFoldSplit {
              watchingControlHalf()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
          }
          .frame(width: layout.deck.width, height: layout.deck.height, alignment: .top)
          .offset(x: origin.x + layout.deck.minX, y: origin.y + layout.deck.minY)
        }
        if controlling, isDeckHidden, !layout.isFoldSplit, !railHandlesChrome {
          deckRestoreButton
            .frame(width: safe.width, alignment: .center)
            .offset(x: origin.x, y: origin.y + max(0, safe.height - 48))
        }
      }
      .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
    }
    .sheet(isPresented: $composingText) {
      DesktopTextSheet { text in
        guard controlling else { return }
        input.latched = []
        input.send(.type(text))
      }
      .presentationDetents([.medium, .large])
    }
    .sheet(isPresented: shortcutsBinding) {
      MacDesktopShortcutsSheet(
        family: family,
        latched: input.latched,
        onToggleModifier: { input.toggle($0) },
        onKey: { input.key($0) },
        onRepeatKey: { input.repeatKey($0) },
        onShortcut: { shortcut in
          input.shortcut(shortcut)
          shortcutsBinding.wrappedValue = false
        },
        onSendText: {
          shortcutsBinding.wrappedValue = false
          keyboardBinding.wrappedValue = false
          composingText = true
        }
      )
      .disabled(!controlling)
      .presentationDetents([.medium, .large])
    }
    .background {
      MacDesktopKeyCapture(
        wantsKeyboard: controlling && isKeyboardOn,
        onText: { input.type($0) },
        onKey: { name, modifiers in input.key(name, extra: modifiers) },
        onEscape: { returnNow() },
        onFocusChange: { focused in if !focused, isKeyboardOn { keyboardBinding.wrappedValue = false } }
      )
      .frame(width: 1, height: 1)
      .opacity(0.01)
      .accessibilityHidden(true)
    }
    .focusable(takesHardwareKeys)
    .focusEffectDisabled()
    .focused($hardwareFocus)
    .onKeyPress(phases: [.down, .repeat]) { press in hardwareKey(press) }
    .onAppear { configure() }
    .onChange(of: display) { _, _ in input.display = geometry }
    .onChange(of: speedRaw) { _, _ in input.speedMultiplier = speed.multiplier }
    .onChange(of: zoom.scale) { _, scale in input.zoomScale = scale }
    .onChange(of: takesHardwareKeys) { _, takes in hardwareFocus = takes }
    .onChange(of: controlling) { _, next in controlChanged(next) }
    .onChange(of: inputMode) { _, _ in
      pictureTouch.resetGesture()
      if input.isPressing { input.pressCancelled() }
    }
    .task(id: lease.holderId) {
      guard !isPreview else { return }
      await lease.heartbeat(laneId: laneId, using: syncService)
    }
    .onDisappear {
      flashTask?.cancel()
      flashTask = nil
      input.onPointerMoved = nil
      pictureTouch.resetGesture()
      releaseNow()
    }
    .onChange(of: scenePhase) { _, phase in
      switch phase {
      case .background:
        releaseNow()
      case .inactive:
        // Keep the control lease alive across brief `.inactive` transitions
        // (Duo fold/unfold, Control Center, system sheets), but immediately
        // cancel gestures and lift any held mouse button so nothing sticks.
        pictureTouch.resetGesture()
        input.cancelActiveInput()
      case .active:
        break
      @unknown default:
        pictureTouch.resetGesture()
        input.cancelActiveInput()
      }
    }
    .onChange(of: syncService.isLaneMachineConnected(laneId: laneId)) { _, connected in
      guard !isPreview, lease.machineDesktop == nil else { return }
      if !connected { releaseNow() }
    }
  }

  // MARK: Picture

  private func pictureRegion(size: CGSize) -> some View {
    ZStack {
      picture
      .background(
        GeometryReader { proxy in
          Color.clear
            .onAppear { if box != proxy.size { box = proxy.size } }
            .onChange(of: proxy.size) { _, next in if box != next { box = next } }
        }
      )
      .livePictureZoom(enabled: !controlling, zoom: $zoom, resetsWhenDisabled: false, onTap: onTap)
    }
    .frame(width: size.width, height: size.height)
    .environment(\.livePictureViewport, size)
    .clipped()
    .overlay {
      if controlling {
        MacDesktopTouchSurface(
          onBegan: { pictureBegan($0, at: $1) },
          onMoved: { pictureMoved($0, at: $1) },
          onEnded: { pictureEnded($0, at: $1) },
          onCancelled: { pictureCancelled() },
          onModifiers: { input.hardwareModifiers = macDesktopWireModifiers($0) }
        )
        .accessibilityLabel(inputMode == .touch
          ? "This lane's screen. Your finger is the pointer."
          : "This lane's screen. Pinch to zoom, tap to put the pointer there.")
      }
    }
    .overlay {
      if controlling, inputMode == .trackpad, let geometry {
        MacDesktopPointerMarkView(mark: input.mark, mapping: mapping, display: geometry, dragging: input.dragging)
          .allowsHitTesting(false)
      }
    }
    .overlay {
      if controlEntryFlash {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .strokeBorder(ADEColor.accent.opacity(0.45), lineWidth: 2)
          .allowsHitTesting(false)
          .transition(.opacity)
      }
    }
    .onAppear { if region != size { region = size } }
    .onChange(of: size) { _, next in if region != next { region = next } }
  }

  @ViewBuilder
  private var picture: some View {
    #if DEBUG
    if isPreview {
      MacDesktopPreviewPicture(heading: previewHeading)
        .frame(maxWidth: .infinity)
        .aspectRatio(session.aspectRatio, contentMode: .fit)
        .liveStageReportsAspect(session.aspectRatio)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    } else {
      livePicture
    }
    #else
    livePicture
    #endif
  }

  private var livePicture: some View {
    MacDesktopLivePicture(
      session: session,
      placeholder: nil,
      showsWaitingStatus: false,
      cornerRadius: cornerRadius
    )
  }

  private var deckRestoreButton: some View {
    Button {
      ADEHaptics.light()
      withAnimation(Self.settle) { deckHiddenBinding.wrappedValue = false }
    } label: {
      HStack(spacing: 6) {
        Image(systemName: "rectangle.bottomhalf.inset.filled")
          .font(.system(size: 13, weight: .semibold))
        Text("Show controls")
          .font(.caption.weight(.semibold))
      }
      .foregroundStyle(.white)
      .padding(.horizontal, 14)
      .frame(height: 36)
      .background(.ultraThinMaterial, in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(0.16), lineWidth: 0.75))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Show controls")
    .accessibilityIdentifier("MacDesktopStage.ShowControls")
  }

  /// The Duo's fold in this view's own space, or nil (no fold, or the
  /// picture is drawn a quarter turn round and the fold runs the other way).
  private func localFold(_ proxy: GeometryProxy, insets: EdgeInsets) -> CGRect? {
    guard !turned, let fold = duo.fold.frame else { return nil }
    let frame = proxy.frame(in: .global)
    return fold.offsetBy(dx: -frame.minX - insets.leading, dy: -frame.minY - insets.top)
  }

  // MARK: Lifecycle

  private func configure() {
    input.display = geometry
    input.speedMultiplier = speed.multiplier
    input.zoomScale = zoom.scale
    #if DEBUG
    if isPreview {
      input.configure(laneId: laneId, holder: lease) { _, _ in }
    } else {
      configureLiveInput()
    }
    #else
    configureLiveInput()
    #endif
    input.onPointerMoved = { [weak input] point in
      guard let input, let display = input.display else { return }
      followPointer(point, display: display)
    }
    if controlling { controlChanged(true) }
  }

  private func configureLiveInput() {
    let machineDesktop = lease.machineDesktop
    input.configure(laneId: laneId, holder: lease) { [weak session] lane, call in
      let service = SyncMenuSafePublisher.shared.service
      if let machineDesktop {
        // A menu action or queued key can race the SwiftUI phase update.
        // Allow only cleanup while the picture is unavailable.
        let kind = call["kind"] as? String
        guard session?.phase == .live || kind == "mouseUp" || kind == "releaseInput" else { return }
        try await machineDesktop.input(call, using: service)
      } else {
        try await service.macDesktopInput(laneId: lane, call: call)
      }
    }
  }

  private func controlChanged(_ next: Bool) {
    pictureTouch.resetGesture()
    flashTask?.cancel()
    flashTask = nil
    if next {
      input.display = geometry
      input.begin()
      deckHiddenBinding.wrappedValue = false
      hardwareFocus = true
      withAnimation(.easeIn(duration: 0.12)) { controlEntryFlash = true }
      flashTask = Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(600))
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.25)) { controlEntryFlash = false }
      }
    } else {
      controlEntryFlash = false
      if lease.machineDesktop != nil && lease.controlling {
        // Keep the heartbeat alive through an encoder restart, but lift
        // held buttons and suspend input until the next visible frame.
        input.suspendInput()
      } else {
        input.reset()
      }
      keyboardBinding.wrappedValue = false
      shortcutsBinding.wrappedValue = false
      composingText = false
      hardwareFocus = false
    }
  }

  private func returnNow() {
    releaseNow()
    lease.onReturn?()
  }

  private func releaseNow() {
    input.reset()
    guard !isPreview else { return }
    lease.release(laneId: laneId, using: syncService)
  }

  private func followPointer(_ point: MacDesktopPoint, display: MacDesktopDisplayGeometry) {
    guard zoom.isZoomed, let spot = mapping.regionPoint(fromDisplayLocal: point, display: display) else { return }
    let next = mapping.following(regionPoint: spot)
    if next != zoom { zoom = next }
  }

  // MARK: Hardware keyboard

  private func hardwareKey(_ press: KeyPress) -> KeyPress.Result {
    guard takesHardwareKeys else { return .ignored }
    if press.key == .escape {
      returnNow()
      return .handled
    }
    // A held key's repeat waits for nothing: while earlier input is still
    // going out it is skipped, so a slow link does not keep acting after
    // the key comes up. The first press always goes.
    if press.phase == .repeat, input.isBusy { return .handled }
    var modifiers: [String] = []
    if press.modifiers.contains(.command) { modifiers.append("cmd") }
    if press.modifiers.contains(.shift) { modifiers.append("shift") }
    if press.modifiers.contains(.option) { modifiers.append("option") }
    if press.modifiers.contains(.control) { modifiers.append("control") }
    let chord = modifiers.contains("cmd") || modifiers.contains("control") || modifiers.contains("option")
    if let named = macDesktopNamedKey(press.key) {
      input.key(named, extra: modifiers)
      return .handled
    }
    let characters = press.characters
    guard !characters.isEmpty else { return .ignored }
    if chord {
      guard characters.count == 1 else { return .ignored }
      input.key(characters.lowercased(), extra: modifiers)
    } else {
      input.type(characters)
    }
    return .handled
  }

  // MARK: Picture touches

  private func pictureBegan(_ samples: [MacDesktopTouchSample], at time: TimeInterval) {
    let state = pictureTouch
    let first = state.touches.isEmpty
    for sample in samples { state.touches[sample.id] = sample.location }
    if first {
      state.startedAt = time
      state.start = samples.first?.location ?? .zero
      state.travel = 0
      state.multi = false
      state.longPressFired = false
      state.panZoom = zoom
    }
    if state.touches.count >= 2 {
      if !state.multi {
        state.multi = true
        state.longPress?.cancel()
        // A second finger makes it a pinch: a press under way comes up.
        if input.isPressing { input.pressCancelled() }
      }
      basePinch()
      return
    }
    guard first, inputMode == .touch, let geometry else { return }
    let point = mapping.displayPoint(fromRegion: state.start, display: geometry)
    state.pressFrom = point
    state.lastPoint = point
    guard let point else { return }
    input.send(.move(point))
    state.longPress = Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(520))
      guard !Task.isCancelled, !state.multi, state.travel < MacDesktopTrackpadInterpreter.tapSlop, !state.touches.isEmpty else { return }
      state.longPressFired = true
      ADEHaptics.medium()
      input.send(.press(point, button: "right", count: 1))
    }
  }

  private func basePinch() {
    let state = pictureTouch
    let pair = state.touches.keys.sorted().prefix(2).compactMap { state.touches[$0] }
    guard pair.count == 2 else { return }
    state.pinchZoom = zoom
    state.pinchDistance = max(hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y), 1)
    state.pinchCentroid = CGPoint(x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2)
  }

  private func pictureMoved(_ samples: [MacDesktopTouchSample], at time: TimeInterval) {
    let state = pictureTouch
    for sample in samples {
      guard let previous = state.touches[sample.id] else { continue }
      state.travel += hypot(sample.location.x - previous.x, sample.location.y - previous.y)
      state.touches[sample.id] = sample.location
    }
    if state.multi {
      guard state.touches.count >= 2 else { return }
      let pair = state.touches.keys.sorted().prefix(2).compactMap { state.touches[$0] }
      guard pair.count == 2 else { return }
      let distance = max(hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y), 1)
      let centroid = CGPoint(x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2)
      let boxOrigin = CGPoint(x: (region.width - box.width) / 2, y: (region.height - box.height) / 2)
      let anchor = CGPoint(x: state.pinchCentroid.x - boxOrigin.x, y: state.pinchCentroid.y - boxOrigin.y)
      let scaled = state.pinchZoom.magnified(by: distance / state.pinchDistance, around: anchor, in: box, viewport: region)
      let moved = CGSize(
        width: scaled.offset.width + centroid.x - state.pinchCentroid.x,
        height: scaled.offset.height + centroid.y - state.pinchCentroid.y
      )
      zoom = MacDesktopZoom(
        scale: scaled.scale,
        offset: MacDesktopZoom.clampOffset(moved, scale: scaled.scale, in: box, viewport: region)
      )
      return
    }
    guard let location = samples.first?.location else { return }
    switch inputMode {
    case .touch:
      if state.travel > MacDesktopTrackpadInterpreter.tapSlop { state.longPress?.cancel() }
      guard !state.longPressFired, let geometry,
            let point = mapping.displayPoint(fromRegion: location, display: geometry) else { return }
      state.lastPoint = point
      // Past the tap slop the finger is dragging: the button goes down where
      // it landed, and every move after drags (held on hosts that can).
      if !input.isPressing, state.travel > MacDesktopTrackpadInterpreter.tapSlop, let from = state.pressFrom {
        guard !state.dragStarted else { return }
        state.dragStarted = true
        input.pressBegan(atGlobal: from)
      }
      if input.isPressing {
        input.pressMoved(toGlobal: point)
      } else if !state.dragStarted {
        input.send(.move(point))
      }
    case .trackpad:
      guard state.travel > MacDesktopTrackpadInterpreter.tapSlop, state.panZoom.isZoomed else { return }
      zoom = state.panZoom.panned(
        by: CGSize(width: location.x - state.start.x, height: location.y - state.start.y),
        in: box,
        viewport: region
      )
    }
  }

  private func pictureEnded(_ ids: [Int], at time: TimeInterval) {
    let state = pictureTouch
    let ending = ids.compactMap { state.touches[$0] }.first
    for id in ids { state.touches.removeValue(forKey: id) }
    if state.multi, state.touches.count >= 2 {
      basePinch()
      return
    }
    guard state.touches.isEmpty else { return }
    defer { state.resetGesture() }
    if state.multi {
      withAnimation(Self.settle) { zoom = zoom.settled(in: box, viewport: region) }
      return
    }
    let location = ending ?? state.start
    let tapped = state.travel <= MacDesktopTrackpadInterpreter.tapSlop
      && time - state.startedAt <= MacDesktopTrackpadInterpreter.tapDuration * 1.6
    let double = tapped && state.lastTap.map {
      time - $0.time <= MacDesktopTrackpadInterpreter.doubleTapGap
        && hypot($0.location.x - location.x, $0.location.y - location.y) <= MacDesktopTrackpadInterpreter.doubleTapDistance
    } == true
    switch inputMode {
    case .touch:
      guard !state.longPressFired, let geometry else { return }
      guard let point = mapping.displayPoint(fromRegion: location, display: geometry) ?? state.lastPoint else {
        if input.isPressing { input.pressCancelled() }
        return
      }
      if input.isPressing {
        input.pressEnded(atGlobal: point)
      } else if !state.dragStarted, state.pressFrom != nil {
        input.click(atGlobal: point, button: "left", count: 1)
      }
    case .trackpad:
      guard tapped else { return }
      if double {
        state.lastTap = nil
        let boxOrigin = CGPoint(x: (region.width - box.width) / 2, y: (region.height - box.height) / 2)
        let at = CGPoint(x: location.x - boxOrigin.x, y: location.y - boxOrigin.y)
        withAnimation(Self.settle) { zoom = zoom.toggled(at: at, in: box, viewport: region) }
      } else {
        state.lastTap = (time, location)
        if let geometry, let point = mapping.displayPoint(fromRegion: location, display: geometry) {
          ADEHaptics.light()
          input.place(atGlobal: point)
        }
      }
    }
  }

  private func pictureCancelled() {
    let wasPinching = pictureTouch.multi
    pictureTouch.resetGesture()
    if inputMode == .touch, input.isPressing { input.pressCancelled() }
    if wasPinching {
      withAnimation(Self.settle) { zoom = zoom.settled(in: box, viewport: region) }
    }
  }
}

extension MacDesktopTakeoverStage where ControlHalfHeader == EmptyView, WatchingControlHalf == EmptyView {
  #if DEBUG
  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    onTap: @escaping () -> Void,
    previewControlling: Bool? = nil,
    previewHeading: String = "Lane screen"
  ) {
    self.init(
      laneId: laneId,
      display: display,
      session: session,
      lease: lease,
      family: family,
      inputMode: inputMode,
      cornerRadius: cornerRadius,
      insets: insets,
      showsControlHalfWhenWatching: false,
      onTap: onTap,
      previewControlling: previewControlling,
      previewHeading: previewHeading,
      controlHalfHeader: { EmptyView() },
      watchingControlHalf: { EmptyView() }
    )
  }
  #else
  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    onTap: @escaping () -> Void
  ) {
    self.init(
      laneId: laneId,
      display: display,
      session: session,
      lease: lease,
      family: family,
      inputMode: inputMode,
      cornerRadius: cornerRadius,
      insets: insets,
      showsControlHalfWhenWatching: false,
      onTap: onTap,
      controlHalfHeader: { EmptyView() },
      watchingControlHalf: { EmptyView() }
    )
  }
  #endif
}

// MARK: - Deck layout

/// Where the picture and the deck go on the stage while this phone has the
/// screen.
///
/// Full uncropped picture comes first:
/// - Duo laptop fold: picture takes the full top half, deck takes the bottom.
/// - Duo book fold: picture takes the full left page, deck takes the right.
/// - Flat Touch mode (keyboard hidden): full uncropped picture above one slim
///   52 pt bottom Touch bar (labeled Touch | Trackpad, Shortcuts, Keyboard).
/// - Flat Landscape Trackpad: ~2/3 picture on the leading side, ~1/3 tall
///   trackpad column on the trailing side.
/// - Portrait Trackpad: full-width uncropped picture first, tall capped
///   trackpad deck below.
struct MacDesktopDeckLayout: Equatable {
  enum Placement: Equatable { case none, below, trailing }

  var picture: CGRect
  var deck: CGRect
  var placement: Placement
  /// Keys / bar only, no trackpad.
  var compact: Bool
  /// Slim single-row Touch dock (direct touch on picture + labeled switch + keyboard).
  var isTouchBar: Bool = false
  /// Horizontal fold split (picture on top half, deck on bottom half).
  var isLaptopFold: Bool = false
  /// Vertical fold split (picture on left page, deck on right page).
  var isBookFold: Bool = false

  var isFoldSplit: Bool { isLaptopFold || isBookFold }

  static let touchBarHeight: CGFloat = 52
  static let fullDeckMinHeight: CGFloat = 256
  static let fullDeckMaxHeight: CGFloat = 372
  static let compactDeckHeight: CGFloat = 126
  static let trailingMinWidth: CGFloat = 228
  static let trailingMaxWidth: CGFloat = 336
  /// The picture keeps at least this share of the stage's height in portrait.
  static let pictureMinShare: CGFloat = 0.40

  static func make(
    container: CGSize,
    aspect: CGFloat,
    showsDeck: Bool,
    wantsTrackpad: Bool,
    keyboardUp: Bool,
    fold: CGRect?,
    trailingInset: CGFloat = 0,
    hidesTouchDock: Bool = false
  ) -> MacDesktopDeckLayout {
    let whole = CGRect(origin: .zero, size: container)
    guard showsDeck, container.width > 0, container.height > 0 else {
      return MacDesktopDeckLayout(picture: whole, deck: .zero, placement: .none, compact: true)
    }
    let ratio = aspect.isFinite && aspect > 0 ? aspect : 16.0 / 10.0
    let compact = keyboardUp || !wantsTrackpad

    if let fold, fold.intersects(whole) {
      // The division is a bend in one continuous panel. Meet at its
      // midpoint instead of reserving the entire bend as a black gutter.
      let splitX = fold.midX.rounded()
      // In laptop mode the picture can finish just above the bend. Give
      // both columns the same top edge directly under the picture.
      let idealHeight = ceil(container.width / ratio)
      let splitY = min(fold.midY.rounded(), max(fold.minY - fold.height, idealHeight))
      let bottomHeight = container.height - splitY
      if fold.width >= fold.height, fold.minY > 120,
         container.height - fold.maxY >= (keyboardUp ? 84 : compactDeckHeight) {
        return MacDesktopDeckLayout(
          picture: CGRect(x: 0, y: 0, width: container.width, height: splitY),
          deck: CGRect(x: 0, y: splitY, width: container.width, height: bottomHeight),
          placement: .below,
          compact: compact || bottomHeight < 210,
          isLaptopFold: true
        )
      }
      if !keyboardUp, fold.height > fold.width, fold.minX > 160,
         container.width - fold.maxX > trailingMinWidth {
        return MacDesktopDeckLayout(
          picture: CGRect(x: 0, y: 0, width: splitX, height: container.height),
          deck: CGRect(x: splitX, y: 0, width: container.width - splitX, height: container.height),
          placement: .trailing,
          compact: compact,
          isBookFold: true
        )
      }
    }

    let below: (CGFloat, Bool) -> MacDesktopDeckLayout = { height, touchBar in
      let clamped = max(0, min(height, container.height))
      return MacDesktopDeckLayout(
        picture: CGRect(x: 0, y: 0, width: container.width, height: container.height - clamped),
        deck: CGRect(x: 0, y: container.height - clamped, width: container.width, height: clamped),
        placement: .below,
        compact: touchBar || compact || clamped < fullDeckMinHeight,
        isTouchBar: touchBar
      )
    }

    if keyboardUp {
      return below(min(compactDeckHeight, container.height * (1 - pictureMinShare)), false)
    }

    if !wantsTrackpad {
      if hidesTouchDock {
        return MacDesktopDeckLayout(picture: whole, deck: .zero, placement: .none, compact: true)
      }
      return below(min(touchBarHeight, container.height * 0.25), true)
    }

    let trailing: () -> MacDesktopDeckLayout = {
      let usableWidth = max(0, container.width - trailingInset)
      let maxShareWidth = (usableWidth * 0.37).rounded()
      let desired = (usableWidth * 0.34).rounded()
      let minWidth = min(trailingMinWidth, maxShareWidth)
      let contentWidth = min(max(desired, minWidth), trailingMaxWidth, maxShareWidth)
      let totalDeckWidth = min(contentWidth + trailingInset, container.width * 0.44)
      return MacDesktopDeckLayout(
        picture: CGRect(x: 0, y: 0, width: container.width - totalDeckWidth, height: container.height),
        deck: CGRect(x: container.width - totalDeckWidth, y: 0, width: totalDeckWidth, height: container.height),
        placement: .trailing,
        compact: false
      )
    }

    if container.width > container.height * 1.12 {
      return trailing()
    }

    let fullWidthPictureHeight = container.width / ratio
    let roomBelow = container.height - fullWidthPictureHeight
    let maxBelowHeight = container.height * (1 - pictureMinShare)
    if roomBelow >= fullDeckMinHeight {
      // With the mode controls in the rail, let the pad fill the rest
      // of the cover instead of centring the image in a padded box.
      if hidesTouchDock { return below(roomBelow, false) }
      return below(min(roomBelow, fullDeckMaxHeight, maxBelowHeight), false)
    }
    if container.width >= 560 {
      return trailing()
    }
    return below(min(fullDeckMinHeight, maxBelowHeight), false)
  }
}

// MARK: - Pointer mark, send text & hardware key helpers

func macDesktopNamedKey(_ key: KeyEquivalent) -> String? {
  switch key {
  case .return: return "return"
  case .tab: return "tab"
  case .delete: return "backspace"
  case .deleteForward: return "forwarddelete"
  case .space: return "space"
  case .leftArrow: return "left"
  case .rightArrow: return "right"
  case .upArrow: return "up"
  case .downArrow: return "down"
  case .home: return "home"
  case .end: return "end"
  case .pageUp: return "pageup"
  case .pageDown: return "pagedown"
  default: return nil
  }
}

struct MacDesktopPointerMarkView: View {
  @ObservedObject var mark: MacDesktopPointerMark
  let mapping: MacDesktopZoomMapping
  let display: MacDesktopDisplayGeometry
  let dragging: Bool

  var body: some View {
    GeometryReader { _ in
      if let cursor = mark.cursor, let spot = mapping.regionPoint(fromDisplayLocal: cursor, display: display) {
        ZStack {
          Circle().fill((dragging ? ADEColor.warning : Color.white).opacity(0.18)).frame(width: 26, height: 26)
          Circle().strokeBorder(dragging ? ADEColor.warning : Color.white, lineWidth: 1.5)
            .frame(width: 18, height: 18).shadow(color: .black.opacity(0.6), radius: 2)
          Circle().fill(dragging ? ADEColor.warning : Color.white).frame(width: 3, height: 3)
        }
        .position(spot)
      }
    }
  }
}
