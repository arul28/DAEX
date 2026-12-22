import Combine
import CoreGraphics
import Foundation
import OSLog
import UIKit

private let appleViewerLog = Logger(subsystem: "com.ade.ios", category: "apple-stream")

/// The speed readout's numbers. Nil is "not measured yet", shown as a dash.
struct AppleViewerSpeed: Equatable {
  var fps: Int?
  var kbps: Double?
  var rttMs: Double?
  var tapToFrameMs: Double?
  var skipped: Int?
}

/// How this viewer's touches and folds reach the simulator.
enum AppleLiveInput {
  /// As sync commands: an older host, or one that refused.
  case unavailable
  /// The host was asked and has not answered. Touches are commands until then.
  case asking
  /// On the video socket.
  case active
}

// MARK: - Model

/// Owns the ticket, the socket, the decoder, the health clock and the mode.
///
/// An `ObservableObject` rather than view state because all of it outlives a
/// SwiftUI body evaluation and must be torn down exactly once, on dismiss.
@MainActor
final class AppleDeviceViewerModel: ObservableObject {
  @Published private(set) var status: AppleDeviceStatus?
  @Published private(set) var mode: AppleDeviceViewerMode = .watching {
    didSet {
      guard mode != oldValue, let syncService else { return }
      agentHold.set(mode == .controlling, chatSessionId: chatSessionId, noun: "simulator", using: syncService)
      if mode == .controlling { startLease() } else { endLease() }
    }
  }
  /// Whether touches and the hinge go out on the video socket. An older host
  /// does not take them there and gets commands, as before.
  @Published private(set) var liveInput: AppleLiveInput = .unavailable {
    didSet { followPhone() }
  }
  private var leaseTask: Task<Void, Never>?
  /// Fires at the host lease's hard deadline so a hung renewal RPC cannot leave
  /// `liveInput == .active` after the host has already expired the grant.
  private var leaseExpiryTask: Task<Void, Never>?
  /// Whose lease `leaseTask` asks for. The host names each socket anew.
  private var leaseViewerId: String?
  private let agentHold = DeviceAgentHold()
  /// A sentence the view flashes once (control ended, a gesture refused).
  @Published private(set) var notice: String?
  /// The machine the lane lives on, when it is not the focused one.
  @Published private(set) var machineName: String?
  /// A Duo simulator's pose, from the stream. Nil for every other device and
  /// from hosts that do not send it.
  @Published private(set) var posture: AppleStreamPosture?
  /// The simulator is powered off: watching never boots it, so the viewer
  /// shows a clean Start state instead of an error.
  @Published private(set) var deviceOff = false
  /// A Start request sent from this phone is currently booting the simulator.
  @Published private(set) var starting = false

  /// The socket, decoder, health clock, speed and redials, shared with the
  /// emulator's model. Replaced seamlessly on warm re-entry for the same lane.
  private var stream = AppleStreamSession(
    log: appleViewerLog,
    undecodableMessage: "This Mac is sending video this phone can't decode.",
    watchesFrameStalls: true,
    logsTapToFrame: true
  )
  private var adoptedWarmStream = false
  private weak var syncService: SyncService?
  private var laneId: String = ""
  private var chatSessionId: String?
  /// The chat id the touches carry: the chat's own, or the id its calls on
  /// another machine claimed the device under (`appleDeviceInputChatSessionId`).
  private var inputChatSessionId: String? {
    appleDeviceInputChatSessionId(status?.owner, viewerChatSessionId: chatSessionId)
  }
  /// When the person last touched the picture while controlling.
  private var lastControlActivity = Date()
  /// A few moves at once: the host takes input in arrival order, and one that
  /// waited for each answer moved the finger once per round trip.
  private lazy var liveTouch = AppleLiveTouchSender(movesInFlight: 4) { [weak self] phase, point, second in
    await self?.sendNow(.touch(phase: phase, at: point, second: second))
  }
  private lazy var liveGesture = AppleLiveGestureSender { [weak self] gestureId, phase, screenId, samples in
    self?.stream.socket.sendLiveTouch(gestureId: gestureId, phase: phase, screenId: screenId, samples: samples)
  }
  /// The gesture under the finger went out on the socket. It ends the way it
  /// began, whatever happens to the lease meanwhile.
  private var gestureIsLive = false
  /// The phone's own fold. Not published: it changes with every sensor reading
  /// and nothing on screen draws it.
  private var phoneHold = ApplePhoneHold()
  private var mirrorsPhone = false
  /// `phoneHold.angle` came from the sensor since the phone began to lead.
  private var readHinge = false
  private lazy var hingeMirror = AppleLiveHingeMirror(output: .init(
    send: { [weak self] angle, panel, orientation, pose in
      self?.stream.socket.sendLiveHinge(angle: angle, panel: panel, orientation: orientation, pose: pose)
    },
    commit: { [weak self] target in
      // The last commanded fold is not where the simulator is any more: the
      // socket moved it since.
      self?.lastFold = nil
      self?.mirrorFold(target)
    },
    shownPanel: { [weak self] in self?.activeScreenName },
    moved: { [weak self] in self?.noteControlActivity() }
  ))
  /// Fold mirroring: one fold in flight, the newest target waiting behind it.
  private lazy var folds = LatestOnlySender<AppleFoldTarget> { [weak self] target in
    await self?.sendFold(target) ?? false
  }
  private var lastFold: AppleFoldTarget?
  private var lastAskedOrientation: String?

