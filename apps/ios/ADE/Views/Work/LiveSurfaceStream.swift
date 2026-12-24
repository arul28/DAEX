import Combine
import CoreGraphics
import OSLog
import SwiftUI
import UIKit

private let liveSurfaceLog = Logger(subsystem: "com.ade.ios", category: "live-surface")

// MARK: - Input

/// One live input on an App Control app or a browser tab, as its video socket
/// carries it. Points and wheel distances are fractions of the picture, so the
/// picture's size on the phone never matters: the page moves under the finger
/// one to one.
enum LiveSurfaceInput: Equatable {
  enum Button: String { case left, right }

  case down(CGPoint, button: Button = .left, clicks: Int = 1)
  case move(CGPoint)
  case up(CGPoint)
  /// Lifts a press that was not meant to end here.
  case cancel
  case wheel(CGPoint, dx: CGFloat, dy: CGFloat)
  /// A host key name or a shortcut's character, and the held modifiers.
  case key(String, modifiers: [String] = [])
  case text(String)

  /// The host takes 2,000 UTF-16 units a message.
  static let maxTextUnits = 1_800

  /// The JSON the host reads. Nil for a value it would refuse.
  var message: String? {
    switch self {
    case .down(let point, let button, let clicks):
      return "{\"t\":\"ptr\",\"p\":\"down\",\(Self.at(point)),\"b\":\"\(button.rawValue)\",\"c\":\(min(max(clicks, 1), 3))}"
    case .move(let point):
      return "{\"t\":\"ptr\",\"p\":\"move\",\(Self.at(point))}"
    case .up(let point):
      return "{\"t\":\"ptr\",\"p\":\"up\",\(Self.at(point))}"
    case .cancel:
      return "{\"t\":\"ptr\",\"p\":\"cancel\"}"
    case .wheel(let point, let dx, let dy):
      guard dx.isFinite, dy.isFinite, dx != 0 || dy != 0 else { return nil }
      return "{\"t\":\"wheel\",\(Self.at(point)),\"dx\":\(Self.number(dx)),\"dy\":\(Self.number(dy))}"
    case .key(let key, let modifiers):
      return Self.json(modifiers.isEmpty ? ["t": "key", "k": key] : ["t": "key", "k": key, "m": modifiers])
    case .text(let text):
      return text.isEmpty ? nil : Self.json(["t": "text", "s": text])
    }
  }

  /// Lifts a held button, so it always has to arrive.
  var lifts: Bool {
    switch self {
    case .up, .cancel: return true
    default: return false
    }
  }

  /// Old movement is worth nothing. A press, a key or text always is.
  var isMovement: Bool {
    switch self {
    case .move, .wheel: return true
    default: return false
    }
  }

  /// `text` with plain line breaks, without the control characters a host refuses.
  static func typable(_ text: String) -> String {
    let lines = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    return String(lines.unicodeScalars.filter { scalar in
      scalar == "\n" || scalar == "\t" || (scalar.value >= 0x20 && scalar.value != 0x7f)
    })
  }

  /// `text` in messages the host takes.
  static func texts(_ text: String) -> [LiveSurfaceInput] {
    var chunks: [LiveSurfaceInput] = []
    var chunk = ""
    var units = 0
    for character in typable(text) {
      let size = character.utf16.count
      guard size <= maxTextUnits else { continue }
      if units + size > maxTextUnits {
        chunks.append(.text(chunk))
        chunk = ""
        units = 0
      }
      chunk.append(character)
      units += size
    }
    if !chunk.isEmpty { chunks.append(.text(chunk)) }
    return chunks
  }

  private static func at(_ point: CGPoint) -> String {
    "\"x\":\(number(min(max(point.x, 0), 1))),\"y\":\(number(min(max(point.y, 0), 1)))"
  }

  /// Plain decimal digits: JSON has no locale and no exponent surprises here.
  private static func number(_ value: CGFloat) -> String {
    String(format: "%.5f", locale: Locale(identifier: "en_US_POSIX"), Double(value))
  }

  private static func json(_ object: [String: Any]) -> String? {
    (try? JSONSerialization.data(withJSONObject: object)).flatMap { String(data: $0, encoding: .utf8) }
  }
}

// MARK: - Pictures

