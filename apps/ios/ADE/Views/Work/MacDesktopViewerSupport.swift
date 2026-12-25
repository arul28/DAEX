import SwiftUI
import UIKit

// The Mac Desktop viewer's pure rules (host error copy, the phone's
// orientation during Control) and its fixture seam. The view is
// `MacDesktopViewer.swift`.

// MARK: - Pure helpers

/// Desktop's `isMacMainDisplay`: the main screen is the one at (0, 0), and the
/// only one NoMac's viewer shows. False when an older host sends no origin.
func macDesktopIsMainDisplay(_ display: WorkToolsMacDesktopDisplay?) -> Bool {
  guard let origin = display?.origin else { return false }
  return origin.x == 0 && origin.y == 0
}

/// Turns host errors into phone copy. Mac Desktop driver errors cross the
/// runtime boundary as `CODE: message`, while sync commands can also carry the
/// code separately in `ADEErrorCode`. Strip either form before displaying it.
func macDesktopVisibleMessage(_ rawMessage: String?, code explicitCode: String? = nil) -> String? {
  guard let message = rawMessage?.trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty else {
    return nil
  }

  let prefixedError: (code: String, message: String)? = {
    guard let colon = message.firstIndex(of: ":") else { return nil }
    let candidate = String(message[..<colon])
    guard
      !candidate.isEmpty,
      candidate.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" }),
      candidate.contains("_") || candidate == candidate.uppercased()
    else { return nil }
    let detail = String(message[message.index(after: colon)...])
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return (candidate, detail)
  }()
  let standaloneCode = message.contains("_")
    && message.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" })
    ? message
    : nil
  let code = explicitCode?.trimmingCharacters(in: .whitespacesAndNewlines)
  let resolvedCode = (code?.isEmpty == false ? code : nil) ?? prefixedError?.code ?? standaloneCode

  switch resolvedCode?.lowercased() {
  case "mac_desktop_no_window":
    return "No windows are open on this desktop yet."
  case "lane_stopping":
    return "This lane is stopping. Try again when it is ready."
  default:
    if let prefixedError {
      return prefixedError.message.isEmpty ? "The Mac Desktop request failed. Try again." : prefixedError.message
    }
    if standaloneCode != nil { return "The Mac Desktop request failed. Try again." }
    return message
  }
}

/// The lane's screen as Stop sees it: `mac`, `linux`, `private` or `shared`.
/// Nil while there is none.
func laneScreenSeat(_ desktop: WorkToolsMacDesktopState?) -> String? {
  guard let desktop, desktop.display != nil else { return nil }
  if desktop.linuxDesktop != nil { return "linux" }
  return desktop.windowsDesktop == nil ? "mac" : windowsDesktopSeat(desktop.windowsDesktop, display: desktop.display)
}

/// Hand mirror of `SCREEN_STOP_LABELS` (desktop `macDesktopStopCopy.ts`).
func laneScreenStopLabel(seat: String) -> String {
  switch seat {
  case "linux": return "Stop Linux Desktop"
  case "private": return "Stop the private Windows screen"
  case "shared": return "Stop using your main Windows desktop"
  default: return "Stop Mac Desktop"
  }
}

/// What a person can lose when the screen stops, or nil: Stop asks only when
/// there is something. Hand mirror of desktop `screenStopLoss`.
func laneScreenStopLoss(seat: String, laneId: String, windows: [WorkToolsMacDesktopWindow]?) -> String? {
  guard let windows else { return "Apps open on it quit, even with unsaved work." }
  let ownScreen = seat == "linux" || seat == "private"
  let lane = workParseRemoteLaneId(laneId)?.laneId ?? laneId
  var apps: [String] = []
  for window in windows where (window.laneId ?? lane) == lane && (ownScreen || (window.origin ?? "ade_launched") == "ade_launched") {
    if !apps.contains(window.appName) { apps.append(window.appName) }
  }
  guard let last = apps.last else { return nil }
  if apps.count == 1 { return "\(last) quits, even with unsaved work." }
  let named = apps.count > 3 ? Array(apps.prefix(2)) + ["\(apps.count - 2) more apps"] : apps
  return "\(named.dropLast().joined(separator: ", ")) and \(named[named.count - 1]) quit, even with unsaved work."
}

