import Combine
import CryptoKit
import SwiftUI
import UIKit

/// The computer refuses a stream subscription id over 128 characters
/// (`appControl.streamSubscribe`, `macDesktop.streamSubscribe`).
let workLiveStreamSubscriptionIdMaxLength = 128

/// This phone's id for one live stream (App Control, Mac Desktop) of one lane.
/// The readable `ios-<device>-<kind>-<lane>` when it fits; a lane id that
/// makes it too long (a lane on another machine) gets a fixed-length hash of
/// it instead. Either way it is the same for a subscribe and its unsubscribe,
/// and differs per device, kind and lane.
func workLiveStreamSubscriptionId(deviceId: String, kind: String, laneId: String) -> String {
  let readable = "ios-\(deviceId)-\(kind)-\(laneId)"
  guard readable.count > workLiveStreamSubscriptionIdMaxLength else { return readable }
  let digest = SHA256.hash(data: Data(readable.utf8)).map { String(format: "%02x", $0) }.joined()
  return "ios-\(kind)-\(digest)"
}

// MARK: - Frames

/// One decoded App Control frame. The host sends JPEG screencast frames, each
/// a whole picture, so there is no decoder state: the newest frame wins.
struct AppControlStreamFrame {
  var subscriptionId: String
  var seq: Int
  var sessionId: String?
  var width: Int
  var height: Int
  var image: UIImage
  /// What turns a point on this frame into a CSS viewport point for the host's
  /// hit-test. Present from a host that sends the frame's own geometry.
  var scaleX: Double?
  var viewportWidth: Double?
  var viewportHeight: Double?

  /// Ceiling on one frame's bytes. The host caps the screencast at 1600×1000
  /// JPEG, which lands far under this; the cap bounds a malformed payload.
  static let maxBytes = 8 * 1024 * 1024

  /// Base64 to a display-ready image. Runs off the main actor.
  static func decode(_ envelope: AppControlStreamFrameEnvelope) -> AppControlStreamFrame? {
    guard envelope.base64Data.utf8.count <= maxBytes * 4 / 3 + 4,
          let data = Data(base64Encoded: envelope.base64Data),
          let image = UIImage(data: data)
    else { return nil }
    return AppControlStreamFrame(
      subscriptionId: envelope.subscriptionId,
      seq: envelope.seq,
      sessionId: envelope.sessionId,
      width: envelope.width > 0 ? envelope.width : Int(image.size.width * image.scale),
      height: envelope.height > 0 ? envelope.height : Int(image.size.height * image.scale),
      image: image.preparingForDisplay() ?? image,
      scaleX: envelope.scaleX,
      viewportWidth: envelope.viewportWidth,
      viewportHeight: envelope.viewportHeight
    )
  }
}

// MARK: - Session

/// One lane's App Control subscription. Frames arrive through
/// `SyncService.registerAppControlStream`; when to start and stop is the
/// view's decision (on screen, foreground, connected, app attached).
@MainActor
final class AppControlLiveSession: ObservableObject {
  enum Phase: Equatable {
    case idle
    case connecting
    /// Subscribed, no frame yet. The app may simply not have repainted.
    case waitingForFrame
    case live
    case ended(reason: String, message: String?)
    case failed(String)
  }

  let laneId: String
  let subscriptionId: String
  let viewerLabel: String?

  @Published private(set) var phase: Phase = .idle
  @Published private(set) var image: UIImage?
  @Published private(set) var pictureWidth: Int?
  @Published private(set) var pictureHeight: Int?
  /// The last frame's own geometry, kept with the picture so a frozen inspect
  /// view can turn a tap back into a CSS viewport point. Nil from older hosts.
  @Published private(set) var frameScaleX: Double?
  @Published private(set) var frameViewportWidth: Double?
  @Published private(set) var frameViewportHeight: Double?

  /// The picture on screen, as the host knows it. Nil until this subscription
  /// shows one, so input never names a picture from before a restart.
  private(set) var shownFrame: AppControlFrameRef?

  private var lastSeq = -1
  private var isStarting = false
  /// Bumped by every stop so a subscribe in flight cannot land on a session
  /// that was torn down while it waited.
  private var generation = 0

  init(laneId: String, subscriptionId: String, viewerLabel: String?) {
    self.laneId = laneId
    self.subscriptionId = subscriptionId
    self.viewerLabel = viewerLabel
  }

  /// The picture's shape. A desktop app window is usually wider than tall, so
  /// 16:10 stands in until the first frame says otherwise.
  var aspectRatio: CGFloat {
    guard let width = pictureWidth, let height = pictureHeight, width > 0, height > 0 else {
      return 16.0 / 10.0
    }
    return CGFloat(width) / CGFloat(height)
  }

  var hasFrame: Bool { image != nil }

