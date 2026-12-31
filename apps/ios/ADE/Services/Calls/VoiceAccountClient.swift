import Foundation
import UIKit

/// One minted Gemini Live call.
struct VoiceMint: Equatable {
  var interactionId: String
  var authToken: String
}

/// The account's voice calls on the account directory Worker (`/voice/*`), the
/// same routes desktop and web use.
@MainActor
struct VoiceAccountClient {
  enum Refusal: LocalizedError, Equatable {
    case signedOut
    case needsPlan
    case accountBlocked
    case busy
    case unavailable

    var errorDescription: String? {
      switch self {
      case .signedOut: return "Sign in to \(Brand.name) to use voice calls."
      case .needsPlan: return "\(Brand.name) Voice needs a paid plan."
      case .accountBlocked: return "\(Brand.name) Voice is turned off for this account. Contact support."
      case .busy: return "Voice is busy. Try again later."
      case .unavailable: return "Couldn't start voice. Check your connection and try again."
      }
    }
  }

  struct Status: Equatable {
    var eligible: Bool
    var configured: Bool
    var capped: Bool
    var reason: String? = nil

    var ready: Bool { eligible && configured && !capped }
    var isAccountBlocked: Bool { reason == "account_blocked" }
  }

  /// The account a call belongs to. A report must reach the account that made
  /// the call, never the one signed in later.
  struct Lease: Equatable {
    var authorization: AccountPairingAuthorization
    var token: String
    var ownerId: String { authorization.ownerId }
  }

  var session: URLSession = .adeAccount

  func lease() async throws -> Lease {
    guard let pairing = await AccountService.shared.pairingSession() else { throw Refusal.signedOut }
    return Lease(authorization: pairing.authorization, token: pairing.token)
  }

  func status() async throws -> Status {
    let object = try await send("status", body: nil, lease: lease(), timeout: 12)
    return Status(
      eligible: object["eligible"] as? Bool ?? false,
      configured: object["configured"] as? Bool ?? false,
      capped: object["capped"] as? Bool ?? false,
      reason: object["reason"] as? String
    )
  }

  func mint(systemInstruction: String, tools: Any, voice: String, language: String, lease: Lease) async throws -> VoiceMint {
    let object = try await send("session", body: [
      "systemInstruction": systemInstruction, "tools": tools, "voice": voice, "language": language,
    ], lease: lease, timeout: 40)
    guard let interactionId = object["interactionId"] as? String, !interactionId.isEmpty,
          let authToken = object["authToken"] as? String, !authToken.isEmpty else { throw Refusal.unavailable }
    return VoiceMint(interactionId: interactionId, authToken: authToken)
  }

  func revoke(_ mint: VoiceMint, lease: Lease) async throws {
    do {
      try await postWithRetry("revoke", body: ["interactionId": mint.interactionId, "authToken": mint.authToken], lease: lease)
    } catch let error as StatusError where error.status == 404 {
      return
    }
  }

  /// - Parameter live: false for a call that never connected. It still has to
  ///   be settled, or the server keeps its reserved spend, but it is no call.
  func report(_ record: VoiceUsageRecord, lease: Lease) async throws {
    let usage = record.usage
    let body: [String: Any] = [
      "interactionId": record.interactionId,
      "durationSeconds": record.durationSeconds,
      "inputAudioTokens": usage.inputAudio,
      "inputVideoTokens": usage.inputVideo,
      "inputTextTokens": usage.inputText,
      "cachedInputTokens": usage.cachedInput,
      "outputAudioTokens": usage.outputAudio,
      "outputTextTokens": usage.outputText,
      "groundedSearches": usage.searches,
      "skipAnalytics": !record.live,
    ]
    try await postWithRetry("usage", body: body, lease: lease)
  }

  private func postWithRetry(_ route: String, body: [String: Any], lease: Lease, timeout: TimeInterval = 20) async throws {
    // Same waits as desktop and web.
    let delays: [UInt64] = [500_000_000, 1_500_000_000]
    var attempt = 0
    while true {
      do {
        _ = try await send(route, body: body, lease: lease, timeout: timeout)
        return
      } catch is CancellationError {
        throw CancellationError()
      } catch let refusal as Refusal {
        throw refusal
      } catch {
        let status = (error as? StatusError)?.status ?? 0
        let retryable = status == 0 || status == 408 || status == 429 || status >= 500
        guard retryable, attempt < delays.count else { throw error }
        try await Task.sleep(nanoseconds: delays[attempt])
        attempt += 1
      }
    }
  }

  struct StatusError: Error, Equatable { var status: Int }