/// Takes each record on the socket's queue and sends H.264 to the decoder. A
/// host with no encoder sends whole JPEG pictures on the same socket, and
/// those become the contents of `layer`.
private final class LiveSurfacePictures: @unchecked Sendable {
  /// The JPEG picture. On the main actor only.
  let layer = CALayer()
  /// One JPEG is ready: its image, its connection, and the tap it answered.
  @MainActor var onPicture: ((CGImage, Int, Date, Double?) -> Void)?

  private static let maxBytes = 8 * 1024 * 1024
  private let decoder: AppleStreamDecoder

  // Only on the socket's queue from here on.
  private var connection = 0
  private var jpeg = false
  /// One picture of this connection could not be read, and the log says so.
  private var reportedUnreadable = false

  init(decoder: AppleStreamDecoder) {
    self.decoder = decoder
    layer.contentsGravity = .resize
    layer.backgroundColor = UIColor.black.cgColor
  }

  func consume(_ record: AppleStreamRecord, connection next: Int) {
    if next != connection {
      connection = next
      jpeg = false
      reportedUnreadable = false
    }
    switch record {
    case .config(let codec, _, _, _):
      jpeg = codec == "jpeg"
      if !jpeg { decoder.consume(record, connection: next) }
    case .accessUnit(_, let bytes, _, _):
      if jpeg {
        show(bytes)
      } else {
        decoder.consume(record, connection: next)
      }
    }
  }

  /// Decoded here, off the main thread. The relay paces the stream by the acks
  /// this queue sends, so a slow decode asks for fewer pictures.
  private func show(_ bytes: Data) {
    let telemetry = decoder.telemetry
    telemetry.received(bytes: bytes.count, at: Date())
    guard bytes.count <= Self.maxBytes, let picture = UIImage(data: bytes),
          let image = (picture.preparingForDisplay() ?? picture).cgImage
    else {
      if !reportedUnreadable {
        reportedUnreadable = true
        liveSurfaceLog.error("unreadable picture of \(bytes.count, privacy: .public) bytes")
      }
      return
    }
    let now = Date()
    let tapMs = telemetry.decoded(bytes: bytes.count, keyframe: true, at: now)
    let source = connection
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.onPicture?(image, source, now, tapMs) }
    }
  }
}

// MARK: - Model

/// The live view of one App Control app or browser tab: its video (or JPEG
/// pictures) and this phone's input, on one socket.
///
/// Built on the device viewers' `AppleStreamSession`. What differs:
///
/// - **A still page sends no frames**, so only the first-frame timeout runs.
/// - **Every lost socket is dialed again** with a new ticket. The last picture
///   stays on glass and control is asked for again, so a short drop shows as a
///   pause.
/// - **A host without live video** (an older one, or one with no way to read
///   the surface) sets `needsFallback`, and the viewer shows the
///   picture-by-picture view instead.
/// - **Control is granted, never assumed.** A stream ticket is a viewer's, so
///   the phone asks over its own controller connection and renews the grant
///   while it drives.
///
/// Between `start` and `stop` the model runs its own clock and watches the
/// connection to the computer; a viewer only says what to watch and whether
/// anyone looks.
@MainActor
final class LiveSurfaceModel: ObservableObject {
  enum Control: Equatable {
    case off
    /// Asked for. Input waits for the answer for a moment.
    case asking
    case on
  }

  enum ControlLoss: Equatable {
    /// Another device drives it now.
    case taken
    /// The computer said no, or could not be asked.
    case refused
    /// The app behind the picture is another one now.
    case changed
    /// Nobody touched it, or the picture stayed away: the sentence to show.
    case timedOut(String)

    var message: String {
      switch self {
      case .taken: return "Another device took control. You're watching."
      case .refused: return "Couldn't take control. Try again."
      case .changed: return "Control ended. The app changed."
      case .timedOut(let text): return text
      }
    }
  }

  @Published private(set) var control: Control = .off
  /// The older, picture-by-picture view is the one to show.
  @Published private(set) var needsFallback = false
  /// A JPEG picture covers the video layer.
  @Published private(set) var stillShown = false
  /// The app is not connected or the tab is not open: nothing to show yet.
  @Published private(set) var notRunning = false

  /// Control this viewer held ended without the person ending it.
  var onControlLost: ((ControlLoss) -> Void)?

