import AVFoundation
import OSLog
import SwiftUI
import UIKit
import VideoToolbox

/// Aggregate elapsed milliseconds only. No event contents, positions or device names.
private struct DesktopTiming {
  private var since = ProcessInfo.processInfo.systemUptime
  private var totals = SIMD3<Double>.zero
  private var samples: [SIMD3<Double>] = []

  @discardableResult
  mutating func record(_ label: String, _ a: Double, _ b: Double, _ c: Double) -> Bool {
    let sample = SIMD3(a, b, c)
    totals += sample
    samples.append(sample)
    let count = samples.count
    guard count >= 512 || ProcessInfo.processInfo.systemUptime - since >= 5 else { return false }
    let mean = totals / Double(count)
    let sorted = (0..<3).map { column in samples.map { $0[column] }.sorted() }
    func percentile(_ percent: Int) -> String {
      let index = (count * percent - 1) / 100
      return sorted.map { String(format: "%.2f", $0[index]) }.joined(separator: "/")
    }
    let line = String(format: "%@ samples=%d meanMs=%.2f/%.2f/%.2f p50Ms=%@ p95Ms=%@",
                      label, count, mean.x, mean.y, mean.z, percentile(50), percentile(95))
    Logger(subsystem: Bundle.main.bundleIdentifier ?? "DAEX", category: "DesktopTiming").info("\(line, privacy: .public)")
    self = DesktopTiming()
    return true
  }
}

/// First video packet sent after a completed input and accepted by the phone's
/// display layer. This does not establish that the pixels changed or were shown.
/// Match on the host clock and measure elapsed time only on the phone clock.
private struct InputFrameTiming {
  private typealias Stamp = (hostMs: Double, phone: TimeInterval)
  private var frames: [Stamp] = []
  private var pending: [Stamp] = []
  private var timing = DesktopTiming()

  mutating func input(hostMs: Double, queuedAt: TimeInterval) {
    guard hostMs.isFinite else { return }
    // Video can precede the reply on the phone. Don't count a later frame
    // if the first matching one may already have aged out of the history.
    if let first = frames.first, frames.count == 64, first.hostMs > hostMs { return }
    let event = (hostMs, queuedAt)
    if let frame = frames.first(where: { $0.hostMs > hostMs }) {
      match(event, frame)
    } else {
      if pending.count == 128 { pending.removeFirst() }
      pending.append(event)
    }
  }

  mutating func fed(hostMs: Double, at now: TimeInterval) {
    guard hostMs.isFinite else { return }
    let frame = (hostMs, now)
    if frames.count == 64 { frames.removeFirst() }
    frames.append(frame)
    for event in pending where hostMs > event.hostMs { match(event, frame) }
    pending.removeAll { hostMs > $0.hostMs || now - $0.phone > 5 }
  }

  private mutating func match(_ event: Stamp, _ frame: Stamp) {
    let total = (frame.phone - event.phone) * 1000
    let wait = frame.hostMs - event.hostMs
    guard total >= wait, total <= 5000 else { return }
    timing.record("input to next feed total/host wait/remainder", total, wait, total - wait)
  }
}

enum MacDesktopAudioPacket {
  static func decode(_ data: Data, format: AVAudioFormat) -> AVAudioPCMBuffer? {
    guard !data.isEmpty, data.count <= 4800, data.count.isMultiple(of: 2),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(data.count / 2)),
          let channel = buffer.floatChannelData?[0] else { return nil }
    buffer.frameLength = buffer.frameCapacity
    data.withUnsafeBytes { bytes in
      for frame in 0..<Int(buffer.frameLength) {
        let sample = bytes.loadUnaligned(fromByteOffset: frame * 2, as: Int16.self)
        channel[frame] = Float(Int16(littleEndian: sample)) / 32768
      }
    }
    return buffer
  }
}

/// Audio is independent of the video sequence. Only an opted-in full-display
/// subscription instantiates a player. Bound the queue to 120 ms so slow
/// delivery cannot turn into a growing delay behind the cursor.
@MainActor
private final class MacDesktopSound {
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private var queuedFrames = 0
  private var generation = 0
  private var activated = false
  private let format: AVAudioFormat

  init() throws {
    guard let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1) else {
      throw CocoaError(.coderInvalidValue)
    }
    self.format = format
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: format)
    let session = AVAudioSession.sharedInstance()
    if session.category != .playAndRecord && session.category != .record {
      try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
      try session.setActive(true)
      activated = true
    }
    do { try engine.start() } catch {
      stop()
      throw error
    }
  }

  func enqueue(_ data: Data) throws {
    guard let buffer = MacDesktopAudioPacket.decode(data, format: format) else { return }
    if !engine.isRunning {
      generation += 1
      player.stop()
      queuedFrames = 0
      try engine.start()
    }
    let frames = Int(buffer.frameLength)
    guard queuedFrames + frames <= 2880 else { return }
    queuedFrames += frames
    let token = generation
    player.scheduleBuffer(buffer, completionCallbackType: .dataRendered) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, token == self.generation else { return }
        self.queuedFrames -= frames
      }
    }
    if !player.isPlaying && queuedFrames >= 720 { player.play() }
  }

  func stop() {
    generation += 1
    player.stop()
    engine.stop()
    queuedFrames = 0
    let session = AVAudioSession.sharedInstance()
    if activated && session.category == .playback && session.categoryOptions.contains(.mixWithOthers) {
      try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }
    activated = false
  }
}

/// One lane's live-view subscription and its decoder.
///
/// Owns the display layer relationship through an `H264SampleBufferFeeder`,
/// which holds the frame gate and the format description. It deliberately
/// does not own the socket: records arrive through
/// `SyncService.registerMacDesktopStream`, and lifecycle (visible, foreground,
/// connected) is the sheet's business.
@MainActor
final class MacDesktopLiveSession: ObservableObject {
  enum Phase: Equatable {
    case idle
    case connecting
    case waitingForKeyframe
    case live
    case ended(reason: String, message: String?)
    case failed(String)
  }

  let laneId: String
  /// Stable while mounted, including folds, control changes and keyframe recovery.
  private(set) var subscriptionId: String
  let viewerLabel: String?

  /// A scout's own screen instead of a lane's: the stream goes through its
  /// home's `bots.screen*` commands on `machineKey`'s socket. The same pushes
  /// and the same player.
  struct BotScreen: Equatable {
    let botId: String
    let machineKey: String
    let width: Int
    let height: Int
  }

  let botScreen: BotScreen?
  let machineDesktop: MachineDesktopTarget?
  /// The computer whose screen this is, for the waiting lines ("the Mac", "the PC").
  let hostName: String

  /// The label the host records for this viewer. Deliberately generic: the
  /// device's own name ("Arul's iPhone") is user-identifying, and the host
  /// only uses this to say who is watching.
  static func defaultViewerLabel() -> String {
    UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
  }

  @Published private(set) var phase: Phase = .idle
  /// A picture is up. Only `.live` says that it is the screen as it is now.
  @Published private(set) var hasFrame = false
  /// What the picture showed as the app left the foreground. Drawn behind the
  /// layer, which can come back empty, until new frames cover it.
  @Published private(set) var heldStill: UIImage?
  /// Taken each time the app resigns active, used when a pause follows.
  private var stillAtResign: UIImage?
  /// From `pause` until the next `start`.
  private(set) var isPaused = false
  @Published private(set) var pictureWidth: Int?
  @Published private(set) var pictureHeight: Int?