  func start(using service: SyncService) async {
    guard !isStarting else { return }
    isStarting = true
    defer { isStarting = false }
    generation += 1
    let token = generation
    lastSeq = -1
    shownFrame = nil
    if image == nil { phase = .connecting }
    do {
      let reply = try await service.appControlStreamSubscribe(
        laneId: laneId,
        subscriptionId: subscriptionId,
        viewerLabel: viewerLabel
      )
      guard token == generation else {
        // Stopped while the subscribe was in flight. The unsubscribe sent then
        // reached the host before this subscription existed there, so it
        // would stream to nobody. Release it, unless a newer view already
        // registered the same id and now shares it.
        if !service.isAppControlStreamRegistered(subscriptionId: subscriptionId),
           service.connectionState == .connected {
          let id = subscriptionId
          Task { try? await service.appControlStreamUnsubscribe(subscriptionId: id) }
        }
        return
      }
      if let width = reply.width, let height = reply.height, width > 0, height > 0 {
        pictureWidth = width
        pictureHeight = height
      }
      if phase != .live { phase = .waitingForFrame }
    } catch {
      guard token == generation else { return }
      phase = .failed(Self.message(for: error))
    }
  }

  /// Safe to call twice and before a start completed.
  func stop(using service: SyncService) {
    generation += 1
    isStarting = false
    service.unregisterAppControlStream(subscriptionId: subscriptionId)
    if service.connectionState == .connected, service.supportsAppControlStream {
      let id = subscriptionId
      Task { try? await service.appControlStreamUnsubscribe(subscriptionId: id) }
    }
    phase = .idle
    image = nil
    lastSeq = -1
    shownFrame = nil
  }

  func consume(_ frame: AppControlStreamFrame) {
    // Decodes finish out of order; an older frame never replaces a newer one.
    guard frame.subscriptionId == subscriptionId, frame.seq > lastSeq else { return }
    switch phase {
    case .idle, .failed, .ended: return
    default: break
    }
    lastSeq = frame.seq
    shownFrame = frame.sessionId.map { AppControlFrameRef(sessionId: $0, seq: frame.seq) }
    image = frame.image
    if frame.width > 0, frame.height > 0 {
      pictureWidth = frame.width
      pictureHeight = frame.height
    }
    if let scaleX = frame.scaleX, scaleX > 0 { frameScaleX = scaleX }
    if let width = frame.viewportWidth, width > 0 { frameViewportWidth = width }
    if let height = frame.viewportHeight, height > 0 { frameViewportHeight = height }
    phase = .live
  }

  func noteEnded(_ ended: AppControlStreamEnded) {
    guard ended.subscriptionId == subscriptionId else { return }
    if ended.reason == "unsubscribed" { return }
    shownFrame = nil
    phase = .ended(reason: ended.reason, message: ended.message)
  }

  private static func message(for error: Error) -> String {
    let nsError = error as NSError
    if (nsError.userInfo["ADEErrorCode"] as? String) == "unsupported_action" {
      return "Live App Control isn't available from this machine."
    }
    return macDesktopVisibleMessage(nsError.localizedDescription, code: nsError.userInfo["ADEErrorCode"] as? String)
      ?? "Couldn't reach App Control on your Mac. Try again."
  }
}

/// A session registered for frames and end notices. The caller's id keeps the
/// card and the full-screen viewer from unsubscribing each other.
@MainActor
func mountAppControlLiveSession(
  laneId: String,
  subscriptionId: String,
  using syncService: SyncService
) -> AppControlLiveSession {
  let session = AppControlLiveSession(
    laneId: laneId,
    subscriptionId: subscriptionId,
    viewerLabel: MacDesktopLiveSession.defaultViewerLabel()
  )
  syncService.registerAppControlStream(
    subscriptionId: session.subscriptionId,
    onFrame: { [weak session] frame in session?.consume(frame) },
    onEnded: { [weak session] ended in session?.noteEnded(ended) }
  )
  return session
}