  /// App Control: the app session the picture is of.
  private(set) var appSessionId: String?
  private(set) var target: LiveSurfaceTarget?

  private let stream = AppleStreamSession(
    log: liveSurfaceLog,
    undecodableMessage: "This computer is sending video this phone can't decode.",
    watchesFrameStalls: false,
    logsTapToFrame: false
  )
  private let pictures: LiveSurfacePictures
  private weak var service: SyncService?

  /// Each dial's own number: an answer to an earlier one changes nothing.
  private var dialNumber = 0
  /// The socket of the newest ticket is open. Control is asked for on it only.
  private var socketOpen = false
  /// This view showed a live picture at least once since it opened.
  private var everShown = false
  /// Sockets that ended before the first picture.
  private var fruitless = 0
  /// Quick redials since a socket last stayed up.
  private var redials = 0
  /// When this socket showed its first picture.
  private var shownSince: Date?
  /// When the newest picture came.
  private var pictureAt: Date?
  /// Asks again after a wait: a drop, an app that is not there yet, or live
  /// video that failed.
  private var laterTask: Task<Void, Never>?
  private var clock: Task<Void, Never>?
  private var connectionWatch: AnyCancellable?
  /// Back on screen, and no picture has come since. The old socket may be dead.
  private var returnedAt: Date?

  private var wantsControl = false
  /// The person asked just now, so control may be taken from another device. A
  /// renewal may not.
  private var mayTake = false
  private var asking = false
  /// The host took this phone's input for the socket that is open now. After a
  /// drop control stays on, and input waits until the new socket has it too.
  private var granted = false
  /// When the person asked, until the host answers.
  private var askedAt: Date?
  /// Goes up whenever control is given back: an answer to an ask from before
  /// that is not about the control wanted now.
  private var releases = 0
  private var failedAsks = 0
  private var renewTask: Task<Void, Never>?
  /// The app session control was asked for.
  private var controlledSessionId: String?
  private var lastControlActivity = Date()
  private var held = false
  private var waiting: [(input: LiveSurfaceInput, at: Date)] = []
  private var pendingMove: CGPoint?
  private var pendingWheel: (at: CGPoint, dx: CGFloat, dy: CGFloat)?
  private var flushQueued = false

  /// Well before the host's 30 s.
  private static let renewEvery: TimeInterval = 10
  private static let askAgainAfter: TimeInterval = 3
  /// "Taking over…" is over by then, whatever the host does.
  private static let askTimeout: TimeInterval = 10
  private static let maxFailedAsks = 6
  static let controlIdleTimeout: TimeInterval = 5 * 60
  /// Input older than this would land on another picture.
  private static let waitingInputAge: TimeInterval = 1.5
  private static let maxWaitingInput = 64
  /// A socket that brings nothing twice is not reachable: show the older view
  /// and keep trying behind it.
  private static let maxFruitless = 2
  private static let notRunningDelay: TimeInterval = 2
  private static let unavailableDelay: TimeInterval = 20
  private static let returnGrace: TimeInterval = 2

  init() {
    pictures = LiveSurfacePictures(decoder: stream.decoder)
    stream.onWillChange = { [weak self] in self?.objectWillChange.send() }
    stream.dial = { [weak self] keepPicture in await self?.connect(keepPicture: keepPicture) }
    stream.onSocketOpen = { [weak self] in
      guard let self else { return }
      self.socketOpen = true
      // A new socket is a new viewer to the host: ask for control again.
      self.askControl()
    }
    let pictures = pictures
    stream.socket.receiveRecords { record, connection in pictures.consume(record, connection: connection) }
    pictures.onPicture = { [weak self] image, connection, at, tapMs in
      self?.show(image, connection: connection, at: at, tapMs: tapMs)
    }
    let sessionEvents = stream.decoder.onEvent
    stream.decoder.onEvent = { [weak self] event, connection in
      sessionEvents?(event, connection)
      guard let self, case .frame = event, connection == self.stream.socket.connection else { return }
      if self.stillShown { self.clearStill() }
      self.pictureArrived()
    }
    stream.socket.onError = { [weak self] failure in
      liveSurfaceLog.notice("socket ended: \(failure.message, privacy: .public)")
      self?.lost()
    }
    stream.socket.onControlNote = { [weak self] state in self?.controlNote(state) }
  }

  // MARK: What the viewer reads