  var health: AppleStreamHealth { stream.health }
  /// True when at least one decoded frame is live or intentionally retained
  /// across a transient recovery reconnect (and the simulator is powered on).
  var hasRenderedPicture: Bool { (stream.health.sawFrame || stream.retainedPicture) && !deviceOff }
  var speedStore: AppleStreamSpeedStore { stream.speedStore }
  /// The decoded picture's pixel size, published only when it changes: a
  /// rotation on the Mac or a Duo fold resizes the stage once, not per frame.
  var contentPixelSize: CGSize { stream.contentPixelSize }
  var decoder: AppleStreamDecoder { stream.decoder }

  init() {
    bindStreamCallbacks()
  }

  private func bindStreamCallbacks() {
    stream.onWillChange = { [weak self] in self?.objectWillChange.send() }
    stream.dial = { [weak self] keepPicture in await self?.connect(keepPicture: keepPicture) }
    // The host knows this socket by a new id, which holds no lease yet.
    stream.onSocketOpen = { [weak self] in self?.startLease() }
  }

  #if DEBUG
  private var isPreview = false

  func installPreview(_ preview: AppleDeviceViewerPreview) {
    isPreview = true
    status = preview.status
    stream.contentPixelSize = CGSize(width: 1206, height: 2622)
    stream.health.frameDecoded(at: Date())
    stream.speedStore.update(preview.speed)
    mode = preview.mode
  }
  #endif

  /// Control hands itself back after this long without a touch: a phone put
  /// down mid-session should not leave a live input path into someone's Mac.
  static let controlIdleTimeout: TimeInterval = 5 * 60

  func attach(syncService: SyncService, laneId: String, chatSessionId: String?, status: AppleDeviceStatus?) {
    self.syncService = syncService
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    if let warm = AppleWarmStreamCache.shared.take(laneId: laneId) {
      stream = warm.stream
      adoptedWarmStream = true
      bindStreamCallbacks()
      if let cachedStatus = warm.status { self.status = cachedStatus }
      if let cachedPosture = warm.posture { self.posture = cachedPosture }
    } else if self.status == nil {
      self.status = status
    }
    machineName = syncService.laneMachineName(laneId: laneId)
    if !adoptedWarmStream, let size = Self.initialPixelSize(status: status, ticket: nil) {
      stream.contentPixelSize = size
    }
    stream.socket.onPosture = { [weak self] posture in
      guard let self, self.posture != posture else { return }
      self.posture = posture
    }
    stream.socket.onError = { [weak self] failure in
      guard let self else { return }
      // The simulator powered off mid-stream: show the clean Start state.
      if appleMessageIsDeviceOff(failure.message) {
        self.endControl()
        self.deviceOff = true
        self.stream.retainedPicture = false
        self.stream.health.reset()
        return
      }
      self.suspendLease()
      // A transient drop while streaming keeps the last picture and Control mode
      // alive through the soft recovery grace window instead of kicking the user out.
      if self.stream.scheduleAutoRetry(
        transient: failure.transient,
        keepPicture: self.stream.health.sawFrame || self.stream.retainedPicture
      ) {
        return
      }
      self.endControl()
      self.stream.retainedPicture = false
      self.stream.health.fail(appleSanitizedErrorMessage(failure.message))
    }
  }

  func start() async {
    if adoptedWarmStream {
      adoptedWarmStream = false
      if stream.health.phase == .streaming {
        objectWillChange.send()
        Task { await refreshStatus() }
        return
      }
    }
    guard !stream.started else { return }
    stream.started = true
    if status == nil { await refreshStatus() }
    await connect()
  }

