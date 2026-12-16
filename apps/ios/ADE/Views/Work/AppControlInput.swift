import SwiftUI

// MARK: - Control

/// One frame of one app session, named back to the host with each input.
struct AppControlFrameRef: Equatable {
  var sessionId: String
  var seq: Int
}

/// One act on the app. Points and distances are the app's own CSS points.
enum AppControlInputEvent: Equatable {
  case tap(CGPoint)
  case scroll(CGPoint, dx: Int, dy: Int)
  case text(String)
  case key(String)

  var payload: [String: Any] {
    switch self {
    case .tap(let point):
      return ["kind": "tap", "x": Double(point.x), "y": Double(point.y)]
    case .scroll(let point, let dx, let dy):
      return ["kind": "scroll", "x": Double(point.x), "y": Double(point.y), "deltaX": dx, "deltaY": dy]
    case .text(let text):
      return ["kind": "text", "text": text]
    case .key(let key):
      return ["kind": "key", "key": key]
    }
  }
}

/// Control of the app this phone watches. Off until the person turns it on,
/// never remembered, and tied to one subscription and one app session: when
/// either goes away it turns off and drops what it had not sent.
///
/// Input goes out one call at a time and in order. Scrolls and typed text that
/// wait behind a slow call merge; taps and keys never do.
@MainActor
final class AppControlInputController: ObservableObject {
  @Published private(set) var active = false
  /// One line for the person; the viewer shows it and clears it.
  @Published var notice: String?

  private weak var session: AppControlLiveSession?
  private weak var service: SyncService?
  private var appSessionId: String?
  private typealias Action = (event: AppControlInputEvent, frame: AppControlFrameRef)
  private let queue = LiveInputQueue<Action>()
  /// Scroll travel under one CSS point, kept for the next sample.
  private var scrollCarry: CGSize = .zero

  private static let maxScroll = 4_000
  private static let maxMergedText = 2_000

  func begin(session: AppControlLiveSession, using service: SyncService) {
    guard service.supportsAppControlInput, service.connectionState == .connected,
          session.phase == .live, let frame = session.shownFrame else { return }
    reset()
    self.session = session
    self.service = service
    appSessionId = frame.sessionId
    active = true
    notice = "Tap to click, drag to scroll."
  }

  func end(notice: String? = nil) {
    guard active else { return }
    reset()
    active = false
    session = nil
    appSessionId = nil
    if let notice { self.notice = notice }
  }

  private func reset() {
    queue.cancelAll()
    scrollCarry = .zero
  }

  // MARK: The person's acts

  func tap(at point: CGPoint, in size: CGSize) {
    guard let target = viewportPoint(point, in: size) else { return }
    ADEHaptics.light()
    send(.tap(target))
  }

  /// The app's content follows the finger, the way the phone scrolls.
  func scroll(at point: CGPoint, by delta: CGSize, in size: CGSize) {
    guard let target = viewportPoint(point, in: size), let viewport else { return }
    scrollCarry.width -= delta.width / size.width * viewport.width
    scrollCarry.height -= delta.height / size.height * viewport.height
    let dx = Self.bounded(Int(scrollCarry.width))
    let dy = Self.bounded(Int(scrollCarry.height))
    guard dx != 0 || dy != 0 else { return }
    scrollCarry.width -= CGFloat(dx)
    scrollCarry.height -= CGFloat(dy)
    send(.scroll(target, dx: dx, dy: dy))
  }

  func gestureBegan() { scrollCarry = .zero }

  func type(_ text: String) {
    guard !text.isEmpty else { return }
    send(.text(text))
  }

  /// A key by the key capture's name. Chords are not sent: the host takes
  /// plain keys only.
  func key(_ name: String, modifiers: [String]) {
    if name == "space", modifiers.allSatisfy({ $0 == "shift" }) {
      type(" ")
    } else if modifiers.isEmpty, let key = Self.hostKeys[name] {
      send(.key(key))
    }
  }

  func pressEscape() { send(.key("Escape")) }

  private static let hostKeys = [
    "return": "Enter", "tab": "Tab", "backspace": "Backspace",
    "left": "ArrowLeft", "up": "ArrowUp", "right": "ArrowRight", "down": "ArrowDown",
  ]

  // MARK: Sending

  private var viewport: CGSize? {
    guard let width = session?.frameViewportWidth, let height = session?.frameViewportHeight,
          width > 0, height > 0 else { return nil }
    return CGSize(width: width, height: height)
  }

