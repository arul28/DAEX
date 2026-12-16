import SwiftUI
import UIKit

// The lane screen's takeover surface on the phone: the picture, zoomable in
// every mode, and below it (or beside it, or across the Duo's fold) the deck:
// a precision trackpad with its two buttons, keys, modifiers, shortcuts and
// the phone's keyboard. The rules are `MacDesktopInput.swift`.

// MARK: - Input state

/// The pointer's mark on the picture. Its own object so a stroke at the
/// screen's sample rate redraws the mark, not the stage.
@MainActor
final class MacDesktopPointerMark: ObservableObject {
  /// Display-local host points, or nil before the first takeover.
  @Published var cursor: MacDesktopPoint?
}

/// Where fingers rest on the trackpad, for its glow.
@MainActor
final class MacDesktopTrackpadGlow: ObservableObject {
  @Published var points: [CGPoint] = []
}

/// The takeover's input: the trackpad's gestures, the pointer, held buttons,
/// latched modifiers, and the ordered sender every call goes through.
@MainActor
final class MacDesktopTakeoverInput: ObservableObject {
  /// Tap then touch and move, or the left button held while the pointer moves.
  @Published private(set) var dragging = false
  @Published var latched: Set<MacDesktopModifierKey> = []

  let mark = MacDesktopPointerMark()
  let glow = MacDesktopTrackpadGlow()

  var display: MacDesktopDisplayGeometry?
  var speedMultiplier: Double = 1
  var zoomScale: CGFloat = 1
  /// After each pointer move, in display-local points (the stage follows it).
  var onPointerMoved: (@MainActor (MacDesktopPoint) -> Void)?

  private var sender: MacDesktopInputSender?
  private var trackpad = MacDesktopTrackpadInterpreter()
  private var scroll = MacDesktopScrollAccumulator()
  private var glide: Task<Void, Never>?
  private var dragFrom: MacDesktopPoint?
  private var buttonFrom: MacDesktopPoint?
  private var touchSpots: [Int: CGPoint] = [:]

  func configure(laneId: String, holder: MacDesktopControlHolder, send: @escaping @MainActor (String, [String: Any]) async throws -> Void) {
    guard sender == nil else { return }
    sender = MacDesktopInputSender(laneId: laneId, controllerId: holder.token, holder: holder, send: send)
  }

  /// Control began: the pointer shows where clicks will land, and the host's
  /// pointer is put there so the picture agrees.
  func begin() {
    guard let display else { return }
    let start = mark.cursor.map { MacDesktopPointerMath.clamp($0, width: display.width, height: display.height) }
      ?? MacDesktopPoint(x: display.width / 2, y: display.height / 2)
    mark.cursor = start
    send(.move(global(start)))
  }

  /// Control ended: nothing more goes out, and nothing stays held.
  func reset() {
    sender?.cancelAll()
    glide?.cancel()
    glide = nil
    trackpad = MacDesktopTrackpadInterpreter()
    scroll.reset()
    dragFrom = nil
    buttonFrom = nil
    dragging = false
    latched = []
    touchSpots = [:]
    glow.points = []
  }

  func send(_ event: MacDesktopControlEvent) {
    sender?.enqueue(event)
  }

  func global(_ local: MacDesktopPoint) -> MacDesktopPoint {
    MacDesktopPoint(x: local.x + (display?.originX ?? 0), y: local.y + (display?.originY ?? 0))
  }

  /// A point the person picked on the picture, already on the global plane.
  func place(atGlobal point: MacDesktopPoint) {
    guard let display else { return }
    let local = MacDesktopPointerMath.clamp(
      MacDesktopPoint(x: point.x - display.originX, y: point.y - display.originY),
      width: display.width,
      height: display.height
    )
    mark.cursor = local
    send(.move(global(local)))
  }

  // MARK: Trackpad

  func trackpadBegan(_ samples: [MacDesktopTouchSample], at time: TimeInterval) {
    glide?.cancel()
    glide = nil
    for sample in samples { touchSpots[sample.id] = sample.location }
    glow.points = Array(touchSpots.values)
    apply(trackpad.began(samples, at: time))
  }