  var health: AppleStreamHealth { stream.health }
  var speedStore: AppleStreamSpeedStore { stream.speedStore }
  var decoder: AppleStreamDecoder { stream.decoder }
  var stillLayer: CALayer { pictures.layer }
  var contentPixelSize: CGSize { stream.contentPixelSize }

  /// The picture's own shape, once there is a picture.
  var aspect: CGFloat? {
    let size = contentPixelSize
    guard hasPicture, size.width > 0, size.height > 0 else { return nil }
    return size.width / size.height
  }

  /// A live picture is on glass, or the last one through a short drop.
  var hasPicture: Bool { stream.health.sawFrame || stream.retainedPicture }
  /// The picture moves with the surface right now.
  var isLive: Bool { stream.health.phase == .streaming }
  /// This is the view to show.
  var showsLive: Bool { hasPicture && !needsFallback }

  /// The picture shows what the page became after `moment`: one came since, or
  /// the video ran on for a second and the page had nothing to redraw. The
  /// picture kept through a drop never does.
  func showsPage(since moment: Date?) -> Bool {
    guard isLive else { return false }
    guard let moment else { return true }
    if let pictureAt, pictureAt >= moment { return true }
    return Date().timeIntervalSince(moment) >= 1
  }

  /// Whether the host lets this phone drive the surface.
  var canControl: Bool {
    guard let service, let target else { return false }
    return service.supportsLiveSurfaceControl(target)
  }

  // MARK: Life

  /// Watches `target`. The same target again changes nothing.
  func start(_ target: LiveSurfaceTarget, using service: SyncService) {
    if self.target == target, stream.started || !service.supportsLiveSurface(target) { return }
    stop()
    self.service = service
    self.target = target
    watch(service, laneId: target.laneId)
    guard service.supportsLiveSurface(target) else {
      // An older computer. `tick` starts once it is one with live video.
      needsFallback = true
      return
    }
    stream.started = true
    Task { await connect(keepPicture: false) }
  }

