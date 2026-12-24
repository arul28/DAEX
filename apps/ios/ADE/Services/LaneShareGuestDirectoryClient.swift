import Foundation
import os

private let laneShareDirectoryLog = Logger(subsystem: "com.ade.ios", category: "laneShareDirectory")

/// Direct account-directory HTTP client for lane sharing on iOS.
/// Mirrors `apps/desktop/src/shared/laneShareGuestDirectory.ts` and
/// `apps/account-directory/src/laneShares/linksContract.ts`.
///
/// Security invariants:
/// - Talks ONLY to `AccountConfig.directoryBaseURL` (and `AccountSettingsClient`
///   for default rights). The Clerk session token never reaches another person's
///   computer: the host only ever sees the one-time ticket returned by `connect`.
/// - Every response field, ID, ticket, and `relayUrl` is validated as untrusted.
@MainActor
final class LaneShareGuestDirectoryClient {
  static let shared = LaneShareGuestDirectoryClient()

  static let defaultRightsSettingKey = "laneShare.defaultRights"
  private static let maxResponseBytes = 2 * 1024 * 1024
  private static let validPresets: Set<String> = ["watch", "comment", "suggest", "collaborate"]

  private let session: URLSession

  init(session: URLSession = .adeAccount) {
    self.session = session
  }

  // MARK: - Owner Directory Reads & Offline Actions