  func trackpadMoved(_ samples: [MacDesktopTouchSample], at time: TimeInterval) {
    for sample in samples where touchSpots[sample.id] != nil { touchSpots[sample.id] = sample.location }
    glow.points = Array(touchSpots.values)
    apply(trackpad.moved(samples, at: time))
  }

  func trackpadEnded(_ ids: [Int], at time: TimeInterval) {
    for id in ids { touchSpots.removeValue(forKey: id) }
    glow.points = Array(touchSpots.values)
    apply(trackpad.ended(ids, at: time))
  }

  func trackpadCancelled() {
    touchSpots = [:]
    glow.points = []
    apply(trackpad.cancelled())
  }

  private func apply(_ intents: [MacDesktopTrackpadIntent]) {
    for intent in intents {
      switch intent {
      case .pointer(let dx, let dy, let speed):
        movePointer(dx: dx, dy: dy, speed: speed)
      case .click(let button, let count):
        guard let cursor = mark.cursor else { continue }
        ADEHaptics.light()
        send(.press(global(cursor), button: button, count: count))
      case .scroll(let dx, let dy):
        scrollBy(CGSize(width: dx, height: dy))
      case .scrollEnded(let velocity):
        startGlide(velocity)
      case .dragBegan:
        dragFrom = mark.cursor
        dragging = true
        ADEHaptics.medium()
      case .dragEnded:
        finishDrag(from: dragFrom)
        dragFrom = nil
        if buttonFrom == nil { dragging = false }
      }
    }
  }

  private func movePointer(dx: CGFloat, dy: CGFloat, speed: Double) {
    guard let display, let cursor = mark.cursor else { return }
    let sizeFactor = min(max(display.width / 1440, 0.8), 2.2)
    let gain = MacDesktopPointerMath.gain(speed: speed, zoom: zoomScale, multiplier: speedMultiplier) * sizeFactor
    let next = MacDesktopPointerMath.clamp(
      MacDesktopPoint(x: cursor.x + Double(dx) * gain, y: cursor.y + Double(dy) * gain),
      width: display.width,
      height: display.height
    )
    guard next != cursor else { return }
    mark.cursor = next
    send(.move(global(next)))
    onPointerMoved?(next)
  }

  private func scrollBy(_ delta: CGSize) {
    guard let cursor = mark.cursor, let lines = scroll.add(delta) else { return }
    send(.scroll(global(cursor), direction: lines.direction, amount: lines.amount))
  }

  /// The page keeps moving a little after the fingers leave, like the
  /// phone's own scrolling, and stops at the next touch.
  private func startGlide(_ velocity: CGVector) {
    glide?.cancel()
    let speed = (velocity.dx * velocity.dx + velocity.dy * velocity.dy).squareRoot()
    guard speed > 320 else {
      scroll.reset()
      return
    }
    glide = Task { [weak self] in
      var v = velocity
      let step: CGFloat = 1.0 / 30
      for _ in 0..<36 {
        try? await Task.sleep(for: .milliseconds(33))
        guard !Task.isCancelled, let self else { return }
        self.scrollBy(CGSize(width: v.dx * step, height: v.dy * step))
        v = CGVector(dx: v.dx * 0.88, dy: v.dy * 0.88)
        if (v.dx * v.dx + v.dy * v.dy).squareRoot() < 60 { break }
      }
      self?.scroll.reset()
    }
  }

  // MARK: Buttons

  func leftButtonDown() {
    buttonFrom = mark.cursor
    dragging = true
    ADEHaptics.light()
  }

  /// A press that went nowhere is a click; one the pointer moved during is a
  /// drag from where the button went down.
  func leftButtonUp() {
    let from = buttonFrom
    buttonFrom = nil
    if dragFrom == nil { dragging = false }
    guard let from, let cursor = mark.cursor else { return }
    if abs(from.x - cursor.x) > MacDesktopControlGesture.dragSlop || abs(from.y - cursor.y) > MacDesktopControlGesture.dragSlop {
      finishDrag(from: from)
    } else {
      send(.press(global(cursor), button: "left", count: 1))
    }
  }

