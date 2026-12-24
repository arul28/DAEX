import CoreGraphics
import Foundation
import OSLog

/// Isolated publisher for live stream telemetry (FPS, bitrate, RTT, latency).
/// Observed only by isolated telemetry leaves (`LiveStageSpeedOverlay` and
/// `LiveStageOrbSpeedSubtitle`), so 4 Hz telemetry ticks never invalidate the
/// full `AppleDeviceViewer` or `AndroidDeviceViewer` view body.
@MainActor
final class AppleStreamSpeedStore: ObservableObject {
  @Published private(set) var speed = AppleViewerSpeed()

  func update(_ next: AppleViewerSpeed) {
    guard speed != next else { return }
    speed = next
  }
}

/// The part of a live device stream both viewers share: the socket, the
/// decoder, the health clock, the speed readout and the quiet automatic
/// redial. The simulator's model and the emulator's hold one each and keep
/// only what differs: how a ticket is asked for, the device's status, and
/// Control.
///
/// The owning model publishes for it. Structural changes (`health`,
/// `contentPixelSize`) send the model's `objectWillChange` (`onWillChange`),
/// while high-frequency telemetry lives in `speedStore` so steady-state
/// streaming causes zero full-viewer SwiftUI re-evaluations.
///
/// The frames themselves never come here: the socket and the decoder work on
/// the socket's own queue, and report changes and a few updates a second.
@MainActor
final class AppleStreamSession {
  /// Sends the owning model's `objectWillChange`.
  var onWillChange: (() -> Void)?
  /// The owning model's connect: asks for a fresh ticket and opens it.
  /// `keepPicture` stays true across automatic recovery redials so the last
  /// decoded frame remains on glass instead of flashing black.
  var dial: ((Bool) async -> Void)?
  /// The video socket opened: a new viewer, as the host sees it.
  var onSocketOpen: (() -> Void)?

  /// True while the display layer still holds a decoded picture across a soft
  /// recovery reconnect (cleared on stop, explicit reconnect, device-off, or failure).
  var retainedPicture = false {
    willSet {
      if newValue != retainedPicture {
        onWillChange?()
      }
    }
  }

  var health = AppleStreamHealth() {
    willSet {
      // Only view-visible health changes (`phase`, `sawFrame`) invalidate
      // observers. Per-frame `lastFrameAt` watchdog updates and no-op 1 Hz
      // ticks must not re-render the viewer at the video frame rate.
      if newValue.phase != health.phase || newValue.sawFrame != health.sawFrame {
        onWillChange?()
      }
    }
  }
  /// Isolated telemetry store observed only by speed readout leaves.
  let speedStore = AppleStreamSpeedStore()
  /// The decoded picture's pixel size, set only when it changes: a rotation
  /// or a Duo fold resizes the stage once, not per frame.
  var contentPixelSize = CGSize(width: 9, height: 19.5) {
    willSet {
      if newValue != contentPixelSize {
        onWillChange?()
      }
    }
  }
  /// Per-frame rotation stamped in-band inside header byte 6 by newer helpers,
  /// guaranteeing Frame N is never rendered with Posture N-1.
  var frameRotation: AppleDisplayRotation? {
    willSet {
      if newValue != frameRotation {
        onWillChange?()
      }
    }
  }
  /// Per-frame screen id stamped in-band inside header byte 7 (`1` cover, `3` inner).
  var frameScreenID: UInt8? {
    willSet {
      if newValue != frameScreenID {
        onWillChange?()
      }
    }
  }

  let decoder: AppleStreamDecoder
  let socket: AppleStreamSocket
  var ticket: AppleStreamTicket?
  /// The video's size in pixels, from the stream's config record.
  var configPixels: CGSize?
  var started = false
  private(set) var visible = true
  /// The frame rate, the bitrate and the tap-to-picture clock.
  var latency: AppleStreamTelemetry { decoder.telemetry }
  private var networkStats: AppleStreamNetworkStats?
  private var lastSpeedPublish = Date.distantPast
  /// Automatic redials after a transient drop, and the one that is pending.
  private var retryPolicy = AppleStreamRetryPolicy()
  private var retryTask: Task<Void, Never>?
  /// When a previously streaming session first stalled/reconnected, so short
  /// transient hiccups (< `AppleStreamHealth.softControlGrace`) keep Control active.
  private var interruptedSince: Date?