  /// A point in the drawn picture to the app's viewport. Nil off the picture.
  private func viewportPoint(_ point: CGPoint, in size: CGSize) -> CGPoint? {
    guard let viewport, size.width > 0, size.height > 0,
          point.x >= 0, point.y >= 0, point.x < size.width, point.y < size.height else { return nil }
    return CGPoint(x: point.x / size.width * viewport.width, y: point.y / size.height * viewport.height)
  }

  private static func bounded(_ value: Int) -> Int { min(max(value, -maxScroll), maxScroll) }

  private func send(_ event: AppControlInputEvent) {
    guard active else { return }
    guard let session, let service, service.connectionState == .connected,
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
    guard let session, let service, service.connectionState == .connected else {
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

  private func refused(_ error: Error) {
    switch (error as NSError).userInfo["ADEErrorCode"] as? String {
    case "app_control_input_stale_view":
      notice = "The app changed. Try again."
    case "app_control_input_not_connected", "not_connected", "unsupported_action",
         "unsupported_command", "forbidden_command":
      end(notice: "Control ended. The app is no longer connected.")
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

/// Touches to acts: a short still touch of one finger is a tap; one or two
/// fingers moving scroll from where they began. Anything else does nothing.
final class AppControlTouchGesture {
  private static let tapDuration: TimeInterval = 0.5

  private var touches: [Int: CGPoint] = [:]
  private var start: CGPoint = .zero
  private var startedAt: TimeInterval = 0
  private var fingers = 0
  private var travel: CGSize = .zero
  private var scrolling = false

  /// True for the first finger of a new gesture.
  func began(_ samples: [MacDesktopTouchSample], at time: TimeInterval) -> Bool {
    let first = touches.isEmpty
    if first {
      start = samples.first?.location ?? .zero
      startedAt = time
      fingers = 0
      travel = .zero
      scrolling = false
    }
    for sample in samples { touches[sample.id] = sample.location }
    fingers = max(fingers, touches.count)
    return first
  }

  /// The scroll since the last sample, from the gesture's first point.
  func moved(_ samples: [MacDesktopTouchSample], slop: CGFloat) -> (from: CGPoint, by: CGSize)? {
    guard !touches.isEmpty else { return nil }
    // The middle of the fingers: a pinch moves it by nothing.
    let share = 1 / CGFloat(touches.count)
    var delta = CGSize.zero
    for sample in samples {
      guard let previous = touches[sample.id] else { continue }
      delta.width += (sample.location.x - previous.x) * share
      delta.height += (sample.location.y - previous.y) * share
      touches[sample.id] = sample.location
    }
    travel.width += delta.width
    travel.height += delta.height
    guard fingers <= 2 else { return nil }
    if scrolling { return (start, delta) }
    guard (travel.width * travel.width + travel.height * travel.height).squareRoot() > slop else { return nil }
    scrolling = true
    return (start, travel)
  }

  /// The tap, when the last finger lifts from one.
  func ended(_ ids: [Int], at time: TimeInterval) -> CGPoint? {
    for id in ids { touches.removeValue(forKey: id) }
    guard touches.isEmpty, !scrolling, fingers == 1, time - startedAt <= Self.tapDuration else { return nil }
    return start
  }

  func cancelled() {
    touches.removeAll()
    scrolling = false
    fingers = 0
  }
}

/// Takes the picture's touches while this phone controls the app. It sits on
/// the picture itself, so zoom and Turn are already undone in its points.
struct AppControlTouchLayer: View {
  @ObservedObject var session: AppControlLiveSession
  let control: AppControlInputController
  let zoomScale: CGFloat

  @State private var gesture = AppControlTouchGesture()

  var body: some View {
    GeometryReader { proxy in
      MacDesktopTouchSurface(
        onBegan: { samples, time in
          if gesture.began(samples, at: time) { control.gestureBegan() }
        },
        onMoved: { samples, _ in
          guard let scroll = gesture.moved(samples, slop: 8 / max(zoomScale, 1)) else { return }
          control.scroll(at: scroll.from, by: scroll.by, in: proxy.size)
        },
        onEnded: { ids, time in
          guard let point = gesture.ended(ids, at: time) else { return }
          control.tap(at: point, in: proxy.size)
        },
        onCancelled: { gesture.cancelled() }
      )
    }
    .onChange(of: session.phase) { _, phase in
      if phase != .live { control.end(notice: "Control ended. The picture stopped.") }
    }
  }
}
