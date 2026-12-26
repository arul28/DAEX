import CryptoKit
import Foundation
import os
import Security
import UIKit

let laneShareGuestConnLog = Logger(subsystem: "com.ade.ios", category: "laneShareGuest")

/// Isolated native WebSocket connection for a guest visiting ONE shared lane
/// on another person's computer.
///
/// Mirrors `apps/desktop/src/renderer/components/laneShare/guest/laneShareGuestConnection.ts`
/// and `apps/ade-cli/src/services/sync/laneShareGuestHello.ts`.
///
/// Security & isolation invariants:
/// - Never touches local CRR SQLite, `SyncService` pairing, or Keychain.
/// - Generates an ephemeral P-256 signing keypair in memory per connection object.
/// - Sends `hello` with ONLY `{ kind: "guest", deviceId, ticket, dpop }`.
///   No owner account token, relay token, or pairing secret exists here.
/// - Drops every inbound envelope type outside `guestInboundTypes`.
/// - Only allows outbound commands listed in `guestActions`, pinning `laneId`
///   to this grant's lane and validating `sessionId` against this lane's sessions.
@MainActor
final class LaneShareGuestConnection {
  let grantId: String
  let laneId: String

  private(set) var state: LaneShareGuestConnectionState = .idle
  private(set) var sessions: [LaneShareGuestSession] = []

  // MARK: Callbacks (wired by `LaneShareGuestStore`)
  var onStateChange: ((LaneShareGuestConnectionState) -> Void)?
  var onSessionsChange: (([LaneShareGuestSession]) -> Void)?
  var onChatSnapshot: ((LaneShareGuestChatSnapshot) -> Void)?
  var onChatEvent: ((AgentChatEventEnvelope) -> Void)?
  var onThreadComments: ((_ sessionId: String, _ comments: [ChatThreadComment]) -> Void)?
  var onChatToolResult: ((_ sessionId: String, _ payload: [String: Any]) -> Void)?
  var onTerminalEvent: ((LaneShareGuestTerminalEvent) -> Void)?
  var onAccessChanged: (() -> Void)?
  var onGuestStateChanged: (() -> Void)?

  // MARK: Constants (matching `laneShareGuestConnection.ts`)
  private static let retryDelaysSeconds: [TimeInterval] = [1, 2, 5, 10, 30, 60]
  static let hostOfflineRetrySeconds: TimeInterval = 60
  static let pausedRetrySeconds: TimeInterval = 60
  private static let helloDeadlineSeconds: TimeInterval = 35
  private static let relayReadyWindowSeconds: TimeInterval = 4
  private static let commandTimeoutSeconds: TimeInterval = 45
  private static let fileRequestTimeoutSeconds: TimeInterval = 30
  private static let terminalInputTimeoutSeconds: TimeInterval = 10
  private static let inboundStaleSeconds: TimeInterval = 75
  static let defaultHeartbeatMs: Double = 15_000
  private static let chatSnapshotMaxBytes = 2 * 1024 * 1024
  private static let terminalSnapshotMaxBytes = 256 * 1024
  private static let maxTypedLineChars = 4_000
  private static let hostGuestCloseCode = 4003
  private static let hostEndedReason = "Lane share ended"
  private static let relayHostOfflineCode = 4501
  static let oldHostMessage = "The owner's computer needs a \(Brand.name) update to share lanes."

  // MARK: Internal & Private State

  private let directory: LaneShareGuestDirectoryClient
  private let urlSession: URLSession
  private let deviceId: String
  private let siteId: String
  private let deviceName: String
  /// Ephemeral in-memory P-256 keypair; never persisted to Keychain.
  private let ephemeralSigningKey: P256.Signing.PrivateKey // gitleaks:allow

  private var socket: URLSessionWebSocketTask?
  private var receiveTask: Task<Void, Never>?
  private var openTask: Task<Void, Never>?
  private var retryTask: Task<Void, Never>?
  private var heartbeatTask: Task<Void, Never>?
  private var staleTask: Task<Void, Never>?
  private var deadlineTask: Task<Void, Never>?
  private var readyTask: Task<Void, Never>?