  private let log: Logger
  /// What the stream says when its video is not Annex-B.
  private let undecodableMessage: String
  /// Whether a stream that stops sending frames is stalled. False for the
  /// emulator, whose encoder sends a frame only when the screen changes: once
  /// frames came, a quiet stream is a still screen, and only the first-frame
  /// timeout runs.
  private let watchesFrameStalls: Bool
  /// Whether each tap's round trip to the screen goes to the log.
  private let logsTapToFrame: Bool

  init(log: Logger, undecodableMessage: String, watchesFrameStalls: Bool, logsTapToFrame: Bool) {
    self.log = log
    self.undecodableMessage = undecodableMessage
    self.watchesFrameStalls = watchesFrameStalls
    self.logsTapToFrame = logsTapToFrame
    let socket = AppleStreamSocket()
    let decoder = AppleStreamDecoder(queue: socket.queue) { [weak socket] in socket?.requestKeyframe() }
    self.socket = socket
    self.decoder = decoder
    socket.receiveRecords { record, connection in decoder.consume(record, connection: connection) }
    decoder.onEvent = { [weak self] event, connection in
      // A frame of a connection that was closed meanwhile must not say that
      // the next one is streaming.
      guard let self, connection == self.socket.connection else { return }
      self.handle(event)
    }
    socket.onOpen = { [weak self] in
      guard let self else { return }
      let now = Date()
      self.health.socketOpened(at: now)
      self.retryPolicy.streamOpened(at: now)
      self.onSocketOpen?()
    }
    socket.onStats = { [weak self] stats in
      self?.networkStats = stats
    }
  }

  /// Closes the stream for good (the view went away).
  func stop() {
    started = false
    cancelAutoRetry()
    retryPolicy.reset()
    interruptedSince = nil
    retainedPicture = false
    frameRotation = nil
    frameScreenID = nil
    socket.setVisible(false)
    socket.close()
    decoder.reset(removingDisplayedImage: true)
    health.reset()
  }

  /// The Reconnect action: the person asked, so the automatic budget refills.
  func reconnect() async {
    cancelAutoRetry()
    retryPolicy.reset()
    await redial(keepPicture: false)
  }

  /// The app came back to a stream that it left: a new dial, with the last
  /// picture up and marked as not live until a new frame.
  func resume() async {
    cancelAutoRetry()
    retryPolicy.reset()
    let keepPicture = retainedPicture || health.sawFrame
    if keepPicture {
      retainedPicture = true
      health.reconnecting()
    }
    await redial(keepPicture: keepPicture)
  }

  /// A fresh ticket, not a redial of the old one: tickets are short-lived and
  /// single-use by design, so reusing one would fail in a way that reads like
  /// a broken computer.
  private func redial(keepPicture: Bool = false) async {
    socket.close()
    retainedPicture = keepPicture && (retainedPicture || health.sawFrame)
    decoder.reset(removingDisplayedImage: !retainedPicture)
    ticket = nil
    configPixels = nil
    if !retainedPicture {
      frameRotation = nil
      frameScreenID = nil
    }
    await dial?(retainedPicture)
  }

  /// Whether anyone is looking. False when nothing changed. Going away
  /// cancels a pending redial: none behind the person's back. Coming back is
  /// the model's to redial.
  func setVisible(_ nextVisible: Bool) -> Bool {
    guard visible != nextVisible else { return false }
    visible = nextVisible
    socket.setVisible(nextVisible)
    if !nextVisible {
      cancelAutoRetry()
    }
    return true
  }

  /// Opens the video socket for a fresh ticket, at the address of the machine
  /// that minted it.
  func openSocket(
    _ ticket: AppleStreamTicket,
    endpoint: (address: String?, fallbackPort: Int),
    unreachableMessage: String,
    keepPicture: Bool = false
  ) {
    guard
      let url = appleStreamSocketURL(
        ticketURL: ticket.url,
        path: ticket.path,
        token: ticket.token,
        connectedAddress: endpoint.address,
        fallbackPort: endpoint.fallbackPort
      )
    else {
      retainedPicture = false
      health.fail(unreachableMessage)
      return
    }
    let retain = keepPicture && (retainedPicture || health.sawFrame)
    retainedPicture = retain
    health.connecting()
    decoder.reset(removingDisplayedImage: !retain)
    socket.connect(url: url, token: ticket.token)
    socket.setVisible(visible)
  }