extension View {
  /// Stop's question, shown while `loss` says what would be lost.
  func laneScreenStopQuestion(seat: String?, loss: Binding<String?>, onStop: @escaping () -> Void) -> some View {
    let label = laneScreenStopLabel(seat: seat ?? "mac")
    return alert(
      "\(label)?",
      isPresented: Binding(get: { loss.wrappedValue != nil }, set: { if !$0 { loss.wrappedValue = nil } }),
      presenting: loss.wrappedValue
    ) { _ in
      Button(label, role: .destructive, action: onStop)
      Button("Keep running", role: .cancel) {}
    } message: { Text($0) }
  }
}

func macDesktopVisibleMessage(for error: Error, hostIsWindows: Bool = false) -> String {
  let nsError = error as NSError
  return macDesktopVisibleMessage(
    nsError.localizedDescription,
    code: nsError.userInfo["ADEErrorCode"] as? String
  ) ?? (hostIsWindows
    ? "The Windows desktop could not complete the request. Try again."
    : "The lane screen could not complete the request. Try again.")
}

/// The Off card's one line: the start in flight, why the last one failed, or
/// that the display is off. `pcOperation` is the Windows host's own in-flight
/// step (`windowsDesktop.operation.kind`), so a start begun on the PC reads as
/// under way here too instead of offering a second one.
func macDesktopOffCardMessage(
  starting: Bool,
  error: String?,
  canStart: Bool,
  hostIsWindows: Bool = false,
  hostIsLinux: Bool = false,
  pcOperation: String? = nil
) -> String {
  if hostIsLinux {
    if starting { return "Starting the Linux screen…" }
    if let error = macDesktopVisibleMessage(error) { return error }
    return canStart ? "The Linux screen is off." : "Start this lane's Linux screen on its machine."
  }
  if hostIsWindows {
    if starting { return "Waiting for Windows sign-in…" }
    switch pcOperation {
    case "start_private": return "The private Windows screen is starting on the PC…"
    case "setup", "save_password", "forget_password": return "Windows Desktop setup is in progress on the PC…"
    default: break
    }
    if let error = macDesktopVisibleMessage(error) { return error }
    return canStart ? "The Windows desktop is off." : "Start this lane’s Windows desktop in \(Brand.name) on the PC."
  }
  if starting { return "Starting the macOS desktop…" }
  if let error = macDesktopVisibleMessage(error) {
    return error
  }
  return canStart
    ? "The macOS desktop is off."
    : "The macOS desktop is off. Start it in \(Brand.name) on your Mac."
}

/// What the viewer's status card says, or nil while the picture is live.
struct MacDesktopViewerOverlay: Equatable {
  var message: String
  var busy: Bool
  var offersReconnect: Bool
}

/// The status card for a session phase. The host's own capture error wins over
/// a generic "stopped", because the Mac knows why its encoder quit.
func macDesktopViewerOverlay(
  phase: MacDesktopLiveSession.Phase,
  hasFrame: Bool,
  hostError: String?,
  hostName: String = "the Mac"
) -> MacDesktopViewerOverlay? {
  let hostMessage = macDesktopVisibleMessage(hostError)
  switch phase {
  case .live:
    return nil
  case .idle:
    // Nothing is subscribed yet (or any more). With no picture there is
    // nothing to look at, so offer the way back.
    return hasFrame ? nil : MacDesktopViewerOverlay(message: "Not connected.", busy: false, offersReconnect: true)
  case .connecting:
    return MacDesktopViewerOverlay(
      message: hasFrame ? "Reconnecting…" : "Connecting to \(hostName)…",
      busy: true,
      offersReconnect: false
    )
  case .waitingForKeyframe:
    return MacDesktopViewerOverlay(
      message: hasFrame ? "Reconnecting…" : "Starting the picture…",
      busy: true,
      offersReconnect: false
    )
  case .ended(let reason, let message):
    let fallback = reason == "display_destroyed" ? "This lane's desktop closed." : "The stream stopped."
    let text = hostMessage ?? macDesktopVisibleMessage(message) ?? fallback
    return MacDesktopViewerOverlay(message: text, busy: false, offersReconnect: true)
  case .failed(let message):
    return MacDesktopViewerOverlay(
      message: macDesktopVisibleMessage(message) ?? "The desktop stream stopped.",
      busy: false,
      offersReconnect: true)
  }
}

