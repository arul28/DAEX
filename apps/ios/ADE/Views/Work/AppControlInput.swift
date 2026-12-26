import SwiftUI
import UIKit

// MARK: - Control

/// One frame of one app session, named back to the host with each input.
struct AppControlFrameRef: Equatable {
  var sessionId: String
  var seq: Int
}

/// One act on the app. Points and distances are the app's own CSS points.
///
/// `tap`, `scroll`, `text` and a plain key from `AppControlKeys.basic` work on
/// every host. The rest go only to a host whose subscribe reply names them
/// (`AppControlControlCapabilities`); the controller never sends them to an
/// older one.
enum AppControlInputEvent: Equatable {
  case tap(CGPoint)
  /// The second click of a double click, right after a `tap` at that point.
  case doubleTap(CGPoint)
  /// A right click: the app's context menu.
  case secondaryTap(CGPoint)
  /// Press at the first point, move through the rest, release at the last.
  case drag([CGPoint])
  case scroll(CGPoint, dx: Int, dy: Int)
  case text(String)
  /// A host key name (`Enter`, `ArrowUp`, or a chord character) and the held
  /// host modifiers (`Meta`, `Control`, `Alt`, `Shift`).
  case key(String, modifiers: [String])

  var payload: [String: Any] {
    switch self {
    case .tap(let point):
      return ["kind": "tap", "x": Double(point.x), "y": Double(point.y)]
    case .doubleTap(let point):
      return ["kind": "doubleTap", "x": Double(point.x), "y": Double(point.y)]
    case .secondaryTap(let point):
      return ["kind": "secondaryTap", "x": Double(point.x), "y": Double(point.y)]
    case .drag(let points):
      return ["kind": "drag", "points": points.map { ["x": Double($0.x), "y": Double($0.y)] }]
    case .scroll(let point, let dx, let dy):
      return ["kind": "scroll", "x": Double(point.x), "y": Double(point.y), "deltaX": dx, "deltaY": dy]
    case .text(let text):
      return ["kind": "text", "text": text]
    case .key(let key, let modifiers):
      // An older host reads a key with no `modifiers` field exactly as before.
      return modifiers.isEmpty
        ? ["kind": "key", "key": key]
        : ["kind": "key", "key": key, "modifiers": modifiers]
    }
  }
}

/// The host's key names, and how the phone's key capture names map onto them.
enum AppControlKeys {
  /// What every host's `appControl.input` presses, plain.
  static let basic: Set<String> = [
    "Enter", "Tab", "Backspace", "Escape", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
  ]

  /// `MacDesktopKeyCapture`'s names to the host's.
  static let fromCapture: [String: String] = [
    "return": "Enter", "tab": "Tab", "backspace": "Backspace", "escape": "Escape",
    "left": "ArrowLeft", "up": "ArrowUp", "right": "ArrowRight", "down": "ArrowDown",
    "forwarddelete": "Delete", "home": "Home", "end": "End",
    "pageup": "PageUp", "pagedown": "PageDown", "space": "Space",
  ]

  static let modifierFromCapture: [String: String] = [
    "cmd": "Meta", "control": "Control", "option": "Alt", "shift": "Shift",
  ]
}

/// Control of the app this phone watches. Off until the person turns it on,
/// never remembered, and tied to one subscription and one app session: when
/// either goes away it turns off and drops what it had not sent.
///
/// Input goes out one call at a time and in order. Scrolls and typed text that
/// wait behind a slow call merge; taps, drags and keys never do.
@MainActor
final class AppControlInputController: ObservableObject {
  @Published private(set) var active = false
  /// One line for the person; the viewer shows it and clears it.
  @Published var notice: String?

  private weak var session: AppControlLiveSession?
  private weak var service: SyncService?
  /// Set while live video shows the app: every act then travels on its socket.
  private weak var live: LiveSurfaceModel?
  private var appSessionId: String?
  private typealias Action = (event: AppControlInputEvent, frame: AppControlFrameRef)
  private let queue = LiveInputQueue<Action>()
  /// Scroll travel under one CSS point, kept for the next sample.
  private var scrollCarry: CGSize = .zero