  enum SoundState { case unavailable, muted, changing, playing }
  @Published private(set) var soundState: SoundState = .unavailable
  @Published var soundError: String?
  private var sound: MacDesktopSound?
  private var wantsSound = true
  @Published var displayMode: String?
  @Published var wantsVirtualDisplay: Bool
  /// A Mac offers Virtual Display on a shared screen. Windows shares the monitor as it is.
  private let defaultVirtualDisplay: Bool
  /// Available space before fitting the video. A new encoder config can
  /// change the picture's shape, never the room we ask the Mac to fill.
  @Published var displayViewport: CGSize = .zero
  @Published var remappingInput = false
  let displayChanges = MachineDesktopDisplayChanges()
  private var pendingPictureSize: CGSize?
  private var receivedPictureConfig = false
  /// Incremented when a new config's picture reaches the display so a same-aspect
  /// mode switch (e.g. 1280×800 virtual → 1440×900 shared) waits for the new frame.
  private var pictureChangeCount: UInt64 = 0
  private var pictureCountBeforeDisplayChange: UInt64?
  private(set) var requestedFit: CGSize?
  private(set) var fitDeadline: TimeInterval = 0

  var hasActiveDisplayChangeDeadline: Bool {
    fitDeadline > ProcessInfo.processInfo.systemUptime
  }

  /// Starts from the mode the host reports now. The player's saved snapshot, or
  /// a choice from before a pause, must not undo another viewer's change on Take Control.
  func joinHostDisplayMode(_ mode: String?) {
    displayMode = mode
    if mode == "virtual" {
      wantsVirtualDisplay = true
    } else if !defaultVirtualDisplay {
      wantsVirtualDisplay = false
    }
  }

  func syncHostDisplayMode(_ mode: String) {
    guard displayMode != nil, displayMode != mode, !displayChanges.isChanging, requestedFit == nil else { return }
    displayMode = mode
    wantsVirtualDisplay = (mode == "virtual")
  }

  func beginDisplayChange(virtualFit: CGSize?) {
    requestedFit = virtualFit
    remappingInput = true
    pictureCountBeforeDisplayChange = pictureChangeCount
  }

  func clearPendingDisplayChange() {
    requestedFit = nil
    fitDeadline = 0
    pictureCountBeforeDisplayChange = nil
  }

  /// Both switching back and falling back to sharing are requested changes.
  /// Keep input suspended until status confirms the host's actual point bounds.
  func confirmDisplayChange(_ reply: MacDesktopStreamSubscribeResult) {
    displayMode = reply.displayMode
    if let width = reply.width, let height = reply.height, width > 0, height > 0 {
      requestedFit = CGSize(width: width, height: height)
    } else if reply.displayMode != "virtual" {
      clearPendingDisplayChange()
      return
    }
    fitDeadline = ProcessInfo.processInfo.systemUptime + 6
    pictureCountBeforeDisplayChange = reply.displayUnchanged == true
      ? nil : (pictureCountBeforeDisplayChange ?? pictureChangeCount)
  }

  func hasPictureForDisplay(_ size: CGSize) -> Bool {
    if let before = pictureCountBeforeDisplayChange, pictureChangeCount == before {
      return false
    }
    guard size.width > 0, size.height > 0, let width = pictureWidth, let height = pictureHeight,
          width > 0, height > 0 else { return false }
    // Virtual mode uses one encoded pixel per desktop point. A shared Retina or
    // ultrawide screen can be encoded at a different scale; allow even-pixel rounding.
    guard displayMode == "shared" else { return width == Int(size.width) && height == Int(size.height) }
    let error = abs(CGFloat(height) * size.width - CGFloat(width) * size.height)
    return error <= 2 * max(size.width, size.height)
  }

  @Published private(set) var displaySubscription: String?
  @Published private(set) var cursorSubscription: String?
  @Published private(set) var orderedInput = false
  @Published private(set) var liveDrag = false
  private var playback = DesktopTiming()
  private var inputTiming = DesktopTiming()
  private var inputFrames = InputFrameTiming()

  private func resetSound() {
    sound?.stop()
    sound = nil
    soundState = .unavailable
    soundError = nil
  }

  // Video and the subscribe reply can arrive in either order. Only enable
  // audio once both have arrived, without holding up the first picture.
  private func startSoundIfReady() {
    guard wantsSound, soundState == .muted, phase == .live else { return }
    let token = generation
    Task { [weak self] in
      guard let self, self.generation == token, self.wantsSound, self.soundState == .muted else { return }
      await self.toggleSound()
    }
  }

  func toggleSound() async {
    guard let machineDesktop, let service, phase == .live,
          soundState == .muted || soundState == .playing else { return }
    let enable = soundState == .muted
    wantsSound = enable
    let id = subscriptionId
    let token = generation
    soundState = .changing
    soundError = nil
    sound?.stop()
    sound = nil
    do {
      let raw = try await machineDesktop.call("streamSubscribe", [
        "subscriptionId": id, "systemAudioEnabled": enable
      ], using: service)
      guard generation == token, soundState == .changing else { return }
      let response = try service.decode(raw, as: MacDesktopStreamSubscribeResult.self)
      guard response.systemAudioEnabled == enable else { throw CocoaError(.coderInvalidValue) }
      if enable { sound = try MacDesktopSound() }
      soundState = enable ? .playing : .muted
    } catch {
      guard generation == token, soundState == .changing else { return }
      // A lost reply may mean the host enabled audio. Explicitly turn it off.
      _ = try? await machineDesktop.call("streamSubscribe", [
        "subscriptionId": id, "systemAudioEnabled": false
      ], using: service)
      guard generation == token, soundState == .changing else { return }
      wantsSound = false
      soundState = .muted
      soundError = "System audio is unavailable. Check the connection and try again."
    }
  }

  /// When the current run of live frames began, on the uptime clock.
  private var liveSince: TimeInterval = 0

  /// Decodes on its own queue, so a scroll or a layout never holds a frame
  /// back. All feeder access (resets included) stays there.
  private let decodeQueue = DispatchQueue(label: "com.ade.ios.mac-desktop-decode", qos: .userInteractive)
  private let feeder = H264SampleBufferFeeder()
  private var isStarting = false
  /// Bumped by every stop so a subscribe still in flight cannot land its reply
  /// on a session that was torn down while it waited.
  private var generation = 0
  /// Bumped on resets and terminal stream endings so in-flight decode outcomes
  /// from `decodeQueue` cannot overwrite `.ended`/`.failed`/`.idle` with `.live`.
  private var decodeGeneration: UInt64 = 0
  private weak var service: SyncService?
  private var retryPolicy = AppleStreamRetryPolicy()
  private var firstFrameTask: Task<Void, Never>?
  private var retryTask: Task<Void, Never>?
  /// The host still has a subscription that drew nothing.
  private var firstFrameMissed = false
  /// The host sends a keyframe every two seconds once its encoder runs.
  private static let firstFrameTimeout: TimeInterval = 10
  private var subscriptionRequested = false

  init(laneId: String, subscriptionId: String, viewerLabel: String?, hostName: String, botScreen: BotScreen? = nil, machineDesktop: MachineDesktopTarget? = nil, defaultVirtualDisplay: Bool = true) {
    self.laneId = laneId
    self.subscriptionId = subscriptionId
    self.viewerLabel = viewerLabel
    self.hostName = hostName
    self.botScreen = botScreen
    self.machineDesktop = machineDesktop
    self.defaultVirtualDisplay = defaultVirtualDisplay
    wantsVirtualDisplay = defaultVirtualDisplay
    // The next keyframe is at most two seconds away: until then the last clean
    // picture is better than none.
    feeder.keepsPictureWhileRecovering = true
    if let botScreen, botScreen.width > 0, botScreen.height > 0 {
      pictureWidth = botScreen.width
      pictureHeight = botScreen.height
    }
  }