  func rightClick() {
    guard let cursor = mark.cursor else { return }
    ADEHaptics.light()
    send(.press(global(cursor), button: "right", count: 1))
  }

  private func finishDrag(from: MacDesktopPoint?) {
    guard let from, let to = mark.cursor else { return }
    send(.drag(from: global(from), to: global(to)))
  }

  // MARK: Keys

  /// One key with the latched modifiers, which then let go.
  func key(_ name: String, extra: [String] = []) {
    var modifiers = MacDesktopModifierKey.allCases.filter { latched.contains($0) }.map(\.rawValue)
    for modifier in extra where !modifiers.contains(modifier) { modifiers.append(modifier) }
    latched = []
    send(.key(name, modifiers: modifiers))
  }

  /// Typed text. With a modifier latched, one character is a chord (⌘ then
  /// c on the phone's keyboard is ⌘C).
  func type(_ text: String) {
    if !latched.isEmpty, text.count == 1 {
      key(text.lowercased(), extra: text != text.lowercased() ? ["shift"] : [])
      return
    }
    send(.type(text))
  }

  func shortcut(_ shortcut: MacDesktopShortcut) {
    latched = []
    send(.key(shortcut.key, modifiers: shortcut.modifiers))
  }

  func toggle(_ modifier: MacDesktopModifierKey) {
    if latched.contains(modifier) { latched.remove(modifier) } else { latched.insert(modifier) }
  }
}

/// The picture's own touch bookkeeping while control is on. A class, so a
/// touch updates it without redrawing anything.
final class MacDesktopPictureTouchState {
  var touches: [Int: CGPoint] = [:]
  var startedAt: TimeInterval = 0
  var start: CGPoint = .zero
  var travel: CGFloat = 0
  var multi = false
  var pinchZoom = MacDesktopZoom.identity
  var pinchDistance: CGFloat = 0
  var pinchCentroid: CGPoint = .zero
  var panZoom = MacDesktopZoom.identity
  var pressFrom: MacDesktopPoint?
  var lastPoint: MacDesktopPoint?
  var longPress: Task<Void, Never>?
  var longPressFired = false
  var lastTap: (time: TimeInterval, location: CGPoint)?