  private static let maxScroll = 4_000
  private static let maxMergedText = 2_000
  /// Phone paste is typed as text; the host takes 4 KiB a call.
  private static let maxPasteBytes = 4 * 1024

  /// What the host takes beyond the original four kinds. Nil: an older host.
  var capabilities: AppControlControlCapabilities? {
    live == nil ? session?.controlCapabilities : .live
  }

  /// Control travels on the live video's socket.
  var isLive: Bool { live != nil }

  /// The app session control is tied to, for the viewer's own app commands.
  var controlledAppSessionId: String? {
    guard active else { return nil }
    return live == nil ? appSessionId : live?.appSessionId
  }

  /// `live` drives the app now: the host granted it.
  func begin(live: LiveSurfaceModel) {
    guard !active || self.live !== live else { return }
    reset()
    session = nil
    service = nil
    appSessionId = nil
    self.live = live
    active = true
    notice = "Tap to click. Hold to right-click, hold and move to drag."
  }

  func begin(session: AppControlLiveSession, using service: SyncService) {
    guard service.supportsAppControlInput(laneId: session.laneId), service.isLaneMachineConnected(laneId: session.laneId),
          session.phase == .live, let frame = session.shownFrame else { return }
    reset()
    live = nil
    self.session = session
    self.service = service
    appSessionId = frame.sessionId
    active = true
    notice = capabilities?.supports("drag") == true
      ? "Tap to click. Hold to right-click, hold and move to drag."
      : "Tap to click, move a finger to scroll."
  }

  func end(notice: String? = nil) {
    guard active else { return }
    reset()
    active = false
    session = nil
    appSessionId = nil
    let live = live
    self.live = nil
    live?.endControl()
    if let notice { self.notice = notice }
  }

  private func reset() {
    queue.cancelAll()
    scrollCarry = .zero
  }

  // MARK: The person's acts

  /// One act of a finger on the picture.
  func perform(_ act: LiveSurfaceAct) {
    guard active else { return }
    if let live {
      live.perform(act)
      return
    }
    switch act {
    case .began: scrollCarry = .zero
    case .tap(let point): tap(at: point)
    case .doubleTap(let point): doubleTap(at: point)
    case .secondaryTap(let point): secondaryTap(at: point)
    case .scroll(let point, let travel): scroll(at: point, by: travel)
    case .drag(let points): drag(along: points)
    // Only a live press sends these.
    case .dragBegan, .dragMoved, .dragEnded, .dragCancelled: break
    }
  }

  private func tap(at point: CGPoint) {
    guard let target = viewportPoint(point) else { return }
    ADEHaptics.light()
    send(.tap(target))
  }

  /// The second tap of a double tap. An older host gets a second plain click.
  private func doubleTap(at point: CGPoint) {
    guard let target = viewportPoint(point) else { return }
    ADEHaptics.light()
    send(capabilities?.supports("doubleTap") == true ? .doubleTap(target) : .tap(target))
  }

  private func secondaryTap(at point: CGPoint) {
    guard capabilities?.supports("secondaryTap") == true else {
      notice = "Right-click needs a newer \(Brand.name) on the computer."
      return
    }
    guard let target = viewportPoint(point) else { return }
    ADEHaptics.medium()
    send(.secondaryTap(target))
  }

  var supportsDrag: Bool { capabilities?.supports("drag") == true }