  /// The picture's shape for the card's aspect ratio. The config record and the
  /// subscribe reply both carry it; 16:9 is the host's own default until one
  /// lands.
  var aspectRatio: CGFloat {
    guard
      let width = pictureWidth,
      let height = pictureHeight,
      width > 0,
      height > 0
    else { return 16.0 / 9.0 }
    return CGFloat(width) / CGFloat(height)
  }

  // MARK: - Lifecycle

  /// Starts only if this session is not already connecting, waiting for its
  /// first keyframe, or live. Preserves one active connection across benign
  /// lifecycle notifications and view updates.
  func ensureStarted(using service: SyncService) async {
    guard !isStarting else { return }
    switch phase {
    case .live, .waitingForKeyframe:
      return
    case .idle, .connecting, .ended, .failed:
      await start(using: service)
    }
  }

  /// The person asked, so the automatic tries start over.
  func reconnect(using service: SyncService) async {
    retryPolicy.reset()
    await start(using: service)
  }

  /// Confirms the lane has a display, then asks the host to start pushing.
  func start(using service: SyncService) async {
    guard !isStarting else { return }
    self.service = service
    resetSound()
    isPaused = false
    isStarting = true
    retryTask?.cancel()
    retryTask = nil
    firstFrameTask?.cancel()
    firstFrameTask = nil
    generation += 1
    let token = generation
    defer { if generation == token { isStarting = false } }
    phase = .connecting
    if firstFrameMissed {
      // The host answers a repeated id with the live subscription, so that one ends first.
      firstFrameMissed = false
      await unsubscribe(subscriptionId, using: service)
      guard token == generation else { return }
      // A late frame of the old subscription may have said live.
      phase = .connecting
    }
    // Always re-register before subscribing so a reconnect after a socket drop
    // or background pause never drops incoming frames on an unregistered id.
    receivedPictureConfig = false
    registerStreamHandler(using: service)
    let requestedId = subscriptionId
    do {
      let reply: MacDesktopStreamSubscribeResult
      if let machineDesktop {
        subscriptionRequested = true
        reply = try await machineDesktop.subscribe(requestedId, using: service)
      } else if let botScreen {
        subscriptionRequested = true
        reply = try await service.botScreenSubscribe(
          botId: botScreen.botId, machineKey: botScreen.machineKey,
          subscriptionId: requestedId, viewerLabel: viewerLabel
        )
      } else {
        let status = try await service.macDesktopGetStatus(laneId: laneId)
        guard token == generation else { return }
        guard status.supported else {
          phase = .failed("This computer can't give it a private screen.")
          return
        }
        guard let display = status.display else {
          phase = .failed("The screen is off.")
          return
        }
        pictureWidth = display.width
        pictureHeight = display.height
        subscriptionRequested = true
        reply = try await service.macDesktopStreamSubscribe(
          laneId: laneId, subscriptionId: requestedId, viewerLabel: viewerLabel
        )
      }
      guard token == generation else {
        await unsubscribe(requestedId, using: service)
        return
      }
      // The reply gives desktop bounds. An earlier video config already
      // describes the encoded picture, which can be smaller on an ultrawide.
      if !receivedPictureConfig, let width = reply.width, let height = reply.height, width > 0, height > 0 {
        pictureWidth = width
        pictureHeight = height
      }
      orderedInput = reply.orderedInput == true
      liveDrag = orderedInput && reply.liveDrag == true
      joinHostDisplayMode(reply.displayMode)
      displaySubscription = machineDesktop == nil ? nil : requestedId
      cursorSubscription = reply.canSetCursor == true ? requestedId : nil
      if machineDesktop != nil && reply.systemAudioAvailable == true { soundState = .muted }
      subscribed()
      startSoundIfReady()
    } catch {
      guard token == generation else { return }
      let code = (error as NSError).userInfo["ADEErrorCode"] as? String
      if machineDesktop != nil && code == "MACHINE_DESKTOP_SESSION_NOT_FOUND" {
        phase = .ended(reason: "stopped", message: error.localizedDescription)
      } else if machineDesktop == nil && botScreen == nil && code == "unsupported_action" {
        phase = .failed(Self.message(for: error))
      } else {
        retryOrFail(machineDesktop != nil || botScreen != nil ? error.localizedDescription : Self.message(for: error))
      }
    }
  }

  private func subscribed() {
    retryPolicy.streamOpened(at: Date())
    // Its first frame can land before the reply.
    if phase == .connecting { awaitFirstFrame() }
  }