  /// The clock and the connection, for as long as something is watched.
  private func watch(_ service: SyncService, laneId: String) {
    clock = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(1))
        guard !Task.isCancelled, let self else { return }
        self.tick()
      }
    }
    // Changes only: a view that draws again must not cut a wait short.
    let connected: AnyPublisher<Bool, Never>
    if workParseRemoteLaneId(laneId) != nil, let fleet = service.machineFleet {
      // A different machine can reconnect without any change to the focused socket.
      connected = service.$connectionState.combineLatest(fleet.$machines)
        .receive(on: DispatchQueue.main)
        .map { [weak service] _ in
          MainActor.assumeIsolated { service?.isLaneMachineConnected(laneId: laneId) == true }
        }
        .eraseToAnyPublisher()
    } else {
      connected = service.$connectionState.map { $0 == .connected }.eraseToAnyPublisher()
    }
    connectionWatch = connected.removeDuplicates()
      .dropFirst()
      .receive(on: DispatchQueue.main)
      .sink { [weak self] connected in
        guard connected else { return }
        MainActor.assumeIsolated { self?.connectionReturned() }
      }
  }

  func stop() {
    endControl()
    leaveSocket()
    clock?.cancel()
    clock = nil
    connectionWatch = nil
    laterTask?.cancel()
    laterTask = nil
    returnedAt = nil
    everShown = false
    fruitless = 0
    redials = 0
    shownSince = nil
    pictureAt = nil
    appSessionId = nil
    target = nil
    clearStill()
    stream.stop()
    stream.ticket = nil
    if needsFallback { needsFallback = false }
    if notRunning { notRunning = false }
  }

  /// The person asked for a new connection.
  func reconnect() {
    guard stream.started else { return }
    laterTask?.cancel()
    laterTask = nil
    fruitless = 0
    redials = 0
    leaveSocket()
    Task { await stream.reconnect() }
  }

  /// The open socket is over: an answer that is still on its way for it
  /// changes nothing, and input waits for the next one.
  private func leaveSocket() {
    dialNumber += 1
    socketOpen = false
    granted = false
  }

  /// The connection to the computer is back: a wait between two tries ends.
  private func connectionReturned() {
    guard stream.started, stream.visible else { return }
    switch stream.health.phase {
    case .streaming, .connecting, .requestingTicket: return
    default: dialAgain()
    }
  }

  func setVisible(_ visible: Bool) {
    if !visible { endControl() }
    guard stream.setVisible(visible), stream.started else { return }
    guard visible else {
      laterTask?.cancel()
      laterTask = nil
      return
    }
    if stream.health.phase == .streaming {
      // The host resumes the open socket at a keyframe. `tick` dials again
      // when it was lost while nobody looked.
      returnedAt = Date()
    } else {
      dialAgain()
    }
  }

  /// Once a second.
  private func tick() {
    guard stream.started else {
      if stream.visible, let target, let service { start(target, using: service) }
      return
    }
    let now = Date()
    if stream.tickHealth(now: now) { lost() }
    if let returnedAt, now.timeIntervalSince(returnedAt) >= Self.returnGrace { lost() }
    if control == .asking, let askedAt, now.timeIntervalSince(askedAt) >= Self.askTimeout {
      loseControl(.refused, revoke: true)
    }
    if control == .on,
       let notice = stream.controlEndNotice(now: now, lastControlActivity: lastControlActivity, idleTimeout: Self.controlIdleTimeout) {
      loseControl(.timedOut(notice), revoke: true)
    }
    stream.publishSpeed(now: now, force: true)
  }

  private func connect(keepPicture: Bool) async {
    guard stream.started, let service, let target else { return }
    leaveSocket()
    let dial = dialNumber
    returnedAt = nil
    shownSince = nil
    stream.health.requestTicket()
    let ticket: LiveSurfaceTicket
    do {
      ticket = try await service.requestLiveSurfaceTicket(target)
    } catch {
      guard stream.started, dial == dialNumber else { return }
      ticketFailed(error)
      return
    }
    guard stream.started, dial == dialNumber else { return }
    if notRunning { notRunning = false }
    appSessionId = ticket.sessionId
    // Control, or the ask for it, was for the app that is gone. So was the input that waits.
    if wantsControl, let controlledSessionId, controlledSessionId != ticket.sessionId {
      loseControl(.changed, revoke: false)
    }
    stream.ticket = ticket.stream
    stream.openSocket(
      ticket.stream,
      endpoint: service.appleStreamEndpoint(laneId: target.laneId),
      unreachableMessage: "The computer sent an address this phone can't reach.",
      keepPicture: keepPicture
    )
    if case .failed = stream.health.phase { lost() }
  }

  private func ticketFailed(_ error: Error) {
    let code = LiveSurfaceErrorCode.of(error)
    liveSurfaceLog.notice("ticket refused: \(code ?? "-", privacy: .public)")
    switch code {
    case LiveSurfaceErrorCode.notRunning:
      // The app restarts, or the page is gone. Worth asking, in no hurry.
      stream.health.reconnecting()
      if !notRunning { notRunning = true }
      askLater(Self.notRunningDelay)
    case LiveSurfaceErrorCode.unavailable:
      fallBack(retry: true)
    case "unsupported_action", "unsupported_command", "forbidden_command":
      // A host without live video keeps not having it.
      fallBack(retry: false)
    default:
      lost()
    }
  }

  /// The socket ended or brought nothing: dial again with the picture kept,
  /// and after a few quick tries show the older view.
  ///
  /// The waits are the device viewers'. The count is kept here, by how long
  /// the socket showed a picture: a still page may send only one.
  private func lost() {
    guard stream.started, laterTask == nil else { return }
    if let shownSince, Date().timeIntervalSince(shownSince) >= AppleStreamRetryPolicy.steadyAfter { redials = 0 }
    shownSince = nil
    returnedAt = nil
    leaveSocket()
    // Hidden: coming back dials.
    guard stream.visible else { return }
    if !everShown { fruitless += 1 }
    let delays = AppleStreamRetryPolicy.delays
    guard everShown || fruitless < Self.maxFruitless, redials < delays.count else {
      fallBack(retry: true)
      return
    }
    let delay = delays[redials]
    redials += 1
    liveSurfaceLog.notice("redial \(self.redials, privacy: .public) in \(delay, privacy: .public)s")
    stream.socket.close()
    stream.retainedPicture = hasPicture
    stream.health.reconnecting()
    askLater(delay)
  }

  private func fallBack(retry: Bool) {
    liveSurfaceLog.notice("showing pictures instead, retry=\(retry, privacy: .public)")
    if wantsControl { loseControl(.timedOut("Control ended. The picture stopped."), revoke: true) }
    stream.socket.close()
    stream.health.reconnecting()
    if !needsFallback { needsFallback = true }
    if retry { askLater(Self.unavailableDelay) }
  }

  private func askLater(_ delay: TimeInterval) {
    laterTask?.cancel()
    laterTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(delay))
      guard let self, !Task.isCancelled else { return }
      self.laterTask = nil
      self.dialAgain()
    }
  }

  /// A new ticket, with the last picture kept meanwhile.
  private func dialAgain() {
    guard stream.started, stream.visible else { return }
    let keepPicture = hasPicture
    laterTask?.cancel()
    laterTask = nil
    leaveSocket()
    stream.socket.close()
    stream.retainedPicture = keepPicture
    Task { await connect(keepPicture: keepPicture) }
  }

  // MARK: Pictures

  private func show(_ image: CGImage, connection: Int, at now: Date, tapMs: Double?) {
    guard stream.started, connection == stream.socket.connection else { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    pictures.layer.contents = image
    CATransaction.commit()
    let size = CGSize(width: image.width, height: image.height)
    if size != stream.contentPixelSize { stream.contentPixelSize = size }
    if !stillShown { stillShown = true }
    stream.retainedPicture = true
    stream.health.frameDecoded(at: now)
    pictureArrived()
    stream.publishSpeed(now: now, force: tapMs != nil)
  }

  private func clearStill() {
    if stillShown { stillShown = false }
    pictures.layer.contents = nil
  }

  private func pictureArrived() {
    everShown = true
    let now = Date()
    pictureAt = now
    if shownSince == nil { shownSince = now }
    returnedAt = nil
    if needsFallback { needsFallback = false }
    if notRunning { notRunning = false }
  }

  // MARK: Control

  /// The person took control: this phone may take it from another device.
  func takeControl() {
    guard stream.started, canControl else { return }
    wantsControl = true
    mayTake = true
    failedAsks = 0
    lastControlActivity = Date()
    if controlledSessionId == nil { controlledSessionId = appSessionId }
    if control == .off {
      control = .asking
      askedAt = Date()
    }
    askControl()
  }

  func endControl() {
    guard wantsControl || control != .off else { return }
    release(revoke: true)
  }

  /// The person used a control that is not a touch: the idle clock starts again.
  func noteControlActivity() {
    lastControlActivity = Date()
  }

  /// For what goes to the page beside the socket (Back, an address): true once
  /// this phone drives it. Until then another device still may, and the
  /// computer refuses it.
  func waitForControl() async -> Bool {
    if control == .off { takeControl() }
    while control == .asking {
      do { try await Task.sleep(for: .milliseconds(50)) } catch { return false }
    }
    return control == .on
  }

  private func release(revoke: Bool) {
    if held { transmit(.cancel) }
    held = false
    wantsControl = false
    mayTake = false
    granted = false
    askedAt = nil
    releases += 1
    controlledSessionId = nil
    renewTask?.cancel()
    renewTask = nil
    waiting = []
    pendingMove = nil
    pendingWheel = nil
    if control != .off { control = .off }
    guard revoke, let service, let target, let viewerId = stream.ticket?.viewerId else { return }
    let session = appSessionId
    Task { await Self.giveBack(target, viewerId: viewerId, appSessionId: session, using: service) }
  }

  /// Best effort: the host also ends control when the socket closes, and after
  /// its own 30 s.
  private static func giveBack(
    _ target: LiveSurfaceTarget, viewerId: String, appSessionId: String?, using service: SyncService
  ) async {
    do {
      try await service.grantLiveSurfaceControl(target, viewerId: viewerId, appSessionId: appSessionId, revoke: true)
    } catch {
      liveSurfaceLog.notice("giving control back failed: \(LiveSurfaceErrorCode.of(error) ?? "-", privacy: .public)")
    }
  }

  private func loseControl(_ loss: ControlLoss, revoke: Bool) {
    guard wantsControl || control != .off else { return }
    liveSurfaceLog.notice("control lost: \(String(describing: loss), privacy: .public)")
    release(revoke: revoke)
    onControlLost?(loss)
  }

  private func askControl() {
    guard wantsControl, !asking, stream.visible, socketOpen,
          let service, let target, let viewerId = stream.ticket?.viewerId else { return }
    renewTask?.cancel()
    asking = true
    let dial = dialNumber
    let releases = releases
    let session = appSessionId
    if controlledSessionId == nil { controlledSessionId = session }
    let renew = !mayTake
    Task { [weak self] in
      var failure: Error?
      do {
        try await service.grantLiveSurfaceControl(target, viewerId: viewerId, appSessionId: session, renew: renew)
      } catch {
        failure = error
      }
      guard let self else { return }
      self.asking = false
      guard dial == self.dialNumber, releases == self.releases else {
        // The socket was replaced, or control was given back, meanwhile.
        if self.wantsControl {
          self.askControl()
        } else if failure == nil {
          await Self.giveBack(target, viewerId: viewerId, appSessionId: session, using: service)
        }
        return
      }
      if let failure {
        self.askFailed(failure)
        return
      }
      self.granted = true
      self.askedAt = nil
      self.mayTake = false
      self.failedAsks = 0
      if self.control != .on { self.control = .on }
      self.renew(after: Self.renewEvery)
      self.sendWaiting()
    }
  }

  private func askFailed(_ error: Error) {
    guard wantsControl else { return }
    if LiveSurfaceErrorCode.of(error) == LiveSurfaceErrorCode.controlTaken {
      loseControl(.taken, revoke: false)
      return
    }
    failedAsks += 1
    // A renewal the network lost. The grant still has time left.
    if control == .on, failedAsks <= Self.maxFailedAsks {
      renew(after: Self.askAgainAfter)
      return
    }
    liveSurfaceLog.notice("control ask failed: \(LiveSurfaceErrorCode.of(error) ?? "-", privacy: .public)")
    loseControl(control == .on ? .timedOut("Control ended. The connection dropped.") : .refused, revoke: false)
  }

  private func renew(after delay: TimeInterval) {
    renewTask?.cancel()
    renewTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(delay))
      guard let self, !Task.isCancelled else { return }
      self.askControl()
    }
  }

  private func controlNote(_ state: String) {
    switch state {
    case "taken": loseControl(.taken, revoke: false)
    // It ran out, or the surface changed under it. Still wanted: ask again.
    case "ended" where wantsControl:
      granted = false
      askControl()
    default: break
    }
  }

  // MARK: Sending

  /// Sends one input. False when this phone does not drive the live view.
  @discardableResult
  func send(_ input: LiveSurfaceInput) -> Bool {
    guard wantsControl else { return false }
    let now = Date()
    lastControlActivity = now
    guard granted else {
      if waiting.count < Self.maxWaitingInput || !input.isMovement { waiting.append((input, now)) }
      return true
    }
    switch input {
    case .move(let point):
      pendingMove = point
      queueFlush()
    case .wheel(let point, let dx, let dy):
      pendingWheel = (point, (pendingWheel?.dx ?? 0) + dx, (pendingWheel?.dy ?? 0) + dy)
      queueFlush()
    default:
      // Movement before a press or a key arrives before it.
      flushMovement()
      transmit(input)
    }
    return true
  }

  /// A press and its release at one point.
  func click(at point: CGPoint, button: LiveSurfaceInput.Button = .left, clicks: Int = 1) {
    send(.down(point, button: button, clicks: clicks))
    send(.up(point))
  }

  func type(_ text: String) {
    for input in LiveSurfaceInput.texts(text) { send(input) }
  }

  /// A key by its page name (`Enter`, `ArrowUp`, a shortcut's character). The
  /// wire calls the arrows `Up`, `Down`, `Left` and `Right`.
  func press(_ key: String, modifiers: [String] = []) {
    let name = key.hasPrefix("Arrow") ? String(key.dropFirst("Arrow".count)) : key
    send(.key(name, modifiers: modifiers))
  }

  /// A key by `MacDesktopKeyCapture`'s name. One the page could not take does
  /// nothing.
  func pressCaptured(_ name: String, modifiers: [String]) {
    let held = modifiers.compactMap { AppControlKeys.modifierFromCapture[$0] }
    let chord = held.contains { $0 != "Shift" }
    if !chord, name == "space" {
      type(" ")
    } else if let key = AppControlKeys.fromCapture[name] {
      press(key, modifiers: held)
    } else if chord, name.count == 1 {
      press(name.lowercased(), modifiers: held)
    }
  }

  /// One act of a finger on the picture.
  func perform(_ act: LiveSurfaceAct) {
    switch act {
    case .began: break
    case .tap(let point):
      ADEHaptics.light()
      click(at: point)
    case .doubleTap(let point):
      ADEHaptics.light()
      click(at: point, clicks: 2)
    case .secondaryTap(let point): click(at: point, button: .right)
    case .scroll(let point, let travel): send(.wheel(point, dx: -travel.width, dy: -travel.height))
    case .dragBegan(let point): send(.down(point))
    case .dragMoved(let point): send(.move(point))
    case .dragEnded(let point): send(.up(point))
    case .dragCancelled: send(.cancel)
    // A drag went out as it happened.
    case .drag: break
    }
  }

  private func sendWaiting() {
    let now = Date()
    let fresh = waiting.filter { now.timeIntervalSince($0.at) <= Self.waitingInputAge }
    waiting = []
    for entry in fresh { send(entry.input) }
  }

  /// A finger reports several samples in one pass of the main loop. They go
  /// out as one: the newest place, the sum of the turns.
  private func queueFlush() {
    guard !flushQueued else { return }
    flushQueued = true
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.flushMovement() }
    }
  }

  private func flushMovement() {
    flushQueued = false
    if let wheel = pendingWheel {
      pendingWheel = nil
      transmit(.wheel(wheel.at, dx: wheel.dx, dy: wheel.dy))
    }
    if let point = pendingMove {
      pendingMove = nil
      transmit(.move(point))
    }
  }

  private func transmit(_ input: LiveSurfaceInput) {
    guard let message = input.message else { return }
    if case .down = input { held = true }
    if input.lifts { held = false }
    switch input {
    case .down, .wheel, .key, .text: stream.latency.gestureSent(at: Date())
    default: break
    }
    stream.socket.sendLiveInput(message)
  }

  #if DEBUG
  /// A fixture: a live picture of this size, drawn by the viewer itself.
  func installPreview(size: CGSize, controlling: Bool, speed: AppleViewerSpeed = AppleViewerSpeed(fps: 60, kbps: 1_640, rttMs: 24)) {
    stream.contentPixelSize = size
    stream.health.frameDecoded(at: Date())
    stream.speedStore.update(speed)
    control = controlling ? .on : .off
  }
  #endif
}