  /// The finger's whole path, sent once it lifts, so a dropped connection can
  /// never leave the app's mouse button held down.
  private func drag(along points: [CGPoint]) {
    guard let capabilities, capabilities.supports("drag"), let viewport, points.count >= 2 else { return }
    let mapped = points.map { point in
      CGPoint(
        x: min(max(point.x, 0) * viewport.width, viewport.width - 0.5),
        y: min(max(point.y, 0) * viewport.height, viewport.height - 0.5)
      )
    }
    let path = Self.thinned(mapped, to: max(2, capabilities.maxDragPoints))
    guard path.count >= 2 else { return }
    ADEHaptics.light()
    send(.drag(path))
  }

  /// The app's content follows the finger, the way the phone scrolls.
  private func scroll(at point: CGPoint, by travel: CGSize) {
    guard let target = viewportPoint(point), let viewport else { return }
    scrollCarry.width -= travel.width * viewport.width
    scrollCarry.height -= travel.height * viewport.height
    let dx = Self.bounded(Int(scrollCarry.width))
    let dy = Self.bounded(Int(scrollCarry.height))
    guard dx != 0 || dy != 0 else { return }
    scrollCarry.width -= CGFloat(dx)
    scrollCarry.height -= CGFloat(dy)
    send(.scroll(target, dx: dx, dy: dy))
  }

  func type(_ text: String) {
    guard active, !text.isEmpty else { return }
    if let live {
      live.type(text)
      return
    }
    // Keep the host's byte limit even for paste from a hardware keyboard.
    var chunk = ""
    for character in LiveSurfaceInput.typable(text) {
      let bytes = character.utf8.count
      guard bytes <= Self.maxPasteBytes else {
        notice = "A character was too large to send."
        return
      }
      if chunk.utf8.count + bytes > Self.maxPasteBytes {
        send(.text(chunk))
        chunk = ""
      }
      chunk.append(character)
    }
    if !chunk.isEmpty { send(.text(chunk)) }
  }

  /// The phone's clipboard, typed into the field the app has focused.
  func pasteFromPhone() {
    guard let text = UIPasteboard.general.string, !text.isEmpty else {
      notice = "The iPhone clipboard has no text."
      return
    }
    var bytes = 0
    let clipped = text.prefix { character in
      bytes += character.utf8.count
      return bytes <= Self.maxPasteBytes
    }
    type(String(clipped))
    if clipped.endIndex != text.endIndex { notice = "Paste limited to the first \(clipped.count) characters." }
  }

  /// A key by the key capture's name, with its held modifiers. A shortcut goes
  /// only to a host that takes them.
  func key(_ name: String, modifiers: [String]) {
    if let live {
      live.pressCaptured(name, modifiers: modifiers)
      return
    }
    let host = modifiers.compactMap { AppControlKeys.modifierFromCapture[$0] }
    let chord = host.contains { $0 != "Shift" }
    if !chord, name == "space" {
      type(" ")
      return
    }
    let named = AppControlKeys.fromCapture[name]
    guard let capabilities else {
      // An older host: plain keys from the first eight, nothing else.
      if !chord, let named, AppControlKeys.basic.contains(named) { send(.key(named, modifiers: [])) }
      return
    }
    let held = host.filter { capabilities.modifiers.contains($0) }
    if let named, capabilities.keys.contains(named) {
      send(.key(named, modifiers: held))
    } else if chord, name.count == 1, capabilities.chordCharacters.contains(name.lowercased()) {
      send(.key(name.lowercased(), modifiers: held))
    }
  }

  func pressEscape() { send(.key("Escape", modifiers: [])) }

  /// A shortcut from the menu.
  func press(_ shortcut: AppControlShortcut, primary: String) {
    let modifiers = shortcut.modifiers(primary: primary)
    guard modifiers.isEmpty || capabilities != nil else {
      notice = "Shortcuts need a newer \(Brand.name) on the computer."
      return
    }
    if modifiers.isEmpty, capabilities == nil, !AppControlKeys.basic.contains(shortcut.key) {
      notice = "That key needs a newer \(Brand.name) on the computer."
      return
    }
    ADEHaptics.light()
    send(.key(shortcut.key, modifiers: modifiers))
  }

  // MARK: Sending

