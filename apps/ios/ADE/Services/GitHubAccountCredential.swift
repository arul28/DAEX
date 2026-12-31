import AuthenticationServices
import CryptoKit
import Foundation
import os
import UIKit

private let githubAccountLog = Logger(subsystem: "com.ade.ios", category: "github-account")

// The ADE account's GitHub sign-in (the ADE GitHub App), on the phone.
//
// The account directory keeps one GitHub App sign-in per ADE account and
// renews it itself (`apps/account-directory/src/githubApp/contract.ts`). The
// phone gets the access token only, with a relative deadline (`useForSec`),
// and stops using it 30 s before that. It keeps the token in memory and in
// the keychain, bound to the account it belongs to; another account's token
// is never read. Same rules as the desktop's `accountAppTokenClient.ts`:
//
// - No timer. The token is asked for only when a direct GitHub read needs
//   one and the cached one ran out, or after GitHub answered 401 (one retry,
//   with the rejected token's SHA-256).
// - An answer that needs a person (not connected, sign-in ended) or a server
//   with no GitHub App routes is kept for a while, so a screen that reads
//   every minute does not ask the server every minute.
// - Every call carries the account bearer of the account it started under. An
//   account switch while it runs drops the answer.

// MARK: - Wire types

struct GitHubAppStatusAnswer: Decodable, Equatable {
  let connected: Bool
  let state: String?
  let stateReason: String?
  let githubLogin: String?
  let githubUserId: Int?
  let connectedAt: Double?
  let refreshExpiresAt: Double?
}

private struct GitHubAppTokenAnswer: Decodable {
  let accessToken: String
  let useForSec: Double
  let githubLogin: String
  let generation: Int
  let verified: Bool?
}

private struct GitHubAppSignInStartAnswer: Decodable {
  let signInId: String
  let authorizeUrl: String
  let connectMode: String?
}

private struct GitHubAppSignInReadAnswer: Decodable {
  let status: String
  let resultCode: String?
  let setupAction: String?
  let connectMode: String?
  let githubLogin: String?
}

private struct GitHubAppDisconnectAnswer: Decodable {
  let revokeAtGitHubUrl: String?
}

private struct GitHubAppErrorAnswer: Decodable {
  struct Body: Decodable {
    let code: String?
    let message: String?
    let reason: String?
  }
  let error: Body?
  let reason: String?
}

/// What the cached token record holds (keychain, JSON). No refresh token.
struct GitHubAccountTokenRecord: Codable, Equatable {
  var v = 1
  var accountUserId: String
  var accessToken: String
  /// Epoch seconds: `receivedAt + useForSec - 30`.
  var useUntil: Double
  var generation: Int
  var githubLogin: String
}

// MARK: - State

/// The account's GitHub sign-in as the phone sees it (spec states 0, 4, 4b).
enum GitHubAccountState: Equatable {
  /// Not read yet for this account.
  case unknown
  case signedOut
  /// The account directory has no GitHub App routes (an older server, or no
  /// secrets). The phone behaves as before them.
  case unsupported
  case notConnected
  case connected(login: String)
  /// The sign-in ended; a person connects again (state 4).
  case needsReauth(reason: String?)
  /// The server could not renew right now (state 4b).
  case unavailable(retryAt: Date?)

  var login: String? {
    if case .connected(let login) = self { return login }
    return nil
  }

  var isConnected: Bool { login != nil }
}

/// Detects whether a user-facing error from a live PR, Issue, or Git action
/// indicates missing/expired GitHub authentication so the screen can offer an
/// inline Connect GitHub recovery button alongside Retry.
func isGitHubAuthErrorMessage(_ message: String) -> Bool {
  let lower = message.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard !lower.isEmpty else { return false }
  let directMarkers = [
    "bad credentials",
    "git_credential_missing",
    "github_app_not_installed",
    "gh auth login",
    "could not read username for 'https://github.com'",
    "terminal prompts disabled",
    "remote: invalid username or token",
    "remote: invalid username or password",
    "http 401",
    "status 401",
    "401 unauthorized",
    "missing github",
    "no github credential",
    "no github token",
    "github connection ended",
    "github is not connected",
    "github not connected",
  ]
  if directMarkers.contains(where: { lower.contains($0) }) {
    return true
  }
  let mentionsGitHub = lower.contains("github")
    || lower.contains("gh cli")
    || lower.contains("gh auth")
    || lower.contains("gh_token")
  let authMarkers = [
    "not connected",
    "not authenticated",
    "unauthenticated",
    "authentication failed",
    "requires authentication",
    "unauthorized",
    "401",
    "expired",
    "reauth",
    "reconnect",
    "credential",
    "access token",
    "token is invalid",
    "invalid token",
    "token expired",
    "sign in",
    "sign-in",
    "log in",
    "login",
  ]
  if mentionsGitHub, authMarkers.contains(where: { lower.contains($0) }) {
    return true
  }
  return false
}