  private func awaitFirstFrame() {
    phase = .waitingForKeyframe
    firstFrameTask?.cancel()
    firstFrameTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(Self.firstFrameTimeout))
      guard !Task.isCancelled, let self, self.phase == .waitingForKeyframe else { return }
      self.firstFrameMissed = true
      self.retryOrFail("The picture didn't start.")
    }
  }

  private func registerStreamHandler(using service: SyncService) {
    if let machineDesktop {
      service.registerMacDesktopStream(
        machineKey: machineDesktop.host.key,
        subscriptionId: subscriptionId,
        survivesProjectSwitch: true,
        onRecord: { [weak self] record in await self?.consume(record) },
        onEnded: { [weak self] ended in self?.noteEnded(ended) }
      )
    } else if let botScreen {
      service.registerMacDesktopStream(
        machineKey: botScreen.machineKey,
        subscriptionId: subscriptionId,
        onRecord: { [weak self] record in await self?.consume(record) },
        onEnded: { [weak self] ended in self?.noteEnded(ended) }
      )
    } else {
      service.registerMacDesktopStream(
        laneId: laneId,
        subscriptionId: subscriptionId,
        onRecord: { [weak self] record in await self?.consume(record) },
        onEnded: { [weak self] ended in self?.noteEnded(ended) }
      )
    }
  }

  func recoverStoppedStream(_ message: String?) {
    // A late status reply must not replace a newer stream or revive a closed one.
    guard case .ended(reason: "stopped", message: _) = phase else { return }
    retryOrFail(message ?? "The desktop stream stopped.")
  }

  /// Subscribes again by itself a few times, then shows why it can't. Every call needs the
  /// machine's live connection, so a retry never wakes a sleeping computer.
  private func retryOrFail(_ message: String) {
    guard let delay = retryPolicy.nextDelay(transient: true, started: true, visible: true) else {
      decodeGeneration &+= 1
      phase = .failed(message)
      return
    }
    phase = .connecting
    let token = generation
    retryTask?.cancel()
    retryTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(delay))
      // A late first frame may have started the picture meanwhile.
      guard !Task.isCancelled, let self, token == self.generation, self.phase == .connecting, let service = self.service else { return }
      // Clear our own handle before calling `start` so `start`'s `retryTask?.cancel()`
      // cancels a superseded retry without cancelling the task performing this retry.
      self.retryTask = nil
      if let machineDesktop = self.machineDesktop, !machineDesktop.host.connected(service) { return }
      await self.start(using: service)
    }
  }

  /// Cleans up local stream state when the transport socket actually drops,
  /// keeping this session mounted in `.connecting` so reconnects re-subscribe
  /// in place without tearing down the viewer stage. The last picture stays,
  /// marked as not live, until a new frame.
  func markDisconnected(using service: SyncService) {
    resetStream(using: service, phase: .connecting, keepsPicture: true)
  }

  /// The app left the screen, or its connection dropped: ends the subscription
  /// (the computer stops capturing for this viewer) and keeps the last picture
  /// for `start` to replace. The phase is `.connecting`, so nothing may drive
  /// the screen by the old picture.
  func pause(using service: SyncService) {
    guard !isPaused else { return }
    let id = subscriptionId
    let requested = subscriptionRequested
    resetStream(using: service, phase: .connecting, keepsPicture: true)
    isPaused = true
    if requested { Task { await unsubscribe(id, using: service) } }
  }

  private func resetStream(using service: SyncService, phase: Phase, keepsPicture: Bool = false) {
    isPaused = false
    resetSound()
    generation += 1
    decodeGeneration &+= 1
    isStarting = false
    firstFrameMissed = false
    firstFrameTask?.cancel()
    firstFrameTask = nil
    retryTask?.cancel()
    retryTask = nil
    retryPolicy.reset()
    service.unregisterMacDesktopStream(subscriptionId: subscriptionId)
    // A late subscribe reply cleans up its original id, never the resumed stream.
    displaySubscription = nil
    pendingPictureSize = nil
    clearPendingDisplayChange()
    remappingInput = false
    displayMode = nil
    cursorSubscription = nil
    orderedInput = false
    liveDrag = false
    playback = DesktopTiming()
    inputTiming = DesktopTiming()
    inputFrames = InputFrameTiming()
    subscriptionId = UUID().uuidString
    subscriptionRequested = false
    self.phase = phase
    if keepsPicture {
      if let still = stillAtResign { heldStill = still }
    } else {
      hasFrame = false
      heldStill = nil
    }
    stillAtResign = nil
    decodeQueue.async { [feeder] in feeder.reset(removingDisplayedImage: !keepsPicture) }
  }

  /// The app is about to leave the foreground. `still` reads what the layer
  /// shows.
  func appWillResignActive(still: () -> UIImage?) {
    guard hasFrame else { return }
    if phase == .live {
      stillAtResign = still()
    } else if heldStill == nil {
      heldStill = still()
    }
  }

  func appDidBecomeActive() {
    stillAtResign = nil
  }

  /// Drops a picture kept from before a pause, for a person who may not see
  /// it any more. A live one is not touched.
  func dropHeldPicture() {
    guard hasFrame, phase != .live else { return }
    hasFrame = false
    heldStill = nil
    decodeQueue.async { [feeder] in feeder.reset() }
  }

  /// Drops the subscription and the decoder's state. Safe to call twice, and
  /// safe to call when the start never completed.
  func stop(using service: SyncService, endIfLast: Bool = false) {
    let id = subscriptionId
    let requested = subscriptionRequested
    resetStream(using: service, phase: .idle)
    if requested { Task { await unsubscribe(id, using: service, endIfLast: endIfLast) } }
  }

  private func unsubscribe(_ id: String, using service: SyncService, endIfLast: Bool = false) async {
    if let machineDesktop {
      guard machineDesktop.host.connected(service) else { return }
      await machineDesktop.unsubscribe(id, using: service, endIfLast: endIfLast)
    } else if let botScreen {
      await service.botScreenUnsubscribe(machineKey: botScreen.machineKey, subscriptionId: id)
    } else if service.isLaneMachineConnected(laneId: laneId), service.supportsMacDesktopStream(laneId: laneId) {
      try? await service.macDesktopStreamUnsubscribe(laneId: laneId, subscriptionId: id)
    }
  }

  // MARK: - Decoder

  func attach(_ layer: AVSampleBufferDisplayLayer) {
    layer.videoGravity = .resizeAspect
    layer.backgroundColor = UIColor.clear.cgColor
    // The feeder only takes its renderer, which any one thread may use.
    nonisolated(unsafe) let layer = layer
    decodeQueue.async { [feeder] in feeder.attach(layer) }
  }

  func detach(_ layer: AVSampleBufferDisplayLayer) {
    nonisolated(unsafe) let layer = layer
    decodeQueue.async { [feeder] in feeder.detach(layer) }
  }

  func consume(_ record: MacDesktopStreamRecord) async {
    guard record.subscriptionId == subscriptionId else { return }
    switch record.kind {
    case .config:
      noteConfig(record.data)
    case .audio:
      guard soundState == .playing else { return }
      do { try sound?.enqueue(record.data) } catch {
        sound?.stop()
        sound = nil
        Task { [weak self] in
          guard let self, self.subscriptionId == record.subscriptionId, self.soundState == .playing else { return }
          await self.toggleSound()
          if self.subscriptionId == record.subscriptionId { self.soundError = "System audio playback stopped." }
        }
      }
    case .frame:
      await noteFrame(record)
    }
  }

  func noteEnded(_ ended: MacDesktopStreamEnded) {
    guard ended.subscriptionId == subscriptionId else { return }
    resetSound()
    switch ended.reason {
    case "unsubscribed":
      if !isStarting {
        decodeGeneration &+= 1
        firstFrameTask?.cancel()
        firstFrameTask = nil
        retryTask?.cancel()
        retryTask = nil
        phase = .idle
      }
    case "connection_closed":
      // The socket dropped. Keep the last frame on screen and schedule a
      // bounded retry so a brief bounce that does not emit a separate
      // disconnect transition never wedges the viewer in `.connecting`.
      firstFrameTask?.cancel()
      firstFrameTask = nil
      retryOrFail(ended.message ?? "The desktop connection closed.")
    case "stopped", "display_destroyed", "target_lost", "revoked":
      decodeGeneration &+= 1
      firstFrameTask?.cancel()
      firstFrameTask = nil
      retryTask?.cancel()
      retryTask = nil
      phase = .ended(reason: ended.reason, message: ended.message)
    default:
      retryOrFail(ended.message ?? "The desktop stream stopped.")
    }
  }

  private func noteConfig(_ data: Data) {
    guard let config = try? JSONDecoder().decode(MacDesktopStreamConfig.self, from: data) else {
      return
    }
    if config.width > 0, config.height > 0 {
      receivedPictureConfig = true
      if machineDesktop != nil && hasFrame {
        // The old frame is still on the display layer. Commit the new
        // aspect and input map only once its first picture reaches the layer.
        pendingPictureSize = CGSize(width: config.width, height: config.height)
      } else {
        pendingPictureSize = nil
        pictureWidth = config.width
        pictureHeight = config.height
        pictureChangeCount &+= 1
      }
    }
    if !hasFrame, phase != .waitingForKeyframe {
      awaitFirstFrame()
    }
  }

  func noteInput(queuedMs: Double, started: TimeInterval, hostMs: Double, finishedMs: Double?) {
    let roundTripMs = (ProcessInfo.processInfo.systemUptime - started) * 1000
    inputTiming.record("input queue/rpc/host", queuedMs, roundTripMs, hostMs)
    if let finishedMs {
      inputFrames.input(hostMs: finishedMs, queuedAt: started - queuedMs / 1000)
    }
  }

  private func noteFrame(_ record: MacDesktopStreamRecord) async {
    // Include the renderer handoff in the subscription's backpressure.
    // A busy decoder must not leave an unbounded queue of stale frames.
    // A reset or terminal end advances `decodeGeneration`: an in-flight
    // outcome from before it must not overwrite a stopped or failed phase.
    let streamGeneration = generation
    let decodeGen = decodeGeneration
    let (outcome, start, now) = await withCheckedContinuation { continuation in
      decodeQueue.async { [feeder] in
        let start = ProcessInfo.processInfo.systemUptime
        let outcome = feeder.feed(annexB: record.data, keyframe: record.keyframe, seq: record.seq)
        continuation.resume(returning: (outcome, start, ProcessInfo.processInfo.systemUptime))
      }
    }
    guard streamGeneration == generation, decodeGen == decodeGeneration,
          record.subscriptionId == subscriptionId else { return }
    switch outcome {
    case .enqueued:
      if let size = pendingPictureSize {
        pendingPictureSize = nil
        pictureWidth = Int(size.width)
        pictureHeight = Int(size.height)
        pictureChangeCount &+= 1
      }
      if record.receivedAt > 0 {
        if let sent = record.hostSentMs { inputFrames.fed(hostMs: sent, at: now) }
        if playback.record("video receive-to-feed/feed/total", (start - record.receivedAt) * 1000,
                           (now - start) * 1000, (now - record.receivedAt) * 1000) {
          decodeQueue.async { [feeder] in feeder.reportPlayback() }
        }
      }
      retryPolicy.frameDecoded(at: Date())
      if !hasFrame {
        hasFrame = true
      }
      if phase != .live {
        phase = .live
        liveSince = now
        firstFrameMissed = false
        startSoundIfReady()
      } else if heldStill != nil, now - liveSince >= 0.25 {
        // Not at the first frame: that one is queued, and may not show yet.
        heldStill = nil
      }
    case .recovering:
      // The decoder lost its references. The host sends a keyframe every two
      // seconds; the placeholder says so until then. A picture held from
      // before a pause is marked as old already.
      if phase == .live { hasFrame = false }
    case .held:
      break
    }
  }

  private static func message(for error: Error) -> String {
    let nsError = error as NSError
    if (nsError.userInfo["ADEErrorCode"] as? String) == "unsupported_action" {
      return "Live video isn't available from this machine."
    }
    return macDesktopVisibleMessage(for: error)
  }
}