  /// Whether the simulator is currently reported as booted.
  var deviceBooted: Bool { appleDeviceIsBooted(status) }

  /// Whether this phone can boot the lane's simulator directly.
  var canStart: Bool {
    #if DEBUG
    if isPreview { return true }
    #endif
    return syncService?.supportsAppleDeviceControl(laneId: laneId) ?? false
  }

  /// Boots the lane's simulator and connects the stream as soon as it is up.
  func startDevice() async {
    guard let syncService, !starting else { return }
    starting = true
    defer { starting = false }
    appleViewerLog.notice("start simulator lane=\(self.laneId, privacy: .public)")
    do {
      try await syncService.startAppleDevice(
        laneId: laneId,
        chatSessionId: commandChatSessionId,
        deviceUdid: status?.laneDevice?.udid ?? status?.device?.udid
      )
    } catch {
      await refreshStatus()
      if !deviceBooted {
        notice = appleSanitizedErrorMessage((error as NSError).localizedDescription)
      }
      return
    }
    await refreshStatus()
    if deviceOff || health.phase == .idle {
      deviceOff = false
      await reconnect()
    }
  }

  func stop(allowWarmPark: Bool = false) {
    mode = .watching
    folds.cancel()
    if allowWarmPark, !laneId.isEmpty, !deviceOff, stream.health.phase == .streaming {
      // Detach callbacks bound to this dying model and keep the live stream warm
      // for 15 seconds so reopening from chat shows the picture in 0 ms.
      stream.onWillChange = nil
      stream.dial = nil
      stream.onSocketOpen = nil
      stream.socket.onPosture = nil
      stream.socket.onError = nil
      AppleWarmStreamCache.shared.park(
        laneId: laneId,
        stream: stream,
        status: status,
        posture: posture
      )
      return
    }
    stream.stop()
    posture = nil
  }

  /// How far the picture turns to read upright: prefers per-frame in-band
  /// rotation stamped inside header byte 6 by newer helpers, falling back to
  /// out-of-band `{t:"posture"}` notes for older hosts.
  var guestRotation: AppleDisplayRotation {
    if let inBand = stream.frameRotation { return inBand }
    return AppleDisplayRotation.guestTurn(displayOrientation: posture?.displayOrientation, framePixels: contentPixelSize)
  }

  /// Live panel name (`"cover"` or `"inner"`), preferring in-band header byte 7.
  var activeScreenName: String? {
    switch stream.frameScreenID {
    case 1: return "cover"
    case 3: return "inner"
    default: return posture?.screen
    }
  }

  /// The simulator folds (it is a Duo whose stream says so).
  var deviceFolds: Bool { posture != nil || stream.frameScreenID == 1 || stream.frameScreenID == 3 }

  /// The Reconnect action: the person asked, so the automatic budget refills.
  func reconnect() async {
    await stream.reconnect()
  }

  func setVisible(_ nextVisible: Bool) {
    guard stream.setVisible(nextVisible) else { return }
    if !nextVisible {
      // Nobody is looking: no redial behind their back (the session cancels
      // a pending one). Coming back redials.
      endControl()
      return
    }
    // Coming back: the brain stopped forwarding while we were away, and the
    // capture may have been stopped entirely, so a redial is the only way to
    // be sure of a keyframe.
    Task { await reconnect() }
  }

  func tick() {
    let now = Date()
    // A socket that opened without a first frame, OR a live stream that went
    // quiet past the watchdog: redial quietly keeping the last frame visible,
    // unless the Mac already reported a capture error.
    if stream.tickHealth(now: now), (status?.stream?.lastError ?? "").isEmpty {
      _ = stream.scheduleAutoRetry(
        transient: true,
        keepPicture: stream.health.sawFrame || stream.retainedPicture
      )
    }
    if mode == .controlling,
       let notice = stream.controlEndNotice(now: now, lastControlActivity: lastControlActivity, idleTimeout: Self.controlIdleTimeout) {
      endControl(notice: notice)
    }
    stream.publishSpeed(now: now, force: true)
  }

  func clearNotice() {
    notice = nil
  }

  /// What the overlay says. Nil while the simulator is off (the view draws its
  /// own clean Start placeholder). The host's own capture error wins over the
  /// phone's "no frames arrived", sanitized of wire codes and CLI syntax.
  var overlayMessage: String? {
    if deviceOff { return nil }
    guard let message = health.statusMessage else { return nil }
    if case .stalled = health.phase, let hostError = status?.stream?.lastError, !hostError.isEmpty {
      return appleSanitizedErrorMessage(hostError)
    }
    return appleSanitizedErrorMessage(message)
  }