/// Why no token: the same kinds as a direct read's error.
enum GitHubAccountTokenFailure: Error, Equatable {
  case signedOut
  case unsupported
  case notConnected
  case needsReauth(String?)
  case unavailable(Date?)
  case accountChanged
}

// MARK: - Client

/// The account directory's GitHub App routes, with one bearer and one retry
/// after a 401 with a refreshed token (`AccountProjectsClient`'s shape).
struct GitHubAccountClient {
  struct Answer {
    let status: Int
    let data: Data
    let retryAfter: TimeInterval?
    var errorCode: String? { (try? JSONDecoder().decode(GitHubAppErrorAnswer.self, from: data))?.error?.code }
    var errorReason: String? {
      let decoded = try? JSONDecoder().decode(GitHubAppErrorAnswer.self, from: data)
      return decoded?.error?.reason ?? decoded?.reason
    }
  }

  enum Failure: Error { case transport }

  private var customSession: URLSession?
  /// Defer `.adeAccount` creation until the first GitHub App request so cold
  /// launch never builds a `URLSession` synchronously on the main thread (`ADE-IOS-3D`).
  var session: URLSession {
    get { customSession ?? .adeAccount }
    set { customSession = newValue }
  }

  init(session: URLSession? = nil) {
    self.customSession = session
  }

  func send(
    _ method: String,
    path: String,
    body: [String: Any]? = nil,
    baseURL: URL,
    token: String,
    refreshToken: (() async -> String?)?
  ) async throws -> Answer {
    let url = baseURL.appendingPathComponent(path)
    let correlationID = UUID().uuidString.lowercased()
    let payload = try body.map { try JSONSerialization.data(withJSONObject: $0) }
    func once(_ bearer: String) async throws -> Answer {
      var request = URLRequest(url: url)
      request.httpMethod = method
      request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      request.setValue(correlationID, forHTTPHeaderField: "X-ADE-Correlation-ID")
      if let payload {
        request.httpBody = payload
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
      request.timeoutInterval = 15
      request.cachePolicy = .reloadIgnoringLocalCacheData
      let data: Data
      let response: URLResponse
      do {
        (data, response) = try await session.data(for: request)
      } catch {
        throw Failure.transport
      }
      guard let http = response as? HTTPURLResponse else { throw Failure.transport }
      let retryAfter = http.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init)
      return Answer(status: http.statusCode, data: data, retryAfter: retryAfter)
    }
    var answer = try await once(token)
    if answer.status == 401,
       let refreshToken,
       let refreshed = await refreshToken()?.trimmingCharacters(in: .whitespacesAndNewlines),
       !refreshed.isEmpty {
      answer = try await once(refreshed)
    }
    return answer
  }
}

/// What a token answer means. Pure: the status, the error code and the clock.
func githubAccountTokenFailure(status: Int, code: String?, reason: String?, retryAfter: TimeInterval?, now: Date) -> GitHubAccountTokenFailure {
  switch (status, code) {
  case (404, "not_connected"): return .notConnected
  case (409, "needs_reauth"): return .needsReauth(reason)
  case (503, "github_app_not_configured"): return .unsupported
  case (404, _), (405, _): return .unsupported
  case (401, _), (403, _): return .signedOut
  default: return .unavailable(retryAfter.map { now.addingTimeInterval($0) })
  }
}

// MARK: - The account's connection

@MainActor
final class GitHubAccountConnection: ObservableObject {
  static let shared = GitHubAccountConnection()

  /// A person fixes these on GitHub or in ADE: ask the server again after this long.
  static let personStateRetry: TimeInterval = 5 * 60
  /// A server with no GitHub App routes is asked again after this long.
  static let unsupportedRetry: TimeInterval = 60 * 60
  static let unavailableDefaultRetry: TimeInterval = 60
  /// Least time between two status reads that a screen (not the person) starts.
  static let statusFloor: TimeInterval = 60
  static let revokeURL = URL(string: "https://github.com/settings/apps/authorizations")!

  @Published private(set) var state: GitHubAccountState = .unknown
  /// A sign-in is open in the web sheet.
  @Published private(set) var connecting = false
  /// GitHub can show installation settings without returning an authorization code.
  @Published private(set) var offersSignInInstead = false
  /// The last connect or disconnect failure, in one sentence.
  @Published private(set) var problem: String?
  /// Bumps when the App's installations may have changed (the person came
  /// back from GitHub's install page): direct reads drop what they know.
  @Published private(set) var installationsRevision = 0
  /// True right after GitHub finishes connecting and a fresh cloud account
  /// read confirms the free-plan hold is lifted.
  @Published private(set) var cloudLaunchReadyAfterConnect = false
  /// Stays true after tapping "Start free cloud computer" from Settings or the
  /// Cloud sheet until `HubScreen` actually mounts and consumes it.
  @Published private(set) var pendingHubCloudLaunch = false

