import Foundation

// MARK: - Apple device (watch and control)

/// The `apple.*` commands this phone sends, and which machine each one is
/// about.
///
/// `sendCommand` routes an `apple.*` command by the lane's namespaced id. The
/// capability checks and the video socket do not go through it, so they ask
/// `appleCommandDescriptor` and `appleStreamEndpoint` which machine they are
/// about: a lane on another Mac answers there, never on the workspace owner.
extension SyncService {
  /// What the machine owning `laneId` advertises for `action`.
  ///
  /// A lane on another machine whose connection is gone answers nil: the
  /// workspace owner knows nothing about that lane's device, so falling back
  /// to it would offer a stream or a Control switch it cannot serve.
  private func appleCommandDescriptor(_ action: String, laneId: String?) -> SyncRemoteCommandDescriptor? {
    guard
      let laneId,
      let remote = workParseRemoteLaneId(laneId),
      remote.machineKey != workspaceMachineKey
    else { return commandDescriptor(for: action) }
    return machineFleet?.connection(for: remote.machineKey)?.commandDescriptor(for: action)
  }

  /// The fleet connection of a lane on another machine, or nil for a lane of
  /// the workspace owner (or one whose machine is not connected).
  private func appleLaneConnection(laneId: String) -> MachineConnection? {
    guard
      let remote = workParseRemoteLaneId(laneId),
      remote.machineKey != workspaceMachineKey
    else { return nil }
    return machineFleet?.connection(for: remote.machineKey)
  }

  /// Whether the lane's machine can describe its Apple device at all.
  ///
  /// Feature-detected rather than assumed: `apple.*` is an optional action set,
  /// so a Mac that predates the Apple device environment simply omits it and
  /// the phone's Simulator card says "update the host" instead of putting an
  /// unknown command on the wire behind a poll.
  func supportsAppleDeviceStatus(laneId: String) -> Bool {
    appleCommandDescriptor("apple.status", laneId: laneId) != nil
  }

  /// Whether a stream ticket can be minted. Detected apart from the status read
  /// because a host can know about its device without being able to forward
  /// video to a remote viewer — in that case the card still shows the device
  /// and its last still, and only the live view is withheld.
  func supportsAppleDeviceStream(laneId: String) -> Bool {
    appleCommandDescriptor("apple.streamTicket", laneId: laneId) != nil
  }

  /// Whether the lane's machine lets this phone drive its simulator.
  ///
  /// Both input commands, and both callable from a phone: `apple.input` for
  /// touches and text, `apple.invoke` for the Home button. A host that refuses
  /// either would show a Control switch whose first gesture fails.
  func supportsAppleDeviceControl(laneId: String) -> Bool {
    ["apple.input", "apple.invoke"].allSatisfy { action in
      appleCommandDescriptor(action, laneId: laneId)?.policy.allowsPhone == true
    }
  }

  /// Whether the lane's machine supports fetching controller-only Expo/AppDrop preview links.
  func supportsApplePreviewLinks(laneId: String) -> Bool {
    appleCommandDescriptor("apple.previewLink", laneId: laneId)?.policy.allowsPhone == true
  }

  /// Fetches the lane's live Expo Go preview URL and AppDrop install link on demand
  /// (controller-only so bearer URLs never appear in viewer-readable `apple.status`).
  func fetchApplePreviewLinks(laneId: String) async throws -> ApplePreviewLinks {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard supportsApplePreviewLinks(laneId: trimmed) else {
      throw appleUnsupportedError("Opening phone preview links requires a newer \(Brand.name) on the Mac.")
    }
    return try decode(
      try await sendCommand(
        action: "apple.previewLink",
        args: ["laneId": trimmed],
        disconnectOnTimeout: false,
        timeoutNanoseconds: Self.workToolsRequestTimeoutNanoseconds
      ),
      as: ApplePreviewLinks.self
    )
  }

  /// Whether the lane's machine can publish a running preview for this phone on request.
  func supportsApplePreviewSend(laneId: String) -> Bool {
    appleCommandDescriptor("apple.sendPreviewToPhone", laneId: laneId)?.policy.allowsPhone == true
  }

  /// The person tapped "Open on this iPhone": the lane's machine publishes its
  /// running preview for this phone. The answer says only whether it is ready;
  /// the link comes from `fetchApplePreviewLinks` as Expo Go opens.
  func sendApplePreviewToPhone(laneId: String, previewId: String?) async throws -> ApplePreviewSendResult {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard supportsApplePreviewSend(laneId: trimmed) else {
      throw appleUnsupportedError("Opening this preview on your phone needs a newer \(Brand.name) on the computer.")
    }
    return try decode(
      try await sendCommand(
        action: "apple.sendPreviewToPhone",
        args: ["laneId": trimmed, "previewId": previewId ?? NSNull()],
        disconnectOnTimeout: false,
        // The computer checks the app's Expo version (a network read when its
        // cache is stale) before it publishes, so this outlasts a status poll.
        timeoutNanoseconds: 20_000_000_000
      ),
      as: ApplePreviewSendResult.self
    )
  }