  private var viewport: CGSize? {
    guard let width = session?.frameViewportWidth, let height = session?.frameViewportHeight,
          width > 0, height > 0 else { return nil }
    return CGSize(width: width, height: height)
  }

  /// A point in the drawn picture to the app's viewport. Nil off the picture.
  private func viewportPoint(_ point: CGPoint) -> CGPoint? {
    guard let viewport, point.x >= 0, point.y >= 0, point.x < 1, point.y < 1 else { return nil }
    return CGPoint(x: point.x * viewport.width, y: point.y * viewport.height)
  }

  private static func bounded(_ value: Int) -> Int { min(max(value, -maxScroll), maxScroll) }

  /// At most `limit` points, the first and last kept, the rest evenly picked.
  nonisolated static func thinned(_ points: [CGPoint], to limit: Int) -> [CGPoint] {
    guard points.count > limit, limit >= 2 else { return points }
    let step = Double(points.count - 1) / Double(limit - 1)
    return (0..<limit).map { points[Int((Double($0) * step).rounded())] }
  }

  private func send(_ event: AppControlInputEvent) {
    guard active else { return }
    if let live {
      if case .key(let key, let modifiers) = event { live.press(key, modifiers: modifiers) }
      return
    }
    guard let session, let service, service.isLaneMachineConnected(laneId: session.laneId),
          session.phase == .live, let frame = session.shownFrame else {
      end(notice: "Control ended. The picture stopped.")
      return
    }
    guard frame.sessionId == appSessionId else {
      end(notice: "Control ended. The app changed.")
      return
    }
    queue.enqueue((event, frame), merge: { last, next in
      // A resize must invalidate the whole batch, even if the last action
      // saw a fresh frame. Keep the oldest frame for the host's check.
      Self.merge(last.event, next.event).map { ($0, last.frame) }
    }, send: { [weak self] next in
      try await self?.deliver(next)
    }, onFailure: { [weak self] error in
      self?.queue.cancelAll()
      self?.refused(error)
    }, onOverflow: { [weak self] _ in
      self?.notice = "The connection fell behind. Unsent input was dropped."
    })
  }

  private func deliver(_ next: Action) async throws {
    guard let session, let service, service.isLaneMachineConnected(laneId: session.laneId) else {
      end(notice: "Control ended. The connection dropped.")
      return
    }
    guard session.phase == .live, session.shownFrame?.sessionId == appSessionId else {
      end(notice: "Control ended. The app changed.")
      return
    }
    try await service.appControlInput(
      laneId: session.laneId,
      subscriptionId: session.subscriptionId,
      frame: next.frame,
      event: next.event
    )
  }

  /// A refusal of input or of one of the viewer's app commands.
  func refused(_ error: Error) {
    switch (error as NSError).userInfo["ADEErrorCode"] as? String {
    case "app_control_input_stale_view":
      notice = "The app changed. Try again."
    case "app_control_input_not_connected", "not_connected", "unsupported_action",
         "unsupported_command", "forbidden_command":
      end(notice: "Control ended. The app is no longer connected.")
    case LiveSurfaceErrorCode.controlTaken:
      end(notice: LiveSurfaceModel.ControlLoss.taken.message)
    case "app_control_input_invalid":
      notice = "The app couldn't take that."
    default:
      notice = "The app didn't respond to that."
    }
  }

  private static func merge(_ last: AppControlInputEvent, _ next: AppControlInputEvent) -> AppControlInputEvent? {
    switch (last, next) {
    case (.scroll(let point, let dxA, let dyA), .scroll(let same, let dxB, let dyB)) where point == same:
      guard abs(dxA + dxB) <= maxScroll, abs(dyA + dyB) <= maxScroll else { return nil }
      return .scroll(point, dx: dxA + dxB, dy: dyA + dyB)
    case (.text(let a), .text(let b)) where a.utf8.count + b.utf8.count <= maxMergedText:
      return .text(a + b)
    default:
      return nil
    }
  }
}