  func resetGesture() {
    touches = [:]
    travel = 0
    multi = false
    pressFrom = nil
    lastPoint = nil
    longPress?.cancel()
    longPress = nil
    longPressFired = false
  }
}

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
struct MacDesktopTakeoverStage: View {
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
  var onTap: () -> Void
  #if DEBUG
  /// The fixture (`-adePreviewScreen mac-desktop-viewer-control`): controls
  /// without a lease, over the drawn stand-in picture. Nil in the app.
  var previewControlling: Bool?
  #endif

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.duoLayout) private var duo
  @Environment(\.liveStagePictureTurned) private var turned
  @AppStorage(MacDesktopPointerSpeed.storageKey) private var speedRaw = MacDesktopPointerSpeed.normal.rawValue

  @StateObject private var input = MacDesktopTakeoverInput()
  @State private var zoom = MacDesktopZoom.identity
  @State private var box: CGSize = .zero
  @State private var region: CGSize = .zero
  @State private var keyboardOn = false
  @State private var deckHidden = false
  @State private var pictureTouch = MacDesktopPictureTouchState()
  @FocusState private var hardwareFocus: Bool

  private var controlling: Bool {
    #if DEBUG
    if let previewControlling { return previewControlling }
    #endif
    return lease.controlling
  }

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
    // The keyboard already shortened the stage. Reserving its safe area a
    // second time would squeeze the picture into a sliver above the keys.
    if keyboardOn { window.bottom = 0 }
    guard turned else { return window }
    return EdgeInsets(top: window.trailing, leading: window.top, bottom: window.leading, trailing: window.bottom)
  }
  private var speed: MacDesktopPointerSpeed { MacDesktopPointerSpeed(rawValue: speedRaw) ?? .normal }
  private var geometry: MacDesktopDisplayGeometry? { macDesktopDisplayGeometry(display) }
  private var mapping: MacDesktopZoomMapping { MacDesktopZoomMapping(region: region, box: box, zoom: zoom) }
  private static let settle = Animation.spring(response: 0.32, dampingFraction: 0.86)

  var body: some View {
    GeometryReader { proxy in
      let insets = stageInsets(proxy)
      let safe = CGSize(
        width: max(0, proxy.size.width - (controlling ? insets.leading + insets.trailing : 0)),
        height: max(0, proxy.size.height - (controlling ? insets.top + insets.bottom : 0))
      )
      let layout = MacDesktopDeckLayout.make(
        container: controlling ? safe : proxy.size,
        aspect: session.aspectRatio,
        showsDeck: controlling && !deckHidden,
        wantsTrackpad: inputMode == .trackpad,
        keyboardUp: keyboardOn,
        fold: localFold(proxy, insets: controlling ? insets : EdgeInsets())
      )
      let origin = controlling ? CGPoint(x: insets.leading, y: insets.top) : .zero
      ZStack(alignment: .topLeading) {
        pictureRegion(size: layout.picture.size)
          .offset(x: origin.x + layout.picture.minX, y: origin.y + layout.picture.minY)
        if layout.placement != .none {
          MacDesktopInputDeck(
            input: input,
            family: family,
            inputMode: $inputMode,
            speed: Binding(get: { speed }, set: { speedRaw = $0.rawValue }),
            keyboardOn: $keyboardOn,
            compact: layout.compact,
            trailing: layout.placement == .trailing,
            onHide: { withAnimation(Self.settle) { deckHidden = true } }
          )
          .frame(width: layout.deck.width, height: layout.deck.height)
          .offset(x: origin.x + layout.deck.minX, y: origin.y + layout.deck.minY)
          .transition(.move(edge: layout.placement == .trailing ? .trailing : .bottom).combined(with: .opacity))
        }
        if controlling, deckHidden {
          deckRestoreButton
            .offset(x: origin.x + safe.width - 58, y: origin.y + safe.height - 58)
        }
      }
      .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
      .animation(Self.settle, value: layout)
    }
    .background {
      MacDesktopKeyCapture(
        wantsKeyboard: controlling && keyboardOn,
        onText: { input.type($0) },
        onKey: { name, modifiers in input.key(name, extra: modifiers) },
        onEscape: { releaseNow() },
        onFocusChange: { focused in if !focused, keyboardOn { keyboardOn = false } }
      )
      .frame(width: 1, height: 1)
      .opacity(0.01)
      .accessibilityHidden(true)
    }
    .focusable(controlling && !keyboardOn)
    .focusEffectDisabled()
    .focused($hardwareFocus)
    .onKeyPress(phases: [.down, .repeat]) { press in hardwareKey(press) }
    .onAppear { configure() }
    .onChange(of: display) { _, _ in input.display = geometry }
    .onChange(of: speedRaw) { _, _ in input.speedMultiplier = speed.multiplier }
    .onChange(of: zoom.scale) { _, scale in input.zoomScale = scale }
    .onChange(of: controlling) { _, next in controlChanged(next) }
    .onChange(of: inputMode) { _, _ in pictureTouch.resetGesture() }
    .task(id: lease.holderId) { await lease.heartbeat(laneId: laneId, using: syncService) }
    .onDisappear {
      input.onPointerMoved = nil
      pictureTouch.resetGesture()
      releaseNow()
    }
    .onChange(of: scenePhase) { _, phase in
      if phase != .active { releaseNow() }
    }
    .onChange(of: syncService.isLaneMachineConnected(laneId: laneId)) { _, connected in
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
            .onAppear { box = proxy.size }
            .onChange(of: proxy.size) { _, next in box = next }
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
          onCancelled: { pictureCancelled() }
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
    .onAppear { region = size }
    .onChange(of: size) { _, next in region = next }
  }

  @ViewBuilder
  private var picture: some View {
    #if DEBUG
    if isPreview {
      MacDesktopPreviewPicture()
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
      withAnimation(Self.settle) { deckHidden = false }
    } label: {
      Image(systemName: "rectangle.bottomhalf.inset.filled")
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: 46, height: 46)
        .background(.ultraThinMaterial, in: Circle())
        .overlay(Circle().strokeBorder(ADEColor.warning.opacity(0.7), lineWidth: 1.5))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Show the trackpad and keys")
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
    input.configure(laneId: laneId, holder: lease) { lane, call in
      try await SyncMenuSafePublisher.shared.service.macDesktopInput(laneId: lane, call: call)
    }
    input.onPointerMoved = { [weak input] point in
      guard let input, let display = input.display else { return }
      followPointer(point, display: display)
    }
    if controlling { controlChanged(true) }
  }

  private func controlChanged(_ next: Bool) {
    pictureTouch.resetGesture()
    if next {
      input.display = geometry
      input.begin()
      deckHidden = false
      hardwareFocus = true
    } else {
      input.reset()
      keyboardOn = false
      hardwareFocus = false
    }
  }

  private func releaseNow() {
    input.reset()
    lease.release(laneId: laneId, using: syncService)
  }

  private func followPointer(_ point: MacDesktopPoint, display: MacDesktopDisplayGeometry) {
    guard zoom.isZoomed, let spot = mapping.regionPoint(fromDisplayLocal: point, display: display) else { return }
    let next = mapping.following(regionPoint: spot)
    if next != zoom { zoom = next }
  }

  // MARK: Hardware keyboard

  private func hardwareKey(_ press: KeyPress) -> KeyPress.Result {
    guard controlling else { return .ignored }
    if press.key == .escape {
      releaseNow()
      return .handled
    }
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
      input.send(.move(point))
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
      guard let point = mapping.displayPoint(fromRegion: location, display: geometry) ?? state.lastPoint else { return }
      if double {
        state.lastTap = nil
        input.send(.press(point, button: "left", count: 2))
      } else {
        if tapped { state.lastTap = (time, location) } else { state.lastTap = nil }
        input.send(MacDesktopControlGesture.ended(from: state.pressFrom, to: point))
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
    if wasPinching {
      withAnimation(Self.settle) { zoom = zoom.settled(in: box, viewport: region) }
    }
  }
}

/// A hardware key to a driver key name, for the named keys only.
private func macDesktopNamedKey(_ key: KeyEquivalent) -> String? {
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

// MARK: - The pointer's mark

/// A ring where the next click lands, the same size at any zoom. It turns
/// orange while a press is held.
private struct MacDesktopPointerMarkView: View {
  @ObservedObject var mark: MacDesktopPointerMark
  let mapping: MacDesktopZoomMapping
  let display: MacDesktopDisplayGeometry
  let dragging: Bool

  var body: some View {
    GeometryReader { _ in
      if let cursor = mark.cursor, let spot = mapping.regionPoint(fromDisplayLocal: cursor, display: display) {
        ZStack {
          Circle()
            .fill((dragging ? ADEColor.warning : Color.white).opacity(0.18))
            .frame(width: 26, height: 26)
          Circle()
            .strokeBorder(dragging ? ADEColor.warning : Color.white, lineWidth: 1.5)
            .frame(width: 18, height: 18)
            .shadow(color: .black.opacity(0.6), radius: 2)
          Circle()
            .fill(dragging ? ADEColor.warning : Color.white)
            .frame(width: 3, height: 3)
        }
        .position(spot)
      }
    }
  }
}

// MARK: - The deck

/// The control deck under (or beside) the picture.
///
/// One quiet graphite panel. The trackpad is the one thing that draws the
/// eye: a fine dot field that brightens under each finger, with its two
/// buttons along the bottom edge like a laptop's. Orange appears only for
/// what this phone is holding: a latched modifier, a held press.
struct MacDesktopInputDeck: View {
  @ObservedObject var input: MacDesktopTakeoverInput
  let family: MacDesktopHostFamily
  @Binding var inputMode: MacDesktopInputMode
  @Binding var speed: MacDesktopPointerSpeed
  @Binding var keyboardOn: Bool
  var compact: Bool
  var trailing: Bool
  var onHide: () -> Void

  var body: some View {
    VStack(spacing: 8) {
      toolbar
      if !compact {
        MacDesktopTrackpadPad(input: input, glow: input.glow)
          .frame(maxHeight: .infinity)
      }
      keysRow
      shortcutsRow
    }
    .padding(.horizontal, 10)
    .padding(.top, 8)
    .padding(.bottom, 8)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: compact ? .bottom : .top)
    .background(MacDesktopDeckStyle.panel)
    .overlay(alignment: trailing ? .leading : .top) {
      Rectangle()
        .fill(Color.white.opacity(0.08))
        .frame(width: trailing ? 0.5 : nil, height: trailing ? nil : 0.5)
    }
  }

  private var toolbar: some View {
    HStack(spacing: 6) {
      modePicker
      if inputMode == .trackpad, !compact {
        MacDesktopDeckChip(systemImage: "gauge.with.dots.needle.50percent", title: speed.title) {
          speed = speed.next
        }
        .accessibilityLabel("Pointer speed, \(speed.title)")
        .accessibilityHint("Changes how far the pointer moves")
      }
      Spacer(minLength: 4)
      MacDesktopDeckIconButton(
        systemImage: keyboardOn ? "keyboard.chevron.compact.down" : "keyboard",
        on: keyboardOn
      ) {
        keyboardOn.toggle()
      }
      .accessibilityLabel(keyboardOn ? "Hide keyboard" : "Type on the screen")
      MacDesktopDeckIconButton(systemImage: trailing ? "chevron.right" : "chevron.down", on: false, action: {
        keyboardOn = false
        onHide()
      })
      .accessibilityLabel("Hide the trackpad and keys")
    }
    .frame(height: 34)
  }

  private var modePicker: some View {
    HStack(spacing: 2) {
      modeSegment(.trackpad, systemImage: "rectangle.and.hand.point.up.left", title: "Trackpad")
      modeSegment(.touch, systemImage: "hand.point.up.left", title: "Touch")
    }
    .padding(2)
    .background(Color.white.opacity(0.07), in: Capsule())
  }

  private func modeSegment(_ mode: MacDesktopInputMode, systemImage: String, title: String) -> some View {
    let selected = inputMode == mode
    return Button {
      guard !selected else { return }
      ADEHaptics.light()
      inputMode = mode
    } label: {
      HStack(spacing: 5) {
        Image(systemName: systemImage)
          .font(.system(size: 12, weight: .semibold))
        if selected || !trailing {
          Text(title)
            .font(.caption.weight(.semibold))
            .lineLimit(1)
        }
      }
      .foregroundStyle(selected ? Color.black : Color.white.opacity(0.7))
      .padding(.horizontal, 10)
      .frame(height: 28)
      .background(selected ? Color.white.opacity(0.92) : Color.clear, in: Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(title)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private var keysRow: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(family.modifiers, id: \.self) { modifier in
          MacDesktopModifierToggle(
            label: family.label(modifier),
            name: modifier.accessibilityName,
            on: input.latched.contains(modifier)
          ) {
            input.toggle(modifier)
          }
        }
        Rectangle()
          .fill(Color.white.opacity(0.12))
          .frame(width: 1, height: 22)
          .padding(.horizontal, 2)
        ForEach(MacDesktopDeckKey.row) { key in
          MacDesktopKeyButton(key: key) { input.key(key.key) }
        }
      }
      .padding(.vertical, 1)
    }
    .frame(height: 40)
  }

  private var shortcutsRow: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(MacDesktopShortcut.list(for: family)) { shortcut in
          MacDesktopDeckChip(systemImage: shortcut.symbol, title: shortcut.title) {
            input.shortcut(shortcut)
          }
          .accessibilityHint(shortcutHint(shortcut))
        }
      }
    }
    .frame(height: 32)
  }

  private func shortcutHint(_ shortcut: MacDesktopShortcut) -> String {
    let names = shortcut.modifiers.compactMap { MacDesktopModifierKey(rawValue: $0) }.map { family.label($0) }
    return "Presses \((names + [shortcut.key.uppercased()]).joined(separator: " "))"
  }
}