/// The `UIView` whose backing layer is the display layer.
final class MacDesktopDisplayLayerView: UIView {
  override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }

  weak var session: MacDesktopLiveSession?

  var displayLayer: AVSampleBufferDisplayLayer {
    // `layerClass` guarantees this cast.
    guard let layer = layer as? AVSampleBufferDisplayLayer else {
      fatalError("MacDesktopDisplayLayerView's backing layer must be AVSampleBufferDisplayLayer")
    }
    return layer
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
    displayLayer.videoGravity = .resizeAspect
    displayLayer.backgroundColor = UIColor.clear.cgColor
    NotificationCenter.default.addObserver(
      self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil
    )
    NotificationCenter.default.addObserver(
      self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil
    )
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  @objc private func appWillResignActive() {
    session?.appWillResignActive { [self] in still() }
  }

  @objc private func appDidBecomeActive() {
    session?.appDidBecomeActive()
  }

  /// The displayed frame, or the view as drawn when the renderer hands none out.
  private func still() -> UIImage? {
    if let pixels = displayLayer.sampleBufferRenderer.displayedPixelBuffer() {
      var frame: CGImage?
      VTCreateCGImageFromCVPixelBuffer(pixels, options: nil, imageOut: &frame)
      if let frame { return UIImage(cgImage: frame) }
    }
    guard window != nil, bounds.width > 0, bounds.height > 0 else { return nil }
    let format = UIGraphicsImageRendererFormat.preferred()
    format.opaque = false
    format.scale = min(2, traitCollection.displayScale)
    return UIGraphicsImageRenderer(size: bounds.size, format: format).image { _ in
      drawHierarchy(in: bounds, afterScreenUpdates: false)
    }
  }
}

/// Bridges the display layer into SwiftUI, with the session as the coordinator
/// so dismantling detaches the layer even when the card is rebuilt.
struct MacDesktopLiveView: UIViewRepresentable {
  let session: MacDesktopLiveSession

  final class Coordinator {
    var session: MacDesktopLiveSession

    init(session: MacDesktopLiveSession) {
      self.session = session
    }
  }

  func makeCoordinator() -> Coordinator {
    Coordinator(session: session)
  }

  func makeUIView(context: Context) -> MacDesktopDisplayLayerView {
    let view = MacDesktopDisplayLayerView()
    context.coordinator.session = session
    view.session = session
    session.attach(view.displayLayer)
    return view
  }

  func updateUIView(_ uiView: MacDesktopDisplayLayerView, context: Context) {
    if context.coordinator.session !== session {
      context.coordinator.session.detach(uiView.displayLayer)
      context.coordinator.session = session
      uiView.session = session
    }
    session.attach(uiView.displayLayer)
  }

  static func dismantleUIView(_ uiView: MacDesktopDisplayLayerView, coordinator: Coordinator) {
    coordinator.session.detach(uiView.displayLayer)
  }
}

/// The card's picture slot: the live layer, with the last still (or a small
/// status line) in its place until the first keyframe decodes.
struct MacDesktopLivePicture: View {
  @ObservedObject var session: MacDesktopLiveSession
  var placeholder: UIImage?
  /// False when the host view draws its own status over the picture (the
  /// full-screen viewer), so the same sentence is not shown twice.
  var showsWaitingStatus: Bool = true
  var cornerRadius: CGFloat = 12

  var body: some View {
    ZStack {
      if let still = session.heldStill {
        Image(uiImage: still)
          .resizable()
          .scaledToFit()
          .adeReplayMasked()
      }
      MacDesktopLiveView(session: session)
        .adeReplayMasked()
      if !session.hasFrame {
        if let placeholder {
          Image(uiImage: placeholder)
            .resizable()
            .scaledToFit()
        } else if showsWaitingStatus {
          waitingSurface
        }
      }
    }
    .frame(maxWidth: .infinity)
    .aspectRatio(session.aspectRatio, contentMode: .fit)
    .liveStageReportsAspect(session.aspectRatio)
    .background(
      Color.black.opacity(0.12),
      in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    )
    .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    .accessibilityElement(children: .combine)
    .accessibilityLabel("This lane's screen")
  }