// MARK: - Touch rules

/// Touches on the stage to intents, with time handed in so the rules are pure.
///
/// Watching: a tap (opens or closes the menu), a double tap (zoom), one finger
/// pans a zoomed picture, two fingers pinch, and a finger held still takes over.
///
/// Controlling: a tap clicks at once and a quick second tap makes it a double
/// click. One finger moving scrolls from where it landed. Held still it arms:
/// lifted there it right-clicks, moved it draws a drag. Two fingers always
/// pinch and pan the picture on the phone only; they never reach the app, and
/// a drag they interrupt is dropped, not sent.
struct AppControlTouchInterpreter {
  enum Intent: Equatable {
    case tap(CGPoint)
    case doubleTap(CGPoint)
    case secondaryTap(CGPoint)
    /// Watching, a finger was held long enough to mean it.
    case takeOver
    case holdArmed(CGPoint)
    case scroll(from: CGPoint, by: CGSize)
    case scrollEnded(from: CGPoint)
    case dragMoved([CGPoint])
    case dragEnded([CGPoint])
    case dragCancelled
    case pinchBegan(distance: CGFloat, centroid: CGPoint)
    case pinchChanged(distance: CGFloat, centroid: CGPoint)
    case pinchEnded
    case pan(by: CGSize)
    case panEnded
  }

  static let slop: CGFloat = 8
  static let tapDuration: TimeInterval = 0.35
  static let holdDuration: TimeInterval = 0.45
  /// The device viewers' `LiveStageTouch.holdToControl`.
  static let takeOverDuration: TimeInterval = 0.6
  static let doubleTapGap: TimeInterval = 0.32
  static let doubleTapDistance: CGFloat = 30

  private enum Kind { case undecided, held, scroll, drag, pan, pinch, finished }

  var controlling = false
  /// Arming a drag needs a host that takes one; without it a hold right-clicks.
  var canDrag = true

  private var touches: [Int: CGPoint] = [:]
  private var order: [Int] = []
  private var kind: Kind = .undecided
  private var start: CGPoint = .zero
  private var startedAt: TimeInterval = 0
  private var maxFingers = 0
  private var travel: CGFloat = 0
  private var path: [CGPoint] = []
  private var lastTap: (time: TimeInterval, location: CGPoint)?

  var isActive: Bool { !touches.isEmpty }

  mutating func began(_ samples: [MacDesktopTouchSample], at time: TimeInterval) -> [Intent] {
    var intents: [Intent] = []
    if touches.isEmpty {
      kind = .undecided
      start = samples.first?.location ?? .zero
      startedAt = time
      maxFingers = 0
      travel = 0
      path = []
      order = []
    }
    for sample in samples {
      if touches[sample.id] == nil { order.append(sample.id) }
      touches[sample.id] = sample.location
    }
    maxFingers = max(maxFingers, touches.count)
    if touches.count >= 2, kind != .pinch, kind != .finished {
      if kind == .drag || kind == .held { intents.append(.dragCancelled) }
      if kind == .pan { intents.append(.panEnded) }
      kind = .pinch
      if let pair = pair { intents.append(.pinchBegan(distance: pair.distance, centroid: pair.centroid)) }
    }
    return intents
  }

  /// Called on a timer while one finger is down and still.
  mutating func holdTick(at time: TimeInterval) -> [Intent] {
    // The timer and the touch use two clocks a few milliseconds apart.
    let needed = (controlling ? Self.holdDuration : Self.takeOverDuration) - 0.03
    guard kind == .undecided, touches.count == 1, maxFingers == 1,
          travel <= Self.slop, time - startedAt >= needed else { return [] }
    guard controlling else {
      kind = .finished
      return [.takeOver]
    }
    kind = .held
    return [.holdArmed(start)]
  }

  /// The finger that just landed was for something else: its tap does nothing.
  /// It may still scroll or pinch.
  mutating func ignoresTap() { startedAt = -.infinity }