private enum MacDesktopDeckStyle {
  static let panel = Color(red: 0.075, green: 0.078, blue: 0.086)
  static let pad = Color(red: 0.118, green: 0.122, blue: 0.133)
  static let key = Color.white.opacity(0.085)
  static let keyPressed = Color.white.opacity(0.2)
}

// MARK: - The trackpad

private struct MacDesktopTrackpadPad: View {
  @ObservedObject var input: MacDesktopTakeoverInput
  @ObservedObject var glow: MacDesktopTrackpadGlow
  @State private var touched = false
  @State private var leftHeld = false

  var body: some View {
    VStack(spacing: 0) {
      ZStack {
        MacDesktopDotField()
        Canvas { context, _ in
          for point in glow.points {
            let rect = CGRect(x: point.x - 46, y: point.y - 46, width: 92, height: 92)
            context.fill(
              Path(ellipseIn: rect),
              with: .radialGradient(
                Gradient(colors: [Color.white.opacity(0.2), Color.white.opacity(0)]),
                center: point,
                startRadius: 0,
                endRadius: 46
              )
            )
          }
        }
        .allowsHitTesting(false)
        if !touched {
          Text("Tap to click. Two fingers scroll or right-click.")
            .font(.caption)
            .foregroundStyle(.white.opacity(0.58))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 20)
            .allowsHitTesting(false)
            .transition(.opacity)
        }
        MacDesktopTouchSurface(
          onBegan: { samples, time in
            if !touched { withAnimation(.easeOut(duration: 0.2)) { touched = true } }
            input.trackpadBegan(samples, at: time)
          },
          onMoved: { input.trackpadMoved($0, at: $1) },
          onEnded: { input.trackpadEnded($0, at: $1) },
          onCancelled: { input.trackpadCancelled() }
        )
        .accessibilityLabel("Trackpad")
        .accessibilityHint("Move one finger to move the pointer. Tap to click.")
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)

      Rectangle()
        .fill(Color.white.opacity(0.07))
        .frame(height: 0.5)
      HStack(spacing: 0) {
        clickButton(title: "Click", systemImage: "cursorarrow.click", held: leftHeld)
          .gesture(
            DragGesture(minimumDistance: 0)
              .onChanged { _ in
                guard !leftHeld else { return }
                leftHeld = true
                input.leftButtonDown()
              }
              .onEnded { _ in
                leftHeld = false
                input.leftButtonUp()
              }
          )
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.leftButtonDown(); input.leftButtonUp() }
          .accessibilityHint("Hold it and move the pointer to drag")
        Rectangle()
          .fill(Color.white.opacity(0.07))
          .frame(width: 0.5)
        clickButton(title: "Right click", systemImage: "contextualmenu.and.cursorarrow", held: false)
          .onTapGesture { input.rightClick() }
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.rightClick() }
      }
      .frame(height: 44)
    }
    .background(MacDesktopDeckStyle.pad)
    .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 18, style: .continuous)
        .strokeBorder(input.dragging ? ADEColor.warning.opacity(0.85) : Color.white.opacity(0.08), lineWidth: input.dragging ? 1.5 : 0.75)
    )
    .animation(.easeOut(duration: 0.15), value: input.dragging)
  }

  private func clickButton(title: String, systemImage: String, held: Bool) -> some View {
    HStack(spacing: 6) {
      Image(systemName: systemImage)
        .font(.system(size: 13, weight: .medium))
      Text(title)
        .font(.caption.weight(.medium))
        .lineLimit(1)
    }
    .foregroundStyle(held ? ADEColor.warning : Color.white.opacity(0.62))
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(held ? Color.white.opacity(0.08) : Color.clear)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(title)
  }
}