  var generation: UInt64 = 0
  private var wanted = false
  var attempt = 0
  var accessChangedRetry = false
  private var helloSent = false
  private var helloDone = false
  private var relayAccepted = false
  private var lastInboundUptime: TimeInterval = 0
  var heartbeatIntervalMs: Double = defaultHeartbeatMs

  var chunkAssembler = SyncEnvelopeChunkAssembler()
  var sessionsById: [String: LaneShareGuestSession] = [:]
  var chatSubscriptions: Set<String> = []
  var terminalSubscriptions: Set<String> = []

  struct PendingEntry {
    let continuation: CheckedContinuation<Any, Error>
    let timeoutTask: Task<Void, Never>
    let sessionId: String?
  }

  var pendingCommands: [String: PendingEntry] = [:]
  var pendingFileRequests: [String: PendingEntry] = [:]
  var pendingInputs: [String: PendingEntry] = [:]

  init(
    grantId: String,
    laneId: String,
    directory: LaneShareGuestDirectoryClient = .shared,
    deviceName: String? = nil
  ) {
    self.grantId = grantId
    self.laneId = laneId
    self.directory = directory
    self.deviceId = "lsg-\(Self.randomHexOrFallback(bytes: 16))"
    self.siteId = Self.randomHexOrFallback(bytes: 16)
    let rawName = deviceName ?? UIDevice.current.name
    let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
    self.deviceName = String((trimmed.isEmpty ? "\(Brand.name) guest" : trimmed).prefix(64))
    self.ephemeralSigningKey = P256.Signing.PrivateKey()
    let config = URLSessionConfiguration.ephemeral
    config.waitsForConnectivity = false
    config.timeoutIntervalForRequest = 20
    self.urlSession = URLSession(configuration: config)
  }

  deinit {
    urlSession.invalidateAndCancel()
  }

  // MARK: - Lifecycle

  /// Opens the guest connection (or keeps it open). Idempotent.
  func start() {
    if wanted, case .stopped = state {
      // Stopped connections require explicit `reconnect()` or fresh `start()`.
    } else if wanted {
      return
    }
    wanted = true
    attempt = 0
    launchOpen()
  }

  /// Closes the connection permanently (screen closed, share left, sign-out).
  func stop() {
    wanted = false
    clearAllTimers()
    closeSocket(
      code: .normalClosure,
      reason: "Guest closed the shared lane",
      rejectionCode: "lane_share_connection_closed",
      rejectionMessage: "Not sent: the shared lane was closed."
    )
    if case .stopped = state { return }
    setState(.idle)
  }

  /// Requests a fresh ticket immediately (e.g., Reconnect button or after wake).
  func reconnect() {
    wanted = true
    attempt = 0
    accessChangedRetry = false
    clearRetry()
    launchOpen()
  }

  func stopWith(reason: LaneShareGuestStopReason, message: String) {
    wanted = false
    clearAllTimers()
    closeSocket(
      code: .normalClosure,
      reason: "Guest stopped",
      rejectionCode: "lane_share_\(reason.rawValue)",
      rejectionMessage: "Not sent: \(message)"
    )
    setState(.stopped(reason: reason, message: message))
  }

  func setState(_ next: LaneShareGuestConnectionState) {
    state = next
    onStateChange?(next)
  }

  // MARK: - Connect & Dial

  private func launchOpen() {
    openTask?.cancel()
    openTask = Task { @MainActor [weak self] in
      await self?.open()
    }
  }