  mutating func moved(_ samples: [MacDesktopTouchSample], at time: TimeInterval) -> [Intent] {
    guard !touches.isEmpty else { return [] }
    var delta = CGSize.zero
    for sample in samples {
      guard let previous = touches[sample.id] else { continue }
      if touches.count == 1 {
        delta.width += sample.location.x - previous.x
        delta.height += sample.location.y - previous.y
      }
      touches[sample.id] = sample.location
    }
    switch kind {
    case .pinch:
      guard let pair else { return [] }
      return [.pinchChanged(distance: pair.distance, centroid: pair.centroid)]
    case .finished:
      return []
    default:
      break
    }
    guard touches.count == 1, let current = touches.values.first else { return [] }
    travel = hypot(current.x - start.x, current.y - start.y)
    switch kind {
    case .undecided:
      guard travel > Self.slop else { return [] }
      if controlling {
        kind = .scroll
        return [.scroll(from: start, by: CGSize(width: current.x - start.x, height: current.y - start.y))]
      }
      kind = .pan
      return [.pan(by: CGSize(width: current.x - start.x, height: current.y - start.y))]
    case .held:
      guard travel > Self.slop, canDrag else { return [] }
      kind = .drag
      path = [start, current]
      return [.dragMoved(path)]
    case .drag:
      if let last = path.last, hypot(current.x - last.x, current.y - last.y) >= 2 {
        path.append(current)
        // The host takes a bounded path; the phone keeps a generous trail.
        if path.count > 512 { path = AppControlInputController.thinned(path, to: 256) }
      }
      return [.dragMoved(path)]
    case .scroll:
      return delta == .zero ? [] : [.scroll(from: start, by: delta)]
    case .pan:
      return delta == .zero ? [] : [.pan(by: delta)]
    case .pinch, .finished:
      return []
    }
  }

  mutating func ended(_ ids: [Int], at time: TimeInterval) -> [Intent] {
    for id in ids {
      touches.removeValue(forKey: id)
      order.removeAll { $0 == id }
    }
    if !touches.isEmpty {
      // A finger of the pinch lifted: the pinch is over, the rest is ignored.
      if kind == .pinch, touches.count < 2 {
        kind = .finished
        return [.pinchEnded]
      }
      return []
    }
    defer { kind = .undecided }
    switch kind {
    case .undecided:
      guard maxFingers == 1 else { return [] }
      let duration = time - startedAt
      guard duration.isFinite else { return [] }
      if controlling, duration >= Self.holdDuration { return [.secondaryTap(start)] }
      guard duration <= Self.tapDuration else { return [] }
      if let lastTap, time - lastTap.time <= Self.doubleTapGap,
         hypot(lastTap.location.x - start.x, lastTap.location.y - start.y) <= Self.doubleTapDistance {
        self.lastTap = nil
        return [.doubleTap(lastTap.location)]
      }
      lastTap = (time, start)
      return [.tap(start)]
    case .held:
      lastTap = nil
      return [.secondaryTap(start)]
    case .drag:
      lastTap = nil
      return [.dragEnded(path)]
    case .pan:
      return [.panEnded]
    case .pinch:
      return [.pinchEnded]
    case .scroll:
      lastTap = nil
      return [.scrollEnded(from: start)]
    case .finished:
      lastTap = nil
      return []
    }
  }

  mutating func cancelled() -> [Intent] {
    var intents: [Intent] = []
    switch kind {
    case .held, .drag: intents.append(.dragCancelled)
    case .pinch: intents.append(.pinchEnded)
    case .pan: intents.append(.panEnded)
    default: break
    }
    touches.removeAll()
    order.removeAll()
    kind = .undecided
    // The finger may still be on the glass. Its lift is nothing any more: a
    // hold that took control must not also right-click.
    maxFingers = 0
    lastTap = nil
    return intents
  }