  @ViewBuilder
  private var waitingSurface: some View {
    VStack(spacing: 6) {
      switch session.phase {
      case .connecting:
        ProgressView()
        Text("Connecting to \(session.hostName)…")
      case .waitingForKeyframe:
        ProgressView()
        Text("Starting the picture…")
      case .ended:
        Image(systemName: "stop.circle")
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
    .foregroundStyle(ADEColor.textSecondary)
    .multilineTextAlignment(.center)
    .padding(8)
  }
}

// MARK: - Takeover

/// The letterboxed picture inside the view, in the view's own pixels.
struct MacDesktopViewRect: Equatable {
  var width: Double
  var height: Double
}

/// The lane display, in host points, plus where it sits on the global plane.
struct MacDesktopDisplayGeometry: Equatable {
  var width: Double
  var height: Double
  var originX: Double
  var originY: Double
}

enum MacDesktopControlEvent: Equatable {
  case move(MacDesktopPoint)
  case click(MacDesktopPoint)
  case drag(from: MacDesktopPoint, to: MacDesktopPoint)
  case release(button: String?)
  /// A click with a button and a count (right click, double click).
  case press(MacDesktopPoint, button: String, count: Int)
  /// Scroll lines at a point.
  case scroll(MacDesktopPoint, direction: String, amount: Int)
  /// Text typed at the focus.
  case type(String)
  /// One key, with modifiers on the wire (`cmd`, `shift`, `option`, `control`, `win`).
  case key(String, modifiers: [String])
  /// A button held down at a point, with keys held during it, until
  /// `buttonUp`. Hosts without it refuse the kind (`MacDesktopPressRelay`).
  case buttonDown(MacDesktopPoint, button: String, modifiers: [String])
  case buttonUp(MacDesktopPoint, button: String)
}

enum MacDesktopControlGesture {
  /// A press and release farther apart than this, in host points, is a drag.
  static let dragSlop: Double = 4

  static func ended(from: MacDesktopPoint?, to: MacDesktopPoint) -> MacDesktopControlEvent {
    if let from, abs(from.x - to.x) > dragSlop || abs(from.y - to.y) > dragSlop {
      return .drag(from: from, to: to)
    }
    return .click(to)
  }
}

enum MacDesktopControlWire {
  static func call(laneId: String, controllerId: String, event: MacDesktopControlEvent) -> [String: Any] {
    var args: [String: Any] = [
      "laneId": laneId,
      "controllerId": controllerId,
      "mode": "real",
      "silent": true,
    ]
    let kind: String
    switch event {
    case .move(let point):
      kind = "move"
      args["x"] = point.x
      args["y"] = point.y
    case .click(let point):
      kind = "click"
      args["x"] = point.x
      args["y"] = point.y
      args["button"] = "left"
      args["count"] = 1
    case .drag(let from, let to):
      kind = "drag"
      args["from"] = ["x": from.x, "y": from.y]
      args["to"] = ["x": to.x, "y": to.y]
    case .release(let button):
      kind = "releaseInput"
      if let button { args["button"] = button }
    case .press(let point, let button, let count):
      kind = "click"
      args["x"] = point.x
      args["y"] = point.y
      args["button"] = button == "right" ? "right" : "left"
      args["count"] = max(1, min(3, count))
    case .scroll(let point, let direction, let amount):
      kind = "scroll"
      args["x"] = point.x
      args["y"] = point.y
      args["direction"] = direction
      args["amount"] = max(1, min(50, amount))
    case .type(let text):
      kind = "type"
      args["text"] = text
    case .key(let key, let modifiers):
      kind = "press"
      args["key"] = key
      args["modifiers"] = modifiers
    case .buttonDown(let point, let button, let modifiers):
      kind = "mouseDown"
      args["x"] = point.x
      args["y"] = point.y
      args["button"] = button == "right" ? "right" : "left"
      if !modifiers.isEmpty { args["modifiers"] = modifiers }
    case .buttonUp(let point, let button):
      kind = "mouseUp"
      args["x"] = point.x
      args["y"] = point.y
      args["button"] = button == "right" ? "right" : "left"
    }
    return ["kind": kind, "args": args]
  }
}

/// One in-flight move at a time, always the latest point.
///
/// A finger produces a point per frame. Sending each one and waiting would
/// queue a trail of stale positions behind the finger; dropping the ones that
/// arrive while a send is out is what a pointer actually is.
@MainActor
final class MacDesktopPointerPump {
  private var busy = false
  private var latest: MacDesktopPoint?

  func push(_ point: MacDesktopPoint, send: @escaping (MacDesktopPoint) async -> Void) {
    latest = point
    guard !busy else { return }
    busy = true
    Task { await self.drain(send: send) }
  }

  private func drain(send: @escaping (MacDesktopPoint) async -> Void) async {
    while !Task.isCancelled {
      guard let point = latest else { break }
      latest = nil
      await send(point)
    }
    busy = false
    if latest != nil, !Task.isCancelled {
      busy = true
      await drain(send: send)
    }
  }
}

/// The lease on the lane's screen this phone holds, if any.
///
/// Owned by whoever offers Take over: the tools sheet's picture keeps its
/// own, the full-screen viewer hands one in so its menu can take and return
/// control while the picture carries the finger. Every call names the lane,
/// so it goes to the machine that owns it.
@MainActor
final class MacDesktopControlHolder: ObservableObject {
  let machineDesktop: MachineDesktopTarget?

  let physicalShare: Bool

  init(machineDesktop: MachineDesktopTarget? = nil, physicalShare: Bool = false) {
    self.physicalShare = physicalShare
    self.machineDesktop = machineDesktop
  }

  /// This phone's controller id for the lease, stable for the picture's life.
  let token = UUID().uuidString
  @Published private(set) var holderId: String?
  @Published private(set) var busy = false
  @Published var errorText: String?
  @Published var notice: String?
  /// The person gave control back with Esc, unlike a lease that only ended:
  /// the viewer hands the chat's hold back too.
  var onReturn: (() -> Void)?
  /// When this phone last took the lease, so a poll that began before the
  /// take cannot read as someone else holding it.
  private(set) var takenAt: Date?
  /// An in-flight Take over can complete after dismissal or backgrounding.
  private var generation = 0
  /// A press went down on the Mac and has not come up yet.
  var pressOutstanding = false
  var dragStart: MacDesktopPoint?

  var controlling: Bool { holderId != nil }

  func take(laneId: String, using service: SyncService) async {
    guard !busy, holderId == nil else { return }
    let request = generation
    busy = true
    errorText = nil
    notice = nil
    defer { busy = false }
    do {
      if let machineDesktop {
        try await machineDesktop.take(token, using: service)
        guard generation == request, !Task.isCancelled else {
          await machineDesktop.release(token, using: service)
          return
        }
        holderId = token
        takenAt = Date()
        return
      }
      let lease = try await service.macDesktopTakeControl(
        laneId: laneId,
        controllerId: token,
        controllerLabel: MacDesktopLiveSession.defaultViewerLabel()
      )
      guard generation == request, !Task.isCancelled else {
        _ = try? await service.macDesktopReturnControl(laneId: laneId, controllerId: token)
        return
      }
      holderId = lease.holderId
      takenAt = Date()
    } catch {
      errorText = (error as NSError).localizedDescription
    }
  }

  /// Renews every 20 s while held. A refused renew means the lease is gone.
  func heartbeat(laneId: String, using service: SyncService) async {
    guard holderId != nil else { return }
    while !Task.isCancelled {
      try? await Task.sleep(for: .seconds(machineDesktop == nil ? 20 : 10))
      if Task.isCancelled || holderId == nil { return }
      let request = generation
      let renewed: Bool
      if let machineDesktop {
        renewed = (try? await machineDesktop.renew(token, using: service)) == true
      } else {
        renewed = (try? await service.macDesktopRenewLease(laneId: laneId, controllerId: token)) != nil
      }
      guard !Task.isCancelled, request == generation else { return }
      if !renewed {
        holderId = nil
        notice = "Control ended."
        return
      }
    }
  }

  /// The host says this phone no longer holds the screen (an input refused
  /// for the lease). Nothing goes back: there is no lease to return.
  func leaseLost(notice: String) {
    guard holderId != nil else { return }
    holderId = nil
    pressOutstanding = false
    dragStart = nil
    self.notice = notice
  }

  /// A status read names a different holder than the one this phone took
  /// (the agent took it back, another device took over): control has ended
  /// here. Reads that began before the take, and hosts that name no holder,
  /// say nothing.
  func reconcile(_ snapshot: WorkToolsMacDesktopLease?, readStartedAt: Date) {
    guard let holderId, let takenAt, readStartedAt > takenAt.addingTimeInterval(0.5) else { return }
    guard let snapshot, let other = snapshot.holderId, other != holderId else { return }
    leaseLost(notice: snapshot.holder == "agent" ? "The agent took the screen back." : "Someone else took control.")
  }

  /// Releases any held mouse button without giving up the control lease
  /// (used on brief `.inactive` transitions like Duo fold/unfold or Control Center).
  func releasePressedInput(laneId: String, using service: SyncService) {
    guard holderId != nil else { return }
    let hadPress = pressOutstanding
    pressOutstanding = false
    dragStart = nil
    guard hadPress, machineDesktop == nil else { return }
    let id = token
    Task {
      let call = MacDesktopControlWire.call(
        laneId: laneId,
        controllerId: id,
        event: .release(button: "left")
      )
      try? await service.macDesktopInput(laneId: laneId, call: call)
    }
  }

  /// Local first. The socket call is not awaited by the key or the button:
  /// a wedged connection is the usual reason someone is trying to get out.
  func release(laneId: String, using service: SyncService) {
    generation += 1
    guard holderId != nil else { return }
    let id = token
    let button = pressOutstanding ? "left" : nil
    holderId = nil
    pressOutstanding = false
    dragStart = nil
    if let machineDesktop {
      Task { await machineDesktop.release(id, using: service) }
      return
    }
    Task {
      let call = MacDesktopControlWire.call(
        laneId: laneId,
        controllerId: id,
        event: .release(button: button)
      )
      try? await service.macDesktopInput(laneId: laneId, call: call)
      _ = try? await service.macDesktopReturnControl(laneId: laneId, controllerId: id)
    }
  }
}

/// The lane's picture plus, when the host allows it, the finger that drives it.
struct MacDesktopControlPicture: View {
  let laneId: String
  let display: WorkToolsMacDesktopDisplay
  var session: MacDesktopLiveSession?
  var placeholder: UIImage?
  /// Passed to `MacDesktopLivePicture.showsWaitingStatus`.
  var showsPictureStatus: Bool = true
  /// Pinch, pan and double-tap zoom while watching. The full-screen viewer
  /// turns it on. It is off while this picture holds control, because a finger
  /// then belongs to the Mac and the input mapping assumes an unzoomed picture.
  var zoomable: Bool = false
  /// The lease, when the host view offers Take over itself (the viewer's
  /// menu). Nil: the picture keeps its own and draws its own controls.
  var lease: MacDesktopControlHolder?
  /// The picture's corners. The tools sheet's card rounds them; full screen
  /// the picture runs edge to edge.
  var cornerRadius: CGFloat = 12
  /// A single tap on the picture while watching (the viewer's menu).
  var onTap: (() -> Void)?

  @StateObject private var ownLease = MacDesktopControlHolder()

  var body: some View {
    MacDesktopControlPictureBody(
      laneId: laneId,
      display: display,
      session: session,
      placeholder: placeholder,
      showsPictureStatus: showsPictureStatus,
      zoomable: zoomable,
      showsControls: lease == nil,
      cornerRadius: cornerRadius,
      onTap: onTap,
      lease: lease ?? ownLease
    )
  }
}

private struct MacDesktopControlPictureBody: View {
  let laneId: String
  let display: WorkToolsMacDesktopDisplay
  let session: MacDesktopLiveSession?
  let placeholder: UIImage?
  let showsPictureStatus: Bool
  let zoomable: Bool
  let showsControls: Bool
  let cornerRadius: CGFloat
  let onTap: (() -> Void)?
  @ObservedObject var lease: MacDesktopControlHolder

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase
  @FocusState private var focused: Bool

  @State private var pictureSize: CGSize = .zero
  @State private var pump = MacDesktopPointerPump()

  private var controlling: Bool { lease.controlling }

  private var zoomActive: Bool { zoomable && !controlling }

  private var geometry: MacDesktopDisplayGeometry? {
    macDesktopDisplayGeometry(display)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      gesturedPicture
        .focusable(controlling)
        .focused($focused)
        .onKeyPress(.escape) {
          guard controlling else { return .ignored }
          releaseNow()
          return .handled
        }
        .onChange(of: controlling) { _, next in
          focused = next
        }
      if showsControls {
        controls
      }
    }
    .task(id: lease.holderId) { await lease.heartbeat(laneId: laneId, using: syncService) }
    .onDisappear { releaseNow() }
    .onChange(of: scenePhase) { _, phase in
      switch phase {
      case .background:
        releaseNow()
      case .inactive:
        // Preserve control across brief `.inactive` transitions (Duo fold/unfold,
        // Control Center, system sheets) while releasing any held press.
        lease.releasePressedInput(laneId: laneId, using: syncService)
      case .active:
        break
      @unknown default:
        lease.releasePressedInput(laneId: laneId, using: syncService)
      }
    }
    .onChange(of: syncService.connectionState) { _, state in
      if state != .connected { releaseNow() }
    }
  }

  /// One view tree in every mode. The gesture masks switch the input on and
  /// off, so taking control does not rebuild the display layer. Taking
  /// control turns zoom off, which puts the picture back at 1x.
  private var gesturedPicture: some View {
    measuredPicture
      .highPriorityGesture(drag, including: controlling ? .all : .subviews)
      .livePictureZoom(enabled: zoomActive, onTap: onTap)
  }

  private var measuredPicture: some View {
    pictureBody.background(
      GeometryReader { proxy in
        Color.clear
          .onAppear { pictureSize = proxy.size }
          .onChange(of: proxy.size) { _, size in pictureSize = size }
      }
    )
  }

  @ViewBuilder
  private var pictureBody: some View {
    if let session {
      MacDesktopLivePicture(
        session: session,
        placeholder: placeholder,
        showsWaitingStatus: showsPictureStatus,
        cornerRadius: cornerRadius
      )
    } else if let placeholder {
      Image(uiImage: placeholder)
        .resizable()
        .scaledToFit()
        .frame(maxWidth: .infinity)
        .background(
          Color.black.opacity(0.12),
          in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        )
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .accessibilityLabel("The last captured frame of this lane's macOS desktop")
    }
  }

  private var drag: some Gesture {
    DragGesture(minimumDistance: 0, coordinateSpace: .local)
      .onChanged { value in
        guard controlling, let geometry else { return }
        guard let point = MacDesktopGeometry.displayPoint(
          localX: Double(value.location.x),
          localY: Double(value.location.y),
          view: MacDesktopViewRect(width: pictureSize.width, height: pictureSize.height),
          display: geometry
        ) else { return }
        if lease.dragStart == nil { lease.dragStart = point }
        lease.pressOutstanding = true
        let service = syncService
        let lane = laneId
        let id = lease.token
        pump.push(point) { point in
          let call = MacDesktopControlWire.call(laneId: lane, controllerId: id, event: .move(point))
          try? await service.macDesktopInput(laneId: lane, call: call)
        }
      }
      .onEnded { value in
        let start = lease.dragStart
        lease.dragStart = nil
        lease.pressOutstanding = false
        guard controlling, let geometry else { return }
        guard let point = MacDesktopGeometry.displayPoint(
          localX: Double(value.location.x),
          localY: Double(value.location.y),
          view: MacDesktopViewRect(width: pictureSize.width, height: pictureSize.height),
          display: geometry
        ) else { return }
        let event = MacDesktopControlGesture.ended(from: start, to: point)
        let service = syncService
        let lane = laneId
        let id = lease.token
        Task {
          let call = MacDesktopControlWire.call(laneId: lane, controllerId: id, event: event)
          try? await service.macDesktopInput(laneId: lane, call: call)
        }
      }
  }

  @ViewBuilder
  private var controls: some View {
    if syncService.supportsMacDesktopControl(laneId: laneId) {
      if geometry == nil {
        Text(macDesktopNoGeometryMessage)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
      } else if controlling {
        HStack(spacing: 8) {
          Text("You have control")
            .font(.footnote)
            .foregroundStyle(ADEColor.warning)
          Button("Return to agent") { releaseNow() }
            .font(.footnote)
          Text("Esc")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
        }
      } else {
        Button(lease.busy ? "Taking over…" : "Take over") {
          if let session, session.phase != .live {
            lease.notice = macDesktopWaitingForPictureMessage
          } else {
            Task { await lease.take(laneId: laneId, using: syncService) }
          }
        }
        .font(.footnote)
        .disabled(lease.busy)
      }
      if let notice = lease.notice {
        Text(notice)
          .font(.caption)
          .foregroundStyle(ADEColor.warning)
      }
      if let errorText = lease.errorText {
        Text(errorText)
          .font(.caption)
          .foregroundStyle(ADEColor.warning)
      }
    }
  }

  private func releaseNow() {
    lease.release(laneId: laneId, using: syncService)
  }
}

/// Where the lane's display sits on the host's plane, or nil when the host
/// does not say (control stays off: a click would land on the real screen).
func macDesktopDisplayGeometry(_ display: WorkToolsMacDesktopDisplay?) -> MacDesktopDisplayGeometry? {
  guard let display, let origin = display.origin, display.width > 0, display.height > 0 else { return nil }
  return MacDesktopDisplayGeometry(
    width: Double(display.width),
    height: Double(display.height),
    originX: origin.x,
    originY: origin.y
  )
}

let macDesktopNoGeometryMessage = "This machine's \(Brand.name) doesn't say where the screen sits, so clicks stay off."
let macDesktopWaitingForPictureMessage = "Waiting for the picture."

// MARK: - Zoom

/// Watch-mode zoom for every live picture on the phone (macOS, App Control):
/// pinch 1x-4x, pan when zoomed, double-tap 1x / 2.5x. The rules are
/// `MacDesktopZoom`; this is the gesture wiring around them.
///
/// The zoomed picture may fill the whole viewer stage, not just its own
/// letterboxed frame: the stage publishes its size with
/// `livePictureViewport()`, and a pan stops where an edge of the picture meets
/// an edge of the stage. Past an edge or a scale limit the picture follows the
/// finger at a fraction and springs back when the gesture ends.
///
/// Turning zoom off, or turning the phone between portrait and landscape,
/// puts the picture back at 1x. Other size changes keep the zoom and settle it
/// inside the new limits.
struct LivePictureZoom: ViewModifier {
  var enabled: Bool
  /// A single tap, told apart from the double-tap zoom (it waits for the
  /// second tap not to come). The viewer's menu.
  var onTap: (() -> Void)?
  /// The zoom, when the host view keeps it (the takeover stage maps touches
  /// through it and keeps it while control is on). Nil: this modifier's own.
  var external: Binding<MacDesktopZoom>?
  /// Turning the gestures off puts the picture back at 1x. The takeover stage
  /// keeps the zoom while its own touch layer drives it.
  var resetsWhenDisabled = true