/// Frames flow only while the app is attached over CDP.
func appControlIsLive(_ appControl: WorkToolsAppControlState?) -> Bool {
  appControl?.status == "connected"
}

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
  private var queue: [(event: AppControlInputEvent, frame: AppControlFrameRef)] = []
  private var draining = false
  /// Bumped when control starts or ends, so a call in flight cannot act on
  /// the next control.
  private var generation = 0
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
    generation += 1
    queue.removeAll()
    draining = false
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
    if let last = queue.last, let merged = Self.merge(last.event, event) {
      // Keep the oldest frame for a batch. A resize in the middle of queued
      // input must invalidate the batch even if its final sample is current.
      queue[queue.count - 1] = (merged, last.frame)
    } else {
      queue.append((event, frame))
    }
    guard !draining else { return }
    draining = true
    let token = generation
    Task { await drain(token: token) }
  }

  private func drain(token: Int) async {
    while token == generation, !queue.isEmpty {
      guard let session, let service, service.connectionState == .connected else {
        end(notice: "Control ended. The connection dropped.")
        return
      }
      guard session.phase == .live, session.shownFrame?.sessionId == appSessionId else {
        end(notice: "Control ended. The app changed.")
        return
      }
      let next = queue.removeFirst()
      do {
        try await service.appControlInput(
          laneId: session.laneId,
          subscriptionId: session.subscriptionId,
          frame: next.frame,
          event: next.event
        )
      } catch {
        guard token == generation else { return }
        // What waited behind a refused input was meant for the same picture.
        queue.removeAll()
        refused(error)
      }
    }
    if token == generation { draining = false }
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
      return .scroll(point, dx: bounded(dxA + dxB), dy: bounded(dyA + dyB))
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
private struct AppControlTouchLayer: View {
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

// MARK: - Picture

/// Clips the card's picture to its rounded slot; the viewer's picture is
/// left unclipped so it can zoom across the whole stage.
private struct AppControlCardClip: ViewModifier {
  var enabled: Bool

  func body(content: Content) -> some View {
    if enabled {
      content.clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    } else {
      content
    }
  }
}

/// The live picture: the newest frame, aspect fit, with an optional pinch,
/// pan and double-tap zoom (the macOS picture's `livePictureZoom`).
struct AppControlLivePicture: View {
  @ObservedObject var session: AppControlLiveSession
  /// The app is attached; drives the Live/Off tag.
  var live: Bool
  var zoomable: Bool = false
  /// Card style (rounded, tinted slot, Live tag on the picture) or viewer
  /// style (bare, on black; the viewer's footer carries the tag, like macOS).
  var inCard: Bool = true
  /// The viewer's corners (rounded over a pane, none full screen). The card
  /// always rounds its slot.
  var cornerRadius: CGFloat = 0
  /// Set while this phone controls the app: touches go to the app, and the
  /// picture keeps the zoom it had.
  var control: AppControlInputController?
  /// A single tap on the picture while it zooms (the viewer's menu).
  var onTap: (() -> Void)?

  @State private var zoom = MacDesktopZoom.identity

  var body: some View {
    ZStack {
      if let image = session.image {
        Image(uiImage: image)
          .resizable()
          .scaledToFit()
          .opacity(live ? 1 : 0.55)
      } else {
        waitingSurface
      }
    }
    .frame(maxWidth: .infinity)
    .aspectRatio(session.aspectRatio, contentMode: .fit)
    .liveStageReportsAspect(session.aspectRatio)
    // The viewer's corners go on the picture itself, so they zoom with it.
    .clipShape(RoundedRectangle(cornerRadius: inCard ? 0 : cornerRadius, style: .continuous))
    .overlay {
      if let control {
        AppControlTouchLayer(session: session, control: control, zoomScale: zoom.scale)
      }
    }
    .livePictureZoom(enabled: zoomable && control == nil, zoom: $zoom, resetsWhenDisabled: false, onTap: onTap)
    .background(
      Color.black.opacity(inCard ? 0.12 : 0),
      in: RoundedRectangle(cornerRadius: inCard ? 12 : 0, style: .continuous)
    )
    // The card clips to its rounded slot. The viewer does not: a zoomed
    // picture may fill the stage, and the stage clips it.
    .modifier(AppControlCardClip(enabled: inCard))
    .overlay(alignment: .topTrailing) {
      if inCard {
        AppControlLiveTag(live: live && session.phase != .idle)
          .padding(8)
          .allowsHitTesting(false)
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(live ? (control == nil ? "App, live" : "App, live, controlling") : "App, off")
  }

  @ViewBuilder
  private var waitingSurface: some View {
    VStack(spacing: 6) {
      switch session.phase {
      case .connecting:
        ProgressView()
        Text("Connecting to the Mac…")
      case .waitingForFrame:
        if live {
          ProgressView()
          Text("Waiting for the app to draw…")
        } else {
          Image(systemName: "macwindow")
            .foregroundStyle(ADEColor.textMuted)
          Text("The app isn't attached.")
        }
      case .ended:
        Image(systemName: "pause.circle")
          .foregroundStyle(ADEColor.textMuted)
        Text("The stream stopped.")
      case .failed(let message):
        Image(systemName: "exclamationmark.triangle")
          .foregroundStyle(ADEColor.warning)
        Text(message)
      case .idle, .live:
        Color.clear
      }
    }
    .font(.caption)
    .foregroundStyle(inCard ? ADEColor.textSecondary : .white.opacity(0.85))
    .multilineTextAlignment(.center)
    .padding(8)
  }
}

/// "Live" or "Off", white on dark like the macOS stage tag.
struct AppControlLiveTag: View {
  let live: Bool

  var body: some View {
    Label(live ? "Live" : "Off", systemImage: live ? "dot.radiowaves.left.and.right" : "pause.circle")
      .font(.caption2.weight(.semibold))
      .foregroundStyle(.white)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(.black.opacity(0.55), in: Capsule())
  }
}

// MARK: - Card

/// The App Control card in the Work tools sheet. Shaped like the macOS card:
/// chips, the live picture (which carries its own error line), and Watch.
struct AppControlCard: View {
  let laneId: String
  let appControl: WorkToolsAppControlState?
  /// Bumped after each tools poll; a stopped stream retries on it.
  let refreshTick: Int
  @Binding var viewerPresented: Bool

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase

  @State private var liveSession: AppControlLiveSession?

  var body: some View {
    ADEKitCard(title: "App Control", hint: subtitle) {
      if let appControl {
        VStack(alignment: .leading, spacing: 10) {
          chips(appControl)
          stage
          watchButton
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        Text("No app is attached in this lane.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .onAppear { updateLiveLifecycle() }
    .onDisappear { stopLiveSession() }
    .onChange(of: scenePhase) { _, _ in updateLiveLifecycle() }
    // Every transition, from the service itself: through the menu-safe
    // publisher a drop and reconnect under an open menu could coalesce
    // into no change, and the stream would not restart.
    .onReceive(syncService.$connectionState.removeDuplicates().receive(on: DispatchQueue.main)) { _ in updateLiveLifecycle() }
    .onChange(of: isLiveCapable) { _, _ in updateLiveLifecycle() }
    .onChange(of: viewerPresented) { _, _ in updateLiveLifecycle() }
    .onChange(of: refreshTick) { _, _ in retryEndedSessionIfNeeded() }
    .fullScreenCover(isPresented: $viewerPresented) {
      AppControlViewer(laneId: laneId, initialState: appControl)
    }
  }

  /// "cdp · Live", the driver and the session's state in a word.
  private var subtitle: String? {
    guard let appControl else { return nil }
    return "\(appControl.driver) · \(appControlStatusLabel(appControl.status))"
  }

  /// One "App" chip. The host's app name is often the launch command
  /// ("npm start"), which is not a name, so the phone never shows it.
  private func chips(_ appControl: WorkToolsAppControlState) -> some View {
    HStack(spacing: 6) {
      appControlChip(text: appControlTagLabel, systemImage: "macwindow")
      Spacer(minLength: 0)
    }
  }

  private func appControlChip(text: String, systemImage: String) -> some View {
    Label(text, systemImage: systemImage)
      .font(.caption)
      .foregroundStyle(ADEColor.textSecondary)
      .lineLimit(1)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(Capsule().fill(ADEColor.textPrimary.opacity(0.08)))
      .overlay(Capsule().stroke(ADEColor.textMuted.opacity(0.25), lineWidth: 1))
  }

  @ViewBuilder
  private var stage: some View {
    if !viewerPresented, let liveSession {
      AppControlLivePicture(session: liveSession, live: appControlIsLive(appControl))
        .onTapGesture {
          ADEHaptics.light()
          viewerPresented = true
        }
    } else {
      placeholder
    }
  }

  /// Same dark slot the macOS card draws when it has no picture.
  private var placeholder: some View {
    let canWatch = syncService.supportsAppControlStream
    let caption = viewerPresented
      ? "Watching full screen"
      : canWatch ? "Tap to watch" : "Live view isn't available from this machine."
    return Button {
      ADEHaptics.light()
      viewerPresented = true
    } label: {
      ZStack {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(Color.black.opacity(0.35))
        VStack(spacing: 6) {
          Image(systemName: "macwindow")
            .font(.title3)
            .foregroundStyle(ADEColor.textMuted)
          Text(caption)
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
            .multilineTextAlignment(.center)
        }
        .padding(.horizontal, 12)
        VStack {
          HStack {
            Spacer(minLength: 0)
            AppControlLiveTag(live: appControlIsLive(appControl))
          }
          Spacer(minLength: 0)
        }
        .padding(8)
      }
      .frame(height: 140)
      .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
      .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
    .buttonStyle(.plain)
    .disabled(!canWatch)
    .accessibilityLabel("Watch this lane's App Control app")
    .accessibilityHint("Opens the app full screen")
  }

  @ViewBuilder
  private var watchButton: some View {
    if syncService.supportsAppControlStream {
      Button {
        ADEHaptics.light()
        viewerPresented = true
      } label: {
        Label("Watch", systemImage: "play.fill")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .padding(.horizontal, 14)
          .padding(.vertical, 8)
          .frame(minHeight: 44)
          .background(Capsule().fill(ADEColor.textPrimary.opacity(0.1)))
      }
      .buttonStyle(.plain)
      .accessibilityHint("Opens the app full screen")
    }
  }

  // MARK: Live lifecycle

  private var isLiveCapable: Bool {
    syncService.supportsAppControlStream && appControl != nil
  }

  private func updateLiveLifecycle() {
    let shouldRun = isLiveCapable
      && !viewerPresented
      && scenePhase == .active
      && syncService.connectionState == .connected
    if shouldRun {
      startLiveSessionIfNeeded()
    } else {
      stopLiveSession()
    }
  }

  private func startLiveSessionIfNeeded() {
    guard liveSession == nil else { return }
    let session = mountAppControlLiveSession(
      laneId: laneId,
      subscriptionId: workLiveStreamSubscriptionId(deviceId: syncService.deviceId, kind: "app-control", laneId: laneId),
      using: syncService
    )
    liveSession = session
    Task { await session.start(using: syncService) }
  }

  private func stopLiveSession() {
    guard let session = liveSession else { return }
    session.stop(using: syncService)
    liveSession = nil
  }

  /// The host ended the subscription (it restarted, or its fan-out went away).
  /// Subscribe again on the next poll while the card is still up.
  private func retryEndedSessionIfNeeded() {
    guard let session = liveSession else { return }
    switch session.phase {
    case .ended, .failed: break
    default: return
    }
    guard isLiveCapable, !viewerPresented, scenePhase == .active,
          syncService.connectionState == .connected else { return }
    Task { await session.start(using: syncService) }
  }
}

/// What every App Control tag on the phone says: the card chip, the lane chip
/// and the viewer's title. Just "App"; the status goes in its own tag.
let appControlTagLabel = "App"

/// The app's session status in a word, for the chip when it is not live.
func appControlStatusLabel(_ status: String) -> String {
  switch status {
  case "connected": return "Live"
  case "starting", "running": return "Starting"
  case "stopping": return "Stopping"
  case "exited", "stopped": return "Off"
  case "failed": return "Failed"
  default: return status.isEmpty ? "Off" : status.capitalized
  }
}

// MARK: - Viewer

/// The live view of the lane's App Control app, on the live stage like the
/// simulator (`LiveStage`). It opens to watch; Control in the menu sends taps,
/// scrolls and typing to the app until it is turned off or the picture stops.
///
/// The picture is the whole surface: full screen on a phone (and the Duo's
/// front screen), or the whole tools pane beside or above the chat on a large
/// display. Nothing is drawn over it but one floating menu button; its menu
/// holds Control, Inspect, Turn, Placement, Reconnect and Close. While
/// watching, the picture zooms (pinch, pan, double-tap) and a single tap opens
/// the menu. Turn draws the
/// picture a quarter turn round, remembered per place (`LiveStageTurns`).
struct AppControlViewer: View {
  let laneId: String
  /// The chat this viewer was opened from, so an inspect handoff goes back to
  /// the right composer. Nil for a viewer opened without a chat.
  var chatSessionId: String?
  /// Where the stage draws it. Changes without re-creating the viewer.
  var presentation: LiveStagePresentation = .fullScreen
  /// What the menu button keeps clear of; nil reads this view's safe area.
  var chromeInsets: EdgeInsets?
  #if DEBUG
  /// Fixture seam (`-adePreviewScreen app-control-viewer`): a seeded state and
  /// a drawn stand-in for the picture, with no sync and no subscription.
  var preview: AppControlViewerPreview?
  #endif

  private static let refreshInterval: Duration = .seconds(3)

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.duoLayout) private var duo

  @State private var appControl: WorkToolsAppControlState?
  @State private var loaded: Bool
  @State private var session: AppControlLiveSession?
  @ObservedObject private var turns = LiveStageTurns.shared
  @State private var menuOpen = false
  /// Off each time the viewer opens, and after every stop of the stream.
  @StateObject private var control = AppControlInputController()
  @State private var keyboardOn = false
  @State private var hint: String?
  @State private var hintTask: Task<Void, Never>?
  /// The frozen inspect view, over everything, until its Close resumes the
  /// live subscription.
  @State private var inspect: LiveInspectMarkupModel?

  #if DEBUG
  init(
    laneId: String,
    initialState: WorkToolsAppControlState?,
    chatSessionId: String? = nil,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil,
    preview: AppControlViewerPreview? = nil
  ) {
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    self.preview = preview
    let state = preview?.appControl ?? initialState
    _appControl = State(initialValue: state)
    _loaded = State(initialValue: state != nil)
  }
  #else
  init(
    laneId: String,
    initialState: WorkToolsAppControlState?,
    chatSessionId: String? = nil,
    presentation: LiveStagePresentation = .fullScreen,
    chromeInsets: EdgeInsets? = nil
  ) {
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    self.presentation = presentation
    self.chromeInsets = chromeInsets
    _appControl = State(initialValue: initialState)
    _loaded = State(initialValue: initialState != nil)
  }
  #endif

  private var isPreview: Bool {
    #if DEBUG
    preview != nil
    #else
    false
    #endif
  }

  var body: some View {
    LiveStageScreenFrame(
      presentation: presentation,
      chromeInsets: chromeInsets,
      turned: turned,
      hint: hint,
      symbolName: control.active ? "cursorarrow.rays" : "ellipsis",
      alert: control.active,
      menuOpen: $menuOpen,
      onBackdropTap: { toggleMenu() },
      picture: { stageContent },
      panel: { menuPanel }
    )
    .background {
      if control.active {
        MacDesktopKeyCapture(
          wantsKeyboard: keyboardOn,
          onText: { control.type($0) },
          onKey: { name, modifiers in control.key(name, modifiers: modifiers) },
          onEscape: { control.pressEscape() },
          onFocusChange: { focused in if !focused, keyboardOn { keyboardOn = false } }
        )
        .frame(width: 1, height: 1)
        .opacity(0.01)
        .accessibilityHidden(true)
      }
    }
    .onChange(of: control.active) { _, active in
      if !active { keyboardOn = false }
      updateIdleTimer()
    }
    .onChange(of: control.notice) { _, notice in
      if let notice { flashHint(notice) }
    }
    .onChange(of: appControlIsLive(appControl)) { _, live in
      if !live { control.end(notice: "Control ended. The app is no longer connected.") }
    }
    .fullScreenCover(isPresented: Binding(
      get: { inspect != nil },
      set: { presented in if !presented, inspect != nil { exitInspect() } }
    )) {
      if let inspect {
        LiveInspectStage(model: inspect, onClose: exitInspect)
      }
    }
    .task(id: laneId) {
      guard !isPreview else { return }
      await refresh()
      while !Task.isCancelled {
        try? await Task.sleep(for: Self.refreshInterval)
        guard !Task.isCancelled else { return }
        await refresh()
      }
    }
    .onAppear {
      updateLifecycle()
      updateIdleTimer()
    }
    .notesLaneWatching(laneId: laneId, tool: "app-control", using: syncService)
    .onDisappear {
      hintTask?.cancel()
      stopSession()
      if !isPreview { UIApplication.shared.isIdleTimerDisabled = false }
    }
    .onChange(of: presentation) { _, _ in updateIdleTimer() }
    .onChange(of: scenePhase) { _, _ in updateLifecycle() }
    // Every transition, from the service itself: through the menu-safe
    // publisher a drop and reconnect under an open menu could coalesce
    // into no change, and the stream would not restart.
    .onReceive(syncService.$connectionState.removeDuplicates().receive(on: DispatchQueue.main)) { _ in updateLifecycle() }
    .onChange(of: isLiveCapable) { _, _ in updateLifecycle() }
  }

  // MARK: - Stage

  private var cornerRadius: CGFloat { presentation.screenCornerRadius }

  @ViewBuilder
  private var stageContent: some View {
    #if DEBUG
    if preview != nil {
      AppControlPreviewPicture()
        .frame(maxWidth: .infinity)
        .aspectRatio(16.0 / 10.0, contentMode: .fit)
        .liveStageReportsAspect(16.0 / 10.0)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .onTapGesture { toggleMenu() }
    } else {
      liveStage
    }
    #else
    liveStage
    #endif
  }

  @ViewBuilder
  private var liveStage: some View {
    if !syncService.supportsAppControlStream {
      stageMessage("Live App Control isn't available from this machine.")
    } else if appControl == nil {
      if loaded {
        stageMessage("No app is attached in this lane.")
      } else {
        ProgressView().tint(.white)
      }
    } else if let session {
      AppControlLivePicture(
        session: session,
        live: appControlIsLive(appControl),
        zoomable: true,
        inCard: false,
        cornerRadius: cornerRadius,
        control: control.active ? control : nil,
        onTap: { toggleMenu() }
      )
      .overlay { controlRing }
    } else if syncService.connectionState != .connected {
      stageMessage("Waiting for the connection to your Mac…")
    } else {
      ProgressView().tint(.white)
    }
  }

  /// Over the pane, the same ring the lane's screen draws while this phone
  /// holds it. Full screen the orange menu button says it.
  @ViewBuilder
  private var controlRing: some View {
    if control.active, presentation.isPane {
      RoundedRectangle(cornerRadius: cornerRadius + 3, style: .continuous)
        .strokeBorder(ADEColor.warning, lineWidth: 3)
        .padding(-3)
        .allowsHitTesting(false)
    }
  }

  private func stageMessage(_ text: String) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(.white.opacity(0.85))
      .multilineTextAlignment(.center)
      .padding(.horizontal, 32)
  }

  // MARK: - Menu

  private var menuPanel: some View {
    LiveStageMenuPanel {
      LiveStageMenuHeader(
        title: appControlTagLabel,
        detail: (control.active ? "Controlling" : "Watching")
          + (appControl.map { appControlIsLive($0) ? " · Live" : " · Off" } ?? "")
          + " · on \(syncService.laneMachineName(laneId: laneId))"
      )

      LiveStageSourceSwitcherRow(
        kind: .app,
        sessionId: chatSessionId,
        laneId: laneId,
        currentLabel: syncService.laneMachineName(laneId: laneId),
        isAgentActive: LiveStage.shared.session?.sourceContext?.isAgentTurnActive == true,
        onMenuDismiss: { menuOpen = false }
      )
      controlRows
      HStack(spacing: 6) {
        if offersInspect, let session {
          AppControlInspectTile(session: session) {
            menuOpen = false
            beginInspect()
          }
        }
        LiveStageMenuTile(title: turned ? "Upright" : "Turn", systemImage: turned ? "rotate.left" : "rotate.right") {
          withAnimation(.spring(response: 0.34, dampingFraction: 0.82)) { turns.toggle(turnKey) }
        }
        .accessibilityHint("Turns the picture a quarter turn so it can fill the screen")
      }
      .padding(.vertical, 2)
      if stageClose != nil, stageContext.choices.count > 1 {
        LiveStagePlacementMenu(context: stageContext) { menuOpen = false }
      }
      if let session {
        AppControlReconnectRow(session: session) {
          menuOpen = false
          reconnect()
        }
      }
      Divider()
        .overlay(Color.white.opacity(0.1))
        .padding(.vertical, 2)
      LiveStageMenuRow(title: "Close", systemImage: "xmark") {
        close()
      }
      .accessibilityIdentifier("AppControlViewer.Close")
    }
  }

  /// Control, or Stop control with the keys the phone's keyboard lacks.
  @ViewBuilder
  private var controlRows: some View {
    if control.active {
      LiveStageMenuRow(title: "Stop control", systemImage: "eye") {
        menuOpen = false
        control.end(notice: "Control is off. You're watching.")
      }
      .accessibilityIdentifier("AppControlViewer.StopControl")
      HStack(spacing: 6) {
        LiveStageMenuTile(title: "Keyboard", systemImage: "keyboard", isOn: keyboardOn) {
          menuOpen = false
          keyboardOn.toggle()
        }
        .accessibilityHint("Types into the field you tapped in the app")
        LiveStageMenuTile(title: "Esc", systemImage: "escape") {
          menuOpen = false
          control.pressEscape()
        }
        .accessibilityLabel("Press Escape")
      }
      .padding(.vertical, 2)
    } else if let session, appControlIsLive(appControl) {
      if syncService.supportsAppControlInput {
        AppControlControlRow(session: session) {
          menuOpen = false
          control.begin(session: session, using: syncService)
        }
      } else {
        LiveStageWatchOnlyNotice(
          blocker: "Update \(Brand.name) on \(syncService.laneMachineName(laneId: laneId)) to control this app from here."
        )
      }
    }
  }

  private var offersInspect: Bool {
    !isPreview && session != nil && syncService.supportsViewerRemoteAction("appControl.inspectPoint")
  }

  private func toggleMenu() {
    ADEHaptics.light()
    withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) { menuOpen.toggle() }
  }

  private func close() {
    menuOpen = false
    if let stageClose {
      stageClose()
    } else {
      stopSession()
      dismiss()
    }
  }

  /// The screen stays awake while the app has the whole display, or while this
  /// phone controls it.
  private func updateIdleTimer() {
    guard !isPreview else { return }
    UIApplication.shared.isIdleTimerDisabled = presentation.isFullScreen || control.active
  }

  private func flashHint(_ text: String) {
    hint = text
    hintTask?.cancel()
    hintTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(2.4))
      guard !Task.isCancelled else { return }
      hint = nil
      control.notice = nil
    }
  }

  // MARK: - Turn

  private var turnKey: String { LiveStageTurns.key("appControl", context: stageContext, layout: duo) }
  private var turned: Bool { turns.isTurned(turnKey) }

  // MARK: - Data

  private var isLiveCapable: Bool {
    syncService.supportsAppControlStream && appControl != nil
  }

  /// Keeps the last good state on a failed read.
  private func refresh() async {
    guard syncService.supportsWorkToolsState else {
      loaded = true
      return
    }
    guard let next = try? await syncService.fetchWorkToolsLaneState(laneId: laneId) else { return }
    guard !Task.isCancelled else { return }
    appControl = next.appControl
    loaded = true
    if let session {
      switch session.phase {
      case .ended, .failed:
        if isLiveCapable, scenePhase == .active, syncService.connectionState == .connected {
          Task { await session.start(using: syncService) }
        }
      default: break
      }
    }
  }

  private func updateLifecycle() {
    guard !isPreview else { return }
    let shouldRun = isLiveCapable
      && inspect == nil
      && scenePhase == .active
      && syncService.connectionState == .connected
    if shouldRun {
      guard session == nil else { return }
      // Distinct from the card's id so the two cannot unsubscribe each other.
      let next = mountAppControlLiveSession(
        laneId: laneId,
        subscriptionId: workLiveStreamSubscriptionId(deviceId: syncService.deviceId, kind: "app-control-viewer", laneId: laneId),
        using: syncService
      )
      session = next
      Task { await next.start(using: syncService) }
    } else {
      stopSession()
    }
  }

  private func stopSession() {
    control.end(notice: "Control ended. The picture stopped.")
    guard let current = session else { return }
    current.stop(using: syncService)
    session = nil
  }

  /// Subscribes again on the same session, as the poll does after an end.
  private func reconnect() {
    guard isLiveCapable, syncService.connectionState == .connected else { return }
    guard let session else {
      updateLifecycle()
      return
    }
    control.end()
    Task { await session.start(using: syncService) }
  }

  // MARK: - Inspect

  /// Freezes the last frame, then stops the subscription. The app itself keeps
  /// running on the Mac — only the stream stops, which is what makes a hit-test
  /// a still picture rather than one that moves under the finger.
  private func beginInspect() {
    guard inspect == nil, let session, let image = session.image else { return }
    ADEHaptics.light()
    let model = LiveInspectMarkupModel(surface: .appControl, laneId: laneId, chatSessionId: chatSessionId)
    model.begin(
      plan: .appControl(
        image: image,
        scaleX: session.frameScaleX.map { CGFloat($0) },
        viewportWidth: session.frameViewportWidth.map { CGFloat($0) },
        viewportHeight: session.frameViewportHeight.map { CGFloat($0) }
      ),
      using: syncService
    )
    inspect = model
    stopSession()
  }

  private func exitInspect() {
    guard inspect != nil else { return }
    inspect = nil
    updateLifecycle()
  }
}

/// Inspect in the menu, once there is a frame to freeze. Its own view so the
/// frame's arrival re-renders the tile, not the viewer.
private struct AppControlInspectTile: View {
  @ObservedObject var session: AppControlLiveSession
  let action: () -> Void

  var body: some View {
    LiveStageMenuTile(title: "Inspect", systemImage: "viewfinder", disabled: session.image == nil, action: action)
      .accessibilityHint("Freezes the picture so you can pick an element and mark it up")
      .accessibilityIdentifier("AppControlViewer.Inspect")
  }
}

/// Control in the menu, once there is a live picture to act on.
private struct AppControlControlRow: View {
  @ObservedObject var session: AppControlLiveSession
  let action: () -> Void

  var body: some View {
    LiveStageMenuRow(
      title: "Control",
      systemImage: "hand.point.up.left",
      tint: ADEColor.warning,
      disabled: session.phase != .live,
      action: action
    )
    .accessibilityHint("Sends your taps, scrolls and typing to the app")
    .accessibilityIdentifier("AppControlViewer.Control")
  }
}

/// Reconnect in the menu while the subscription has ended or failed.
private struct AppControlReconnectRow: View {
  @ObservedObject var session: AppControlLiveSession
  let action: () -> Void

  var body: some View {
    switch session.phase {
    case .ended, .failed, .idle:
      LiveStageMenuRow(title: "Reconnect", systemImage: "arrow.clockwise", action: action)
    default:
      EmptyView()
    }
  }
}

#if DEBUG
/// What the fixture screen seeds the viewer with.
struct AppControlViewerPreview {
  var appControl = WorkToolsAppControlState(appName: "Ghost", status: "connected", driver: "cdp")
}

/// A drawn stand-in for an app window's picture.
struct AppControlPreviewPicture: View {
  var body: some View {
    GeometryReader { proxy in
      let unit = proxy.size.width / 1000
      HStack(spacing: 0) {
        VStack(alignment: .leading, spacing: 16 * unit) {
          ForEach(0..<6, id: \.self) { row in
            RoundedRectangle(cornerRadius: 6 * unit)
              .fill(Color.white.opacity(row == 1 ? 0.3 : 0.12))
              .frame(height: 26 * unit)
          }
          Spacer()
        }
        .padding(24 * unit)
        .frame(width: 240 * unit)
        .background(Color(red: 0.12, green: 0.13, blue: 0.17))
        VStack(alignment: .leading, spacing: 18 * unit) {
          Text("Dashboard")
            .font(.system(size: 40 * unit, weight: .bold))
            .foregroundStyle(.black)
          HStack(spacing: 18 * unit) {
            ForEach(0..<3, id: \.self) { _ in
              RoundedRectangle(cornerRadius: 12 * unit)
                .fill(Color(red: 0.36, green: 0.42, blue: 0.95).opacity(0.18))
                .frame(height: 140 * unit)
            }
          }
          RoundedRectangle(cornerRadius: 12 * unit)
            .fill(Color.gray.opacity(0.14))
          Spacer(minLength: 0)
        }
        .padding(32 * unit)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color(white: 0.97))
      }
    }
  }
}
#endif