  func refreshStatus() async {
    guard let syncService, syncService.supportsAppleDeviceStatus(laneId: laneId) else { return }
    guard let next = try? await syncService.fetchAppleDeviceStatus(laneId: laneId) else { return }
    let previousUdid = status?.device?.udid
    if status != next { status = next }
    let booted = appleDeviceIsBooted(next)
    // A pose belongs to the device it came from: another one (perhaps rigid)
    // must not be drawn or folded a Duo's way until its own stream says so.
    if let previousUdid, next.device?.udid != previousUdid {
      posture = nil
    }
    // Another device is behind the picture now: a touch aimed at the old one
    // must not land on it.
    if mode == .controlling, let previousUdid, next.device?.udid != previousUdid {
      endControl(notice: "The simulator changed. You're watching.")
      return
    }
    if mode == .controlling, next.device != nil, !booted {
      endControl(notice: "The simulator turned off. You're watching.")
    }
    // An agent's chat claimed the device: the host refuses this phone's
    // touches from now on, so stop offering them before the next one fails.
    if mode == .controlling,
       let owner = appleDeviceOwnerLabel(appleDeviceForeignOwner(next.owner, viewerChatSessionId: chatSessionId)) {
      endControl(notice: "\(owner) took the simulator. You're watching.")
    }
    // Down with no live picture: present the clean Start placeholder.
    if !deviceOff, !booted, next.device != nil, health.phase != .streaming, stream.started {
      deviceOff = true
    }
    // It booted (from this phone's Start or on the Mac): connect immediately.
    if booted, deviceOff, stream.started {
      deviceOff = false
      await reconnect()
    }
  }

  // MARK: Control

  /// The helper's point metrics, or nil when this host cannot tell us (and
  /// so cannot be controlled from here).
  var pointMetrics: CGSize? {
    AppleDeviceTouchMapping.pointMetrics(
      configPixels: stream.configPixels,
      ticketPixels: stream.ticket?.pixelSize,
      ticketPoints: stream.ticket?.pointSize
    )
  }

  /// Why Control cannot be offered, or nil when it can.
  var controlBlocker: String? {
    #if DEBUG
    if isPreview { return nil }
    #endif
    return appleDeviceControlBlocker(
      hostSupportsControl: syncService?.supportsAppleDeviceControl(laneId: laneId) ?? false,
      hasTicket: stream.ticket != nil,
      pointMetrics: pointMetrics,
      ownsDevice: appleStatusShowsLaneDevice(status),
      owner: appleDeviceForeignOwner(status?.owner, viewerChatSessionId: chatSessionId),
      streaming: health.phase == .streaming
    )
  }

  /// Why an action on the device (build, rotate, appearance) is refused, or
  /// nil. These need no live picture, only the right to drive the device.
  var actionBlocker: String? {
    #if DEBUG
    if isPreview { return nil }
    #endif
    return appleDeviceControlBlocker(
      hostSupportsControl: syncService?.supportsAppleDeviceControl(laneId: laneId) ?? false,
      hasTicket: true,
      pointMetrics: CGSize(width: 1, height: 1),
      ownsDevice: appleStatusShowsLaneDevice(status),
      owner: appleDeviceForeignOwner(status?.owner, viewerChatSessionId: chatSessionId),
      streaming: true
    )
  }

  /// The chat id that commands outside the touches carry: the same claim.
  var commandChatSessionId: String? { inputChatSessionId }

  /// The person used a control: the idle clock starts again.
  func noteControlActivity() {
    lastControlActivity = Date()
  }

  // MARK: Live input

  /// Asks the host to take this viewer's touches and folds on the video
  /// socket, and asks again every `leaseRenewal` while the person controls.
  private func startLease() {
    leaseTask?.cancel()
    leaseTask = nil
    leaseExpiryTask?.cancel()
    leaseExpiryTask = nil
    guard mode == .controlling, let syncService, let ticket = stream.ticket,
          ticket.liveInput == true, let viewerId = ticket.viewerId, !viewerId.isEmpty
    else {
      dropLiveInput(to: .unavailable)
      return
    }
    if leaseViewerId != viewerId || liveInput != .active { dropLiveInput(to: .asking) }
    leaseViewerId = viewerId
    leaseTask = Task { [weak self] in
      let clock = ContinuousClock()
      var ends: ContinuousClock.Instant?
      while !Task.isCancelled {
        // Counted from before the question, so the phone's idea of the end is
        // never later than the host's.
        let asked = clock.now
        let granted = await self?.askLease(viewerId, using: syncService) ?? false
        guard !Task.isCancelled, let self else { return }
        if granted {
          let deadline = asked + Self.leaseLength
          ends = deadline
          self.armLeaseExpiry(at: deadline, clock: clock)
          if liveInput != .active { liveInput = .active }
        } else if ends.map({ clock.now + Self.leaseRetry >= $0 }) ?? true {
          ends = nil
          dropLiveInput(to: .unavailable)
        }
        try? await Task.sleep(for: granted || ends == nil ? Self.leaseRenewal : Self.leaseRetry)
      }
    }
  }

