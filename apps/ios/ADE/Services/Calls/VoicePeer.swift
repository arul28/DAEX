import AVFoundation
import Foundation
import WebRTC

/// One WebRTC connection of a call: the microphone, the voice and one data
/// channel. Both engines use it; a reconnect makes a new one.
@MainActor
final class VoicePeer: NSObject {
  struct Failure: LocalizedError {
    var message: String
    var errorDescription: String? { message }
  }

  /// RMS of the sound since the last read.
  struct Levels: Equatable {
    var mic: Float = 0
    var voice: Float = 0
  }

  /// One for the app: it owns the audio device, which can't be made twice.
  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory(
      encoderFactory: RTCDefaultVideoEncoderFactory(),
      decoderFactory: RTCDefaultVideoDecoderFactory()
    )
  }()

  /// A message on the data channel.
  var onMessage: ((Data) -> Void)?
  /// The connection is gone and will not come back by itself. Called once.
  var onDown: (() -> Void)?

  private let connection: RTCPeerConnection
  private let microphone: RTCAudioTrack
  private var channel: RTCDataChannel?
  private let label: String
  /// The largest message the other side takes, from its answer.
  private(set) var maxMessageBytes = 65_536
  private var closed = false
  private var openWaiters: [CheckedContinuation<Bool, Never>] = []
  private var disconnectTimer: Task<Void, Never>?
  private var lastEnergy: (mic: (Double, Double), voice: (Double, Double)) = ((0, 0), (0, 0))

  /// - Parameters:
  ///   - label: the data channel's name.
  ///   - offersVideo: Gemini's offer has a video line that only receives.
  init(label: String, offersVideo: Bool, muted: Bool) throws {
    self.label = label
    let configuration = RTCConfiguration()
    configuration.sdpSemantics = .unifiedPlan
    // A change from Wi-Fi to cellular keeps the call when the new path works.
    configuration.continualGatheringPolicy = .gatherContinually
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    guard let connection = Self.factory.peerConnection(with: configuration, constraints: constraints, delegate: nil) else {
      throw Failure(message: "Couldn't start the call's audio.")
    }
    self.connection = connection
    microphone = Self.factory.audioTrack(with: Self.factory.audioSource(with: nil), trackId: "microphone")
    microphone.isEnabled = !muted
    super.init()
    connection.delegate = self
    connection.add(microphone, streamIds: ["call"])
    if offersVideo {
      let video = RTCRtpTransceiverInit()
      video.direction = .recvOnly
      connection.addTransceiver(of: .video, init: video)
    }
    guard let channel = connection.dataChannel(forLabel: label, configuration: RTCDataChannelConfiguration()) else {
      connection.close()
      throw Failure(message: "Couldn't start the call's audio.")
    }
    attach(channel)
  }

  // MARK: Connecting

  func offer() async throws -> String {
    let offer = try await connection.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil))
    try await connection.setLocalDescription(offer)
    return connection.localDescription?.sdp ?? offer.sdp
  }

  func accept(answer: String) async throws {
    if let limit = Self.maxMessageBytes(in: answer) { maxMessageBytes = limit }
    try await connection.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: answer))
  }

  static func maxMessageBytes(in sdp: String) -> Int? {
    for line in sdp.split(whereSeparator: \.isNewline) where line.hasPrefix("a=max-message-size:") {
      // 0 means no limit.
      guard let size = Int(line.dropFirst("a=max-message-size:".count).trimmingCharacters(in: .whitespaces)) else { return nil }
      return size > 0 ? size : Int.max
    }
    return nil
  }

  /// Waits until messages can flow. False when that did not happen in time.
  func waitUntilOpen(timeout: TimeInterval) async -> Bool {
    if channel?.readyState == .open { return true }
    if closed { return false }
    let timer = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
      if !Task.isCancelled { self?.resolveOpen(false) }
    }
    defer { timer.cancel() }
    return await withCheckedContinuation { openWaiters.append($0) }
  }

  private func resolveOpen(_ open: Bool) {
    let waiting = openWaiters
    openWaiters = []
    for waiter in waiting { waiter.resume(returning: open) }
  }

  // MARK: In the call

  var isOpen: Bool { !closed && channel?.readyState == .open }

  func setMuted(_ muted: Bool) { microphone.isEnabled = !muted }

  @discardableResult
  func send(_ event: [String: Any]) -> Bool {
    guard let data = try? JSONSerialization.data(withJSONObject: event) else { return false }
    return send(data)
  }

  /// Text frames: the browser client sends strings.
  @discardableResult
  func send(_ data: Data) -> Bool {
    guard isOpen, data.count <= maxMessageBytes, let channel else { return false }
    return channel.sendData(RTCDataBuffer(data: data, isBinary: false))
  }

  /// Energy per second of sound since the last read, as an RMS.
  func levels() async -> Levels {
    guard !closed else { return Levels() }
    let report = await connection.statistics()
    var mic = lastEnergy.mic, voice = lastEnergy.voice
    for stat in report.statistics.values {
      guard let energy = (stat.values["totalAudioEnergy"] as? NSNumber)?.doubleValue,
            let duration = (stat.values["totalSamplesDuration"] as? NSNumber)?.doubleValue else { continue }
      if stat.type == "media-source" { mic = (energy, duration) }
      if stat.type == "inbound-rtp" { voice = (energy, duration) }
    }
    func rms(_ now: (Double, Double), _ before: (Double, Double)) -> Float {
      let seconds = now.1 - before.1
      return seconds > 0 ? Float(max(0, (now.0 - before.0) / seconds).squareRoot()) : 0
    }
    let levels = Levels(mic: rms(mic, lastEnergy.mic), voice: rms(voice, lastEnergy.voice))
    lastEnergy = (mic, voice)
    return levels
  }

  func close() {
    guard !closed else { return }
    closed = true
    onMessage = nil
    onDown = nil
    disconnectTimer?.cancel()
    resolveOpen(false)
    channel?.delegate = nil
    channel?.close()
    connection.delegate = nil
    connection.close()
  }

  // MARK: Events, on the main actor

  private func attach(_ channel: RTCDataChannel) {
    self.channel = channel
    channel.delegate = self
    if channel.readyState == .open { resolveOpen(true) }
  }

  private func down() {
    guard !closed else { return }
    resolveOpen(false)
    guard let onDown else { return }
    self.onDown = nil
    onDown()
  }

  fileprivate func connectionChanged(_ state: RTCPeerConnectionState) {
    guard !closed else { return }
    disconnectTimer?.cancel()
    switch state {
    case .failed, .closed: down()
    case .disconnected:
      // Often heals by itself within a second or two.
      disconnectTimer = Task { [weak self] in
        try? await Task.sleep(nanoseconds: 5_000_000_000)
        if !Task.isCancelled { self?.down() }
      }
    default: break
    }
  }

  fileprivate func channelChanged(_ changed: RTCDataChannel) {
    guard !closed, changed === channel else { return }
    switch changed.readyState {
    case .open: resolveOpen(true)
    case .closed: down()
    default: break
    }
  }

  fileprivate func received(_ data: Data) {
    guard !closed else { return }
    onMessage?(data)
  }

  fileprivate func offered(_ incoming: RTCDataChannel) {
    // The service may open the channel itself.
    guard !closed, channel?.readyState != .open, incoming.label.isEmpty || incoming.label == label else { return }
    attach(incoming)
  }
}

// WebRTC calls these on its own thread, in order. `DispatchQueue.main` keeps
// that order; separate tasks would not.
extension VoicePeer: RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
    DispatchQueue.main.async { MainActor.assumeIsolated { self.connectionChanged(newState) } }
  }

  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
    DispatchQueue.main.async { MainActor.assumeIsolated { self.offered(dataChannel) } }
  }

  nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    DispatchQueue.main.async { MainActor.assumeIsolated { self.channelChanged(dataChannel) } }
  }

  nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    let data = buffer.data
    DispatchQueue.main.async { MainActor.assumeIsolated { self.received(data) } }
  }

  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
  nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
}