  private var userId: String?
  private var record: GitHubAccountTokenRecord?
  /// A token answer that needs no new request before `until`.
  private var negative: (failure: GitHubAccountTokenFailure, until: Date)?
  private var tokenTask: Task<Result<String, GitHubAccountTokenFailure>, Never>?
  private var tokenTaskRejectedSha256: String?
  /// Bumps when the sign-in changes (account switch, connect, disconnect): a
  /// token answer asked for before it is dropped.
  private var grantGeneration = 0
  private var lastStatusAt: Date?
  private var statusTask: Task<Void, Never>?
  private var webSession: ASWebAuthenticationSession?
  private let anchor = GitHubWebAuthAnchor()
  private let client = GitHubAccountClient()
  private let keychain: KeychainService
  /// The stored token could not be read (before the first unlock). A new
  /// token stays in memory only, so nothing is written over the stored one;
  /// the phone reads it again when protected data becomes available.
  private var storedTokenUnreadable = false
  /// A dropped token whose keychain delete failed (a locked keychain refuses
  /// it). The record must be deleted, never loaded: a disconnect, a sign-in
  /// that ended, an account switch or a sign-out never comes back. The marker
  /// is also in `defaults`, so it outlives an app restart. It names the one
  /// keychain slot, not an account: any record in that slot is a dropped one
  /// until a delete or a save of a new token succeeds.
  private var droppedTokenPendingDeleteInMemory = false
  private let defaults: UserDefaults
  static let droppedTokenPendingDeleteKey = "ade.githubAccount.droppedTokenPendingDelete"
  private var keychainObservers: [NSObjectProtocol] = []

