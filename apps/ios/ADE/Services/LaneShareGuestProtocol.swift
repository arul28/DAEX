import CryptoKit
import Foundation
import os
import Security

extension LaneShareGuestConnection {
  // MARK: - Protocol Allowlists & Constants

  /// Inbound envelope types admitted on a guest socket; everything else is dropped.
  static let guestInboundTypes: Set<String> = [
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

  enum CommandScope {
    case lane
    case session(key: String)
    case none
  }

  /// Outbound commands a guest client may send (`LANE_SHARE_GUEST_COMMANDS` + host guest commands).
  static let guestActions: [String: CommandScope] = [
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

  static let guestFileActions: Set<String> = [
    "listTree", "listTreeChildren", "readFile", "readFileRange", "quickOpen", "searchText",
  ]

  static let stopCodes: [String: LaneShareGuestStopReason] = [
    "lane_share_refused": .refused,
    "lane_share_paused": .paused,
    "invalid_hello": .oldHost,
    "unsupported_auth": .oldHost,
    "protocol_version_mismatch": .oldHost,
  ]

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
    ephemeralSigningKey: P256.Signing.PrivateKey,
    deviceId: String,
    ticket: String,
    nowSeconds: Int = Int(Date().timeIntervalSince1970),
    nonce: String? = nil
  ) throws -> [String: Any] {
    let publicKeyX963 = ephemeralSigningKey.publicKey.x963Representation
    guard publicKeyX963.count == 65, publicKeyX963[0] == 0x04 else {
      throw codedError("invalid_key", "Expected an uncompressed P-256 public key.")
    }
    let cleanNonce = String((try nonce ?? randomHex(bytes: 16)).prefix(128))
    let challenge = DpopKeyService.buildChallenge(
      deviceId: deviceId,
      secretSha256Hex: DpopKeyService.sha256Hex(ticket),
      timestamp: nowSeconds,
      nonce: cleanNonce
    )
    let signature = try ephemeralSigningKey.signature(for: Data(challenge.utf8)).derRepresentation
    return [
      "publicKey": publicKeyX963.base64EncodedString(),
      "timestamp": nowSeconds,
      "nonce": cleanNonce,
      "signature": signature.base64EncodedString(),
    ]
  }

  static func withRelayReadyNegotiation(_ relayUrl: String) -> URL? {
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

  static func randomHex(bytes count: Int) throws -> String {
    var bytes = [UInt8](repeating: 0, count: count)
    let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
    guard status == errSecSuccess else {
      laneShareGuestConnLog.warning("SecRandomCopyBytes failed status=\(status, privacy: .public)")
      throw codedError("random_failed", "Could not generate a secure random value on this device.")
    }
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  static func randomHexOrFallback(bytes count: Int) -> String {
    do {
      return try randomHex(bytes: count)
    } catch {
      var fallback = ""
      while fallback.count < count * 2 {
        fallback += UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
      }
      return String(fallback.prefix(count * 2))
    }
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

  static func parseGuestSession(row: Any, expectedLaneId: String) -> LaneShareGuestSession? {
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

  static func nonEmptyString(_ value: Any?) -> String? {
    guard let str = value as? String else { return nil }
    let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  static func decode<T: Decodable>(_ raw: Any, as type: T.Type) throws -> T {
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(type, from: data)
  }

  static func codedError(_ code: String, _ message: String) -> NSError {
    NSError(
      domain: "ADE.LaneShareGuest",
      code: 1,
      userInfo: [
        NSLocalizedDescriptionKey: message,
        "ADEErrorCode": code,
      ]
    )
  }

  // MARK: - Envelope Routing

  func handlePreprocessed(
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
      guard let reassembled else { return }
      let nested: SyncPreprocessedEnvelope?
      do {
        nested = try await Task.detached(priority: .utility, operation: {
          try syncPreprocessIncomingData(reassembled)
        }).value
      } catch {
        laneShareGuestConnLog.warning("guest reassembled chunk decode failed: \(error.localizedDescription, privacy: .public)")
        return
      }
      guard let nested, nested.type != "envelope_chunk", frameGeneration == generation else { return }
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
              dict["event"] is [String: Any] else {
          return nil
        }
        do {
          let data = try JSONSerialization.data(withJSONObject: dict)
          return try JSONDecoder().decode(AgentChatEventEnvelope.self, from: data)
        } catch {
          laneShareGuestConnLog.warning("guest chat snapshot event decode failed: \(error.localizedDescription, privacy: .public)")
          return nil
        }
      }
      let turnActive = payload["turnActive"] as? Bool
      let truncated = (payload["truncated"] as? Bool) == true
      let threadComments: [ChatThreadComment]? = (payload["threadComments"] as? [Any]).map { raw in
        raw.compactMap { try? Self.decode($0, as: ChatThreadComment.self) }
      }
      onChatSnapshot?(LaneShareGuestChatSnapshot(
        sessionId: sessionId,
        events: decoded,
        turnActive: turnActive,
        truncated: truncated,
        threadComments: threadComments
      ))
    case "chat_event":
      guard let payload,
            let sessionId = Self.nonEmptyString(payload["sessionId"]),
            chatSubscriptions.contains(sessionId),
            sessionsById[sessionId] != nil,
            let eventDict = payload["event"] as? [String: Any] else { return }
      let envelope: AgentChatEventEnvelope
      do {
        let data = try JSONSerialization.data(withJSONObject: payload)
        envelope = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: data)
      } catch {
        laneShareGuestConnLog.warning("guest chat event decode failed: \(error.localizedDescription, privacy: .public)")
        return
      }
      onChatEvent?(envelope)
      let eventType = eventDict["type"] as? String
      if eventType == "session_meta_updated",
         let rawComments = eventDict["threadComments"] as? [Any] {
        let decodedComments = rawComments.compactMap { try? Self.decode($0, as: ChatThreadComment.self) }
        onThreadComments?(sessionId, decodedComments)
      }
      let turnStatus = eventDict["turnStatus"] as? String
      if eventType == "done" || (eventType == "status" && turnStatus != "started") {
        Task { @MainActor [weak self] in
          guard let self else { return }
          do {
            _ = try await self.refreshSessions()
          } catch {
            laneShareGuestConnLog.warning("guest refreshSessions after turn failed: \(error.localizedDescription, privacy: .public)")
          }
        }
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

  func handleHelloOk(payload: [String: Any], generation liveGeneration: UInt64) {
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
      guard let self else { return }
      do {
        _ = try await self.refreshSessions()
      } catch {
        laneShareGuestConnLog.warning("guest initial refreshSessions failed: \(error.localizedDescription, privacy: .public)")
      }
    }
  }

  func handleHelloError(payload: [String: Any]) {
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
}