  private func open() async {
    guard wanted else { return }
    closeSocket(code: .normalClosure, reason: "Guest reconnecting")
    let currentGeneration = generation
    attempt += 1
    setState(.connecting(attempt: attempt))

    let ticket: LaneShareConnectTicket
    do {
      let thumbprint = try Self.jwkThumbprint(for: ephemeralSigningKey.publicKey)
      ticket = try await directory.connect(grantId: grantId, dpopThumbprint: thumbprint)
    } catch {
      guard currentGeneration == generation else { return }
      handleDirectoryError(error)
      return
    }

    guard currentGeneration == generation, wanted else { return }
    if ticket.laneId != laneId {
      stopWith(reason: .accessChanged, message: "This share now names another lane. Open it again from Shared with me.")
      return
    }
    guard let rawTicket = ticket.ticket, let relayUrl = ticket.relayUrl else {
      setState(.hostOffline(
        retryAt: Date().addingTimeInterval(Self.hostOfflineRetrySeconds),
        message: "The owner's computer is offline. \(Brand.name) tries again in a minute."
      ))
      scheduleRetry(after: Self.hostOfflineRetrySeconds)
      return
    }
    dial(generation: currentGeneration, relayUrl: relayUrl, ticket: rawTicket)
  }

  private func handleDirectoryError(_ error: Error) {
    let problem = laneShareGuestProblemFromError(error)
    switch problem.code {
    case "share_closed":
      stopWith(reason: .ended, message: "This share has ended.")
    case "not_found":
      stopWith(reason: .notForAccount, message: "This share is not for this account.")
    case "signed_out":
      stopWith(reason: .signedOut, message: "Sign in to your \(Brand.name) account to open shared lanes.")
    case "no_directory":
      stopWith(reason: .signedOut, message: "Shared lanes need your \(Brand.name) account on this device. Sign in, then try again.")
    case "untrusted_relay":
      stopWith(reason: .untrustedRelay, message: problem.message)
    case "invalid_args":
      stopWith(reason: .refused, message: problem.message.isEmpty ? "That lane share link is not valid." : problem.message)
    case "rate_limited":
      scheduleBackoff(message: "Too many tries. \(Brand.name) waits, then tries again.")
    default:
      scheduleBackoff(message: "The account directory can't be reached. \(Brand.name) tries again.")
    }
  }