  /// The health clock, once a second. True when the phase just flipped into
  /// `.stalled` (either first frame never arrived OR a live stream went quiet),
  /// signalling the model to attempt a quiet recovery redial.
  func tickHealth(now: Date) -> Bool {
    let before = health.phase
    guard watchesFrameStalls || before == .connecting else { return false }
    health.tick(now: now)
    let enteredStall = (before == .connecting || before == .streaming) && health.phase == .stalled
    if enteredStall, interruptedSince == nil {
      interruptedSince = now
    }
    return enteredStall
  }

  /// Why Control has to end now, or nil: sustained stream outage past soft
  /// recovery grace, terminal failure, or nobody has touched it for `idleTimeout`.
  func controlEndNotice(now: Date, lastControlActivity: Date, idleTimeout: TimeInterval) -> String? {
    switch health.phase {
    case .streaming:
      interruptedSince = nil
    case .reconnecting, .connecting, .requestingTicket, .stalled:
      // Transient recovery window: hold Control across brief fold or Wi-Fi hiccups.
      if interruptedSince == nil { interruptedSince = now }
      if let since = interruptedSince, now.timeIntervalSince(since) >= AppleStreamHealth.softControlGrace {
        return "Control ended: the picture stopped."
      }
    case .idle, .failed, .unsupported:
      return "Control ended: the picture stopped."
    }
    if now.timeIntervalSince(lastControlActivity) >= idleTimeout {
      return "Control ended after 5 idle minutes."
    }
    return nil
  }

  /// Schedules one automatic redial, with a fresh ticket, and says so. False
  /// when the failure has to be shown instead (see `AppleStreamRetryPolicy`).
  func scheduleAutoRetry(transient: Bool, keepPicture: Bool = false) -> Bool {
    if retryTask != nil { return true }
    guard let delay = retryPolicy.nextDelay(transient: transient, started: started, visible: visible) else {
      return false
    }
    if interruptedSince == nil { interruptedSince = Date() }
    let retain = keepPicture && (retainedPicture || health.sawFrame)
    retainedPicture = retain
    socket.close()
    decoder.reset(removingDisplayedImage: !retain)
    health.reconnecting()
    log.notice("stream redial \(self.retryPolicy.attempts, privacy: .public) in \(delay, privacy: .public)s")
    retryTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
      guard let self, !Task.isCancelled else { return }
      self.retryTask = nil
      guard self.started, self.visible else { return }
      await self.redial(keepPicture: retain)
    }
    return true
  }

  func cancelAutoRetry() {
    retryTask?.cancel()
    retryTask = nil
  }

  private func handle(_ event: AppleStreamDecoderEvent) {
    switch event {
    case .config(let pixels, let annexB):
      guard annexB else {
        // The decoder is built from inline SPS/PPS (or VPS/SPS/PPS), so a stream
        // that is not Annex-B would configure cleanly and then show nothing.
        retainedPicture = false
        health.fail(undecodableMessage)
        socket.close()
        return
      }
      if let pixels { configPixels = pixels }
    case .geometry(let geometry):
      // The decoder holds the frame that carries these until this returns, so
      // Frame N never renders with Posture N-1.
      if let rotation = geometry.rotation, frameRotation != rotation { frameRotation = rotation }
      if let screenID = geometry.screenID, frameScreenID != screenID { frameScreenID = screenID }
      if let size = geometry.pixelSize, size != contentPixelSize { contentPixelSize = size }
    case .frame(let now, let tapToFrameMs):
      interruptedSince = nil
      retainedPicture = true
      health.frameDecoded(at: now)
      retryPolicy.frameDecoded(at: now)
      if let ms = tapToFrameMs, logsTapToFrame {
        log.notice(
          "tap→frame \(Int(ms.rounded()))ms rtt=\(Int(self.networkStats?.rttMs ?? -1))ms"
        )
      }
      publishSpeed(now: now, force: tapToFrameMs != nil)
    }
  }

  /// At most four times a second: the readout is for people, and updating the
  /// isolated speed leaves per frame would churn telemetry text at video FPS.
  func publishSpeed(now: Date, force: Bool) {
    guard force || now.timeIntervalSince(lastSpeedPublish) >= 0.25 else { return }
    lastSpeedPublish = now
    let reading = latency.reading(now: now)
    speedStore.update(AppleViewerSpeed(
      fps: health.phase == .streaming ? reading.fps : nil,
      kbps: health.phase == .streaming ? reading.kbps : nil,
      rttMs: networkStats?.rttMs,
      tapToFrameMs: reading.tapToFrameMs,
      skipped: networkStats?.skipped
    ))
  }
}