  private func armLeaseExpiry(at deadline: ContinuousClock.Instant, clock: ContinuousClock) {
    leaseExpiryTask?.cancel()
    leaseExpiryTask = Task { [weak self] in
      try? await clock.sleep(until: deadline)
      guard !Task.isCancelled, let self else { return }
      if self.liveInput == .active { self.dropLiveInput(to: .unavailable) }
    }
  }

  /// The socket is gone, and the lease with it. The next one asks again.
  private func suspendLease() {
    leaseTask?.cancel()
    leaseTask = nil
    leaseExpiryTask?.cancel()
    leaseExpiryTask = nil
    if liveInput == .active { dropLiveInput(to: .asking) }
  }

  /// Gives the lease back: the host lifts a finger that is still down.
  private func endLease() {
    leaseTask?.cancel()
    leaseTask = nil
    leaseExpiryTask?.cancel()
    leaseExpiryTask = nil
    dropLiveInput(to: .unavailable)
    guard let viewerId = leaseViewerId, let syncService else { return }
    leaseViewerId = nil
    Task { _ = await askLease(viewerId, revoke: true, using: syncService) }
  }

  private func askLease(_ viewerId: String, revoke: Bool = false, using syncService: SyncService) async -> Bool {
    await syncService.grantAppleControl(
      laneId: laneId,
      viewerId: viewerId,
      deviceUdid: status?.device?.udid,
      chatSessionId: inputChatSessionId,
      revoke: revoke
    )
  }

  private func dropLiveInput(to next: AppleLiveInput) {
    if next != .active {
      leaseExpiryTask?.cancel()
      leaseExpiryTask = nil
    }
    liveGesture.cancel()
    // Also stops the hinge.
    if liveInput != next { liveInput = next }
  }

  /// The host forgets a lease after `leaseLength`. Two renewals fit in it.
  private static let leaseLength: Duration = .seconds(30)
  private static let leaseRenewal: Duration = .seconds(15)
  private static let leaseRetry: Duration = .seconds(3)

  /// The phone's hinge at the sensor's own rate. Publishes nothing.
  func phoneHinge(_ angle: Double?) {
    readHinge = true
    phoneHold.angle = angle
    hingeMirror.update(phoneHold)
  }

  /// Which display of the phone is on and how it is held, and whether the
  /// simulator follows it live. The sensor reports changes only, so
  /// `roundedAngle` stands in for the hinge until its first reading.
  func phoneHeld(inner: Bool, orientation: String?, roundedAngle: Double?, mirrors: Bool) {
    if !mirrors { readHinge = false }
    if !readHinge { phoneHold.angle = roundedAngle }
    phoneHold.inner = inner
    phoneHold.orientation = orientation
    mirrorsPhone = mirrors
    hingeMirror.update(phoneHold)
    followPhone()
  }

  private func followPhone() {
    if mirrorsPhone, liveInput == .active { hingeMirror.start() } else { hingeMirror.stop() }
  }

  func beginControl() {
    if let blocker = controlBlocker {
      notice = blocker
      return
    }
    lastControlActivity = Date()
    mode = .controlling
    // The first target after taking control is always sent.
    lastFold = nil
    lastAskedOrientation = nil
    // Whether anyone drives a simulator from a phone at all. Nothing about
    // the device, lane or machine crosses; repeats in one foreground are one.
    ProductAnalytics.shared.captureFeature(.simulatorControl, outcome: .started)
    appleViewerLog.notice("control on lane=\(self.laneId, privacy: .public)")
  }

  func endControl(notice: String? = nil) {
    guard mode == .controlling else { return }
    folds.cancel()
    // Also gives the lease back.
    mode = .watching
    if let notice { self.notice = notice }
    appleViewerLog.notice("control off lane=\(self.laneId, privacy: .public)")
  }