  @Environment(\.livePictureViewport) private var viewport
  @State private var ownZoom = MacDesktopZoom.identity

  private var zoom: MacDesktopZoom {
    get { external?.wrappedValue ?? ownZoom }
    nonmutating set {
      if let external { external.wrappedValue = newValue } else { ownZoom = newValue }
    }
  }
  /// A drag recognizer may also fire during a pinch. Use a fixed baseline
  /// through the pinch and let only one gesture write the offset at a time.
  @State private var pinchStart: MacDesktopZoom?
  @GestureState private var pinching = false
  /// Where the picture was when the current pan began.
  @State private var panStartOffset: CGSize?
  @State private var size: CGSize = .zero

  private static let settleAnimation = Animation.spring(response: 0.32, dampingFraction: 0.86)

  func body(content: Content) -> some View {
    content
      .background(
        GeometryReader { proxy in
          Color.clear
            .onAppear { size = proxy.size }
            .onChange(of: proxy.size) { previous, next in
              size = next
              let turned = (previous.width > previous.height) != (next.width > next.height)
              if turned {
                reset()
              } else {
                zoom = zoom.settled(in: next, viewport: viewport)
              }
            }
        }
      )
      .scaleEffect(zoom.scale)
      .offset(zoom.offset)
      .zIndex(zoom.isZoomed ? 1 : 0)
      .contentShape(Rectangle())
      .gesture(zoomGesture, including: enabled ? .all : .subviews)
      .onChange(of: pinching) { _, active in
        if !active { pinchStart = nil }
      }
      .onChange(of: enabled) { _, on in
        pinchStart = nil
        panStartOffset = nil
        if !on, resetsWhenDisabled { reset() }
      }
  }