/// "Watching · <who drives> · <display>", or "Controlling · <display>" while
/// this phone has it — the sentence that tells a viewer
/// whether the screen is theirs, an agent's, or someone else's right now.
///
/// This phone's own control wins over the snapshot, which lags the take by up
/// to one poll. A lease held by a user that is not this picture is someone
/// else — the desktop, or another phone.
func macDesktopViewerRibbon(
  controlling: Bool,
  lease: WorkToolsMacDesktopLease?,
  machineName: String?
) -> String {
  var parts = [controlling ? "Controlling" : "Watching"]
  if !controlling, let lease {
    switch lease.holder {
    case "agent": parts.append("agent driving")
    case "user": parts.append("someone else has control")
    default: break
    }
  }
  if let name = machineName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
    parts.append("on \(name)")
  }
  return parts.joined(separator: " · ")
}

// MARK: - Orientation

/// What the viewer asks of the phone's orientation, and what it gives back.
///
/// Pure, so the rules are testable without a window scene. Each call returns
/// the orientations to request, or nil when nothing has to turn.
struct MacDesktopViewerOrientation: Equatable {
  /// The orientation when the viewer opened. A turn the viewer made itself
  /// goes back to this on close.
  var openedIn: UIInterfaceOrientation = .portrait
  /// Where the phone was when Take over forced landscape. Nil while not
  /// in control.
  private(set) var restoreAfterControl: UIInterfaceOrientation?
  /// True after Take over turned the phone.
  private(set) var turnedByViewer = false

  /// Take over holds landscape until Return.
  var locksLandscape: Bool { restoreAfterControl != nil }

  /// Take over: remember the orientation, then ask for landscape. A phone
  /// that is already in landscape stays on the side it is on.
  mutating func beginControl(current: UIInterfaceOrientation) -> UIInterfaceOrientationMask? {
    guard restoreAfterControl == nil else { return nil }
    restoreAfterControl = current
    guard !current.isLandscape else { return nil }
    turnedByViewer = true
    return .landscape
  }

  /// Return: the orientation from before Take over.
  mutating func endControl() -> UIInterfaceOrientationMask? {
    guard let previous = restoreAfterControl else { return nil }
    restoreAfterControl = nil
    return previous.isLandscape ? nil : macDesktopOrientationMask(previous)
  }

  /// Close: the lock goes, and a turn the viewer made goes back to the
  /// orientation the viewer opened in.
  mutating func close() -> UIInterfaceOrientationMask? {
    let turned = turnedByViewer
    restoreAfterControl = nil
    turnedByViewer = false
    return turned ? macDesktopOrientationMask(openedIn) : nil
  }
}

/// The one-orientation mask for an interface orientation. An unknown
/// orientation reads as portrait, which is how the app opens on a phone.
func macDesktopOrientationMask(_ orientation: UIInterfaceOrientation) -> UIInterfaceOrientationMask {
  switch orientation {
  case .landscapeLeft: return .landscapeLeft
  case .landscapeRight: return .landscapeRight
  case .portraitUpsideDown: return .portraitUpsideDown
  default: return .portrait
  }
}

/// Applies `MacDesktopViewerOrientation` to the app's window scene.
@MainActor
enum MacDesktopViewerRotation {
  static func currentOrientation() -> UIInterfaceOrientation {
    activeScene()?.effectiveGeometry.interfaceOrientation ?? .portrait
  }

  /// Sets the app-wide lock first, tells every controller on screen to read
  /// it again, then asks the scene to turn. The order matters: a scene refuses
  /// a turn to an orientation that its controllers do not allow.
  static func apply(lockLandscape: Bool, request mask: UIInterfaceOrientationMask?) {
    ADEOrientationLock.mask = lockLandscape ? .landscape : .all
    guard let scene = activeScene() else { return }
    for window in scene.windows {
      var controller = window.rootViewController
      while let current = controller {
        current.setNeedsUpdateOfSupportedInterfaceOrientations()
        controller = current.presentedViewController
      }
    }
    guard let mask else { return }
    let preferences = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: mask)
    scene.requestGeometryUpdate(preferences, errorHandler: { _ in
      // A refused turn leaves the phone where it is. There is nothing to show.
    })
  }

  private static func activeScene() -> UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
  }
}