  /// The two oldest fingers still down.
  private var pair: (distance: CGFloat, centroid: CGPoint)? {
    let ids = order.prefix(2)
    guard ids.count == 2, let a = touches[ids.first!], let b = touches[ids.last!] else { return nil }
    return (max(hypot(a.x - b.x, a.y - b.y), 1), CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2))
  }
}

// MARK: - Stage mapping

/// Where the picture is drawn on the stage, and the way back from a stage
/// point to a point on the unturned, unzoomed picture.
///
/// The picture is laid out at its own size, turned a quarter clockwise when
/// asked, fitted in `rect`, then scaled about the rect's centre and moved by
/// the zoom's offset.
struct AppControlStageMapping: Equatable {
  /// The turned picture's fitted rect, in stage points.
  var rect: CGRect
  var turned: Bool
  var zoom: MacDesktopZoom

  /// The picture's own (unturned) size as drawn at 1x.
  var contentSize: CGSize {
    turned ? CGSize(width: rect.height, height: rect.width) : rect.size
  }

  /// A stage point on the picture, or nil off it.
  func contentPoint(fromStage point: CGPoint) -> CGPoint? {
    guard rect.width > 0, rect.height > 0, zoom.scale > 0 else { return nil }
    let center = CGPoint(x: rect.midX, y: rect.midY)
    // Undo the zoom: scaled about the centre, then moved.
    let shown = CGPoint(
      x: (point.x - center.x - zoom.offset.width) / zoom.scale,
      y: (point.y - center.y - zoom.offset.height) / zoom.scale
    )
    // Undo the quarter turn: shown = (-y, x) of the content's vector.
    let vector = turned ? CGPoint(x: shown.y, y: -shown.x) : shown
    let size = contentSize
    let content = CGPoint(x: size.width / 2 + vector.x, y: size.height / 2 + vector.y)
    guard content.x >= 0, content.y >= 0, content.x < size.width, content.y < size.height else { return nil }
    return content
  }

  /// Like `contentPoint`, but kept on the picture: for a drag that runs past an edge.
  func clampedContentPoint(fromStage point: CGPoint) -> CGPoint {
    let center = CGPoint(x: rect.midX, y: rect.midY)
    let shown = CGPoint(
      x: (point.x - center.x - zoom.offset.width) / max(zoom.scale, 0.01),
      y: (point.y - center.y - zoom.offset.height) / max(zoom.scale, 0.01)
    )
    let vector = turned ? CGPoint(x: shown.y, y: -shown.x) : shown
    let size = contentSize
    return CGPoint(
      x: min(max(size.width / 2 + vector.x, 0), max(size.width - 0.5, 0)),
      y: min(max(size.height / 2 + vector.y, 0), max(size.height - 0.5, 0))
    )
  }

  /// A content point as fractions of the picture.
  func fraction(_ content: CGPoint) -> CGPoint {
    let size = contentSize
    return CGPoint(x: content.x / max(size.width, 1), y: content.y / max(size.height, 1))
  }

  /// A finger's travel on the stage as fractions of the picture.
  func fractionDelta(fromStage delta: CGSize) -> CGSize {
    let travel = contentDelta(fromStage: delta)
    let size = contentSize
    return CGSize(width: travel.width / max(size.width, 1), height: travel.height / max(size.height, 1))
  }

  /// A finger's travel on the stage as travel on the content.
  func contentDelta(fromStage delta: CGSize) -> CGSize {
    let scaled = CGSize(width: delta.width / max(zoom.scale, 0.01), height: delta.height / max(zoom.scale, 0.01))
    return turned ? CGSize(width: scaled.height, height: -scaled.width) : scaled
  }

  /// A point in the rect's own unscaled space, which `MacDesktopZoom` anchors on.
  func rectLocal(_ point: CGPoint) -> CGPoint {
    CGPoint(x: point.x - rect.minX, y: point.y - rect.minY)
  }
}