  /// Every share this account gave across all projects and computers (`GET /lane-shares/given`).
  func listGiven() async throws -> [LaneShareGivenDirectoryEntry] {
    let raw = try await sendJSON(method: "GET", path: "/lane-shares/given")
    guard let dict = raw as? [String: Any], let grants = dict["grants"] as? [Any] else {
      return []
    }
    return grants.compactMap { row -> LaneShareGivenDirectoryEntry? in
      guard let obj = row as? [String: Any],
            let id = obj["id"] as? String,
            LaneShareValidation.isValidGrantId(id) else {
        laneShareDirectoryLog.warning("listGiven dropped row with missing or invalid grant id")
        return nil
      }
      do {
        let data = try JSONSerialization.data(withJSONObject: obj)
        var entry = try JSONDecoder().decode(LaneShareGivenDirectoryEntry.self, from: data)
        entry.local = false
        return entry
      } catch {
        laneShareDirectoryLog.warning("listGiven dropped malformed grant id=\(id, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  /// Open incoming join, upgrade, and wake requests across all machines (`GET /lane-shares/requests`).
  func listIncomingRequests() async throws -> [LaneShareRequest] {
    let raw = try await sendJSON(method: "GET", path: "/lane-shares/requests")
    guard let dict = raw as? [String: Any], let list = dict["requests"] as? [Any] else {
      return []
    }
    return list.compactMap { row -> LaneShareRequest? in
      guard let obj = row as? [String: Any],
            let id = obj["id"] as? String,
            LaneShareValidation.isValidRequestId(id) else {
        laneShareDirectoryLog.warning("listIncomingRequests dropped row with missing or invalid request id")
        return nil
      }
      do {
        let data = try JSONSerialization.data(withJSONObject: obj)
        return try JSONDecoder().decode(LaneShareRequest.self, from: data)
      } catch {
        laneShareDirectoryLog.warning("listIncomingRequests dropped malformed request id=\(id, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
  }

  /// Directory-side revoke when the lane's machine is offline (`POST /lane-shares/:grantId/revoke`).
  @discardableResult
  func revokeGiven(grantId rawGrantId: String) async throws -> String {
    let grantId = try cleanGrantId(rawGrantId)
    let raw = try await sendJSON(method: "POST", path: "/lane-shares/\(encodePathSegment(grantId))/revoke")
    let grant = (raw as? [String: Any])?["grant"] as? [String: Any]
    return (grant?["state"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "revoked"
  }

  /// Directory-side deny when the lane's machine is offline (`POST /lane-shares/requests/:id/deny`).
  func denyRequest(requestId rawRequestId: String) async throws {
    let requestId = try cleanRequestId(rawRequestId)
    _ = try await sendJSON(method: "POST", path: "/lane-shares/requests/\(encodePathSegment(requestId))/deny")
  }

  /// Reads this account's default rights for new shares (`laneShare.defaultRights`, scope `all`).
  func getDefaultRights() async throws -> LaneShareDefaults {
    let client = AccountSettingsClient(session: session)
    let raw = try await client.read(scope: "all", key: Self.defaultRightsSettingKey)
    return LaneShareDefaults.parse(raw: raw)
  }

  /// Writes this account's default rights for new shares (`laneShare.defaultRights`, scope `all`).
  func setDefaultRights(_ defaults: LaneShareDefaults) async throws {
    let client = AccountSettingsClient(session: session)
    try await client.write(scope: "all", key: Self.defaultRightsSettingKey, value: defaults.settingsValue)
  }

  // MARK: - Guest Directory Reads & Actions

  /// Active shares and incoming pending invites (`GET /lane-shares/received`).
  func listReceived() async throws -> LaneShareReceivedResult {
    let raw = try await sendJSON(method: "GET", path: "/lane-shares/received")
    guard let dict = raw as? [String: Any] else {
      return LaneShareReceivedResult()
    }
    let pendingUnavailable = (dict["pendingInvitesUnavailable"] as? Bool) == true
    let grants = (dict["grants"] as? [Any]) ?? []
    let shares = grants.compactMap { row -> LaneShareReceivedEntry? in
      guard let obj = row as? [String: Any],
            let id = obj["id"] as? String,
            LaneShareValidation.isValidGrantId(id) else {
        laneShareDirectoryLog.warning("listReceived dropped row with missing or invalid grant id")
        return nil
      }
      do {
        let data = try JSONSerialization.data(withJSONObject: obj)
        return try JSONDecoder().decode(LaneShareReceivedEntry.self, from: data)
      } catch {
        laneShareDirectoryLog.warning("listReceived dropped malformed grant id=\(id, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
        return nil
      }
    }
    return LaneShareReceivedResult(shares: shares, pendingInvitesUnavailable: pendingUnavailable)
  }

  /// This account's own outgoing join/upgrade/wake requests (`GET /lane-shares/requests?mine=1`).
  func listOutgoingRequests() async throws -> [LaneShareOutgoingRequest] {
    let raw = try await sendJSON(method: "GET", path: "/lane-shares/requests?mine=1")
    guard let dict = raw as? [String: Any], let list = dict["requests"] as? [Any] else {
      return []
    }
    return list.compactMap(decodeOutgoingRequest)
  }

  /// Checks how this account relates to one grant (`GET /lane-shares/:grantId`).
  func openGrant(grantId rawGrantId: String) async throws -> LaneShareOpenResult {
    let grantId = try cleanGrantId(rawGrantId)
    let raw: Any
    do {
      raw = try await sendJSON(method: "GET", path: "/lane-shares/\(encodePathSegment(grantId))")
    } catch let error as LaneShareGuestDirectoryError where error.code == "not_found" {
      return LaneShareOpenResult(role: .none, grant: nil)
    }
    guard let dict = raw as? [String: Any],
          let roleStr = dict["role"] as? String,
          let role = LaneShareOpenRole(rawValue: roleStr) else {
      return LaneShareOpenResult(role: .none, grant: nil)
    }
    if role == .giver {
      return LaneShareOpenResult(role: .giver, grant: nil)
    }
    if (role == .receiver || role == .invitee),
       let grantObj = dict["grant"] as? [String: Any],
       let entry = decodeReceivedEntry(grantObj),
       entry.grantId == grantId {
      return LaneShareOpenResult(role: role, grant: entry)
    }
    return LaneShareOpenResult(role: .none, grant: nil)
  }

  /// Inspects a knock or one-time link (`GET /lane-shares/links/:token`).
  func visitLink(token rawToken: String) async throws -> LaneShareLinkVisit {
    let token = try cleanLinkToken(rawToken)
    let raw = try await sendJSON(method: "GET", path: "/lane-shares/links/\(encodePathSegment(token))")
    guard let dict = raw as? [String: Any] else {
      laneShareDirectoryLog.warning("visitLink received non-object response")
      throw LaneShareGuestDirectoryError(
        code: "unavailable",
        message: "The account directory answer could not be read."
      )
    }
    do {
      let data = try JSONSerialization.data(withJSONObject: dict)
      return try JSONDecoder().decode(LaneShareLinkVisit.self, from: data)
    } catch {
      laneShareDirectoryLog.warning("visitLink decode failed: \(error.localizedDescription, privacy: .public)")
      throw LaneShareGuestDirectoryError(
        code: "unavailable",
        message: "The account directory answer could not be read."
      )
    }
  }

  /// Knocks on a knock link (with optional note) or claims a one-time link (`POST /lane-shares/links/:token/join`).
  func joinLink(token rawToken: String, note: String? = nil) async throws -> LaneShareJoinLinkResult {
    let token = try cleanLinkToken(rawToken)
    var body: [String: Any] = [:]
    if let cleaned = cleanNote(note) {
      body["note"] = cleaned
    } else {
      body["note"] = NSNull()
    }
    let raw = try await sendJSON(
      method: "POST",
      path: "/lane-shares/links/\(encodePathSegment(token))/join",
      body: body
    )
    guard let dict = raw as? [String: Any], let outcome = dict["outcome"] as? String else {
      throw LaneShareGuestDirectoryError(code: "unavailable", message: "The account directory answer could not be read.")
    }
    switch outcome {
    case "requested":
      if let made = decodeOutgoingRequest(dict["request"]) {
        return .requested(made)
      }
    case "joined":
      if let grant = decodeReceivedEntry(dict["grant"]) {
        return .joined(grant)
      }
    case "already_shared":
      if let grantId = dict["grantId"] as? String, LaneShareValidation.isValidGrantId(grantId) {
        return .alreadyShared(grantId: grantId)
      }
    default:
      break
    }
    throw LaneShareGuestDirectoryError(code: "unavailable", message: "The account directory answer could not be read.")
  }

  /// Withdraws one of this account's own pending requests (`POST /lane-shares/requests/:id/withdraw`).
  @discardableResult
  func withdrawRequest(requestId rawRequestId: String) async throws -> LaneShareOutgoingRequest {
    let requestId = try cleanRequestId(rawRequestId)
    let raw = try await sendJSON(method: "POST", path: "/lane-shares/requests/\(encodePathSegment(requestId))/withdraw")
    guard let dict = raw as? [String: Any], let made = decodeOutgoingRequest(dict["request"]) else {
      throw LaneShareGuestDirectoryError(code: "unavailable", message: "The account directory answer could not be read.")
    }
    return made
  }

  /// Accepts a pending lane share invite (`POST /lane-shares/:grantId/accept`).
  func accept(grantId rawGrantId: String) async throws -> LaneShareReceivedEntry {
    let grantId = try cleanGrantId(rawGrantId)
    let raw = try await sendJSON(method: "POST", path: "/lane-shares/\(encodePathSegment(grantId))/accept")
    guard let dict = raw as? [String: Any],
          let grant = decodeReceivedEntry(dict["grant"]),
          grant.grantId == grantId else {
      throw LaneShareGuestDirectoryError(code: "unavailable", message: "The account directory answer could not be read.")
    }
    return grant
  }

  /// Leaves a shared lane (`POST /lane-shares/:grantId/leave`).
  @discardableResult
  func leave(grantId rawGrantId: String) async throws -> String {
    let grantId = try cleanGrantId(rawGrantId)
    let raw = try await sendJSON(method: "POST", path: "/lane-shares/\(encodePathSegment(grantId))/leave")
    let grant = (raw as? [String: Any])?["grant"] as? [String: Any]
    return (grant?["state"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "left"
  }

  /// Mints a one-time, DPoP-bound relay ticket for connecting to the shared lane's host (`POST /lane-shares/:grantId/connect`).
  func connect(grantId rawGrantId: String, dpopThumbprint rawThumbprint: String) async throws -> LaneShareConnectTicket {
    let grantId = try cleanGrantId(rawGrantId)
    let thumbprint = rawThumbprint.trimmingCharacters(in: .whitespacesAndNewlines)
    guard LaneShareValidation.isValidTicketOrThumbprint(thumbprint) else {
      throw LaneShareGuestDirectoryError(code: "invalid_args", message: "This device's connection key is not valid.")
    }
    let raw = try await sendJSON(
      method: "POST",
      path: "/lane-shares/\(encodePathSegment(grantId))/connect",
      body: ["dpopThumbprint": thumbprint]
    )
    guard let dict = raw as? [String: Any],
          dict["grantId"] as? String == grantId,
          let laneId = (dict["laneId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !laneId.isEmpty else {
      throw LaneShareGuestDirectoryError(code: "unavailable", message: "The account directory answer could not be read.")
    }
    let rawRelayUrl = dict["relayUrl"]
    let relayUrl: String?
    if rawRelayUrl == nil || rawRelayUrl is NSNull {
      relayUrl = nil
    } else if let str = rawRelayUrl as? String, let validated = Self.validatedTrustedRelayUrl(str) {
      relayUrl = validated
    } else {
      throw LaneShareGuestDirectoryError(
        code: "untrusted_relay",
        message: "The owner's computer published a relay address \(Brand.name) does not trust. Ask the owner to update \(Brand.name)."
      )
    }
    let ticket: String? = {
      guard let rawTicket = dict["ticket"] as? String,
            LaneShareValidation.isValidTicketOrThumbprint(rawTicket) else { return nil }
      return rawTicket
    }()
    let expiresAt: Double? = {
      guard ticket != nil, relayUrl != nil,
            let num = (dict["ticketExpiresAt"] as? NSNumber)?.doubleValue,
            num.isFinite else { return nil }
      return num
    }()
    let repoKey = (dict["repoKey"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    return LaneShareConnectTicket(
      grantId: grantId,
      laneId: laneId,
      repoKey: repoKey,
      relayUrl: ticket != nil ? relayUrl : nil,
      hostOnline: (dict["hostOnline"] as? Bool) == true,
      ticket: relayUrl != nil ? ticket : nil,
      ticketExpiresAt: expiresAt
    )
  }

  /// Wakes a sleeping cloud lane (if allowed) or asks the owner to wake it (`POST /lane-shares/:grantId/wake`).
  func wake(grantId rawGrantId: String) async throws -> LaneShareWakeResponse {
    let grantId = try cleanGrantId(rawGrantId)
    let raw = try await sendJSON(method: "POST", path: "/lane-shares/\(encodePathSegment(grantId))/wake")
    let dict = (raw as? [String: Any]) ?? [:]
    let outcomeStr = (dict["outcome"] as? String) ?? "refused"
    let outcome = LaneShareWakeOutcome(rawValue: outcomeStr) ?? .refused
    let message = ((dict["message"] as? String) ?? "").prefix(300)
    let minutesLeft = (dict["minutesLeftToday"] as? NSNumber)?.intValue
    return LaneShareWakeResponse(
      outcome: outcome,
      message: String(message),
      request: decodeOutgoingRequest(dict["request"]),
      minutesLeftToday: minutesLeft
    )
  }

  /// Asks the owner for more access on an existing grant, or knocks through an invite opened by another account
  /// (`POST /lane-shares/:grantId/knock`).
  @discardableResult
  func requestUpgrade(grantId rawGrantId: String, wantedPreset: String? = nil, note: String? = nil) async throws -> LaneShareOutgoingRequest {
    let grantId = try cleanGrantId(rawGrantId)
    var body: [String: Any] = [:]
    if let preset = wantedPreset?.trimmingCharacters(in: .whitespacesAndNewlines),
       Self.validPresets.contains(preset) {
      body["wantedPreset"] = preset
    }
    if let cleaned = cleanNote(note) {
      body["note"] = cleaned
    } else {
      body["note"] = NSNull()
    }
    let raw = try await sendJSON(
      method: "POST",
      path: "/lane-shares/\(encodePathSegment(grantId))/knock",
      body: body
    )
    guard let dict = raw as? [String: Any], let made = decodeOutgoingRequest(dict["request"]) else {
      throw LaneShareGuestDirectoryError(code: "unavailable", message: "The account directory answer could not be read.")
    }
    return made
  }

  // MARK: - Trusted Relay URL Validation

  /// Validates a relay URL returned by `POST /lane-shares/:id/connect`:
  /// must be `wss:`, trusted by `syncIsTrustedRelayRoute`, carry no query/fragment/userinfo,
  /// and have path `/connect/[A-Za-z0-9._:-]{1,256}` (including sealed `/connect/g1.<token>`).
  static func validatedTrustedRelayUrl(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 2_048 else { return nil }
    guard syncIsTrustedRelayRoute(trimmed),
          let components = URLComponents(string: trimmed),
          components.scheme?.lowercased() == "wss",
          components.user == nil,
          components.password == nil,
          components.query == nil,
          components.fragment == nil,
          let host = components.host, !host.isEmpty else {
      return nil
    }
    let path = components.path
    guard path.hasPrefix("/connect/") else { return nil }
    let suffix = String(path.dropFirst("/connect/".count))
    guard !suffix.isEmpty, suffix.count <= 256,
          suffix.allSatisfy({ ch in
            (ch >= "A" && ch <= "Z")
              || (ch >= "a" && ch <= "z")
              || (ch >= "0" && ch <= "9")
              || ch == "." || ch == "_" || ch == ":" || ch == "-"
          }) else {
      return nil
    }
    var canonical = URLComponents()
    canonical.scheme = "wss"
    canonical.host = host
    canonical.port = components.port
    canonical.path = path
    return canonical.string
  }

  // MARK: - HTTP Transport

  private func sendJSON(method: String, path: String, body: [String: Any]? = nil) async throws -> Any {
    guard let baseURL = AccountConfig.directoryBaseURL else {
      throw LaneShareGuestDirectoryError(
        code: "no_directory",
        message: "Shared lanes need your \(Brand.name) account on this device. Sign in, then try again."
      )
    }
    let account = AccountService.shared
    guard let initialSession = await account.pairingSession(),
          account.isPairingCommitAuthorized(initialSession.authorization) else {
      throw LaneShareGuestDirectoryError(
        code: "signed_out",
        message: "Sign in to your \(Brand.name) account."
      )
    }

    var token = initialSession.token
    let authorization = initialSession.authorization

    for attempt in 0..<2 {
      guard let url = buildURL(base: baseURL, path: path) else {
        throw LaneShareGuestDirectoryError(code: "unavailable", message: "Could not build the account directory request.")
      }
      var request = URLRequest(url: url)
      request.httpMethod = method
      request.timeoutInterval = 20
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      request.setValue(UUID().uuidString, forHTTPHeaderField: "X-ADE-Correlation-ID")
      if let body {
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try adeJSONData(withJSONObject: body)
      }

      let data: Data
      let response: URLResponse
      do {
        (data, response) = try await session.data(for: request)
      } catch {
        let route = Self.sanitizedLogPath(path)
        let errCode = (error as NSError).code
        laneShareDirectoryLog.warning("directory request failed route=\(route, privacy: .public) code=\(errCode, privacy: .public)")
        throw LaneShareGuestDirectoryError(
          code: "unavailable",
          message: "The \(Brand.name) account directory can't be reached right now. Try again in a moment."
        )
      }

      // Discard response if the account signed out or switched mid-request.
      guard account.isPairingCommitAuthorized(authorization) else {
        throw LaneShareGuestDirectoryError(
          code: "signed_out",
          message: "Sign in to your \(Brand.name) account."
        )
      }

      guard let http = response as? HTTPURLResponse else {
        throw LaneShareGuestDirectoryError(
          code: "unavailable",
          message: "The \(Brand.name) account directory can't be reached right now."
        )
      }

      if http.statusCode == 401, attempt == 0 {
        do {
          let refreshed = try await account.freshRelaySession(expectedAuthorization: authorization)
          token = refreshed.token
          continue
        } catch {
          let route = Self.sanitizedLogPath(path)
          let errCode = (error as NSError).code
          laneShareDirectoryLog.warning("directory 401 session refresh failed route=\(route, privacy: .public) code=\(errCode, privacy: .public)")
        }
      }

      guard data.count <= Self.maxResponseBytes else {
        throw LaneShareGuestDirectoryError(code: "unavailable", message: "The account directory response was too large.")
      }

      let parsed: Any?
      if data.isEmpty {
        parsed = nil
      } else {
        do {
          parsed = try JSONSerialization.jsonObject(with: data)
        } catch {
          let route = Self.sanitizedLogPath(path)
          let errCode = (error as NSError).code
          laneShareDirectoryLog.warning("directory JSON parse failed route=\(route, privacy: .public) status=\(http.statusCode, privacy: .public) code=\(errCode, privacy: .public)")
          parsed = nil
        }
      }
      guard (200..<300).contains(http.statusCode) else {
        throw Self.mapDirectoryError(status: http.statusCode, body: parsed, path: path)
      }
      return parsed ?? [:]
    }

    throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to your \(Brand.name) account.")
  }

  private func buildURL(base: URL, path: String) -> URL? {
    let baseString = base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let normalizedPath = path.hasPrefix("/") ? path : "/\(path)"
    return URL(string: baseString + normalizedPath)
  }

  private func encodePathSegment(_ value: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/?#")
    return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
  }

  /// Strips query parameters and redacts dynamic grant/request IDs and live share tokens
  /// so transport logs never expose `lk_...` / `lo_...` tokens or resource IDs.
  private static func sanitizedLogPath(_ path: String) -> String {
    let cleanPath = path.split(separator: "?").first.map(String.init) ?? path
    let parts = cleanPath.split(separator: "/").map(String.init)
    guard parts.first == "lane-shares" else { return "/<redacted>" }
    var out: [String] = ["lane-shares"]
    for (index, rawPart) in parts.dropFirst().enumerated() {
      let decoded = rawPart.removingPercentEncoding ?? rawPart
      if index == 0 {
        if decoded == "given" || decoded == "received" || decoded == "links" || decoded == "requests" {
          out.append(decoded)
        } else {
          out.append("<id>")
        }
      } else if index == 1, parts.count >= 3, parts[1] == "links" {
        out.append("<token>")
      } else if index == 1, parts.count >= 3, parts[1] == "requests" {
        out.append("<id>")
      } else if LaneShareValidation.isValidLinkToken(decoded) {
        out.append("<token>")
      } else if LaneShareValidation.isValidGrantId(decoded) || LaneShareValidation.isValidRequestId(decoded) {
        out.append("<id>")
      } else {
        out.append(decoded)
      }
    }
    return "/" + out.joined(separator: "/")
  }

  private static func mapDirectoryError(status: Int, body: Any?, path: String) -> LaneShareGuestDirectoryError {
    let errDict = (body as? [String: Any])?["error"] as? [String: Any]
    let directoryCode = (errDict?["code"] as? String).map { String($0.prefix(64)) }
    let rawMessage = (errDict?["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let message = (rawMessage?.isEmpty == false ? String(rawMessage!.prefix(300)) : "The account directory answered \(status).")

    if status == 401 {
      return LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to your \(Brand.name) account.", directoryCode: directoryCode)
    }
    if status == 404 {
      let cleanPath = path.split(separator: "?").first.map(String.init) ?? path
      let parts = cleanPath.split(separator: "/").map { String($0).removingPercentEncoding ?? String($0) }
      if parts.first == "lane-shares", directoryCode == "not_found" {
        if parts.count >= 2 && parts.count <= 3 && LaneShareValidation.isValidGrantId(parts[1]) {
          return LaneShareGuestDirectoryError(code: "not_found", message: message, directoryCode: directoryCode)
        }
        if parts.count >= 3 && parts.count <= 4 && parts[1] == "links" && LaneShareValidation.isValidLinkToken(parts[2]) {
          return LaneShareGuestDirectoryError(
            code: "link_not_found",
            message: "This share link is closed or no longer exists.",
            directoryCode: directoryCode
          )
        }
        if parts.count >= 3 && parts.count <= 4 && parts[1] == "requests" && LaneShareValidation.isValidRequestId(parts[2]) {
          return LaneShareGuestDirectoryError(
            code: "request_not_found",
            message: rawMessage?.isEmpty == false ? message : "This request is no longer active.",
            directoryCode: directoryCode
          )
        }
      }
      return LaneShareGuestDirectoryError(
        code: "lane_sharing_unavailable",
        message: "Lane sharing is not available yet.",
        directoryCode: directoryCode
      )
    }
    if status == 410 {
      let code = directoryCode == "invite_expired" ? "invite_expired" : "share_closed"
      return LaneShareGuestDirectoryError(code: code, message: message, directoryCode: directoryCode)
    }
    if status == 429 {
      return LaneShareGuestDirectoryError(code: "rate_limited", message: message, directoryCode: directoryCode)
    }
    if status >= 500 {
      return LaneShareGuestDirectoryError(code: "unavailable", message: message, directoryCode: directoryCode)
    }
    let safeCode: String = {
      guard let dc = directoryCode, !dc.isEmpty,
            dc.allSatisfy({ ($0 >= "a" && $0 <= "z") || $0 == "_" }) else {
        return "directory_refused"
      }
      return dc
    }()
    return LaneShareGuestDirectoryError(code: safeCode, message: message, directoryCode: directoryCode)
  }

  // MARK: - Input Validation & Decoding Helpers

  private func cleanGrantId(_ value: String) throws -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard LaneShareValidation.isValidGrantId(trimmed) else {
      throw LaneShareGuestDirectoryError(code: "invalid_args", message: "That lane share link is not valid.")
    }
    return trimmed
  }

  private func cleanRequestId(_ value: String) throws -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard LaneShareValidation.isValidRequestId(trimmed) else {
      throw LaneShareGuestDirectoryError(code: "invalid_args", message: "That request is not valid.")
    }
    return trimmed
  }

  private func cleanLinkToken(_ value: String) throws -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard LaneShareValidation.isValidLinkToken(trimmed) else {
      throw LaneShareGuestDirectoryError(code: "invalid_args", message: "That share link is not valid.")
    }
    return trimmed
  }

  private func cleanNote(_ value: String?) -> String? {
    guard let value else { return nil }
    let trimmed = LaneShareValidation.truncateUTF16(
      value.trimmingCharacters(in: .whitespacesAndNewlines)
    ).trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private func decodeReceivedEntry(_ raw: Any?) -> LaneShareReceivedEntry? {
    guard let raw, !(raw is NSNull) else { return nil }
    guard let obj = raw as? [String: Any] else {
      laneShareDirectoryLog.warning("decodeReceivedEntry dropped non-object row")
      return nil
    }
    do {
      let data = try JSONSerialization.data(withJSONObject: obj)
      return try JSONDecoder().decode(LaneShareReceivedEntry.self, from: data)
    } catch {
      laneShareDirectoryLog.warning("decodeReceivedEntry dropped malformed row: \(error.localizedDescription, privacy: .public)")
      return nil
    }
  }

  private func decodeOutgoingRequest(_ raw: Any?) -> LaneShareOutgoingRequest? {
    guard let raw, !(raw is NSNull) else { return nil }
    guard let obj = raw as? [String: Any] else {
      laneShareDirectoryLog.warning("decodeOutgoingRequest dropped non-object row")
      return nil
    }
    do {
      let data = try JSONSerialization.data(withJSONObject: obj)
      return try JSONDecoder().decode(LaneShareOutgoingRequest.self, from: data)
    } catch {
      laneShareDirectoryLog.warning("decodeOutgoingRequest dropped malformed row: \(error.localizedDescription, privacy: .public)")
      return nil
    }
  }
}
