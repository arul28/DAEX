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
/// latched modifiers, and the ordered sender every call goes through. Drags
/// and modifier clicks go through the press relay, which holds the host's
/// button where the host can and sends them whole where it cannot.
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
  private weak var holder: MacDesktopControlHolder?
  private var trackpad = MacDesktopTrackpadInterpreter()
  private var scroll = MacDesktopScrollAccumulator()
  private var relay = MacDesktopPressRelay()
  private var glide: Task<Void, Never>?
  private var trackpadDragging = false
  private var buttonHeld = false
  private var touchSpots: [Int: CGPoint] = [:]
  /// The hardware keyboard's modifiers as the last touch landed.
  var hardwareModifiers: [String] = []

  func configure(laneId: String, holder: MacDesktopControlHolder, send: @escaping @MainActor (String, [String: Any]) async throws -> Void) {
    guard sender == nil else { return }
    self.holder = holder
    let sender = MacDesktopInputSender(laneId: laneId, controllerId: holder.token, holder: holder, send: send)
    sender.onDownWentOut = { [weak self] in self?.relay.downWentOut() }
    sender.onDownAnswered = { [weak self] error in
      guard let self else { return }
      self.perform(self.relay.downAnswered(
        refused: error != nil,
        unsupported: error.map(macDesktopInputUnsupported) ?? false
      ))
    }
    sender.onDropped = { [weak self] in
      guard let self else { return }
      self.perform(self.relay.dropped())
    }
    self.sender = sender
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
    relay.reset()
    trackpadDragging = false
    buttonHeld = false
    hardwareModifiers = []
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
    if touchSpots.isEmpty { scroll.reset() }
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
        click(atGlobal: global(cursor), button: button, count: count)
      case .scroll(let dx, let dy):
        scrollBy(CGSize(width: dx, height: dy))
      case .scrollEnded(let velocity):
        startGlide(velocity)
      case .dragBegan:
        trackpadDragging = true
        dragging = true
        ADEHaptics.medium()
        if let cursor = mark.cursor { pressBegan(atGlobal: global(cursor)) }
      case .dragCancelled:
        trackpadDragging = false
        pressCancelled()
      case .dragEnded:
        trackpadDragging = false
        if let cursor = mark.cursor { pressEnded(atGlobal: global(cursor)) }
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
    relay.moved(to: global(next))
    send(.move(global(next)))
    onPointerMoved?(next)
  }

  private func scrollBy(_ delta: CGSize) {
    guard let cursor = mark.cursor, let lines = scroll.add(delta) else { return }
    var remaining = lines.amount
    while remaining > 0 {
      let amount = min(remaining, 50)
      send(.scroll(global(cursor), direction: lines.direction, amount: amount))
      remaining -= amount
    }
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

  /// The button goes down on the host where it can, and the pointer's moves
  /// drag while it is held.
  func leftButtonDown() {
    buttonHeld = true
    dragging = true
    ADEHaptics.light()
    if let cursor = mark.cursor { pressBegan(atGlobal: global(cursor)) }
  }

  /// Held on the host, the button comes up. Sent whole, a press that went
  /// nowhere is a click and one the pointer moved during is a drag.
  func leftButtonUp() {
    buttonHeld = false
    guard let cursor = mark.cursor else {
      pressCancelled()
      return
    }
    pressEnded(atGlobal: global(cursor))
  }

  func doubleClick() {
    guard let cursor = mark.cursor else { return }
    ADEHaptics.light()
    send(.press(global(cursor), button: "left", count: 2))
  }

  func rightClick() {
    guard let cursor = mark.cursor else { return }
    ADEHaptics.light()
    click(atGlobal: global(cursor), button: "right", count: 1)
  }

  // MARK: Presses

  /// The latched modifiers (which then let go) and the hardware keyboard's.
  private func takeModifiers() -> [String] {
    var modifiers = MacDesktopModifierKey.allCases.filter { latched.contains($0) }.map(\.rawValue)
    for modifier in hardwareModifiers where !modifiers.contains(modifier) { modifiers.append(modifier) }
    latched = []
    return modifiers
  }

  /// A click at a global point. With keys held it is a held down and up, so
  /// ⌘-click and ⇧-click reach the host as one.
  func click(atGlobal point: MacDesktopPoint, button: String, count: Int) {
    let modifiers = count == 1 ? takeModifiers() : []
    guard !modifiers.isEmpty else {
      send(.press(point, button: button, count: count))
      return
    }
    perform(relay.click(at: point, button: button, modifiers: modifiers))
  }

  func pressBegan(atGlobal point: MacDesktopPoint) {
    perform(relay.begin(at: point, modifiers: takeModifiers()))
  }

  /// A move during a press made on the picture (Touch mode).
  func pressMoved(toGlobal point: MacDesktopPoint) {
    relay.moved(to: point)
    send(.move(point))
  }

  func pressEnded(atGlobal point: MacDesktopPoint) {
    perform(relay.end(at: point))
    settleDragging()
  }

  func pressCancelled() {
    perform(relay.cancel())
    settleDragging()
  }

  var isPressing: Bool { relay.isPressing }

  private func perform(_ outcome: MacDesktopPressRelay.Outcome) {
    for event in outcome.events { send(event) }
    if let notice = outcome.notice { holder?.notice = notice }
    if outcome.endedPress {
      trackpadDragging = false
      buttonHeld = false
    }
    // The panic release lifts the host's button while one may be down.
    holder?.pressOutstanding = relay.hostMayHoldButton
    settleDragging()
  }

  private func settleDragging() {
    if !trackpadDragging, !buttonHeld, dragging { dragging = false }
  }

  // MARK: Keys

  /// A call is in flight or input is waiting.
  var isBusy: Bool { sender?.isBusy ?? false }

  /// A held key's repeat. Skipped while an earlier call is in flight or
  /// waiting, so a slow link never builds a trail of repeats that keeps
  /// acting after the finger lifts. The first press always goes (`key`).
  func repeatKey(_ name: String, extra: [String] = []) {
    guard !isBusy else { return }
    send(.key(name, modifiers: extra))
  }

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
  // Outlives an input backlog reset until every finger has lifted. A lost
  // drag must never start again or turn into a click on the last point.
  var dragStarted = false
  var pressFrom: MacDesktopPoint?
  var lastPoint: MacDesktopPoint?
  var longPress: Task<Void, Never>?
  var longPressFired = false
  var lastTap: (time: TimeInterval, location: CGPoint)?

  func resetGesture() {
    touches = [:]
    travel = 0
    multi = false
    dragStarted = false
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
    .onChange(of: keyboardOn) { _, visible in hardwareFocus = controlling && !visible }
    .onChange(of: controlling) { _, next in controlChanged(next) }
    .onChange(of: inputMode) { _, _ in
      pictureTouch.resetGesture()
      if input.isPressing { input.pressCancelled() }
    }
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
    let machineDesktop = lease.machineDesktop
    input.configure(laneId: laneId, holder: lease) { lane, call in
      let service = SyncMenuSafePublisher.shared.service
      if let machineDesktop {
        try await machineDesktop.input(call, using: service)
      } else {
        try await service.macDesktopInput(laneId: lane, call: call)
      }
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
