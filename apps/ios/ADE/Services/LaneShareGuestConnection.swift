import CryptoKit
import Foundation
import os
import Security
import UIKit

private let laneShareGuestConnLog = Logger(subsystem: "com.ade.ios", category: "laneShareGuest")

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
  var onChatToolResult: ((_ sessionId: String, _ payload: [String: Any]) -> Void)?
  var onTerminalEvent: ((LaneShareGuestTerminalEvent) -> Void)?
  var onAccessChanged: (() -> Void)?
  var onGuestStateChanged: (() -> Void)?

  // MARK: Constants (matching `laneShareGuestConnection.ts`)
  private static let retryDelaysSeconds: [TimeInterval] = [1, 2, 5, 10, 30, 60]
  private static let hostOfflineRetrySeconds: TimeInterval = 60
  private static let pausedRetrySeconds: TimeInterval = 60
  private static let helloDeadlineSeconds: TimeInterval = 35
  private static let relayReadyWindowSeconds: TimeInterval = 4
  private static let commandTimeoutSeconds: TimeInterval = 45
  private static let fileRequestTimeoutSeconds: TimeInterval = 30
  private static let terminalInputTimeoutSeconds: TimeInterval = 10
  private static let inboundStaleSeconds: TimeInterval = 75
  private static let defaultHeartbeatMs: Double = 15_000
  private static let chatSnapshotMaxBytes = 2 * 1024 * 1024
  private static let terminalSnapshotMaxBytes = 256 * 1024
  private static let maxTypedLineChars = 4_000
  private static let hostGuestCloseCode = 4003
  private static let hostEndedReason = "Lane share ended"
  private static let relayHostOfflineCode = 4501
  private static let oldHostMessage = "The owner's computer needs a \(Brand.name) update to share lanes."

  /// Inbound envelope types admitted on a guest socket; everything else is dropped.
  private static let guestInboundTypes: Set<String> = [
    "hello_ok",
    "hello_error",
    "heartbeat",
    "command_ack",
    "command_result",
    "file_response",
    "chat_subscribe",
    "chat_event",
    "chat_history",
    "chat_tool_result",
    "terminal_snapshot",
    "terminal_data",
    "terminal_exit",
    "terminal_history",
    "terminal_input_ack",
    "lane_share_guest_changed",
    "envelope_chunk",
  ]

  private enum CommandScope {
    case lane
    case session(key: String)
    case none
  }

  /// Outbound commands a guest client may send (`LANE_SHARE_GUEST_COMMANDS` + host guest commands).
  private static let guestActions: [String: CommandScope] = [
    "laneShare.getGuestState": .none,
    "laneShare.move": .none,
    "work.listSessions": .lane,
    "work.getSession": .session(key: "sessionId"),
    "work.startCliSession": .lane,
    "chat.listSessions": .lane,
    "chat.getSummary": .session(key: "sessionId"),
    "chat.getTranscript": .session(key: "sessionId"),
    "chat.getChatEventHistory": .session(key: "sessionId"),
    "chat.getChatEventHistoryPage": .session(key: "sessionId"),
    "chat.listSubagents": .session(key: "sessionId"),
    "chat.getSubagentTranscript": .session(key: "sessionId"),
    "chat.listThreadComments": .session(key: "sessionId"),
    "chat.createThreadComment": .session(key: "sessionId"),
    "chat.updateThreadComment": .session(key: "sessionId"),
    "chat.deleteThreadComment": .session(key: "sessionId"),
    "chat.listDrafts": .none,
    "chat.createDraft": .session(key: "originSessionId"),
    "chat.updateDraft": .none,
    "chat.deleteDraft": .none,
    "chat.send": .session(key: "sessionId"),
    "chat.steer": .session(key: "sessionId"),
    "chat.interrupt": .session(key: "sessionId"),
    "chat.cancelSteer": .session(key: "sessionId"),
    "chat.create": .lane,
    "chat.updateSession": .session(key: "sessionId"),
    "chat.approve": .session(key: "sessionId"),
    "chat.respondToInput": .session(key: "sessionId"),
    "chat.dismissPendingInput": .session(key: "sessionId"),
    "chat.listPendingInputs": .session(key: "sessionId"),
    "chat.getImageDataUrl": .session(key: "sessionId"),
    "chat.getTurnFileDiff": .session(key: "sessionId"),
    "git.listRecentCommits": .lane,
    "git.listCommitFiles": .lane,
    "git.getCommitMessage": .lane,
    "git.getFileHistory": .lane,
    "git.getChanges": .lane,
    "git.getBranchChanges": .lane,
    "git.getFile": .lane,
    "git.getFilePatch": .lane,
    "prs.getForLane": .lane,
  ]

  private static let guestFileActions: Set<String> = [
    "listTree", "listTreeChildren", "readFile", "readFileRange", "quickOpen", "searchText",
  ]

  private static let stopCodes: [String: LaneShareGuestStopReason] = [
    "lane_share_refused": .refused,
    "lane_share_paused": .paused,
    "invalid_hello": .oldHost,
    "unsupported_auth": .oldHost,
    "protocol_version_mismatch": .oldHost,
  ]

  // MARK: Private State

  private let directory: LaneShareGuestDirectoryClient
  private let urlSession: URLSession
  private let deviceId: String
  private let siteId: String
  private let deviceName: String
  /// Ephemeral in-memory P-256 keypair; never persisted to Keychain.
  private let privateKey: P256.Signing.PrivateKey

  private var socket: URLSessionWebSocketTask?
  private var receiveTask: Task<Void, Never>?
  private var openTask: Task<Void, Never>?
  private var retryTask: Task<Void, Never>?
  private var heartbeatTask: Task<Void, Never>?
  private var staleTask: Task<Void, Never>?
  private var deadlineTask: Task<Void, Never>?
  private var readyTask: Task<Void, Never>?

  private var generation: UInt64 = 0
  private var wanted = false
  private var attempt = 0
  private var accessChangedRetry = false
  private var helloSent = false
  private var helloDone = false
  private var relayAccepted = false
  private var lastInboundUptime: TimeInterval = 0
  private var heartbeatIntervalMs: Double = defaultHeartbeatMs

  private var chunkAssembler = SyncEnvelopeChunkAssembler()
  private var sessionsById: [String: LaneShareGuestSession] = [:]
  private var chatSubscriptions: Set<String> = []
  private var terminalSubscriptions: Set<String> = []

  private struct PendingEntry {
    let continuation: CheckedContinuation<Any, Error>
    let timeoutTask: Task<Void, Never>
    let sessionId: String?
  }

  private var pendingCommands: [String: PendingEntry] = [:]
  private var pendingFileRequests: [String: PendingEntry] = [:]
  private var pendingInputs: [String: PendingEntry] = [:]

  init(
    grantId: String,
    laneId: String,
    directory: LaneShareGuestDirectoryClient = .shared,
    deviceName: String? = nil
  ) {
    self.grantId = grantId
    self.laneId = laneId
    self.directory = directory
    self.deviceId = "lsg-\(Self.randomHex(bytes: 16))"
    self.siteId = Self.randomHex(bytes: 16)
    let rawName = deviceName ?? UIDevice.current.name
    let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
    self.deviceName = String((trimmed.isEmpty ? "\(Brand.name) guest" : trimmed).prefix(64))
    self.privateKey = P256.Signing.PrivateKey()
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

  private func stopWith(reason: LaneShareGuestStopReason, message: String) {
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

  private func setState(_ next: LaneShareGuestConnectionState) {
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
      let thumbprint = try Self.jwkThumbprint(for: privateKey.publicKey)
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
          // Malformed frame: ignore safely rather than crashing.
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
      let dpop = try Self.buildDpopProof(privateKey: privateKey, deviceId: deviceId, ticket: ticket)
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
      guard sendEnvelope(type: "hello", payload: helloPayload, requestId: "hello-\(Self.randomHex(bytes: 8))") else {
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

  // MARK: - Envelope Routing

  private func handlePreprocessed(
    _ pre: SyncPreprocessedEnvelope,
    generation frameGeneration: UInt64,
    onHelloOk: ([String: Any]) -> Void,
    onHelloError: ([String: Any]) -> Void
  ) async {
    guard Self.guestInboundTypes.contains(pre.type) else { return }

    if pre.type == "envelope_chunk" {
      let reassembled: Data?
      if let binaryChunk = pre.binaryChunk {
        reassembled = chunkAssembler.addBinary(
          chunkId: binaryChunk.chunkId,
          index: binaryChunk.index,
          total: binaryChunk.total,
          part: binaryChunk.part
        )
      } else if let dict = pre.payload as? [String: Any],
                let chunkId = dict["chunkId"] as? String,
                let index = dict["index"] as? Int,
                let total = dict["total"] as? Int,
                let part = dict["part"] as? String {
        reassembled = chunkAssembler.add(chunkId: chunkId, index: index, total: total, part: part).map { Data($0.utf8) }
      } else {
        reassembled = nil
      }
      chunkAssembler.expireStale()
      guard let reassembled,
            let nested = try? await Task.detached(priority: .utility, operation: {
              try syncPreprocessIncomingData(reassembled)
            }).value,
            nested.type != "envelope_chunk",
            frameGeneration == generation else { return }
      routeEnvelope(nested, onHelloOk: onHelloOk, onHelloError: onHelloError)
      return
    }

    routeEnvelope(pre, onHelloOk: onHelloOk, onHelloError: onHelloError)
  }

  private func routeEnvelope(
    _ env: SyncPreprocessedEnvelope,
    onHelloOk: ([String: Any]) -> Void,
    onHelloError: ([String: Any]) -> Void
  ) {
    guard Self.guestInboundTypes.contains(env.type) else { return }
    let payload = env.payload as? [String: Any]

    switch env.type {
    case "hello_ok":
      if case .connecting = state, let payload {
        onHelloOk(payload)
      }
    case "hello_error":
      if case .connecting = state {
        onHelloError(payload ?? [:])
      }
    case "heartbeat":
      if (payload?["kind"] as? String) == "ping" {
        let sentAt = (payload?["sentAt"] as? String) ?? syncHeartbeatSentAt()
        _ = sendEnvelope(
          type: "heartbeat",
          payload: ["kind": "pong", "sentAt": sentAt, "dbVersion": 0],
          requestId: env.requestId
        )
      }
    case "command_ack":
      break
    case "command_result":
      guard let payload, let commandId = Self.nonEmptyString(payload["commandId"]),
            let pending = pendingCommands.removeValue(forKey: commandId) else { return }
      pending.timeoutTask.cancel()
      if (payload["ok"] as? Bool) == true {
        pending.continuation.resume(returning: payload["result"] ?? NSNull())
      } else {
        let err = payload["error"] as? [String: Any]
        let code = Self.nonEmptyString(err?["code"]) ?? "command_failed"
        let msg = String((Self.nonEmptyString(err?["message"]) ?? "The owner's computer refused this.").prefix(300))
        pending.continuation.resume(throwing: Self.codedError(code, msg))
      }
    case "file_response":
      guard let requestId = env.requestId,
            let pending = pendingFileRequests.removeValue(forKey: requestId) else { return }
      pending.timeoutTask.cancel()
      if let payload, (payload["ok"] as? Bool) == false {
        let err = payload["error"] as? [String: Any]
        let code = Self.nonEmptyString(err?["code"]) ?? "file_request_failed"
        let msg = String((Self.nonEmptyString(err?["message"]) ?? "Could not read that file on the shared lane.").prefix(300))
        pending.continuation.resume(throwing: Self.codedError(code, msg))
      } else if let payload, let result = payload["result"] {
        pending.continuation.resume(returning: result)
      } else {
        pending.continuation.resume(returning: payload ?? [:])
      }
    case "chat_subscribe", "chat_history":
      guard let payload,
            let sessionId = Self.nonEmptyString(payload["sessionId"]),
            chatSubscriptions.contains(sessionId),
            sessionsById[sessionId] != nil else { return }
      let rawEvents = (payload["events"] as? [Any]) ?? []
      let decoded: [AgentChatEventEnvelope] = rawEvents.compactMap { item in
        guard let dict = item as? [String: Any],
              dict["sessionId"] as? String == sessionId,
              dict["event"] is [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let envelope = try? JSONDecoder().decode(AgentChatEventEnvelope.self, from: data) else {
          return nil
        }
        return envelope
      }
      let turnActive = payload["turnActive"] as? Bool
      let truncated = (payload["truncated"] as? Bool) == true
      onChatSnapshot?(LaneShareGuestChatSnapshot(
        sessionId: sessionId,
        events: decoded,
        turnActive: turnActive,
        truncated: truncated
      ))
    case "chat_event":
      guard let payload,
            let sessionId = Self.nonEmptyString(payload["sessionId"]),
            chatSubscriptions.contains(sessionId),
            sessionsById[sessionId] != nil,
            let eventDict = payload["event"] as? [String: Any],
            let data = try? JSONSerialization.data(withJSONObject: payload),
            let envelope = try? JSONDecoder().decode(AgentChatEventEnvelope.self, from: data) else { return }
      onChatEvent?(envelope)
      let eventType = eventDict["type"] as? String
      let turnStatus = eventDict["turnStatus"] as? String
      if eventType == "done" || (eventType == "status" && turnStatus != "started") {
        Task { @MainActor [weak self] in _ = try? await self?.refreshSessions() }
      }
    case "chat_tool_result":
      guard let payload,
            let sessionId = Self.nonEmptyString(payload["sessionId"]),
            chatSubscriptions.contains(sessionId),
            sessionsById[sessionId] != nil else { return }
      onChatToolResult?(sessionId, payload)
    case "terminal_snapshot", "terminal_history":
      guard let payload,
            let sessionId = Self.nonEmptyString(payload["sessionId"]),
            terminalSubscriptions.contains(sessionId),
            sessionsById[sessionId] != nil else { return }
      let transcript = (payload["transcript"] as? String) ?? ""
      let delta = (payload["delta"] as? Bool) == true
      onTerminalEvent?(.snapshot(sessionId: sessionId, transcript: transcript, delta: delta))
    case "terminal_data":
      guard let payload,
            let sessionId = Self.nonEmptyString(payload["sessionId"]),
            terminalSubscriptions.contains(sessionId),
            sessionsById[sessionId] != nil else { return }
      let data = (payload["data"] as? String) ?? ""
      onTerminalEvent?(.data(sessionId: sessionId, data: data))
    case "terminal_exit":
      guard let payload,
            let sessionId = Self.nonEmptyString(payload["sessionId"]),
            terminalSubscriptions.contains(sessionId),
            sessionsById[sessionId] != nil else { return }
      let exitCode = (payload["exitCode"] as? NSNumber)?.intValue
      onTerminalEvent?(.exit(sessionId: sessionId, exitCode: exitCode))
    case "terminal_input_ack":
      guard let payload,
            let inputId = Self.nonEmptyString(payload["inputId"]),
            let pending = pendingInputs[inputId],
            Self.nonEmptyString(payload["sessionId"]) == pending.sessionId else { return }
      pendingInputs.removeValue(forKey: inputId)
      pending.timeoutTask.cancel()
      if (payload["ok"] as? Bool) == true {
        pending.continuation.resume(returning: NSNull())
      } else {
        let err = payload["error"] as? [String: Any]
        let rawCode = Self.nonEmptyString(err?["code"])
        let code: String = {
          guard let rawCode, rawCode.count <= 64,
                rawCode.allSatisfy({ ($0 >= "a" && $0 <= "z") || $0 == "_" }) else {
            return "terminal_input_refused"
          }
          return rawCode
        }()
        let msg = String((Self.nonEmptyString(err?["message"]) ?? "The owner's computer did not take this line.").prefix(300))
        pending.continuation.resume(throwing: Self.codedError(code, msg))
      }
    case "lane_share_guest_changed":
      if Self.nonEmptyString(payload?["grantId"]) == grantId {
        onGuestStateChanged?()
      }
    default:
      break
    }
  }

  private func handleHelloOk(payload: [String: Any], generation liveGeneration: UInt64) {
    let info = payload["laneShareGuest"] as? [String: Any]
    let grants = (info?["grants"] as? [[String: Any]]) ?? []
    guard let matched = grants.first(where: { ($0["grantId"] as? String) == grantId }) else {
      stopWith(reason: .oldHost, message: Self.oldHostMessage)
      return
    }
    guard (matched["laneId"] as? String) == laneId else {
      stopWith(reason: .accessChanged, message: "This share now names another lane. Open it again from Shared with me.")
      return
    }
    let changed = accessChangedRetry
    accessChangedRetry = false
    attempt = 0
    let intervalMs = (payload["heartbeatIntervalMs"] as? NSNumber)?.doubleValue ?? Self.defaultHeartbeatMs
    heartbeatIntervalMs = max(5_000, floor(intervalMs))
    startLiveTimers(generation: liveGeneration)

    let brain = payload["brain"] as? [String: Any]
    let brainName = Self.nonEmptyString(brain?["deviceName"])
    let brainPlatform = Self.nonEmptyString(brain?["platform"])
    let hidden = brainName == "Shared computer" && brainPlatform == "unknown"
    let selfUserId = Self.nonEmptyString(info?["userId"])

    setState(.connected(
      hostName: hidden ? nil : brainName,
      hostPlatform: hidden ? nil : brainPlatform,
      selfUserId: selfUserId
    ))
    if changed { onAccessChanged?() }
    Task { @MainActor [weak self] in
      _ = try? await self?.refreshSessions()
    }
  }

  private func handleHelloError(payload: [String: Any]) {
    let code = Self.nonEmptyString(payload["code"]) ?? ""
    let rawMessage = Self.nonEmptyString(payload["message"])
    let message = String((rawMessage ?? "The owner's computer refused the connection.").prefix(300))

    if let stop = Self.stopCodes[code] {
      if stop == .oldHost {
        stopWith(reason: .oldHost, message: Self.oldHostMessage)
        return
      }
      if stop == .paused {
        closeSocket(code: .normalClosure, reason: "Lane paused")
        accessChangedRetry = false
        attempt = 0
        setState(.stopped(reason: .paused, message: message))
        scheduleRetry(after: Self.pausedRetrySeconds)
        return
      }
      stopWith(reason: stop, message: message)
      return
    }
    if code == "lane_share_unavailable" {
      setState(.hostOffline(
        retryAt: Date().addingTimeInterval(Self.hostOfflineRetrySeconds),
        message: message
      ))
      scheduleRetry(after: Self.hostOfflineRetrySeconds)
      return
    }
    if code == "account_session_changed" {
      stopWith(reason: .accessChanged, message: "The owner's computer changed accounts. This share no longer works there.")
      return
    }
    if attempt >= 3 {
      stopWith(reason: .refused, message: message)
      return
    }
    scheduleBackoff(message: message)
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

    let commandId = "lsg-\(Self.randomHex(bytes: 12))"
    return try await withCheckedThrowingContinuation { continuation in
      let timeout = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(Self.commandTimeoutSeconds))
        guard let self, !Task.isCancelled,
              let pending = self.pendingCommands.removeValue(forKey: commandId) else { return }
        pending.continuation.resume(throwing: Self.codedError("timeout", "The owner's computer did not answer in time."))
      }
      pendingCommands[commandId] = PendingEntry(continuation: continuation, timeoutTask: timeout, sessionId: nil)
      let sent = sendEnvelope(
        type: "command",
        payload: ["commandId": commandId, "action": action, "args": commandArgs],
        requestId: commandId
      )
      if !sent, let pending = pendingCommands.removeValue(forKey: commandId) {
        pending.timeoutTask.cancel()
        pending.continuation.resume(throwing: Self.codedError("lane_share_not_connected", "Not sent: the owner's computer is not connected."))
      }
    }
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
    let raw = try await sendCommand(action: "work.listSessions", args: ["limit": 200])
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

    let requestId = "lsgf-\(Self.randomHex(bytes: 12))"
    return try await withCheckedThrowingContinuation { continuation in
      let timeout = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(Self.fileRequestTimeoutSeconds))
        guard let self, !Task.isCancelled,
              let pending = self.pendingFileRequests.removeValue(forKey: requestId) else { return }
        pending.continuation.resume(throwing: Self.codedError("timeout", "The owner's computer did not answer in time."))
      }
      pendingFileRequests[requestId] = PendingEntry(continuation: continuation, timeoutTask: timeout, sessionId: nil)
      let sent = sendEnvelope(
        type: "file_request",
        payload: ["action": action, "args": fileArgs],
        requestId: requestId
      )
      if !sent, let pending = pendingFileRequests.removeValue(forKey: requestId) {
        pending.timeoutTask.cancel()
        pending.continuation.resume(throwing: Self.codedError("lane_share_not_connected", "Not sent: the owner's computer is not connected."))
      }
    }
  }

  /// Subscribes to a chat's transcript tail and live events.
  func subscribeChat(sessionId: String) {
    guard sessionsById[sessionId] != nil else { return }
    chatSubscriptions.insert(sessionId)
    _ = sendEnvelope(
      type: "chat_subscribe",
      payload: ["sessionId": sessionId, "maxBytes": Self.chatSnapshotMaxBytes]
    )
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

  /// Subscribes to a CLI or shell session's transcript and live output.
  func subscribeTerminal(sessionId: String) {
    guard sessionsById[sessionId] != nil else { return }
    terminalSubscriptions.insert(sessionId)
    _ = sendEnvelope(
      type: "terminal_subscribe",
      payload: ["sessionId": sessionId, "maxBytes": Self.terminalSnapshotMaxBytes]
    )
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

    let inputId = "lsg-\(Self.randomHex(bytes: 12))"
    _ = try await withCheckedThrowingContinuation { continuation in
      let timeout = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(Self.terminalInputTimeoutSeconds))
        guard let self, !Task.isCancelled,
              let pending = self.pendingInputs.removeValue(forKey: inputId) else { return }
        pending.continuation.resume(throwing: Self.codedError(
          "terminal_input_timeout",
          "The owner's computer did not answer in time. The line may not have been typed."
        ))
      }
      pendingInputs[inputId] = PendingEntry(continuation: continuation, timeoutTask: timeout, sessionId: sessionId)
      let sent = sendEnvelope(
        type: "terminal_input",
        payload: ["sessionId": sessionId, "data": "\(cleaned)\r", "inputId": inputId]
      )
      if !sent, let pending = pendingInputs.removeValue(forKey: inputId) {
        pending.timeoutTask.cancel()
        pending.continuation.resume(throwing: Self.codedError("lane_share_not_connected", "Not sent: the owner's computer is not connected."))
      }
    }
  }

  // MARK: - Timers & Socket Cleanup

  private func scheduleBackoff(message: String) {
    guard wanted else { return }
    let idx = max(0, min(attempt - 1, Self.retryDelaysSeconds.count - 1))
    let delay = Self.retryDelaysSeconds[idx]
    setState(.retrying(attempt: attempt, retryAt: Date().addingTimeInterval(delay), message: message))
    scheduleRetry(after: delay)
  }

  private func scheduleRetry(after seconds: TimeInterval) {
    clearRetry()
    guard wanted else { return }
    retryTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard let self, !Task.isCancelled, self.wanted else { return }
      self.retryTask = nil
      self.launchOpen()
    }
  }

  private func startLiveTimers(generation liveGeneration: UInt64) {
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

  private func closeSocket(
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
    let cmds = pendingCommands
    pendingCommands.removeAll()
    for (_, entry) in cmds {
      entry.timeoutTask.cancel()
      entry.continuation.resume(throwing: error)
    }
    let files = pendingFileRequests
    pendingFileRequests.removeAll()
    for (_, entry) in files {
      entry.timeoutTask.cancel()
      entry.continuation.resume(throwing: error)
    }
    let inputs = pendingInputs
    pendingInputs.removeAll()
    for (_, entry) in inputs {
      entry.timeoutTask.cancel()
      entry.continuation.resume(throwing: error)
    }
  }

  @discardableResult
  private func sendEnvelope(type: String, payload: Any, requestId: String? = nil) -> Bool {
    guard let socket else { return false }
    var envelope: [String: Any] = [
      "version": 1,
      "type": type,
      "compression": "none",
      "payloadEncoding": "json",
      "payload": payload,
    ]
    envelope["requestId"] = requestId ?? NSNull()
    guard let data = try? adeJSONData(withJSONObject: envelope),
          let text = String(data: data, encoding: .utf8) else {
      return false
    }
    socket.send(.string(text)) { error in
      if let error {
        laneShareGuestConnLog.debug("guest send failed type=\(type, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
      }
    }
    return true
  }

  // MARK: - Ephemeral DPoP Crypto (CryptoKit, Pure)

  /// Computes RFC 7638 JWK SHA-256 base64url thumbprint of an uncompressed X9.63 P-256 public key.
  /// Byte-identical to `syncDpopKeyThumbprint` in `apps/ade-cli/src/services/sync/syncDpop.ts`.
  static func jwkThumbprint(for publicKey: P256.Signing.PublicKey) throws -> String {
    let raw = publicKey.x963Representation
    guard raw.count == 65, raw[0] == 0x04 else {
      throw codedError("invalid_key", "Expected an uncompressed P-256 public key.")
    }
    let x = base64Url(raw.subdata(in: 1..<33))
    let y = base64Url(raw.subdata(in: 33..<65))
    let canonical = "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"\(x)\",\"y\":\"\(y)\"}"
    let digest = SHA256.hash(data: Data(canonical.utf8))
    return base64Url(Data(digest))
  }

  /// Signs a `SyncDpopProof` over `ade-dpop-v1\n<deviceId>\n<sha256Hex(ticket)>\n<timestamp>\n<nonce>`.
  /// Byte-identical to `verifySyncDpopProof` in `apps/ade-cli/src/services/sync/syncDpop.ts`.
  static func buildDpopProof(
    privateKey: P256.Signing.PrivateKey,
    deviceId: String,
    ticket: String,
    nowSeconds: Int = Int(Date().timeIntervalSince1970),
    nonce: String? = nil
  ) throws -> [String: Any] {
    let publicKeyX963 = privateKey.publicKey.x963Representation
    guard publicKeyX963.count == 65, publicKeyX963[0] == 0x04 else {
      throw codedError("invalid_key", "Expected an uncompressed P-256 public key.")
    }
    let cleanNonce = String((nonce ?? randomHex(bytes: 16)).prefix(128))
    let challenge = [
      DpopKeyService.context,
      deviceId,
      sha256Hex(ticket),
      String(nowSeconds),
      cleanNonce,
    ].joined(separator: "\n")
    let signature = try privateKey.signature(for: Data(challenge.utf8)).derRepresentation
    return [
      "publicKey": publicKeyX963.base64EncodedString(),
      "timestamp": nowSeconds,
      "nonce": cleanNonce,
      "signature": signature.base64EncodedString(),
    ]
  }

  private static func withRelayReadyNegotiation(_ relayUrl: String) -> URL? {
    guard var components = URLComponents(string: relayUrl) else { return nil }
    var items = components.queryItems ?? []
    items.removeAll { $0.name == "ready" }
    items.append(URLQueryItem(name: "ready", value: "2"))
    components.queryItems = items
    return components.url
  }

  private static func base64Url(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static func sha256Hex(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8))
      .map { String(format: "%02x", $0) }
      .joined()
  }

  private static func randomHex(bytes count: Int) -> String {
    var bytes = [UInt8](repeating: 0, count: count)
    _ = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  // MARK: - Parsing & Error Helpers

  private static let chatToolTypes: Set<String> = [
    "agent_chat", "claude_chat", "codex_chat", "opencode_chat", "cursor_chat",
    "droid_chat", "pi_chat", "muse_chat", "qwen_chat", "kimi_chat", "grok_chat",
    "copilot_chat", "devin_chat", "antigravity_chat", "chat",
  ]

  private static let trackedAgentCliToolTypes: Set<String> = [
    "claude", "codex", "cursor", "droid", "opencode", "pi", "muse",
    "qwen", "kimi", "grok", "copilot", "devin", "antigravity",
    "claude_cli", "codex_cli", "agent_cli",
  ]

  private static func parseGuestSession(row: Any, expectedLaneId: String) -> LaneShareGuestSession? {
    guard let dict = row as? [String: Any],
          let sessionId = nonEmptyString(dict["id"]) ?? nonEmptyString(dict["sessionId"]),
          nonEmptyString(dict["laneId"]) == expectedLaneId else {
      return nil
    }
    let toolType = nonEmptyString(dict["toolType"])
    let parentSessionId = nonEmptyString(dict["orchestrationParentSessionId"])
    let spawnKind = nonEmptyString(dict["spawnKind"])
    let resumeMeta = dict["resumeMetadata"] as? [String: Any]
    let launch = resumeMeta?["launch"] as? [String: Any]

    let isChat = toolType.map { t in
      chatToolTypes.contains(t) || t.hasSuffix("_chat")
    } ?? false
    let isCli = toolType.map { trackedAgentCliToolTypes.contains($0) } ?? false

    let kind: LaneShareGuestSessionKind
    if isChat {
      kind = (parentSessionId != nil || spawnKind == "subagent" || spawnKind == "peer") ? .subagent : .chat
    } else if isCli {
      kind = .cli
    } else {
      kind = .shell
    }

    let active = nonEmptyString(dict["currentTurnStartedAt"]) != nil
      || nonEmptyString(dict["runtimeState"]) == "running"

    return LaneShareGuestSession(
      sessionId: sessionId,
      laneId: expectedLaneId,
      kind: kind,
      title: String((nonEmptyString(dict["title"]) ?? "Untitled").prefix(300)),
      status: nonEmptyString(dict["status"]) ?? "unknown",
      active: active,
      toolType: toolType,
      parentSessionId: parentSessionId,
      startedAt: nonEmptyString(dict["startedAt"]),
      modelId: nonEmptyString(launch?["model"]).map { String($0.prefix(200)) },
      permissionMode: nonEmptyString(launch?["permissionMode"]).map { String($0.prefix(80)) }
    )
  }

  private static func nonEmptyString(_ value: Any?) -> String? {
    guard let str = value as? String else { return nil }
    let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  static func decode<T: Decodable>(_ raw: Any, as type: T.Type) throws -> T {
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(type, from: data)
  }

  private static func codedError(_ code: String, _ message: String) -> NSError {
    NSError(
      domain: "ADE.LaneShareGuest",
      code: 1,
      userInfo: [
        NSLocalizedDescriptionKey: message,
        "ADEErrorCode": code,
      ]
    )
  }
}