/// The trackpad's surface: a fine, even dot field, the texture that makes it
/// read as a thing to touch rather than a blank box.
private struct MacDesktopDotField: View {
  var body: some View {
    Canvas { context, size in
      let spacing: CGFloat = 13
      let dot = CGSize(width: 1.4, height: 1.4)
      var y = spacing / 2
      while y < size.height {
        var x = spacing / 2
        while x < size.width {
          context.fill(Path(ellipseIn: CGRect(origin: CGPoint(x: x, y: y), size: dot)), with: .color(.white.opacity(0.075)))
          x += spacing
        }
        y += spacing
      }
    }
    .allowsHitTesting(false)
  }
}

// MARK: - Keys

private struct MacDesktopKeyButton: View {
  let key: MacDesktopDeckKey
  let action: () -> Void

  @State private var pressed = false
  @State private var repeater: Task<Void, Never>?

  var body: some View {
    Group {
      if let symbol = key.symbol {
        Image(systemName: symbol)
          .font(.system(size: 14, weight: .semibold))
      } else {
        Text(key.label)
          .font(.system(size: 14, weight: .semibold, design: .rounded))
      }
    }
    .foregroundStyle(.white.opacity(0.9))
    .frame(minWidth: 42, minHeight: 36)
    .padding(.horizontal, key.symbol == nil ? 4 : 0)
    .background(pressed ? MacDesktopDeckStyle.keyPressed : MacDesktopDeckStyle.key, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .contentShape(Rectangle())
    .gesture(
      DragGesture(minimumDistance: 0)
        .onChanged { _ in
          guard !pressed else { return }
          pressed = true
          ADEHaptics.light()
          action()
          guard key.repeats else { return }
          repeater = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(420))
            while !Task.isCancelled {
              action()
              try? await Task.sleep(for: .milliseconds(75))
            }
          }
        }
        .onEnded { _ in
          pressed = false
          repeater?.cancel()
          repeater = nil
        }
    )
    .onDisappear {
      repeater?.cancel()
      repeater = nil
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(key.label)
    .accessibilityAddTraits(.isButton)
    .accessibilityAction { action() }
  }
}