// MARK: - Takeover input state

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
  var liveDrag = false {
    didSet { relay.liveDrag = liveDrag }
  }
  var orderedClicks = false {
    didSet { sender?.orderedClicks = orderedClicks }
  }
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
    relay = MacDesktopPressRelay(physicalShare: holder.physicalShare)
    relay.liveDrag = liveDrag
    let sender = MacDesktopInputSender(laneId: laneId, controllerId: holder.token, holder: holder, orderedClicks: orderedClicks, send: send)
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

  /// Cancels active touches, momentum scroll, and any held mouse button
  /// without dropping the control lease (for brief `.inactive` transitions
  /// like Duo fold/unfold, Control Center, or system sheets).
  func cancelActiveInput() {
    glide?.cancel()
    glide = nil
    touchSpots = [:]
    glow.points = []
    scroll.reset()
    apply(trackpad.cancelled())
    if buttonHeld || trackpadDragging || isPressing {
      buttonHeld = false
      trackpadDragging = false
      pressCancelled()
    }
    hardwareModifiers = []
    latched = []
  }

  /// Discard unsent input before lifting a button that may already be down.
  func suspendInput() {
    sender?.cancelAll()
    perform(relay.dropped())
    relay.reset()
    cancelActiveInput()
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
  func markPointer(atGlobal point: MacDesktopPoint) {
    guard let display else { return }
    let local = MacDesktopPointerMath.clamp(
      MacDesktopPoint(x: point.x - display.originX, y: point.y - display.originY),
      width: display.width,
      height: display.height
    )
    mark.cursor = local
  }

  func place(atGlobal point: MacDesktopPoint) {
    guard display != nil else { return }
    markPointer(atGlobal: point)
    if let cursor = mark.cursor { send(.move(global(cursor))) }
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
    // Don't hover over unrelated UI on hosts that drag only on release.
    if !relay.isPressing || relay.hostMayHoldButton || holder?.physicalShare != true {
      send(.move(global(next)))
    }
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
    if relay.hostMayHoldButton || holder?.physicalShare != true { send(.move(point)) }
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

#if DEBUG
/// What the fixture screen seeds the viewer with.
struct MacDesktopViewerPreview {
  var desktop: WorkToolsMacDesktopState
  var controlling = false

  static let watching = MacDesktopViewerPreview(desktop: WorkToolsMacDesktopState(
    supported: true,
    display: WorkToolsMacDesktopDisplay(
      name: "ADE Lane Display",
      width: 1728,
      height: 1080,
      mode: "virtual",
      origin: MacDesktopPoint(x: 4000, y: 0)
    ),
    windows: [WorkToolsMacDesktopWindow(id: 1, appName: "Safari", title: "ADE")],
    lease: WorkToolsMacDesktopLease(holder: "agent"),
    stream: WorkToolsMacDesktopStream(running: true, idle: false, fps: 30, bitrateKbps: 2100)
  ))
}

/// A drawn stand-in for the desktop's picture: a wallpaper, a menu bar and one
/// window, so a screenshot shows where the picture sits.
struct MacDesktopPreviewPicture: View {
  var heading = "Lane screen"
  var body: some View {
    GeometryReader { proxy in
      let unit = proxy.size.width / 1000
      ZStack(alignment: .topLeading) {
        LinearGradient(
          colors: [Color(red: 0.16, green: 0.24, blue: 0.48), Color(red: 0.55, green: 0.3, blue: 0.55)],
          startPoint: .topLeading,
          endPoint: .bottomTrailing
        )
        Rectangle()
          .fill(Color.white.opacity(0.7))
          .frame(height: 22 * unit)
        RoundedRectangle(cornerRadius: 12 * unit)
          .fill(Color(white: 0.97))
          .overlay(alignment: .topLeading) {
            VStack(alignment: .leading, spacing: 14 * unit) {
              HStack(spacing: 7 * unit) {
                Circle().fill(Color.red.opacity(0.8)).frame(width: 12 * unit)
                Circle().fill(Color.yellow.opacity(0.8)).frame(width: 12 * unit)
                Circle().fill(Color.green.opacity(0.8)).frame(width: 12 * unit)
              }
              Text(heading)
                .font(.system(size: 34 * unit, weight: .bold))
                .foregroundStyle(.black)
              ForEach(0..<5, id: \.self) { row in
                RoundedRectangle(cornerRadius: 5 * unit)
                  .fill(Color.gray.opacity(row == 0 ? 0.35 : 0.18))
                  .frame(width: (row % 2 == 0 ? 520 : 400) * unit, height: 22 * unit)
              }
            }
            .padding(22 * unit)
          }
          .frame(width: 640 * unit, height: 420 * unit)
          .offset(x: 120 * unit, y: 90 * unit)
          .shadow(color: .black.opacity(0.3), radius: 20 * unit, y: 8 * unit)
      }
    }
  }
}
#endif