  private func send(_ route: String, body: [String: Any]?, lease: Lease, timeout: TimeInterval) async throws -> [String: Any] {
    guard let base = AccountConfig.directoryBaseURL else { throw Refusal.unavailable }
    let url = base.appendingPathComponent("voice").appendingPathComponent(route)
    let payload = try body.map { try adeJSONData(withJSONObject: $0) }
    func request(_ token: String) async throws -> (Data, Int) {
      var request = URLRequest(url: url)
      request.httpMethod = payload == nil ? "GET" : "POST"
      request.httpBody = payload
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      if payload != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
      request.timeoutInterval = timeout
      request.cachePolicy = .reloadIgnoringLocalCacheData
      let (data, response) = try await session.data(for: request)
      return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }
    // A long call outlives its first token, so a report always asks for a new one.
    var token = lease.token
    if route == "usage" || route == "revoke",
       let fresh = try? await AccountService.shared.freshRelaySession(expectedAuthorization: lease.authorization) {
      token = fresh.token
    }
    var (data, status) = try await request(token)
    if status == 401 {
      let fresh: AccountPairingSession
      do {
        fresh = try await AccountService.shared.freshRelaySession(expectedAuthorization: lease.authorization)
      } catch AccountRelayTokenError.authorizationChanged {
        throw Refusal.signedOut
      } catch {
        if route == "usage" || route == "revoke" { throw error }
        throw Refusal.signedOut
      }
      (data, status) = try await request(fresh.token)
    }
    guard (200..<300).contains(status) else {
      if route == "usage" || route == "revoke" { throw StatusError(status: status) }
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      let errorCode = (object?["error"] as? String) ?? (object?["error"] as? [String: Any])?["code"] as? String
      switch status {
      case 401: throw Refusal.signedOut
      case 403: throw errorCode == "account_blocked" ? Refusal.accountBlocked : Refusal.needsPlan
      case 429: throw Refusal.busy
      default: throw Refusal.unavailable
      }
    }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
  }
}

/// What a call used, for `/voice/usage`.
struct VoiceUsageRecord: Codable, Equatable {
  var ownerId: String
  var interactionId: String
  var startedAt: Date
  var durationSeconds = 0
  var live = false
  var usage = GeminiVoiceUsage()
}

/// Calls whose usage the server does not have yet. Kept on disk, so a call the
/// app was killed in is still settled on the next launch. Never holds a token.
@MainActor
enum VoiceUsageLedger {
  private static let key = "ade.voice.unsettledCalls"
  /// The server stops waiting for a report long before this.
  static let keepFor: TimeInterval = 2 * 24 * 60 * 60
  private static let limit = 8

  static func records(in defaults: UserDefaults = .standard) -> [VoiceUsageRecord] {
    guard let data = defaults.data(forKey: key) else { return [] }
    return (try? JSONDecoder().decode([VoiceUsageRecord].self, from: data)) ?? []
  }

  static func save(_ record: VoiceUsageRecord, in defaults: UserDefaults = .standard) {
    var all = records(in: defaults).filter { $0.interactionId != record.interactionId }
    all.append(record)
    write(Array(all.suffix(limit)), in: defaults)
  }

  static func remove(_ interactionId: String, in defaults: UserDefaults = .standard) {
    write(records(in: defaults).filter { $0.interactionId != interactionId }, in: defaults)
  }

  private static func write(_ records: [VoiceUsageRecord], in defaults: UserDefaults) {
    guard !records.isEmpty else { return defaults.removeObject(forKey: key) }
    defaults.set(try? JSONEncoder().encode(records), forKey: key)
  }

  /// Reports one call, and keeps it for the next launch when that fails.
  static func settle(_ record: VoiceUsageRecord, lease: VoiceAccountClient.Lease) async {
    save(record)
    do {
      try await VoiceAccountClient().report(record, lease: lease)
      remove(record.interactionId)
    } catch let refused as VoiceAccountClient.StatusError where (400..<500).contains(refused.status) && ![401, 408, 429].contains(refused.status) {
      // The server answered and will never take it.
      remove(record.interactionId)
    } catch {
      CrashReporting.capture(error, context: ["area": "voice_call", "op": "report_usage"])
    }
  }

  /// Settles what an earlier launch left behind, for the account signed in now.
  static func settleLeftovers() async {
    let all = records()
    guard !all.isEmpty, let lease = try? await VoiceAccountClient().lease() else { return }
    for record in all {
      if Date().timeIntervalSince(record.startedAt) > keepFor {
        remove(record.interactionId)
      } else if record.ownerId == lease.ownerId {
        await settle(record, lease: lease)
      }
    }
  }
}