  private var zoomGesture: some Gesture {
    magnify
      .simultaneously(with: pan)
      .simultaneously(with: doubleTap.exclusively(before: singleTap))
  }

  private var singleTap: some Gesture {
    TapGesture(count: 1)
      .onEnded {
        guard enabled, let onTap else { return }
        onTap()
      }
  }

  private var magnify: some Gesture {
    MagnifyGesture()
      .updating($pinching) { _, active, _ in active = true }
      .onChanged { value in
        guard enabled else { return }
        let start = pinchStart ?? zoom
        if pinchStart == nil { pinchStart = start; panStartOffset = nil }
        zoom = start.magnified(by: value.magnification, around: value.startLocation, in: size, viewport: viewport)
      }
      .onEnded { value in
        guard let start = pinchStart else { return }
        pinchStart = nil
        let final = start.magnified(by: value.magnification, around: value.startLocation, in: size, viewport: viewport)
        withAnimation(Self.settleAnimation) { zoom = final.afterPinch(in: size, viewport: viewport) }
      }
  }

  private var pan: some Gesture {
    DragGesture(minimumDistance: 1, coordinateSpace: .local)
      .onChanged { value in
        guard enabled, !pinching, pinchStart == nil, zoom.isZoomed else { return }
        let start = panStartOffset ?? zoom.offset
        if panStartOffset == nil { panStartOffset = start }
        let limit = MacDesktopZoom.offsetLimits(scale: zoom.scale, in: size, viewport: viewport)
        zoom.offset = CGSize(
          width: MacDesktopZoom.rubberBand(start.width + value.translation.width, limit: limit.width),
          height: MacDesktopZoom.rubberBand(start.height + value.translation.height, limit: limit.height)
        )
      }
      .onEnded { _ in
        guard panStartOffset != nil else { return }
        panStartOffset = nil
        withAnimation(Self.settleAnimation) { zoom = zoom.settled(in: size, viewport: viewport) }
      }
  }

  private var doubleTap: some Gesture {
    SpatialTapGesture(count: 2, coordinateSpace: .local)
      .onEnded { value in
        guard enabled else { return }
        withAnimation(Self.settleAnimation) {
          zoom = zoom.toggled(at: value.location, in: size, viewport: viewport)
        }
      }
  }

  private func reset() {
    zoom = .identity
    pinchStart = nil
    panStartOffset = nil
  }
}

private struct LivePictureViewportKey: EnvironmentKey {
  static let defaultValue: CGSize? = nil
}

extension EnvironmentValues {
  /// The stage a zoomed live picture may fill. Set by `livePictureViewport()`.
  var livePictureViewport: CGSize? {
    get { self[LivePictureViewportKey.self] }
    set { self[LivePictureViewportKey.self] = newValue }
  }
}

/// Measures a viewer's stage, hands its size to the zoomable picture inside,
/// and clips the zoomed picture to the stage.
private struct LivePictureViewportModifier: ViewModifier {
  @State private var stageSize: CGSize?

  func body(content: Content) -> some View {
    content
      .environment(\.livePictureViewport, stageSize)
      .background(
        GeometryReader { proxy in
          Color.clear
            .onAppear { stageSize = proxy.size }
            .onChange(of: proxy.size) { _, next in stageSize = next }
        }
      )
      .clipped()
  }
}

extension View {
  /// See `LivePictureZoom`.
  func livePictureZoom(enabled: Bool, onTap: (() -> Void)? = nil) -> some View {
    modifier(LivePictureZoom(enabled: enabled, onTap: onTap))
  }

  /// See `LivePictureZoom`, with the zoom kept by the caller.
  func livePictureZoom(
    enabled: Bool,
    zoom: Binding<MacDesktopZoom>,
    resetsWhenDisabled: Bool,
    onTap: (() -> Void)? = nil
  ) -> some View {
    modifier(LivePictureZoom(enabled: enabled, onTap: onTap, external: zoom, resetsWhenDisabled: resetsWhenDisabled))
  }

  /// Marks a viewer's stage as the area a zoomed live picture may fill.
  func livePictureViewport() -> some View {
    modifier(LivePictureViewportModifier())
  }
}