  /// A location on the stage, as device points, or nil when there is nothing
  /// to map against yet.
  func devicePoint(for location: CGPoint, in picture: CGRect, rotation: AppleDisplayRotation) -> CGPoint? {
    guard let metrics = pointMetrics,
          let fraction = AppleDeviceTouchMapping.frameFraction(of: location, in: picture, rotation: rotation)
    else { return nil }
    return AppleDeviceTouchMapping.devicePoint(frameFraction: fraction, metrics: metrics)
  }

  /// Whether this host takes a live finger. Fixed per ticket.
  var usesLiveTouch: Bool { stream.ticket?.liveTouch == true }

  var usesMultiTouch: Bool { usesLiveTouch && stream.ticket?.multiTouch == true }

  /// Whether the picture takes raw touches: for a second finger, or for the
  /// time of each sample.
  var usesTouchSurface: Bool { usesMultiTouch || (usesLiveTouch && stream.ticket?.liveInput == true) }

  /// A finger, or a pair, lands on the picture.
  func beginTouch(_ sample: AppleLiveTouchSample) {
    guard mode == .controlling else { return }
    gestureIsLive = liveInput == .active
    guard gestureIsLive else { return command(.begin, sample) }
    let now = Date()
    lastControlActivity = now
    stream.latency.gestureSent(at: now)
    liveGesture.begin(sample, screenID: stream.frameScreenID.map(Int.init))
  }

  /// Every point that the screen took since the last call, oldest first.
  func moveTouch(_ samples: [AppleLiveTouchSample]) {
    guard mode == .controlling, let last = samples.last else { return }
    guard gestureIsLive else { return command(.move, last) }
    lastControlActivity = Date()
    liveGesture.move(samples)
  }

  /// The finger lifts. `samples` end where it did; a gesture the phone took
  /// back (`cancelled`) lifts without a tap or a flick.
  func endTouch(_ samples: [AppleLiveTouchSample], cancelled: Bool) {
    guard gestureIsLive else {
      if let last = samples.last {
        command(.end, last)
      } else {
        liveTouch.liftIfHeld()
      }
      return
    }
    if cancelled { liveGesture.cancel() } else { liveGesture.end(samples) }
  }

  /// The same finger as an `apple.input` command, in device points.
  private func command(_ phase: AppleTouchPhase, _ sample: AppleLiveTouchSample) {
    guard let metrics = pointMetrics else {
      if phase == .end { liveTouch.liftIfHeld() }
      return
    }
    touch(
      phase,
      at: AppleDeviceTouchMapping.devicePoint(frameFraction: sample.first, metrics: metrics),
      second: sample.second.map { AppleDeviceTouchMapping.devicePoint(frameFraction: $0, metrics: metrics) }
    )
  }

  /// A live finger on the picture. The latency clock starts when it lands.
  /// An `end` always goes out, so a finger is never left down.
  func touch(_ phase: AppleTouchPhase, at point: CGPoint, second: CGPoint? = nil) {
    guard mode == .controlling || phase == .end else { return }
    let now = Date()
    lastControlActivity = now
    if phase == .begin { stream.latency.gestureSent(at: now) }
    liveTouch.push(phase, at: point, second: second)
  }

  func send(gesture: AppleDeviceGesture, endingAt end: CGPoint) {
    let now = Date()
    send(gesture.input(endingAt: end, at: now), at: now)
  }

  func type(_ text: String) {
    guard !text.isEmpty else { return }
    send(.type(text), at: Date())
  }

  /// A hardware button by the helper's name: `home`, `lock`, `volume-up`,
  /// `volume-down`, `siri`, `app-switcher`. A swipe cannot do these.
  func press(_ button: String) {
    send(.button(button), at: Date())
  }

  /// Folds the simulator to match the phone, while controlling a Duo. Folds
  /// go one at a time and only the newest waiting target is kept, so a hinge
  /// swung quickly sends where it is, not every step it passed.
  func mirrorFold(_ target: AppleFoldTarget) {
    guard mode == .controlling, deviceFolds, syncService != nil else { return }
    folds.push(target)
  }