  private func dial(generation dialGeneration: UInt64, relayUrl: String, ticket: String) {
    guard let url = Self.withRelayReadyNegotiation(relayUrl) else {
      scheduleBackoff(message: "The connection to the owner's computer failed. \(Brand.name) tries again.")
      return
    }

    var request = URLRequest(url: url)
    request.timeoutInterval = 20
    let task = urlSession.webSocketTask(with: request)
    task.maximumMessageSize = 32 * 1024 * 1024
    socket = task
    helloSent = false
    helloDone = false
    relayAccepted = false
    task.resume()

    deadlineTask?.cancel()
    deadlineTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(Self.helloDeadlineSeconds))
      guard let self, !Task.isCancelled, dialGeneration == self.generation, !self.helloDone else { return }
      self.closeSocket(code: .policyViolation, reason: "Guest hello timeout")
      self.scheduleBackoff(message: "The owner's computer did not answer. \(Brand.name) tries again.")
    }

    readyTask?.cancel()
    readyTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(Self.relayReadyWindowSeconds))
      guard let self, !Task.isCancelled, dialGeneration == self.generation, !self.helloSent else { return }
      self.closeSocket(code: .policyViolation, reason: "Relay not ready")
      self.offlineOrBackoff()
    }

    receiveTask?.cancel()
    receiveTask = Task { @MainActor [weak self] in
      guard let self else { return }
      while self.socket === task, self.generation == dialGeneration, !Task.isCancelled {
        let message: URLSessionWebSocketTask.Message
        do {
          message = try await task.receive()
        } catch {
          guard self.generation == dialGeneration else { return }
          let closeCode = syncWebSocketCloseCode(task) ?? task.closeCode.rawValue
          let closeReason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
          self.handleSocketClose(
            generation: dialGeneration,
            closeCode: closeCode,
            closeReason: closeReason,
            helloDone: self.helloDone
          )
          return
        }

        guard self.socket === task, self.generation == dialGeneration else { return }
        self.lastInboundUptime = ProcessInfo.processInfo.systemUptime

        let text: String
        var binaryFrame: Data?
        switch message {
        case .string(let value):
          text = value
        case .data(let data):
          if SyncBinaryFrame.isBinaryFrame(data) {
            binaryFrame = data
            text = ""
          } else {
            text = String(decoding: data, as: UTF8.self)
          }
        @unknown default:
          continue
        }

        if binaryFrame == nil, let control = syncRelayTransportControl(fromText: text) {
          switch control {
          case .accepted:
            self.relayAccepted = true
          case .ready:
            if self.relayAccepted {
              self.sendHelloIfNeeded(generation: dialGeneration, ticket: ticket)
            }
          }
          continue
        }

        let frame = binaryFrame
        let preprocessed: SyncPreprocessedEnvelope?
        do {
          preprocessed = try await Task.detached(priority: .utility) {
            if let frame { return try syncPreprocessIncomingData(frame) }
            return try syncPreprocessIncoming(text)
          }.value
        } catch {
          laneShareGuestConnLog.warning("guest incoming frame decode failed: \(error.localizedDescription, privacy: .public)")
          continue
        }

        guard self.socket === task, self.generation == dialGeneration, let preprocessed else { continue }
        await self.handlePreprocessed(
          preprocessed,
          generation: dialGeneration,
          onHelloOk: { payload in
            self.helloDone = true
            self.deadlineTask?.cancel()
            self.deadlineTask = nil
            self.handleHelloOk(payload: payload, generation: dialGeneration)
          },
          onHelloError: { payload in
            self.helloDone = true
            self.deadlineTask?.cancel()
            self.deadlineTask = nil
            self.handleHelloError(payload: payload)
          }
        )
      }
    }
  }

  private func sendHelloIfNeeded(generation dialGeneration: UInt64, ticket: String) {
    guard !helloSent, dialGeneration == generation else { return }
    helloSent = true
    readyTask?.cancel()
    readyTask = nil
    do {
      let dpop = try Self.buildDpopProof(
        ephemeralSigningKey: ephemeralSigningKey,
        deviceId: deviceId,
        ticket: ticket
      )
      let helloPayload: [String: Any] = [
        "peer": [
          "deviceId": deviceId,
          "deviceName": deviceName,
          "platform": "ios",
          "deviceType": "phone",
          "siteId": siteId,
          "dbVersion": 0,
          "capabilities": ["chunked_envelopes"],
        ],
        "auth": [
          "kind": "guest",
          "deviceId": deviceId,
          "ticket": ticket,
          "dpop": dpop,
        ],
      ]
      let requestId = try "hello-\(Self.randomHex(bytes: 8))"
      guard sendEnvelope(type: "hello", payload: helloPayload, requestId: requestId) else {
        throw Self.codedError("lane_share_connection_lost", "The connection to the owner's computer failed.")
      }
    } catch {
      guard dialGeneration == generation else { return }
      closeSocket(code: .policyViolation, reason: "Guest hello failed")
      scheduleBackoff(message: "The connection to the owner's computer failed. \(Brand.name) tries again.")
    }
  }

  private func handleSocketClose(
    generation closeGeneration: UInt64,
    closeCode: Int,
    closeReason: String,
    helloDone: Bool
  ) {
    deadlineTask?.cancel()
    deadlineTask = nil
    readyTask?.cancel()
    readyTask = nil
    guard closeGeneration == generation else { return }
    closeSocket(code: .normalClosure, reason: "Closed by the other side")
    guard wanted else { return }
    if case .stopped = state { return }

    if closeCode == Self.hostGuestCloseCode {
      if closeReason == Self.hostEndedReason {
        stopWith(reason: .ended, message: "The owner ended this share.")
        return
      }
      if accessChangedRetry {
        stopWith(reason: .accessChanged, message: "Your access to this lane changed. Open it again from Shared with me.")
        return
      }
      accessChangedRetry = true
      attempt = 0
      launchOpen()
      return
    }

    if closeCode == Self.relayHostOfflineCode {
      setState(.hostOffline(
        retryAt: Date().addingTimeInterval(Self.hostOfflineRetrySeconds),
        message: "The owner's computer is offline. \(Brand.name) tries again in a minute."
      ))
      scheduleRetry(after: Self.hostOfflineRetrySeconds)
      return
    }

    if !helloDone {
      offlineOrBackoff()
      return
    }

    scheduleBackoff(message: "The connection to the owner's computer dropped. \(Brand.name) reconnects.")
  }

  private func offlineOrBackoff() {
    if attempt >= 3 {
      setState(.hostOffline(
        retryAt: Date().addingTimeInterval(Self.hostOfflineRetrySeconds),
        message: "The owner's computer is not reachable. \(Brand.name) tries again in a minute."
      ))
      scheduleRetry(after: Self.hostOfflineRetrySeconds)
      return
    }
    scheduleBackoff(message: "The owner's computer is not reachable yet. \(Brand.name) tries again.")
  }

  // MARK: - Outbound Commands, Files, Subscriptions & Terminal Input

  /// Sends one allowlisted command on the shared lane (`command` envelope).
  func sendCommand(action: String, args: [String: Any] = [:]) async throws -> Any {
    guard let scope = Self.guestActions[action] else {
      throw Self.codedError("forbidden_command", "This is not available on a shared lane.")
    }
    guard state.isConnected else {
      throw Self.codedError("lane_share_not_connected", "Not sent: the owner's computer is not connected.")
    }
    var commandArgs = args
    commandArgs.removeValue(forKey: "laneId")
    commandArgs.removeValue(forKey: "projectId")
    switch scope {
    case .lane:
      commandArgs["laneId"] = laneId
    case .session(let key):
      let sessionId = (commandArgs[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard sessionsById[sessionId] != nil else {
        throw Self.codedError("forbidden_command", "That chat is not part of this shared lane.")
      }
    case .none:
      break
    }

    let commandId = try "lsg-\(Self.randomHex(bytes: 12))"
    return try await sendPendingRequest(
      id: commandId,
      timeoutSeconds: Self.commandTimeoutSeconds,
      timeoutCode: "timeout",
      timeoutMessage: "The owner's computer did not answer in time.",
      envelopeType: "command",
      envelopePayload: ["commandId": commandId, "action": action, "args": commandArgs],
      envelopeRequestId: commandId,
      into: \.pendingCommands
    )
  }

  /// Sends a command and decodes the JSON result into `T`.
  func sendDecodableCommand<T: Decodable>(action: String, args: [String: Any] = [:], as type: T.Type) async throws -> T {
    let raw = try await sendCommand(action: action, args: args)
    return try Self.decode(raw, as: type)
  }

  /// Reads the guest's current rights, limits, presence, and move status (`laneShare.getGuestState`).
  func getGuestState() async throws -> LaneShareGuestState {
    let guestState = try await sendDecodableCommand(action: "laneShare.getGuestState", as: LaneShareGuestState.self)
    guard guestState.grantId == grantId, guestState.laneId == laneId else {
      throw Self.codedError("lane_share_unavailable", "The owner's computer sent an answer for another share.")
    }
    return guestState
  }

  /// Sends one move step over the guest connection (`laneShare.move`).
  func moveStep(op: String, args: [String: Any] = [:]) async throws -> Any {
    var payload = args
    payload["op"] = op
    return try await sendCommand(action: "laneShare.move", args: payload)
  }

  /// Refreshes the lane's session list (`work.listSessions`). Rows of any other lane are dropped.
  @discardableResult
  func refreshSessions() async throws -> [LaneShareGuestSession] {
    let gen = generation
    let raw = try await sendCommand(action: "work.listSessions", args: ["limit": 200])
    guard generation == gen else { return sessions }
    let rows: [Any]
    if let arr = raw as? [Any] {
      rows = arr
    } else if let dict = raw as? [String: Any], let arr = dict["sessions"] as? [Any] {
      rows = arr
    } else {
      rows = []
    }
    var nextById: [String: LaneShareGuestSession] = [:]
    var ordered: [LaneShareGuestSession] = []
    for row in rows {
      if let session = Self.parseGuestSession(row: row, expectedLaneId: laneId),
         nextById[session.sessionId] == nil {
        nextById[session.sessionId] = session
        ordered.append(session)
      }
    }
    sessionsById = nextById
    sessions = ordered
    chatSubscriptions = chatSubscriptions.filter { nextById[$0] != nil }
    terminalSubscriptions = terminalSubscriptions.filter { nextById[$0] != nil }
    onSessionsChange?(ordered)
    return ordered
  }

  /// Registers a newly created session locally when a follow-up `refreshSessions()` fails
  /// so subscriptions and chat commands work immediately without losing the new session.
  func registerLocalSession(_ session: LaneShareGuestSession) {
    guard session.laneId == laneId, sessionsById[session.sessionId] == nil else { return }
    sessionsById[session.sessionId] = session
    sessions.append(session)
    onSessionsChange?(sessions)
  }

  /// Sends a read-only `file_request` scoped strictly to the shared lane (`includeIgnored: false`).
  func fileRequest(action: String, args: [String: Any] = [:]) async throws -> Any {
    guard Self.guestFileActions.contains(action) else {
      throw Self.codedError("forbidden_command", "That file action is not available on a shared lane.")
    }
    guard state.isConnected else {
      throw Self.codedError("lane_share_not_connected", "Not sent: the owner's computer is not connected.")
    }
    var fileArgs = args
    fileArgs["workspaceId"] = laneId
    fileArgs["includeIgnored"] = false

    let requestId = try "lsgf-\(Self.randomHex(bytes: 12))"
    return try await sendPendingRequest(
      id: requestId,
      timeoutSeconds: Self.fileRequestTimeoutSeconds,
      timeoutCode: "timeout",
      timeoutMessage: "The owner's computer did not answer in time.",
      envelopeType: "file_request",
      envelopePayload: ["action": action, "args": fileArgs],
      envelopeRequestId: requestId,
      into: \.pendingFileRequests
    )
  }

  /// Subscribes to a chat's transcript tail and live events. Skips redundant subscribes.
  func subscribeChat(sessionId: String) {
    guard state.isConnected, socket != nil,
          sessionsById[sessionId] != nil,
          !chatSubscriptions.contains(sessionId) else { return }
    guard sendEnvelope(
      type: "chat_subscribe",
      payload: ["sessionId": sessionId, "maxBytes": Self.chatSnapshotMaxBytes]
    ) else { return }
    chatSubscriptions.insert(sessionId)
  }

  func unsubscribeChat(sessionId: String) {
    guard chatSubscriptions.remove(sessionId) != nil else { return }
    _ = sendEnvelope(type: "chat_unsubscribe", payload: ["sessionId": sessionId])
  }

  func requestChatHistory(sessionId: String, maxBytes: Int = 2 * 1024 * 1024) {
    guard sessionsById[sessionId] != nil, chatSubscriptions.contains(sessionId) else { return }
    _ = sendEnvelope(type: "chat_history", payload: ["sessionId": sessionId, "maxBytes": maxBytes])
  }

  func requestChatToolResult(sessionId: String, toolUseId: String) {
    guard sessionsById[sessionId] != nil, chatSubscriptions.contains(sessionId) else { return }
    _ = sendEnvelope(type: "chat_tool_result", payload: ["sessionId": sessionId, "toolUseId": toolUseId])
  }

  /// Subscribes to a CLI or shell session's transcript and live output. Skips redundant subscribes.
  func subscribeTerminal(sessionId: String) {
    guard state.isConnected, socket != nil,
          sessionsById[sessionId] != nil,
          !terminalSubscriptions.contains(sessionId) else { return }
    guard sendEnvelope(
      type: "terminal_subscribe",
      payload: ["sessionId": sessionId, "maxBytes": Self.terminalSnapshotMaxBytes]
    ) else { return }
    terminalSubscriptions.insert(sessionId)
  }

  func unsubscribeTerminal(sessionId: String) {
    guard terminalSubscriptions.remove(sessionId) != nil else { return }
    _ = sendEnvelope(type: "terminal_unsubscribe", payload: ["sessionId": sessionId])
  }

  /// Types one plain-text line into a CLI session (never a shell). Waits for `terminal_input_ack`.
  func sendTerminalLine(sessionId: String, line: String) async throws {
    guard let session = sessionsById[sessionId],
          session.kind == .cli,
          terminalSubscriptions.contains(sessionId) else {
      throw Self.codedError("forbidden_command", "You can type only in a CLI session of this shared lane.")
    }
    guard state.isConnected else {
      throw Self.codedError("lane_share_not_connected", "Not sent: the owner's computer is not connected.")
    }
    // One line of plain text: replace control characters with spaces and cap length.
    let cleaned = String(line.unicodeScalars.map { scalar -> Character in
      let v = scalar.value
      if v <= 0x1f || (v >= 0x7f && v <= 0x9f) { return " " }
      return Character(scalar)
    }.prefix(Self.maxTypedLineChars))

    let inputId = try "lsg-\(Self.randomHex(bytes: 12))"
    _ = try await sendPendingRequest(
      id: inputId,
      sessionId: sessionId,
      timeoutSeconds: Self.terminalInputTimeoutSeconds,
      timeoutCode: "terminal_input_timeout",
      timeoutMessage: "The owner's computer did not answer in time. The line may not have been typed.",
      envelopeType: "terminal_input",
      envelopePayload: ["sessionId": sessionId, "data": "\(cleaned)\r", "inputId": inputId],
      envelopeRequestId: nil,
      into: \.pendingInputs
    )
  }

  private func sendPendingRequest(
    id: String,
    sessionId: String? = nil,
    timeoutSeconds: TimeInterval,
    timeoutCode: String,
    timeoutMessage: String,
    envelopeType: String,
    envelopePayload: [String: Any],
    envelopeRequestId: String?,
    into map: ReferenceWritableKeyPath<LaneShareGuestConnection, [String: PendingEntry]>
  ) async throws -> Any {
    try await withCheckedThrowingContinuation { continuation in
      let timeout = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(timeoutSeconds))
        guard let self, !Task.isCancelled,
              let pending = self[keyPath: map].removeValue(forKey: id) else { return }
        pending.continuation.resume(throwing: Self.codedError(timeoutCode, timeoutMessage))
      }
      self[keyPath: map][id] = PendingEntry(continuation: continuation, timeoutTask: timeout, sessionId: sessionId)
      let sent = sendEnvelope(type: envelopeType, payload: envelopePayload, requestId: envelopeRequestId)
      if !sent, let pending = self[keyPath: map].removeValue(forKey: id) {
        pending.timeoutTask.cancel()
        pending.continuation.resume(throwing: Self.codedError("lane_share_not_connected", "Not sent: the owner's computer is not connected."))
      }
    }
  }

  // MARK: - Timers & Socket Cleanup

  func scheduleBackoff(message: String) {
    guard wanted else { return }
    let idx = max(0, min(attempt - 1, Self.retryDelaysSeconds.count - 1))
    let delay = Self.retryDelaysSeconds[idx]
    setState(.retrying(attempt: attempt, retryAt: Date().addingTimeInterval(delay), message: message))
    scheduleRetry(after: delay)
  }

  func scheduleRetry(after seconds: TimeInterval) {
    clearRetry()
    guard wanted else { return }
    retryTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard let self, !Task.isCancelled, self.wanted else { return }
      self.retryTask = nil
      self.launchOpen()
    }
  }

  func startLiveTimers(generation liveGeneration: UInt64) {
    clearLiveTimers()
    lastInboundUptime = ProcessInfo.processInfo.systemUptime
    let pingSeconds = (heartbeatIntervalMs * 2) / 1_000
    heartbeatTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(pingSeconds))
        guard let self, !Task.isCancelled, liveGeneration == self.generation else { return }
        _ = self.sendEnvelope(
          type: "heartbeat",
          payload: ["kind": "ping", "sentAt": syncHeartbeatSentAt(), "dbVersion": 0]
        )
      }
    }
    staleTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(15))
        guard let self, !Task.isCancelled, liveGeneration == self.generation else { return }
        if ProcessInfo.processInfo.systemUptime - self.lastInboundUptime > Self.inboundStaleSeconds {
          self.closeSocket(code: .policyViolation, reason: "Guest inbound stale")
          self.scheduleBackoff(message: "The connection to the owner's computer went quiet. \(Brand.name) reconnects.")
          return
        }
      }
    }
  }

  private func clearLiveTimers() {
    heartbeatTask?.cancel()
    heartbeatTask = nil
    staleTask?.cancel()
    staleTask = nil
  }

  private func clearRetry() {
    retryTask?.cancel()
    retryTask = nil
  }

  private func clearAllTimers() {
    openTask?.cancel()
    openTask = nil
    deadlineTask?.cancel()
    deadlineTask = nil
    readyTask?.cancel()
    readyTask = nil
    clearRetry()
    clearLiveTimers()
  }

  func closeSocket(
    code: URLSessionWebSocketTask.CloseCode,
    reason: String,
    rejectionCode: String = "lane_share_connection_lost",
    rejectionMessage: String = "Not sent: the connection to the owner's computer closed."
  ) {
    generation &+= 1
    clearLiveTimers()
    deadlineTask?.cancel()
    deadlineTask = nil
    readyTask?.cancel()
    readyTask = nil
    receiveTask?.cancel()
    receiveTask = nil
    chunkAssembler = SyncEnvelopeChunkAssembler()
    chatSubscriptions.removeAll()
    terminalSubscriptions.removeAll()
    rejectAllPending(code: rejectionCode, message: rejectionMessage)
    if let task = socket {
      socket = nil
      task.cancel(with: code, reason: Data(reason.utf8))
    }
  }

  private func rejectAllPending(code: String, message: String) {
    let error = Self.codedError(code, message)
    drainPending(&pendingCommands, error: error)
    drainPending(&pendingFileRequests, error: error)
    drainPending(&pendingInputs, error: error)
  }

  private func drainPending(_ map: inout [String: PendingEntry], error: Error) {
    let entries = map
    map.removeAll()
    for (_, entry) in entries {
      entry.timeoutTask.cancel()
      entry.continuation.resume(throwing: error)
    }
  }

  @discardableResult
  func sendEnvelope(type: String, payload: Any, requestId: String? = nil) -> Bool {
    guard let socket else { return false }
    var envelope: [String: Any] = [
      "version": 1,
      "type": type,
      "compression": "none",
      "payloadEncoding": "json",
      "payload": payload,
    ]
    envelope["requestId"] = requestId ?? NSNull()
    let data: Data
    do {
      data = try adeJSONData(withJSONObject: envelope)
    } catch {
      laneShareGuestConnLog.warning("guest sendEnvelope encode failed type=\(type, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
      return false
    }
    guard let text = String(data: data, encoding: .utf8) else {
      laneShareGuestConnLog.warning("guest sendEnvelope utf8 conversion failed type=\(type, privacy: .public)")
      return false
    }
    socket.send(.string(text)) { error in
      if let error {
        laneShareGuestConnLog.debug("guest send failed type=\(type, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
      }
    }
    return true
  }
}