  init(keychain: KeychainService = KeychainService(), defaults: UserDefaults = .standard) {
    self.keychain = keychain
    self.defaults = defaults
    // No timer: the phone tries again when the keychain can answer.
    for name in [UIApplication.protectedDataDidBecomeAvailableNotification, UIApplication.didBecomeActiveNotification] {
      keychainObservers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self, self.storedTokenUnreadable || self.droppedTokenPendingDelete else { return }
          self.loadStoredToken()
        }
      })
    }
  }

  var accountUserId: String? { userId }

  // MARK: Account

  /// The account `userId` signed in. Another account's cached token is
  /// deleted, never read.
  func activate(userId: String) {
    guard self.userId != userId else { return }
    resetMemory()
    self.userId = userId
    loadStoredToken()
  }

  /// Reads the stored token for the signed-in account. A token fetched while
  /// the keychain could not be read is newer: it replaces the stored one. A
  /// dropped token still in the keychain is deleted first and never read.
  private func loadStoredToken() {
    guard deleteDroppedTokenIfPending() else {
      githubAccountLog.notice("github_account.dropped_token_delete_pending")
      return
    }
    guard let userId else { return }
    let stored: String
    switch keychain.readGitHubAccountToken() {
    case .failed(let status):
      storedTokenUnreadable = true
      githubAccountLog.notice("github_account.token_unreadable status=\(status, privacy: .public)")
      return
    case .absent:
      storedTokenUnreadable = false
      if let record { saveToKeychain(record) }
      return
    case .value(let value):
      storedTokenUnreadable = false
      stored = value
    }
    guard let decoded = try? JSONDecoder().decode(GitHubAccountTokenRecord.self, from: Data(stored.utf8)) else { return }
    guard decoded.accountUserId == userId else {
      dropStoredToken()
      if let record { saveToKeychain(record) }
      return
    }
    if let record {
      saveToKeychain(record)
    } else {
      record = decoded
      state = .connected(login: decoded.githubLogin)
    }
  }

  private func saveToKeychain(_ record: GitHubAccountTokenRecord) {
    guard !storedTokenUnreadable,
          let data = try? JSONEncoder().encode(record),
          let text = String(data: data, encoding: .utf8) else { return }
    // A stored new token writes over the dropped one in the same slot.
    if keychain.saveGitHubAccountToken(text) { clearDroppedTokenPendingDelete() }
  }

  private var droppedTokenPendingDelete: Bool {
    droppedTokenPendingDeleteInMemory || defaults.bool(forKey: Self.droppedTokenPendingDeleteKey)
  }

  /// Deletes the stored token for good. The marker goes first, so a delete
  /// that fails (or a crash) leaves it set; the next load deletes again.
  private func dropStoredToken() {
    droppedTokenPendingDeleteInMemory = true
    defaults.set(true, forKey: Self.droppedTokenPendingDeleteKey)
    if keychain.clearGitHubAccountToken() {
      clearDroppedTokenPendingDelete()
    } else {
      githubAccountLog.notice("github_account.dropped_token_delete_failed")
    }
  }

  /// True when no dropped token is left in the keychain.
  private func deleteDroppedTokenIfPending() -> Bool {
    guard droppedTokenPendingDelete else { return true }
    guard keychain.clearGitHubAccountToken() else { return false }
    clearDroppedTokenPendingDelete()
    return true
  }

  private func clearDroppedTokenPendingDelete() {
    droppedTokenPendingDeleteInMemory = false
    defaults.removeObject(forKey: Self.droppedTokenPendingDeleteKey)
  }

  /// The account signed out (or the app left the account). The token goes
  /// with it.
  func deactivate() {
    resetMemory()
    userId = nil
    dropStoredToken()
    state = .signedOut
  }

  private func resetMemory() {
    grantGeneration &+= 1
    tokenTask?.cancel()
    tokenTask = nil
    tokenTaskRejectedSha256 = nil
    statusTask?.cancel()
    statusTask = nil
    webSession?.cancel()
    webSession = nil
    record = nil
    negative = nil
    lastStatusAt = nil
    problem = nil
    offersSignInInstead = false
    state = .unknown
    cloudLaunchReadyAfterConnect = false
    pendingHubCloudLaunch = false
    GitHubDirectClient.clearIfInitialized()
  }

  // MARK: Status

  /// Reads `GET /github/app/status`. A screen calls it on appear; `force`
  /// is for the person's own act (pull to refresh, back from GitHub).
  func refreshStatus(force: Bool = false) async {
    if let joined = statusTask {
      await joined.value
      // A forced read wants an answer from after the person's act (a
      // finished sign-in): the joined read may have started before it.
      guard force else { return }
      if let newer = statusTask, newer != joined {
        await newer.value
        return
      }
    }
    if !force, let lastStatusAt, Date().timeIntervalSince(lastStatusAt) < Self.statusFloor { return }
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.performStatusRead()
    }
    statusTask = task
    await task.value
    // An account switch may have started the next account's read meanwhile.
    if statusTask == task { statusTask = nil }
  }

  private func performStatusRead() async {
    lastStatusAt = Date()
    // A disconnect or a new sign-in while the read runs makes its answer old.
    let generation = grantGeneration
    let answer: GitHubAccountClient.Answer
    switch await call("GET", path: "github/app/status") {
    case .failure(let failure):
      if failure != .accountChanged, grantGeneration == generation { applyStatusFailure(failure) }
      return
    case .success(let value):
      answer = value
    }
    guard grantGeneration == generation else { return }
    guard answer.status == 200,
          let status = try? JSONDecoder().decode(GitHubAppStatusAnswer.self, from: answer.data) else {
      applyStatusFailure(githubAccountTokenFailure(
        status: answer.status, code: answer.errorCode, reason: answer.errorReason, retryAfter: answer.retryAfter, now: Date()
      ))
      return
    }
    if !status.connected {
      dropToken()
      negative = (.notConnected, Date().addingTimeInterval(Self.personStateRetry))
      state = .notConnected
    } else if status.state == "needs_reauth" {
      dropToken()
      negative = (.needsReauth(status.stateReason), Date().addingTimeInterval(Self.personStateRetry))
      state = .needsReauth(reason: status.stateReason)
    } else {
      // A connected grant clears an old "not connected" answer at once.
      let newLogin = status.githubLogin ?? record?.githubLogin ?? "GitHub"
      if let previousLogin = state.login ?? record?.githubLogin,
         previousLogin.caseInsensitiveCompare(newLogin) != .orderedSame {
        // Drop the cached/Keychain bearer token (and clear GitHubDirectClient) so
        // the previous GitHub account's unexpired token is never reused under the new login.
        dropToken()
      }
      negative = nil
      offersSignInInstead = false
      state = .connected(login: newLogin)
    }
  }

  private func applyStatusFailure(_ failure: GitHubAccountTokenFailure) {
    switch failure {
    case .signedOut: state = .signedOut
    case .unsupported: state = .unsupported
    case .notConnected: state = .notConnected
    case .needsReauth(let reason): state = .needsReauth(reason: reason)
    case .unavailable(let retryAt):
      // A status read that failed keeps a known connected state: the token
      // may still work. Otherwise say GitHub is not answering.
      if !state.isConnected { state = .unavailable(retryAt: retryAt) }
    case .accountChanged: break
    }
  }

  // MARK: Token

  /// A current access token for direct GitHub reads. `afterRejected` is a
  /// token GitHub answered 401 to: the server then checks it and answers a
  /// renewed one, or says the sign-in ended.
  func token(afterRejected rejected: String? = nil) async -> Result<String, GitHubAccountTokenFailure> {
    guard let initiatingUserId = userId else { return .failure(.signedOut) }
    let initiatingGeneration = grantGeneration
    let now = Date()
    if rejected == nil, let record, record.useUntil > now.timeIntervalSince1970 {
      return .success(record.accessToken)
    }
    if rejected == nil, let negative, negative.until > now {
      return .failure(negative.failure)
    }
    let rejectedSha = rejected.map(Self.sha256Hex)
    while let existingTask = tokenTask {
      let existingRejectedSha = tokenTaskRejectedSha256
      let result = await existingTask.value
      // Clear the finished task immediately so any waiter that resumes before
      // the task's creator cannot re-await the same completed task in a loop.
      if tokenTask == existingTask {
        tokenTask = nil
        tokenTaskRejectedSha256 = nil
      }
      guard userId == initiatingUserId else {
        return .failure(userId == nil ? .signedOut : .accountChanged)
      }
      // If a concurrent refresh did not report `rejected` and returned the same
      // rejected token, loop to either coalesce onto another caller's rejection
      // task or start a single shared rejection request (same grant generation).
      if let rejected,
         existingRejectedSha != rejectedSha,
         case .success(let returned) = result,
         returned == rejected {
        guard grantGeneration == initiatingGeneration else {
          return .failure(.accountChanged)
        }
        continue
      }
      return result
    }
    guard userId == initiatingUserId, grantGeneration == initiatingGeneration else {
      return .failure(userId == nil ? .signedOut : .accountChanged)
    }
    let task = Task { @MainActor [weak self] () -> Result<String, GitHubAccountTokenFailure> in
      guard let self else { return .failure(.signedOut) }
      return await self.requestToken(rejected: rejected)
    }
    tokenTask = task
    tokenTaskRejectedSha256 = rejectedSha
    let result = await task.value
    if tokenTask == task {
      tokenTask = nil
      tokenTaskRejectedSha256 = nil
    }
    return result
  }

  private func requestToken(rejected: String?) async -> Result<String, GitHubAccountTokenFailure> {
    var body: [String: Any] = ["reason": rejected == nil ? "expired" : "rejected"]
    if let rejected { body["rejectedTokenSha256"] = Self.sha256Hex(rejected) }
    let requestedUserId = userId
    let requestedGeneration = grantGeneration
    let receivedAt = Date()
    let answer: GitHubAccountClient.Answer
    switch await call("POST", path: "github/app/token", body: body) {
    case .failure(let failure): return .failure(failure)
    case .success(let value): answer = value
    }
    guard userId == requestedUserId, let requestedUserId, grantGeneration == requestedGeneration else {
      return .failure(.accountChanged)
    }
    if answer.status == 200, let token = try? JSONDecoder().decode(GitHubAppTokenAnswer.self, from: answer.data) {
      let previousLogin = record?.githubLogin ?? state.login
      if let previousLogin, previousLogin.caseInsensitiveCompare(token.githubLogin) != .orderedSame {
        // The person re-linked a different GitHub login on another device:
        // bump the direct client's sign-in epoch and flush old caches/ETags.
        GitHubDirectClient.clearIfInitialized()
      }
      let next = GitHubAccountTokenRecord(
        accountUserId: requestedUserId,
        accessToken: token.accessToken,
        useUntil: receivedAt.timeIntervalSince1970 + token.useForSec - 30,
        generation: token.generation,
        githubLogin: token.githubLogin
      )
      record = next
      negative = nil
      saveToKeychain(next)
      if state.login != token.githubLogin { state = .connected(login: token.githubLogin) }
      githubAccountLog.info("github_account.token_served generation=\(token.generation, privacy: .public) rejected=\(rejected != nil, privacy: .public)")
      return .success(token.accessToken)
    }
    let failure = githubAccountTokenFailure(
      status: answer.status, code: answer.errorCode, reason: answer.errorReason, retryAfter: answer.retryAfter, now: Date()
    )
    let wait: TimeInterval
    switch failure {
    case .notConnected, .needsReauth: wait = Self.personStateRetry
    case .unsupported: wait = Self.unsupportedRetry
    case .unavailable(let retryAt): wait = max(Self.unavailableDefaultRetry, retryAt?.timeIntervalSinceNow ?? 0)
    case .signedOut, .accountChanged: wait = 0
    }
    if wait > 0 { negative = (failure, Date().addingTimeInterval(wait)) }
    if case .notConnected = failure { dropToken() }
    if case .needsReauth = failure { dropToken() }
    applyStatusFailure(failure)
    githubAccountLog.notice("github_account.token_failed status=\(answer.status, privacy: .public) code=\(answer.errorCode ?? "none", privacy: .public)")
    return .failure(failure)
  }

  /// Drops the token, and any token answer still on its way.
  private func dropToken() {
    grantGeneration &+= 1
    tokenTask?.cancel()
    tokenTask = nil
    tokenTaskRejectedSha256 = nil
    record = nil
    dropStoredToken()
    GitHubDirectClient.clearIfInitialized()
  }

  static func sha256Hex(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  // MARK: Connect and disconnect

  func dismissCloudLaunchReady() {
    cloudLaunchReadyAfterConnect = false
    pendingHubCloudLaunch = false
  }

  /// Called from Settings / Cloud dashboard after GitHub connects to navigate
  /// back to Hub and keep the launch request pending until Hub consumes it.
  func requestHubCloudLaunch() {
    pendingHubCloudLaunch = true
    if let sync = SyncService.shared {
      sync.settingsPresented = false
      sync.showProjectHub()
    }
  }

  /// Consumes a queued Hub cloud-launch request once `HubScreen` is mounted.
  @discardableResult
  func consumePendingHubCloudLaunch() -> Bool {
    guard pendingHubCloudLaunch else { return false }
    pendingHubCloudLaunch = false
    cloudLaunchReadyAfterConnect = false
    return true
  }

  /// `install`: an existing installation goes straight to its repo picker
  /// (a repository DAEX can't reach yet).
  enum ConnectMode: String { case auto, authorize, install }

  /// This build's own link scheme for GitHub's way back: `ade-beta` in DAEX
  /// Beta, else `ade`. The server sends the person back on it, so a return
  /// from Safari opens this app, not the other one.
  nonisolated static let clientScheme: String = {
    let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]] ?? []
    let schemes = types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }.map { $0.lowercased() }
    return schemes.contains("ade-beta") ? "ade-beta" : "ade"
  }()

  /// Starts the GitHub sign-in in the web sheet and waits for its end.
  /// Pass `ephemeralSession: true` when switching accounts so Safari does not
  /// immediately reuse cookies from the currently held GitHub account.
  func connect(forCloudLaunch: Bool = false, mode: ConnectMode = .auto, ephemeralSession: Bool = false, pickAccount: Bool = false) async {
    guard !connecting else { return }
    connecting = true
    offersSignInInstead = false
    problem = nil
    let hadFreePlanHold = AccountCloudStore.shared.account?.needsGitHubForFreeCredits == true
    let wantsCloudLaunch = forCloudLaunch || hadFreePlanHold
    defer { connecting = false }
    let requestedUserId = userId
    let authorizeURL: URL
    let start: GitHubAppSignInStartAnswer
    var body: [String: Any] = ["client": "ios", "mode": mode.rawValue, "clientScheme": Self.clientScheme]
    if pickAccount { body["pickAccount"] = true }
    switch await call("POST", path: "github/app/sign-in", body: body) {
    case .failure(.accountChanged):
      return
    case .failure(let failure):
      problem = failure == .unsupported
        ? "Your \(Brand.name) account can't connect GitHub yet."
        : "\(Brand.name) can't reach your account right now. Try again."
      return
    case .success(let answer):
      guard answer.status == 200 || answer.status == 201,
            let decoded = try? JSONDecoder().decode(GitHubAppSignInStartAnswer.self, from: answer.data),
            let url = URL(string: decoded.authorizeUrl),
            url.scheme == "https" else {
        problem = answer.status == 429
          ? "Too many GitHub sign-ins in a short time. Try again in a few minutes."
          : (answer.status == 404 || answer.errorCode == "github_app_not_configured")
            ? "Your \(Brand.name) account can't connect GitHub yet."
            : "\(Brand.name) could not start the GitHub sign-in. Try again."
        return
      }
      authorizeURL = url
      start = decoded
    }
    guard let callback = await presentWebSheet(url: authorizeURL, ephemeralSession: ephemeralSession) else {
      // iOS would not open the GitHub page at all: nothing happened on GitHub.
      problem = "\(Brand.name) couldn't open GitHub. Try again."
      return
    }
    guard userId == requestedUserId else { return }
    let parsed = callback.flatMap(GitHubConnectCallback.init(url:))
    // The sheet closed. Read the sign-in once: the person may have finished
    // even when the callback did not arrive (a closed sheet after approval).
    await finishSignIn(
      id: parsed?.signInId ?? start.signInId,
      connectMode: start.connectMode,
      callback: parsed,
      wantsCloudLaunch: wantsCloudLaunch
    )
  }

  /// Opens a fresh private GitHub auth sheet so the person can sign in with a
  /// different GitHub account (used when the current one is `too_new` or `used`).
  func switchAccount(forCloudLaunch: Bool = false) async {
    await connect(forCloudLaunch: forCloudLaunch, mode: .authorize, ephemeralSession: true, pickAccount: true)
  }

  /// `ade://github/connected?signIn=…&status=…` reached the app outside the
  /// web sheet (a sign-in started on this phone and finished in Safari).
  func handleConnectedLink(_ callback: GitHubConnectCallback?) async {
    guard let signInId = callback?.signInId, !connecting else {
      await refreshStatus(force: true)
      return
    }
    let hadFreePlanHold = AccountCloudStore.shared.account?.needsGitHubForFreeCredits == true
    await finishSignIn(id: signInId, callback: callback, wantsCloudLaunch: hadFreePlanHold)
  }

  /// `ade://github/installed`: the person installed or updated the App on
  /// GitHub. Reads drop what they knew about installations.
  func handleInstalledLink() async {
    installationsRevision &+= 1
    GitHubDirectClient.forgetInstallationsIfInitialized()
    await refreshStatus(force: true)
  }

  private func finishSignIn(id: String, connectMode: String? = nil, callback: GitHubConnectCallback?, wantsCloudLaunch: Bool) async {
    guard GitHubConnectCallback.isSignInId(id) else {
      await refreshStatus(force: true)
      return
    }
    let read: GitHubAppSignInReadAnswer?
    switch await call("GET", path: "github/app/sign-in/\(id)") {
    case .failure(.accountChanged):
      return
    case .failure:
      read = nil
    case .success(let answer):
      read = answer.status == 200 ? try? JSONDecoder().decode(GitHubAppSignInReadAnswer.self, from: answer.data) : nil
    }
    let requested = callback?.status == "requested" || callback?.setup == "request"
      || read?.resultCode == "requested" || read?.setupAction == "request"
    if requested {
      offersSignInInstead = false
      problem = nil
      CloudLaneActions.shared.toast = ADEToastMessage(
        text: "Request sent to your organization", kind: .info,
        detail: read?.status == "done"
          ? "Its owners need to approve \(Brand.name) for GitHub. The repositories show up here once they do."
          : "Its owners need to approve \(Brand.name) for GitHub. Connect GitHub again once they do."
      )
      guard read?.status == "done" else { return }
    }
    // Closing GitHub's installation settings can leave the sign-in pending.
    // A late grant discovered by the status read clears the fallback again.
    // Only a sign-in still pending (or unread, with no callback): an expired
    // or failed one keeps its own message below.
    if (connectMode ?? read?.connectMode) == "install_and_auth",
       read?.status == "pending" || (read == nil && callback == nil) {
      offersSignInInstead = true
      problem = nil
      await refreshStatus(force: true)
      return
    }
    switch read?.status {
    case "done":
      offersSignInInstead = false
      problem = nil
      negative = nil
      dropToken()
      installationsRevision &+= 1
      githubAccountLog.info("github_account.connected")
      ProductAnalytics.shared.captureFeature(.githubConnect, outcome: .completed)
      await refreshStatus(force: true)
      let shouldPromptCloudLaunch = wantsCloudLaunch
        || AccountCloudStore.shared.account?.needsGitHubForFreeCredits == true
      let expectedUserId = userId
      await SyncService.shared?.refreshCloudServerInstances()
      guard expectedUserId != nil, userId == expectedUserId else { return }
      let freshAccount: CloudPhoneAccount?
      if let sync = SyncService.shared, let client = await sync.cloudServerClient() {
        freshAccount = await AccountCloudStore.shared.readAccountForPage(client)
      } else {
        freshAccount = nil
      }
      guard userId == expectedUserId else { return }
      if let freshAccount, AccountCloudStore.shared.account == freshAccount {
        if let holdLine = cloudFreeGithubHoldLine(freshAccount),
           let state = freshAccount.freePlan?.github?.state,
           state != "no_github" {
          let rawLogin = freshAccount.freePlan?.github?.githubLogin ?? self.state.login
          let atLogin = rawLogin?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? "@\(rawLogin!.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "^@", with: "", options: .regularExpression))"
            : nil
          let title: String
          switch state {
          case "used":
            title = atLogin.map { "GitHub \($0) is already used on another account" }
              ?? "This GitHub account is already used on another account"
          case "too_new":
            title = atLogin.map { "GitHub \($0) is under 30 days old" }
              ?? "This GitHub account is under 30 days old"
          default:
            title = "Checking your GitHub account"
          }
          CloudLaneActions.shared.toast = ADEToastMessage(
            text: title,
            kind: .info,
            detail: "GitHub is linked for repositories. \(holdLine)"
          )
        } else if let lock = freshAccount.freeModels?.locked,
                  lock.reason != CloudFreeModelsLock.noGithub {
          let rawLogin = lock.githubLogin ?? self.state.login
          let atLogin = rawLogin?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? "@\(rawLogin!.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "^@", with: "", options: .regularExpression))"
            : nil
          let title = lock.reason == CloudFreeModelsLock.used
            ? (atLogin.map { "GitHub \($0) is already used on another account" } ?? "This GitHub account is already used on another account")
            : lock.reason == CloudFreeModelsLock.tooNew
              ? (atLogin.map { "GitHub \($0) is under 30 days old" } ?? "This GitHub account is under 30 days old")
              : "Checking your GitHub account"
          CloudLaneActions.shared.toast = ADEToastMessage(
            text: title,
            kind: .info,
            detail: "GitHub is linked for repositories. \(lock.reasonLine)"
          )
        } else if shouldPromptCloudLaunch {
          cloudLaunchReadyAfterConnect = true
        }
      }
    case "failed":
      problem = read?.resultCode == "denied" ? nil : "GitHub did not finish the sign-in. Try again."
      ProductAnalytics.shared.captureFeature(.githubConnect, outcome: read?.resultCode == "denied" ? .cancelled : .failed)
    case "expired":
      problem = "The GitHub sign-in ran out of time. Try again."
    default:
      // Pending: the sheet closed before GitHub sent the person back.
      if read != nil, callback?.status != nil { problem = "GitHub did not finish the sign-in. Try again." }
      await refreshStatus(force: true)
    }
  }

  /// Signs the account's GitHub App out. Answers the page where the person
  /// can also revoke the App on GitHub (which ends every old machine token).
  @discardableResult
  func disconnect() async -> URL? {
    offersSignInInstead = false
    problem = nil
    switch await call("DELETE", path: "github/app/grant") {
    case .failure:
      problem = "\(Brand.name) can't reach your account right now. Try again."
      return nil
    case .success(let answer):
      guard (200..<300).contains(answer.status) else {
        problem = "\(Brand.name) could not disconnect GitHub. Try again."
        return nil
      }
      dropToken()
      negative = (.notConnected, Date().addingTimeInterval(Self.personStateRetry))
      state = .notConnected
      githubAccountLog.info("github_account.disconnected")
      let decoded = try? JSONDecoder().decode(GitHubAppDisconnectAnswer.self, from: answer.data)
      return decoded?.revokeAtGitHubUrl.flatMap(URL.init(string:)) ?? Self.revokeURL
    }
  }

  // MARK: Plumbing

  /// One call with the account bearer of the account signed in now.
  private func call(_ method: String, path: String, body: [String: Any]? = nil) async -> Result<GitHubAccountClient.Answer, GitHubAccountTokenFailure> {
    guard let requestedUserId = userId else { return .failure(.signedOut) }
    guard let baseURL = AccountConfig.directoryBaseURL else { return .failure(.unsupported) }
    let account = AccountService.shared
    guard let session = await account.pairingSession(),
          session.authorization.ownerId == requestedUserId,
          userId == requestedUserId else {
      return .failure(userId == requestedUserId ? .signedOut : .accountChanged)
    }
    do {
      let answer = try await client.send(method, path: path, body: body, baseURL: baseURL, token: session.token) {
        guard account.isPairingCommitAuthorized(session.authorization) else { return nil }
        return try? await account.freshRelaySession(expectedAuthorization: session.authorization).token
      }
      guard userId == requestedUserId, account.isPairingCommitAuthorized(session.authorization) else {
        return .failure(.accountChanged)
      }
      return .success(answer)
    } catch {
      // A switch cancels the call: that is the old account's answer, not "GitHub is down".
      return .failure(userId == requestedUserId ? .unavailable(nil) : .accountChanged)
    }
  }

  /// Nil when the sheet never opened (`start()` refused); else the callback,
  /// itself nil when the person closed the sheet first.
  private func presentWebSheet(url: URL, ephemeralSession: Bool = false) async -> URL?? {
    defer { webSession = nil }
    return await withCheckedContinuation { (continuation: CheckedContinuation<URL??, Never>) in
      let once = WebAuthResumeOnce(continuation)
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: Self.clientScheme) { callbackURL, _ in
        once.resume(with: .success(callbackURL))
      }
      // Reuse Safari cookies for normal sign-in, but isolate when switching accounts.
      session.prefersEphemeralWebBrowserSession = ephemeralSession
      session.presentationContextProvider = anchor
      webSession = session
      if !session.start() {
        webSession = nil
        once.resume(with: .success(.none))
      }
    }
  }