  /// Sends one fold target (carrying physical orientation atomically when the
  /// host supports it, falling back to a separate rotate on older hosts).
  private func sendFold(_ next: AppleFoldTarget) async -> Bool {
    guard mode == .controlling, let syncService else { return false }
    lastControlActivity = Date()
    var orientationAppliedAtomically = false
    if next.fold != lastFold {
      do {
        orientationAppliedAtomically = try await syncService.foldAppleDevice(
          laneId: laneId,
          chatSessionId: inputChatSessionId,
          pose: next.pose,
          angle: next.angle,
          orientation: next.askedOrientation
        )
        lastFold = next.fold
      } catch {
        appleViewerLog.error("fold mirror failed: \((error as NSError).localizedDescription, privacy: .public)")
        inputFailed(error)
        return false
      }
    }
    if next.askedOrientation == nil {
      lastAskedOrientation = nil
    } else if orientationAppliedAtomically {
      lastAskedOrientation = next.askedOrientation
    } else if let asked = next.askedOrientation, asked != lastAskedOrientation {
      // Do not skip rotation on a 2-way `pictureIsWide` check, which aliases
      // 180° flips (portrait <-> upside-down, landscape-left <-> right).
      do {
        try await syncService.rotateAppleDevice(laneId: laneId, chatSessionId: inputChatSessionId, orientation: asked)
      } catch {
        appleViewerLog.error("fold mirror rotate failed: \((error as NSError).localizedDescription, privacy: .public)")
        inputFailed(error)
        return false
      }
      lastAskedOrientation = asked
    }
    return true
  }

  /// Fired without waiting on the previous one, like the desktop pane: the
  /// host serialises device input in arrival order, and waiting here would
  /// add a round trip to every tap after the first.
  private func send(_ input: AppleDeviceInput, at sentAt: Date) {
    guard mode == .controlling else { return }
    lastControlActivity = sentAt
    stream.latency.gestureSent(at: sentAt)
    Task { [weak self] in await self?.sendNow(input) }
  }

  private func sendNow(_ input: AppleDeviceInput) async {
    guard let syncService else { return }
    let started = Date()
    do {
      try await syncService.sendAppleDeviceInput(laneId: laneId, chatSessionId: inputChatSessionId, input: input)
      let ms = Int(Date().timeIntervalSince(started) * 1_000)
      appleViewerLog.debug("input acked in \(ms)ms")
    } catch {
      inputFailed(error)
    }
  }

  private func inputFailed(_ error: Error) {
    let nsError = error as NSError
    appleViewerLog.error("input failed: \(nsError.localizedDescription, privacy: .public)")
    // The host sends the code apart from the sentence, which it strips of the
    // code (and of nothing else: it names the claiming chat's raw id).
    if nsError.userInfo["ADEErrorCode"] as? String == "APPLE_OWNED_BY_OTHER_SESSION" {
      endControl(notice: "An agent is driving this simulator now. You're watching.")
      Task { await refreshStatus() }
      return
    }
    notice = nsError.localizedDescription
  }

  // MARK: Stream

  /// Aspect source before the first keyframe: the ticket's geometry, then the
  /// status's. The decoder's own size replaces it on the first frame.
  private static func initialPixelSize(status: AppleDeviceStatus?, ticket: AppleStreamTicket?) -> CGSize? {
    if let size = ticket?.pixelSize { return size }
    if let stream = status?.stream, let width = stream.width, let height = stream.height, width > 0, height > 0 {
      return CGSize(width: width, height: height)
    }
    return nil
  }

  private func connect(keepPicture requestedKeepPicture: Bool = false) async {
    guard stream.started else { return }
    guard let syncService else { return }
    suspendLease()
    guard syncService.supportsAppleDeviceStream(laneId: laneId) else {
      stream.retainedPicture = false
      stream.health.markUnsupported()
      return
    }
    let keepPicture = requestedKeepPicture || stream.health.sawFrame || stream.retainedPicture
    if !keepPicture { stream.health.requestTicket() }
    let ticket: AppleStreamTicket
    do {
      // Request hardware HEVC + 1600px long-edge cap for remote phone viewing:
      // slashes Duo inner pixel count >3x and cuts WAN bitrate ~45% with zero
      // impact on local Mac viewers. Older hosts ignore these hints cleanly.
      ticket = try await syncService.requestAppleStreamTicket(
        laneId: laneId,
        preferredCodec: "hevc",
        maxLongEdge: 1600
      )
    } catch {
      guard stream.started else { return }
      stream.retainedPicture = false
      if appleErrorIsDeviceOff(error) {
        // Watching never boots the simulator: show the clean Start placeholder.
        deviceOff = true
        stream.health.reset()
        return
      }
      stream.health.fail(appleSanitizedErrorMessage(appleStreamTicketFailureMessage((error as NSError).localizedDescription)))
      return
    }
    // The view may have been dismissed while the ticket round-trip was in
    // flight. Connecting now would reopen the socket `stop()` just closed and
    // leave a live WebSocket (and the Mac's capture) with no teardown.
    guard stream.started, !Task.isCancelled else { return }
    deviceOff = false
    stream.ticket = ticket
    if !keepPicture, let size = Self.initialPixelSize(status: status, ticket: ticket) {
      stream.contentPixelSize = size
    }
    // The machine that minted the ticket is the one to dial: a lane on another
    // Mac answers on that Mac's address, not the focused one's.
    stream.openSocket(
      ticket,
      endpoint: syncService.appleStreamEndpoint(laneId: laneId),
      unreachableMessage: "Your Mac sent an address this phone can't reach.",
      keepPicture: keepPicture
    )
  }
}