// MARK: - Picture view

/// The live picture, filling its frame: the video, or the JPEG over it.
struct LiveSurfacePicture: View {
  @ObservedObject var surface: LiveSurfaceModel

  var body: some View {
    ZStack {
      AppleStreamLayerView(layer: surface.decoder.layer, fills: true)
      if surface.stillShown {
        LiveSurfaceStillView(picture: surface.stillLayer)
      }
    }
    .adeReplayMasked()
  }
}

extension View {
  /// Fades a picture that stopped moving, and with `note` says why. A short
  /// drop is over before it shows.
  func liveSurfaceDims(_ stopped: Bool, note: Bool = false, offline: Bool = false) -> some View {
    let fade: Animation = stopped ? .easeInOut(duration: 0.4).delay(1) : .easeOut(duration: 0.15)
    return opacity(stopped ? 0.55 : 1)
      .overlay(alignment: .top) {
        LiveHeldPictureTag(offline: offline)
          .padding(.top, 14)
          .opacity(note ? 1 : 0)
          .accessibilityHidden(!note)
          .allowsHitTesting(false)
      }
      .animation(fade, value: stopped)
      .animation(note ? .easeInOut(duration: 0.4).delay(1) : .easeOut(duration: 0.15), value: note)
  }
}

private struct LiveSurfaceStillView: UIViewRepresentable {
  let picture: CALayer

  func makeUIView(context: Context) -> LiveSurfaceStillHostView { LiveSurfaceStillHostView(picture: picture) }
  func updateUIView(_ uiView: LiveSurfaceStillHostView, context: Context) {}
}

/// Hosts the model's own layer, so a rebuilt view keeps the picture.
private final class LiveSurfaceStillHostView: UIView {
  private let picture: CALayer

  init(picture: CALayer) {
    self.picture = picture
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    layer.addSublayer(picture)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    picture.frame = bounds
    CATransaction.commit()
  }
}