private struct MacDesktopModifierToggle: View {
  let label: String
  let name: String
  let on: Bool
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Text(label)
        .font(.system(size: label.count > 1 ? 13 : 16, weight: .semibold, design: .rounded))
        .foregroundStyle(on ? Color.black : Color.white.opacity(0.9))
        .frame(minWidth: 40, minHeight: 36)
        .padding(.horizontal, label.count > 1 ? 6 : 0)
        .background(on ? ADEColor.warning : MacDesktopDeckStyle.key, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(name)
    .accessibilityValue(on ? "On for the next key" : "Off")
    .accessibilityAddTraits(on ? .isSelected : [])
  }
}

private struct MacDesktopDeckChip: View {
  let systemImage: String
  let title: String
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      HStack(spacing: 5) {
        Image(systemName: systemImage)
          .font(.system(size: 11, weight: .semibold))
        Text(title)
          .font(.caption.weight(.medium))
          .lineLimit(1)
      }
      .foregroundStyle(.white.opacity(0.78))
      .padding(.horizontal, 10)
      .frame(height: 30)
      .background(Color.white.opacity(0.06), in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(0.07), lineWidth: 0.5))
    }
    .buttonStyle(.plain)
  }
}

private struct MacDesktopDeckIconButton: View {
  let systemImage: String
  let on: Bool
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Image(systemName: systemImage)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(on ? Color.black : Color.white.opacity(0.85))
        .frame(width: 34, height: 30)
        .background(on ? Color.white.opacity(0.92) : Color.white.opacity(0.07), in: Capsule())
    }
    .buttonStyle(.plain)
  }
}