#if DEBUG
  /// Fixture screens: a fixed state, no request.
  func seedPreview(state: GitHubAccountState) {
    userId = "preview"
    self.state = state
    // A screen's status read would replace the fixed state.
    lastStatusAt = .distantFuture
  }
#endif
}

/// `ade://github/connected?signIn=gs_…&status=ok|denied|error|expired|requested&setup=…`.
struct GitHubConnectCallback: Equatable {
  let signInId: String?
  let status: String?
  let setup: String?

  init?(url: URL) {
    guard ADEDeepLinkURLParsing.isADELinkScheme(url.scheme), url.host?.lowercased() == "github" else { return nil }
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
    let id = value("signIn")
    signInId = id.flatMap { Self.isSignInId($0) ? $0 : nil }
    status = value("status").flatMap { ["ok", "denied", "error", "expired", "requested"].contains($0) ? $0 : nil }
    setup = value("setup").flatMap { ["install", "update", "request"].contains($0) ? $0 : nil }
  }

  /// The server's sign-in ids: `gs_` and 32 hex characters.
  static func isSignInId(_ value: String) -> Bool {
    value.range(of: "^gs_[0-9a-f]{32}$", options: .regularExpression) != nil
  }
}

private final class GitHubWebAuthAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    MainActor.assumeIsolated { adeWebAuthPresentationAnchor() }
  }
}