  /// The lane's device, app, stream, recording and owner, as one snapshot.
  ///
  /// `disconnectOnTimeout: false` for the same reason `fetchWorkToolsLaneState`
  /// sets it: this is a poll behind a card, and a read-only card must not be
  /// able to drop the user's whole sync connection. It shares the Work tools
  /// timeout, so a slow cellular round trip is dropped and retried, never
  /// escalated into a socket teardown.
  func fetchAppleDeviceStatus(laneId: String) async throws -> AppleDeviceStatus {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard supportsAppleDeviceStatus(laneId: trimmed) else {
      throw appleUnsupportedError(appleDeviceHostUnsupportedMessage)
    }
    return try decode(
      try await sendCommand(
        action: "apple.status",
        args: ["laneId": trimmed],
        disconnectOnTimeout: false,
        timeoutNanoseconds: Self.workToolsRequestTimeoutNanoseconds
      ),
      as: AppleDeviceStatus.self
    )
  }

  /// Mints a short-lived ticket for the binary video socket.
  ///
  /// The host picks the URL for the transport this client is actually on —
  /// direct to the brain's listener, or dialed through the tunnel relay — so
  /// the phone never constructs one from a guess about its own route. Video
  /// never rides this JSON envelope; only the address of the pipe does.
  func requestAppleStreamTicket(
    laneId: String,
    preferredCodec: String? = nil,
    maxLongEdge: Int? = nil
  ) async throws -> AppleStreamTicket {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard supportsAppleDeviceStream(laneId: trimmed) else {
      throw appleUnsupportedError(appleDeviceHostUnsupportedMessage)
    }
    var args: [String: Any] = ["laneId": trimmed]
    if let preferredCodec, !preferredCodec.isEmpty { args["preferredCodec"] = preferredCodec }
    if let maxLongEdge, maxLongEdge > 0 { args["maxLongEdge"] = maxLongEdge }
    return try decode(
      try await sendCommand(
        action: "apple.streamTicket",
        args: args,
        disconnectOnTimeout: false,
        timeoutNanoseconds: Self.workToolsRequestTimeoutNanoseconds
      ),
      as: AppleStreamTicket.self
    )
  }

  /// Where the lane's video socket resolves a ticket path: the live address of
  /// the machine that minted the ticket, and its port for a bare host.
  ///
  /// A ticket is single-use and lives on one brain. Resolving a ticket from
  /// another machine against the workspace owner's address dials a brain that
  /// never issued it, which reads to the viewer as an expired pass. A lane on
  /// another machine that is not connected gets no address at all.
  func appleStreamEndpoint(laneId: String) -> (address: String?, fallbackPort: Int) {
    if let remote = workParseRemoteLaneId(laneId), remote.machineKey != workspaceMachineKey {
      let connection = appleLaneConnection(laneId: laneId)
      return (connection?.liveAddress, connection?.profile.port ?? 4599)
    }
    return (currentAddress, activeHostProfile?.port ?? 4599)
  }

  /// One gesture or one string of text on the lane's simulator.
  ///
  /// Never queued and never retried: a tap replayed after a reconnect lands
  /// on whatever the device shows by then, which is a different gesture. A
  /// timeout leaves the sync socket alone; the viewer reports the failure and
  /// the person taps again.
  func sendAppleDeviceInput(laneId: String, chatSessionId: String?, input: AppleDeviceInput) async throws {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    try requireAppleControl(laneId: trimmed)
    let (action, args) = input.command(laneId: trimmed, chatSessionId: chatSessionId)
    _ = try await sendCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.appleInputTimeoutNanoseconds,
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }

  /// Lets the viewer `viewerId` (from its stream ticket) drive the lane's
  /// simulator or emulator on its video socket, or takes that back. The host
  /// forgets it after 30 s, so a viewer that drives asks again and again.
  ///
  /// The lease travels here, not on the video socket: this channel knows who
  /// the phone is and may refuse it. False on a host that predates it, on a
  /// refusal and on a dead link; the viewer then sends commands instead.
  func grantDeviceControl(
    _ platform: DevicePlatform,
    laneId: String,
    viewerId: String,
    deviceUdid: String?,
    chatSessionId: String?,
    revoke: Bool
  ) async -> Bool {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    let action = platform == .apple ? "apple.controlGrant" : "android.controlGrant"
    guard laneCommandDescriptor(action, laneId: trimmed)?.policy.allowsPhone == true else { return false }
    var args: [String: Any] = ["laneId": trimmed, "viewerId": viewerId, "revoke": revoke]
    if let deviceUdid, !deviceUdid.isEmpty { args["deviceUdid"] = deviceUdid }
    // The host's ownership guard reads it, as it does for `apple.input`.
    if let chatSessionId { args["chatSessionId"] = chatSessionId }
    do {
      let reply = try await sendCommand(
        action: action,
        args: args,
        disconnectOnTimeout: false,
        timeoutNanoseconds: Self.deviceGrantTimeoutNanoseconds,
        attemptedLiveFailurePolicy: .preserveForManualRetry,
        queueWhenOffline: false
      )
      let answer = reply as? [String: Any]
      return (answer?["granted"] as? Bool) ?? (answer?["ok"] as? Bool) ?? true
    } catch {
      return false
    }
  }

  /// Folds the lane's iPhone Duo simulator to a pose or a hinge angle, optionally
  /// applying physical orientation atomically in the same helper turn. Returns
  /// true when the host confirmed atomic orientation application.
  @discardableResult
  func foldAppleDevice(
    laneId: String,
    chatSessionId: String?,
    pose: String?,
    angle: Double?,
    orientation: String? = nil
  ) async throws -> Bool {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    try requireAppleControl(laneId: trimmed)
    var foldArgs: [String: Any] = ["follow": true]
    if let pose { foldArgs["pose"] = pose } else if let angle { foldArgs["angle"] = (angle * 10).rounded() / 10 }
    if let orientation, !orientation.isEmpty { foldArgs["orientation"] = orientation }
    var args: [String: Any] = ["laneId": trimmed, "method": "setPosture", "args": foldArgs]
    if let chatSessionId { args["chatSessionId"] = chatSessionId }
    let reply = try await sendCommand(
      action: "apple.invoke",
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.appleInputTimeoutNanoseconds,
      attemptedLiveFailurePolicy: .preserveForManualRetry
    )
    return (reply as? [String: Any])?["orientationApplied"] as? Bool == true
  }

  /// Turns the lane's simulator. On a Duo the name is how the PHONE is held.
  func rotateAppleDevice(laneId: String, chatSessionId: String?, orientation: String) async throws {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    try requireAppleControl(laneId: trimmed)
    var args: [String: Any] = ["laneId": trimmed, "method": "rotate", "args": ["orientation": orientation]]
    if let chatSessionId { args["chatSessionId"] = chatSessionId }
    _ = try await sendCommand(
      action: "apple.invoke",
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.appleRotateTimeoutNanoseconds,
      attemptedLiveFailurePolicy: .preserveForManualRetry
    )
  }

  /// Boots the lane's simulator (or attaches/creates it if needed) via `apple.invoke`.
  /// Never queued: a delayed boot on a forgotten lane would spin up a simulator
  /// nobody is looking at.
  func startAppleDevice(laneId: String, chatSessionId: String?, deviceUdid: String?) async throws {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    try requireAppleControl(laneId: trimmed)
    var nested: [String: Any] = ["laneId": workParseRemoteLaneId(trimmed)?.laneId ?? trimmed]
    if let deviceUdid, !deviceUdid.isEmpty { nested["udid"] = deviceUdid }
    var args: [String: Any] = ["laneId": trimmed, "method": "deviceStart", "args": nested]
    if let chatSessionId { args["chatSessionId"] = chatSessionId }
    _ = try await sendCommand(
      action: "apple.invoke",
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.appleStartTimeoutNanoseconds,
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }

  /// Two tries fit in the lease's 30 s before it runs out.
  private static let deviceGrantTimeoutNanoseconds: UInt64 = 5_000_000_000

  /// A cold simulator boot on a busy Mac can take over a minute.
  private static let appleStartTimeoutNanoseconds: UInt64 = 120_000_000_000

  /// A Duo's turn waits for the picture to settle, and is sent once more when
  /// it has not.
  private static let appleRotateTimeoutNanoseconds: UInt64 = 20_000_000_000

  /// Long enough for a drag the host replays at its real duration (up to 2s)
  /// behind a queued tap; short enough that a dead route says so.
  private static let appleInputTimeoutNanoseconds: UInt64 = 8_000_000_000

  private func requireAppleControl(laneId: String) throws {
    guard supportsAppleDeviceControl(laneId: laneId) else {
      throw appleUnsupportedError("Controlling this simulator needs a newer \(Brand.name) on the Mac.")
    }
  }

  private func appleUnsupportedError(_ message: String) -> NSError {
    NSError(
      domain: "ADE",
      code: 17,
      userInfo: [
        NSLocalizedDescriptionKey: message,
        "ADEErrorCode": "unsupported_action",
      ]
    )
  }
}