/// Keeps the most recently closed live simulator stream warm for 15 seconds so
/// closing to chat and tapping back in renders instantaneously without a cold
/// "Connecting..." round-trip. Always evicts immediately when the app enters
/// the background or when a different lane opens.
@MainActor
final class AppleWarmStreamCache {
  static let shared = AppleWarmStreamCache()
  static let keepalive: Duration = .seconds(15)

  struct Entry {
    let laneId: String
    let stream: AppleStreamSession
    let status: AppleDeviceStatus?
    var posture: AppleStreamPosture?
  }

  private var entry: Entry?
  private var expiryTask: Task<Void, Never>?
  private var backgroundObserver: NSObjectProtocol?

  private init() {
    backgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.evict()
      }
    }
  }

  func park(laneId: String, stream: AppleStreamSession, status: AppleDeviceStatus?, posture: AppleStreamPosture?) {
    evict()
    entry = Entry(laneId: laneId, stream: stream, status: status, posture: posture)
    // Keep observing disconnects and posture notes while parked so reopening
    // never inherits a dead socket or stale rotation.
    stream.socket.onError = { [weak self, weak stream] _ in
      guard let self, let stream, self.entry?.stream === stream else { return }
      self.evict()
    }
    stream.socket.onPosture = { [weak self, weak stream] nextPosture in
      guard let self, let stream, var current = self.entry, current.stream === stream else { return }
      current.posture = nextPosture
      self.entry = current
    }
    expiryTask = Task { [weak self] in
      try? await Task.sleep(for: Self.keepalive)
      guard !Task.isCancelled else { return }
      self?.evict()
    }
  }

  func take(laneId: String) -> Entry? {
    guard let existing = entry else { return nil }
    guard existing.laneId == laneId else {
      evict()
      return nil
    }
    expiryTask?.cancel()
    expiryTask = nil
    existing.stream.socket.onError = nil
    existing.stream.socket.onPosture = nil
    entry = nil
    return existing
  }

  func evict() {
    expiryTask?.cancel()
    expiryTask = nil
    if let existing = entry {
      entry = nil
      existing.stream.socket.onError = nil
      existing.stream.socket.onPosture = nil
      existing.stream.stop()
    }
  }
}

/// Asks the chat's agent to leave the device alone while the person drives it
/// from this phone, as the desktop's `useToolHandoff` does: only a note that
/// joins a running turn, never one that starts a turn.
@MainActor
final class DeviceAgentHold {
  private var told: (chatSessionId: String, noun: String)?
  private var last: Task<Void, Never>?

  func set(_ holding: Bool, chatSessionId: String?, noun: String, using service: SyncService) {
    let previous = last
    last = Task {
      // In order, so a quick take over and return never reach the agent swapped.
      await previous?.value
      if holding {
        guard told == nil, let chatSessionId else { return }
        if (try? await note("The person took over the \(noun); leave it alone until they hand it back.", to: chatSessionId, using: service)) == true {
          told = (chatSessionId, noun)
        }
      } else if let held = told {
        told = nil
        // The agent waits for this note, so a failed one is sent again.
        for _ in 0..<4 {
          if (try? await note("The person is done with the \(held.noun); you can use it again.", to: held.chatSessionId, using: service)) != nil { break }
          try? await Task.sleep(for: .seconds(3))
        }
      }
    }
  }

  private func note(_ text: String, to sessionId: String, using service: SyncService) async throws -> Bool {
    let summary = try await service.fetchChatSummary(sessionId: sessionId)
    guard summary.status == "active" else { return false }
    let modes = workChatManualSteerDispatchModes(
      session: nil,
      summary: summary,
      hostSupportsOpenCodeSteer: service.supportsOpenCodeInboxSteer,
      hostHasProviderProfiles: service.supportsChatRemoteAction("chat.setGoal", sessionId: sessionId)
    )
    guard modes.contains(.inline) else { return false }
    _ = try await service.steerChatSession(sessionId: sessionId, text: text, dispatchMode: "inline")
    return true
  }
}
