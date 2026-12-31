import CryptoKit
import Foundation
import os
import UIKit

private let accountProjectsLog = Logger(subsystem: "com.ade.ios", category: "account-projects")

// The account's project list (`GET /account/projects` on the account
// directory). A project is a GitHub repository on the account, with no
// machine; a copy is one folder of it on one machine. The Hub lists these
// projects, so an account with no computer still sees its projects, and a
// failed connection never hides them. Shapes mirror
// `apps/account-directory/src/accountProjects/contract.ts`.
//
// Foreground, Hub and account change notifications read only the delta
// since the last cursor. A missed notification is safe across reconnects.

// MARK: - Wire types

struct AccountProjectCopy: Codable, Equatable, Hashable {
  let projectId: String
  /// The account machine key (`AccountMachine.machineKey`), not the phone's
  /// fleet key. The directory checks it against the account's machines.
  let machineKey: String
  /// The machine's registry id of the folder (`project_<hash>`), the same id
  /// that machine's project catalog sends as `MobileProjectSummary.id`.
  let checkoutId: String
  let rootPath: String
  let isMain: Bool
  /// Epoch ms.
  let lastSeenAt: Double
}

struct AccountProject: Codable, Equatable, Hashable, Identifiable {
  let id: String
  /// Lowercase GitHub host: `github.com`, or a GitHub Enterprise host.
  let host: String
  let repoId: Int?
  /// `repo:<host>/<owner>/<name>`.
  let repoKey: String
  let owner: String
  let name: String
  let defaultBranch: String?
  let addedAt: Double
  let removedAt: Double?
  let mergedInto: String?
  let aliases: [String]
  let copies: [AccountProjectCopy]
  var displayName: String? = nil
  var displayNameUpdatedAt: Double? = nil
  var iconSource: String? = nil
  var iconDataUrl: String? = nil
  var iconUpdatedAt: Double? = nil
  var shownName: String { displayName ?? name }
  func shownIcon(_ fallback: String?) -> String? {
    iconSource == "none" ? nil : iconDataUrl ?? fallback
  }
  var stableId: String? = nil
  var storageKind: String = "github"
  var isGitHub: Bool { storageKind == "github" }
  /// The GitHub repository the phone can read straight from GitHub: nil for a
  /// project DAEX hosts, a local folder and a GitHub Enterprise host.
  var gitHubRepo: GitHubDirectRepoRef? {
    isGitHub && host == "github.com" ? GitHubDirectRepoRef(owner: owner, name: name) : nil
  }
  /// Another computer can get a copy only of a project with a shared home; a
  /// local folder must be published or synced from its own computer first.
  var supportsCrossMachineCopy: Bool { isGitHub || storageKind == "daex" }
  var localMachineKey: String? {
    guard storageKind == "local" else { return nil }
    return copies.first?.machineKey ?? stableId?.split(separator: ":").first.map(String.init)
  }

  var isLive: Bool { removedAt == nil && mergedInto == nil }

  /// `owner/name` on github.com, `host/owner/name` on another GitHub host.
  var addressLabel: String {
    if storageKind == "local" { return "Local folder" }
    if storageKind == "daex" { return "Synced privately" }
    return host == "github.com" ? "\(owner)/\(name)" : "\(host)/\(owner)/\(name)"
  }

  /// Canonical lowercased repository origin (`github.com/owner/repo` or
  /// `git.ade-app.dev/p/<slug>`). Nil for local-only projects; never returns
  /// `daex/p/<display-name>`.
  var canonicalCloudOrigin: String? {
    if storageKind == "local" || host.lowercased() == "local" || repoKey.lowercased().hasPrefix("local:") {
      return nil
    }
    let normalizedKey = Self.normalizeCloudOrigin(repoKey)
    if !normalizedKey.isEmpty,
       !normalizedKey.hasPrefix("local:"),
       !normalizedKey.hasPrefix("daex/"),
       normalizedKey.contains("/") {
      return normalizedKey
    }
    if storageKind == "daex" || host.lowercased() == "daex" {
      if let slug = stableId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
         slug.range(of: "^[a-z0-9]{24}$", options: .regularExpression) != nil {
        return "git.ade-app.dev/p/\(slug)"
      }
      return nil
    }
    let cleanHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanOwner = owner.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanHost.isEmpty, !cleanOwner.isEmpty, !cleanName.isEmpty else { return nil }
    return "\(cleanHost)/\(cleanOwner)/\(cleanName)".lowercased()
  }

  /// Normalizes a repoKey or HTTPS/Git remote URL to `host/path` (lowercased, no `.git`).
  static func normalizeCloudOrigin(_ raw: String) -> String {
    var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if value.lowercased().hasPrefix("repo:") {
      value = String(value.dropFirst("repo:".count))
    }
    if value.lowercased().hasPrefix("https://") {
      value = String(value.dropFirst("https://".count))
    } else if value.lowercased().hasPrefix("http://") {
      value = String(value.dropFirst("http://".count))
    }
    while value.hasSuffix("/") { value.removeLast() }
    if value.lowercased().hasSuffix(".git") {
      value = String(value.dropLast(4))
    }
    while value.hasSuffix("/") { value.removeLast() }
    return value.lowercased()
  }
}

extension AccountProject {
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    id = try values.decode(String.self, forKey: .id)
    repoKey = try values.decode(String.self, forKey: .repoKey)
    name = try values.decode(String.self, forKey: .name)
    displayName = try values.decodeIfPresent(String.self, forKey: .displayName)
    displayNameUpdatedAt = try values.decodeIfPresent(Double.self, forKey: .displayNameUpdatedAt)
    iconSource = try values.decodeIfPresent(String.self, forKey: .iconSource)
    iconUpdatedAt = try values.decodeIfPresent(Double.self, forKey: .iconUpdatedAt)
    if let url = try values.decodeIfPresent(String.self, forKey: .iconDataUrl),
       url.utf8.count <= 24 * 1024, url.hasPrefix("data:image/png;base64,"), iconSource != "none" {
      iconDataUrl = url
    }
    host = try values.decodeIfPresent(String.self, forKey: .host) ?? "github.com"
    owner = try values.decodeIfPresent(String.self, forKey: .owner) ?? ""
    repoId = try values.decodeIfPresent(Int.self, forKey: .repoId)
    stableId = try values.decodeIfPresent(String.self, forKey: .stableId) ?? repoId.map(String.init)
    storageKind = try values.decodeIfPresent(String.self, forKey: .storageKind)
      ?? (host == "local" || host == "daex" ? host : "github")
    defaultBranch = try values.decodeIfPresent(String.self, forKey: .defaultBranch)
    addedAt = try values.decode(Double.self, forKey: .addedAt)
    removedAt = try values.decodeIfPresent(Double.self, forKey: .removedAt)
    mergedInto = try values.decodeIfPresent(String.self, forKey: .mergedInto)
    aliases = try values.decodeIfPresent([String].self, forKey: .aliases) ?? []
    copies = try values.decodeIfPresent([AccountProjectCopy].self, forKey: .copies) ?? []
  }
}

struct AccountProjectListResponse: Decodable, Equatable {
  let cursor: Int
  let reset: Bool
  let projects: [AccountProject]
}

/// One GitHub repository as `POST /account/projects` names it.
struct AccountProjectIdentity: Encodable, Equatable {
  let host: String
  let owner: String
  let name: String
  /// `repo:<host>/<owner>/<name>`, lower case (the brain's `githubRepoKey`).
  let repoKey: String
  var repoId: Int? = nil
  var defaultBranch: String? = nil

  init(host: String = "github.com", owner: String, name: String, repoId: Int? = nil, defaultBranch: String? = nil) {
    self.host = host.lowercased()
    self.owner = owner
    self.name = name
    self.repoKey = "repo:\(host)/\(owner)/\(name)".lowercased()
    self.repoId = repoId
    self.defaultBranch = defaultBranch
  }

  /// The repository of a machine folder, when it has a GitHub remote the
  /// machine could read. Nil for a folder with no remote or another host.
  init?(folder: MobileProjectSummary) {
    guard let owner = folder.repoOwner?.trimmingCharacters(in: .whitespacesAndNewlines), !owner.isEmpty,
          let name = folder.repoName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty
    else { return nil }
    self.init(owner: owner, name: name, repoId: folder.githubRepoId, defaultBranch: folder.defaultBaseRef)
  }
}

/// An error answer: `{error: {code, message}}`, or `{error: "message", code}`
/// from the sign-in checks in front of the routes.
struct AccountProjectChangeFailure: Decodable {
  struct Body: Decodable {
    let message: String?
    let code: String?
    let manageUrl: String?
    let githubNewUrl: String?
    let fallback: String?
  }
  let error: Body?

  private enum CodingKeys: String, CodingKey { case error, code }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    if let message = try? values.decode(String.self, forKey: .error) {
      error = Body(message: message, code: try values.decodeIfPresent(String.self, forKey: .code),
                   manageUrl: nil, githubNewUrl: nil, fallback: nil)
    } else {
      error = try values.decodeIfPresent(Body.self, forKey: .error)
    }
  }
}

/// The answer of an add: the project, and whether it is new to the account,
/// came back from a removal, or was already there (the folder is a copy).
struct AccountProjectAddResponse: Decodable, Equatable {
  let project: AccountProject
  let created: Bool
  let revived: Bool
  let cursor: Int
}

struct AccountProjectRemoveResponse: Decodable, Equatable {
  let project: AccountProject
  let cursor: Int
}

/// What the Hub remembers about a project from the last machine that showed
/// it: the account row has no icon. (The card's name is the account's.)
struct AccountProjectDisplay: Codable, Equatable {
  var iconDataUrl: String?
}

// MARK: - The list, as the phone holds it

/// Every row the phone knows (removed and merged rows included), and the
/// cursor to read changes after. Pure: the store owns persistence.
struct AccountProjectListState: Codable, Equatable {
  var cursor: Int?
  var rows: [String: AccountProject] = [:]
  /// The copies a project had before the account removed it (the directory
  /// drops them), kept on this phone only. A folder that matched only by its
  /// copy (a GitHub Enterprise project) then still names the removed project,
  /// so its card hides. Nil in a cache from an older build.
  var removedCopies: [String: [AccountProjectCopy]]?

  /// Projects on the account now, oldest first (a stable order for new cards).
  var liveProjects: [AccountProject] {
    rows.values.filter(\.isLive).sorted { lhs, rhs in
      lhs.addedAt == rhs.addedAt ? lhs.id < rhs.id : lhs.addedAt < rhs.addedAt
    }
  }

  /// Rows that were removed from the account (not merged ones: a merged row's
  /// addresses belong to the project it merged into).
  var removedProjects: [AccountProject] {
    rows.values.filter { $0.removedAt != nil && $0.mergedInto == nil }.sorted { $0.id < $1.id }.map { row in
      guard row.copies.isEmpty, let copies = removedCopies?[row.id] else { return row }
      return AccountProject(
        id: row.id, host: row.host, repoId: row.repoId, repoKey: row.repoKey, owner: row.owner, name: row.name,
        defaultBranch: row.defaultBranch, addedAt: row.addedAt, removedAt: row.removedAt,
        mergedInto: row.mergedInto, aliases: row.aliases, copies: copies
      )
    }
  }

  /// Merged project id -> the live project it now is. A chain of merges is
  /// followed to its end; a merge into a project the phone does not hold, or
  /// into a removed one, is left out.
  var mergedTargets: [String: String] {
    var targets: [String: String] = [:]
    for row in rows.values where row.mergedInto != nil {
      var target = row.mergedInto
      var hops = 0
      while let id = target, let next = rows[id]?.mergedInto, hops < 8 {
        target = next
        hops += 1
      }
      if let id = target, rows[id]?.isLive == true { targets[row.id] = id }
    }
    return targets
  }

  /// A list answer: `reset` replaces everything, otherwise each row replaces
  /// the row with its id.
  func applying(_ response: AccountProjectListResponse) -> AccountProjectListState {
    var next = self
    if response.reset { next.rows = [:] }
    for project in response.projects {
      next.put(project, previous: rows[project.id])
    }
    if response.reset, let kept = next.removedCopies {
      let held = kept.filter { next.rows[$0.key] != nil }
      next.removedCopies = held.isEmpty ? nil : held
    }
    next.cursor = response.cursor
    return next
  }

  /// Puts one row. A row that turns removed keeps the copies it had (see
  /// `removedCopies`); any other row drops what was kept for it.
  mutating func put(_ project: AccountProject, previous: AccountProject?) {
    rows[project.id] = project
    var kept = removedCopies ?? [:]
    if project.removedAt != nil, project.mergedInto == nil, project.copies.isEmpty {
      if let previous, !previous.copies.isEmpty { kept[project.id] = previous.copies }
    } else {
      kept[project.id] = nil
    }
    removedCopies = kept.isEmpty ? nil : kept
  }
}

// MARK: - Client

/// The phone's client for the account project routes. Same shape as
/// `AccountDirectoryClient.fetchMachines`: one bearer, a correlation id, a
/// 12-second timeout, one retry after a 401 with a refreshed token.
struct AccountProjectsClient {
  enum ListError: Error, Equatable {
    /// The directory has no project list (an older server).
    case unsupported
    case unauthorized
    case server(Int)
    case transport
    case unreadable
  }

  var session: URLSession = .adeAccount

  func list(
    baseURL: URL,
    token: String,
    since: Int?,
    refreshToken: (() async -> String?)? = nil
  ) async throws -> AccountProjectListResponse {
    let correlationID = UUID().uuidString.lowercased()
    var components = URLComponents(
      url: baseURL.appendingPathComponent("account/projects"),
      resolvingAgainstBaseURL: false
    )
    var query = [URLQueryItem(name: "hosted", value: "1")]
    if let since { query.append(URLQueryItem(name: "since", value: String(since))) }
    components?.queryItems = query
    guard let url = components?.url else { throw ListError.transport }

    func send(_ accessToken: String) async throws -> (Data, HTTPURLResponse) {
      var request = URLRequest(url: url)
      request.httpMethod = "GET"
      request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      request.setValue(correlationID, forHTTPHeaderField: "X-ADE-Correlation-ID")
      request.timeoutInterval = 12
      request.cachePolicy = .reloadIgnoringLocalCacheData
      let data: Data
      let response: URLResponse
      do {
        (data, response) = try await session.data(for: request)
      } catch {
        throw ListError.transport
      }
      guard let http = response as? HTTPURLResponse else { throw ListError.transport }
      return (data, http)
    }

    var (data, http) = try await send(token)
    if http.statusCode == 401,
       let refreshToken,
       let refreshed = await refreshToken()?.trimmingCharacters(in: .whitespacesAndNewlines),
       !refreshed.isEmpty {
      (data, http) = try await send(refreshed)
    }
    switch http.statusCode {
    case 200:
      do {
        return try JSONDecoder().decode(AccountProjectListResponse.self, from: data)
      } catch {
        throw ListError.unreadable
      }
    case 401, 403:
      throw ListError.unauthorized
    case 404:
      // The list route never answers 404 for a signed-in caller; a 404 is a
      // directory from before the account project list.
      throw ListError.unsupported
    default:
      throw ListError.server(http.statusCode)
    }
  }

  private struct ChangesAnswer: Decodable { let cursor: Int }

  /// Waits (up to 45 s on the server) for a change after `since` and answers
  /// the account's cursor. A connection failure keeps its `URLError`.
  func changes(
    baseURL: URL, token: String, since: Int, refreshToken: () async -> String?
  ) async throws -> Int {
    let url = baseURL.appendingPathComponent("account/projects/changes")
      .appending(queryItems: [URLQueryItem(name: "since", value: String(since))])
    func send(_ accessToken: String) async throws -> (Data, Int) {
      var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 55)
      request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse else { throw ListError.transport }
      return (data, http.statusCode)
    }
    var (data, status) = try await send(token)
    if status == 401, let fresh = await refreshToken() {
      (data, status) = try await send(fresh)
    }
    switch status {
    case 200:
      guard let answer = try? JSONDecoder().decode(ChangesAnswer.self, from: data) else { throw ListError.unreadable }
      return answer.cursor
    case 401: throw ListError.unauthorized
    case 404: throw ListError.unsupported
    default: throw ListError.server(status)
    }
  }

  /// A change the account refused or could not make, with the server's own
  /// sentence when it sent one.
  struct ChangeError: Error, Equatable {
    let status: Int?
    let message: String
    /// The request may have reached the account and the answer was lost or
    /// unreadable: the change may have happened.
    var unconfirmed: Bool = false
    var code: String? = nil
    var manageUrl: String? = nil
    var githubNewUrl: String? = nil
    var fallback: String? = nil
  }

  func setIcon(baseURL: URL, token: String, id: String, url: String,
               refreshToken: @escaping () async -> String?) async throws -> AccountProjectRemoveResponse {
    try await change(
      url: baseURL.appendingPathComponent("account/projects").appendingPathComponent(id).appendingPathComponent("metadata"),
      body: try JSONSerialization.data(withJSONObject: ["iconSource": "custom", "iconDataUrl": url]),
      token: token, refreshToken: refreshToken
    )
  }

  struct PublishedProject: Decodable {
    let result: MobilePublishProjectResult
    let project: AccountProject
    let cursor: Int

    init(from decoder: Decoder) throws {
      result = try MobilePublishProjectResult(from: decoder)
      let change = try AccountProjectRemoveResponse(from: decoder)
      project = change.project
      cursor = change.cursor
    }
  }

  func publishDirect(baseURL: URL, token: String, projectId: String, owner: String?, name: String,
                     description: String?, isPrivate: Bool, existingEmptyRepo: Bool = false,
                     refreshToken: @escaping () async -> String?) async throws -> PublishedProject {
    guard projectId.range(of: #"^ap_[0-9a-f]{32}$"#, options: .regularExpression) != nil else {
      throw ChangeError(status: nil, message: "Refresh this project before publishing.")
    }
    var fields: [String: Any] = ["name": name, "isPrivate": isPrivate]
    if let owner, !owner.isEmpty { fields["owner"] = owner }
    if let description { fields["description"] = description }
    if existingEmptyRepo { fields["existingEmptyRepo"] = true }
    let answer: PublishedProject = try await change(
      url: baseURL.appendingPathComponent("account/projects").appendingPathComponent(projectId).appendingPathComponent("publish-direct"),
      body: try JSONSerialization.data(withJSONObject: fields), token: token, refreshToken: refreshToken, timeout: 120
    )
    guard answer.project.id == projectId, answer.project.isGitHub, answer.result.state == "pushed" else {
      throw ChangeError(status: nil, message: "Refresh your projects to check whether publishing finished.", unconfirmed: true)
    }
    return answer
  }

  /// The same `requestId` again answers with the project the first request made.
  func createHosted(baseURL: URL, token: String, name: String, requestId: String? = nil,
                    refreshToken: @escaping () async -> String?) async throws -> AccountProjectRemoveResponse {
    var fields: [String: Any] = ["name": name, "initialSeed": true]
    if let requestId { fields["requestId"] = requestId }
    return try await change(url: baseURL.appendingPathComponent("account/projects/hosted"),
      body: try JSONSerialization.data(withJSONObject: fields),
      token: token, refreshToken: refreshToken)
  }

  func add(baseURL: URL, token: String, identity: AccountProjectIdentity,
           refreshToken: (() async -> String?)? = nil) async throws -> AccountProjectAddResponse {
    try await change(
      url: baseURL.appendingPathComponent("account/projects"),
      body: try JSONEncoder().encode(identity),
      token: token,
      refreshToken: refreshToken
    )
  }

  func remove(baseURL: URL, token: String, projectId: String, confirmHostedDeletion: Bool = false,
              refreshToken: (() async -> String?)? = nil) async throws -> AccountProjectRemoveResponse {
    try await change(
      url: baseURL.appendingPathComponent("account/projects").appendingPathComponent(projectId).appendingPathComponent("remove"),
      body: confirmHostedDeletion ? Data(#"{"confirmHostedDeletion":true}"#.utf8) : Data("{}".utf8),
      token: token,
      refreshToken: refreshToken
    )
  }

  private func change<Response: Decodable>(
    url: URL,
    body: Data,
    token: String,
    refreshToken: (() async -> String?)?,
    timeout: TimeInterval = 12
  ) async throws -> Response {
    let correlationID = UUID().uuidString.lowercased()
    func send(_ accessToken: String) async throws -> (Data, HTTPURLResponse) {
      var request = URLRequest(url: url)
      request.httpMethod = "POST"
      request.httpBody = body
      request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      request.setValue(correlationID, forHTTPHeaderField: "X-ADE-Correlation-ID")
      request.timeoutInterval = timeout
      do {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
          throw ChangeError(status: nil, message: "\(Brand.name) can't reach your account right now. Try again.", unconfirmed: true)
        }
        return (data, http)
      } catch let error as ChangeError {
        throw error
      } catch {
        throw ChangeError(status: nil, message: "\(Brand.name) can't reach your account right now. Try again.", unconfirmed: true)
      }
    }
    var (data, http) = try await send(token)
    if http.statusCode == 401,
       let refreshToken,
       let refreshed = await refreshToken()?.trimmingCharacters(in: .whitespacesAndNewlines),
       !refreshed.isEmpty {
      (data, http) = try await send(refreshed)
    }
    guard (200..<300).contains(http.statusCode) else {
      let failure = (try? JSONDecoder().decode(AccountProjectChangeFailure.self, from: data))?.error
      // Only a refused sign-in asks for a new one. Every other refusal says
      // what the server said: a 403 can ask for GitHub or a card.
      let signedOut = http.statusCode == 401 || failure?.code == "unauthorized"
      let guidance = failure?.manageUrl.map { " " + $0 } ?? ""
      throw ChangeError(
        status: http.statusCode,
        message: signedOut
          ? "Sign in to \(Brand.name) again, then try again."
          : (failure?.message ?? "Your \(Brand.name) account could not make that change. Try again.") + guidance,
        // A server error can come after the change was saved, or from a proxy
        // in front of the account: the change may have happened.
        unconfirmed: http.statusCode >= 500,
        code: failure?.code,
        manageUrl: failure?.manageUrl,
        githubNewUrl: failure?.githubNewUrl,
        fallback: failure?.fallback
      )
    }
    do {
      return try JSONDecoder().decode(Response.self, from: data)
    } catch {
      throw ChangeError(status: http.statusCode, message: "Your \(Brand.name) account sent an answer \(Brand.name) can't read.", unconfirmed: true)
    }
  }
}

// MARK: - Retry

/// When the wait for changes asks again after a failure, when it stops, and
/// when a list read may start it again.
///
/// One 401 does not stop it, even with a new token: iOS sends a wait that a
/// suspend cut off again on resume, and by then its one-minute token expired.
/// `refusalsToStop` refused waits with no answer from the account between them
/// mean that the sign-in is gone.
struct AccountChangesRetry {
  /// What a wait asked, and as whom.
  struct Wait: Equatable {
    let authorization: AccountPairingAuthorization
    let cursor: Int
  }

  struct Step: Equatable {
    /// Nil: the wait stops.
    let pause: TimeInterval?
    let isReported: Bool
  }

  private static let refusalsToStop = 3
  private static let backoff: [TimeInterval] = [15, 30, 60, 120, 300]
  /// Failures in a row before a passing one (a slow server) is reported.
  private static let failuresToReport = 3

  private var failures = 0
  /// Waits that ended in a 401, also when no new token came. Other failures do
  /// not start the count again, so a refused sign-in on a bad connection stops.
  private var refusals = 0
  /// The wait that would fail the same way again. Never a refused one: the next
  /// list read that succeeds proves the sign-in.
  private var stopped: Wait?

  /// A list read succeeded, so the account accepts the sign-in. False when
  /// `wait` would only fail again.
  mutating func mayStart(_ wait: Wait) -> Bool {
    refusals = 0
    guard stopped != wait else { return false }
    stopped = nil
    return true
  }

  /// `inBackground`: short wakes and suspends take turns there, so a refusal says
  /// nothing. It does not count, and the store asks again only in the open app.
  mutating func step(after error: Error, of wait: Wait?, inBackground: Bool) -> Step {
    let failure = error as? AccountProjectsClient.ListError
    let stops: Bool
    switch failure {
    case .unauthorized:
      if inBackground { return Step(pause: Self.backoff[0], isReported: false) }
      refusals += 1
      let stops = refusals >= Self.refusalsToStop
      return Step(pause: stops ? nil : Self.backoff[refusals - 1], isReported: stops)
    // The same wait would fail the same way again: only a new sign-in or a
    // changed list is worth another one.
    case .unsupported, .unreadable: stops = true
    case .server(let status): stops = (400..<500).contains(status) && ![408, 425, 429].contains(status)
    case .transport, nil: stops = false
    }
    failures += 1
    if stops { stopped = wait }
    let isExpected = failure == .unsupported || failure == .transport
    return Step(
      pause: stops ? nil : Self.backoff[min(failures, Self.backoff.count) - 1],
      isReported: !isExpected && (stops || failures == Self.failuresToReport)
    )
  }
}

// MARK: - Store

/// The signed-in account's project list, with an offline cache per account.
/// `AccountService` activates it on sign-in and clears it on sign-out; the
/// Hub reads it.
@MainActor
final class AccountProjectStore: ObservableObject {
  static let shared = AccountProjectStore()

  enum Phase: Equatable {
    /// No account is signed in.
    case inactive
    /// No directory URL in this build.
    case unconfigured
    /// The first read for this account is running and nothing is cached.
    case loading
    case ready
    /// The last read failed. The cached list (if any) is still shown.
    case offline
    /// The directory has no project list. The Hub works from the machines.
    case unsupported
  }

  /// Least time between two reads that an event (not the user) starts.
  static let eventRefreshFloor: TimeInterval = 60
  /// Least time between two reads that a return to the foreground starts.
  static let foregroundRefreshFloor: TimeInterval = 10
  /// An older server is asked again at most this often.
  static let unsupportedRetryFloor: TimeInterval = 60 * 60
  private static let failureFloors: [TimeInterval] = [5, 10, 20, 40, 80, 160, 300]
  /// Icons larger than this are not cached: 500 projects must stay small.
  private static let maxCachedIconBytes = 24 * 1024

  @Published private(set) var phase: Phase = .inactive
  @Published private(set) var liveProjects: [AccountProject] = []
  @Published private(set) var removedProjects: [AccountProject] = []
  /// Merged project id -> the live project it now is (`AccountProjectListState.mergedTargets`).
  @Published private(set) var mergedTargets: [String: String] = [:]
  @Published private(set) var display: [String: AccountProjectDisplay] = [:]
  /// When a read last succeeded (from the cache on launch). Nil = never.
  @Published private(set) var lastSuccessAt: Date?
  /// When the last successful read of this session started. A caller that
  /// needs a list newer than some moment compares against this, not
  /// `lastSuccessAt`: a read that started earlier can end later.
  private(set) var lastSuccessStartedAt: Date?
  /// Bumps on every change the Hub must rebuild for.
  @Published private(set) var revision = 0

  private var userId: String?
  /// The account whose list the store holds, also while the phone waits for
  /// Clerk to restore the session (`activate(userId:beforeSession:)`).
  var activeUserId: String? { userId }
  private var state = AccountProjectListState()
  /// Every row the phone holds, removed and merged rows included.
  var listState: AccountProjectListState { state }
  private var lastAttemptAt: Date?
  private var failureCount = 0
  /// Activated from the device owner before Clerk restored the session.
  private var awaitingSession = false
  private var inFlight: Task<Void, Never>?
  /// The one wait for changes (`watchChanges`), with the number that tells it
  /// from a wait it replaced.
  private var changes: Task<Void, Never>?
  private var changesGeneration = 0
  /// The wait sleeps after a failure. A list read that succeeds ends the sleep.
  private var changesBackingOff = false
  private var changesRetry = AccountChangesRetry()
  /// Rows this phone added or removed, with the list cursor after each
  /// change. A read that answers an older cursor started before the change,
  /// so the row stays as the change left it until a read includes it.
  private var pendingChanges: [String: (row: AccountProject, cursor: Int)] = [:]
  /// Repository identities a "this repository is new" read already asked
  /// about, so one unpublished folder does not cause a read on every rebuild.
  private var askedUnknownIdentities = Set<String>()
  private let client = AccountProjectsClient()
  /// The request id of each private project whose create has no final answer
  /// yet, by account and name. It outlives the sheet, so opening the sheet
  /// again cannot make a second project. Sign-out drops it.
  private var hostedRequestIds: [String: String] = [:]
  /// Repositories the phone began to make on GitHub that are not on the
  /// account yet, by account, owner and name. Sign-out drops them.
  @Published private var unfinishedRepositories: [String: UnfinishedRepository] = [:]
  /// Cache writes and deletes run in order, off the main thread.
  private nonisolated static let cacheQueue = DispatchQueue(label: "com.ade.ios.account-projects-cache", qos: .utility)
  /// The list this launch opens with, by account (`preloadCache`).
  private let launchRead = LaunchRead<
    (state: AccountProjectListState, display: [String: AccountProjectDisplay], fetchedAt: Date?)
  >()
  private let fileManager = FileManager.default

  /// The cache holds at least one read, so the Hub has a list to show.
  var hasList: Bool { lastSuccessAt != nil }

  /// The Hub lists the account's projects (signed in, and the server has the list).
  var governsHub: Bool {
    switch phase {
    case .loading, .ready, .offline: return true
    case .inactive, .unconfigured, .unsupported: return false
    }
  }

  /// The account `userId` signed in (a cached session at launch, a sign-in,
  /// or an account switch). Loads that account's cache at once, so a first
  /// frame offline already shows its projects.
  ///
  /// `beforeSession`: the phone's owner, at launch, before Clerk restored the
  /// session. A read cannot run yet, so the first activation with the
  /// session restored reads at once instead of waiting out a failure floor.
  func activate(userId: String, beforeSession: Bool = false) {
    guard self.userId != userId else {
      if awaitingSession, !beforeSession {
        awaitingSession = false
        lastAttemptAt = nil
        refreshIfStale()
      }
      return
    }
    awaitingSession = beforeSession
    stopWatchingChanges()
    inFlight?.cancel()
    inFlight = nil
    lastSuccessStartedAt = nil
    pendingChanges = [:]
    self.userId = userId
    lastAttemptAt = nil
    failureCount = 0
    askedUnknownIdentities = []
    machineKeysReadFor = []
    guard AccountConfig.directoryBaseURL != nil else {
      publish(state: AccountProjectListState(), display: [:], lastSuccessAt: nil, phase: .unconfigured)
      return
    }
    if let cached = readCache(userId: userId) {
      publish(state: cached.state, display: cached.display, lastSuccessAt: cached.fetchedAt, phase: .ready)
    } else {
      publish(state: AccountProjectListState(), display: [:], lastSuccessAt: nil, phase: .loading)
    }
  }

  /// The account signed out. An owner's explicit sign-out deletes that
  /// account's cache, with its chat logs; a switch keeps the cache of the
  /// account that left.
  func deactivate(deletingCacheOf ownerId: String?) {
    awaitingSession = false
    stopWatchingChanges()
    inFlight?.cancel()
    inFlight = nil
    lastSuccessStartedAt = nil
    pendingChanges = [:]
    hostedRequestIds = [:]
    unfinishedRepositories = [:]
    launchRead.drop()
    if let ownerId { deleteCache(userId: ownerId) }
    userId = nil
    lastAttemptAt = nil
    failureCount = 0
    askedUnknownIdentities = []
    machineKeysReadFor = []
    publish(state: AccountProjectListState(), display: [:], lastSuccessAt: nil, phase: .inactive)
  }

  /// Reads the list when an event asks for it and the floor allows: 60 s
  /// after the last read, longer after failures, an hour for an old server.
  func refreshIfStale() {
    refreshIfStale(readyFloor: Self.eventRefreshFloor)
  }

  /// The app came back to the foreground: read the changes since the cursor
  /// (one small request that answers an empty list when nothing changed), so
  /// a project removed or added elsewhere shows at once. A quick switch away
  /// and back within a few seconds does not read twice.
  func refreshOnForeground() {
    refreshIfStale(readyFloor: Self.foregroundRefreshFloor)
  }

  /// True when a read starts.
  @discardableResult
  private func refreshIfStale(readyFloor: TimeInterval) -> Bool {
    guard userId != nil else { return false }
    let floor: TimeInterval
    switch phase {
    case .unsupported: floor = Self.unsupportedRetryFloor
    case .offline: floor = Self.failureFloors[min(max(failureCount - 1, 0), Self.failureFloors.count - 1)]
    default: floor = readyFloor
    }
    if let lastAttemptAt, Date().timeIntervalSince(lastAttemptAt) < floor { return false }
    Task { await refresh() }
    return true
  }

  /// A machine shows GitHub repositories the list does not name. Reads once
  /// per new set of names (a brain may have just published them).
  func noteUnknownRepositories(_ identities: Set<String>) {
    guard phase == .ready, !identities.isEmpty else { return }
    let fresh = identities.subtracting(askedUnknownIdentities)
    guard !fresh.isEmpty else { return }
    // A read held back by the floor asks again on a later Hub pass.
    guard refreshIfStale(readyFloor: Self.eventRefreshFloor) else { return }
    askedUnknownIdentities.formUnion(fresh)
  }

  /// Reads the changes since the cursor now. A read already running is
  /// joined rather than doubled. With `changeCursor` (the cursor after a
  /// change this phone made), a joined read that ends before that cursor
  /// started too early, so one more read follows. With `startingNow`, a
  /// read that was already running never counts: one starts after it.
  func refresh(after changeCursor: Int? = nil, startingNow: Bool = false) async {
    while let running = inFlight {
      await running.value
      if inFlight == running { inFlight = nil }
      if startingNow { continue }
      guard let changeCursor, (state.cursor ?? Int.min) < changeCursor else { return }
    }
    let task = Task { await self.performRefresh() }
    inFlight = task
    await task.value
    if inFlight == task { inFlight = nil }
  }

  /// Remembers icons that live machines showed, for when no machine is
  /// reachable. Writes the cache only when something changed.
  func recordDisplay(_ entries: [String: AccountProjectDisplay]) {
    guard userId != nil else { return }
    var next = display
    for (id, entry) in entries where state.rows[id]?.isLive == true && state.rows[id]?.iconSource == nil {
      var stored = entry
      if let icon = stored.iconDataUrl, icon.utf8.count > Self.maxCachedIconBytes { stored.iconDataUrl = next[id]?.iconDataUrl }
      next[id] = stored
    }
    guard next != display else { return }
    display = next
    revision &+= 1
#if DEBUG
    if isPreviewSeeded { return }
#endif
    writeCache()
  }

  /// Least time between two waits that answered "nothing changed".
  private static let changesQuietFloor: TimeInterval = 5

  private func stopWatchingChanges() {
    changes?.cancel()
    changes = nil
    changesGeneration &+= 1
    changesBackingOff = false
    changesRetry = AccountChangesRetry()
  }

  /// Returns when the app is not in the background, or when the task is cancelled.
  private static func appIsOpen() async {
    guard UIApplication.shared.applicationState == .background else { return }
    let opened = NotificationCenter.default.notifications(named: UIApplication.didBecomeActiveNotification).map { _ in }
    for await _ in opened { return }
  }

  // A cursor notification contains no project data. Fetch the authenticated
  // delta, just as on foreground, and stop on an account change. Every list
  // read that succeeds calls this, so a wait that ended starts again there.
  private func watchChanges(baseURL: URL, authorization: AccountPairingAuthorization) {
    guard let listed = state.cursor,
          changesRetry.mayStart(.init(authorization: authorization, cursor: listed)) else { return }
    if changes != nil {
      guard changesBackingOff else { return }
      changes?.cancel()
    }
    changesBackingOff = false
    changesGeneration &+= 1
    let generation = changesGeneration
    let owner = authorization.ownerId
    changes = Task {
      defer { if changesGeneration == generation { changes = nil } }
      while !Task.isCancelled, changesGeneration == generation, userId == owner, let cursor = state.cursor {
        var asked: AccountChangesRetry.Wait?
        do {
          let account = AccountService.shared
          guard let session = await account.pairingSession() else { throw AccountProjectsClient.ListError.transport }
          guard changesGeneration == generation, session.authorization.ownerId == owner else { return }
          asked = .init(authorization: session.authorization, cursor: cursor)
          let startedAt = Date()
          let next = try await client.changes(baseURL: baseURL, token: session.token, since: cursor) {
            try? await account.freshRelaySession(expectedAuthorization: session.authorization).token
          }
          guard !Task.isCancelled, changesGeneration == generation, userId == owner else { return }
          if next != cursor {
            await refresh(after: next)
            // The list read reports its own failure.
            if state.cursor == cursor { throw AccountProjectsClient.ListError.transport }
          } else if Date().timeIntervalSince(startedAt) < Self.changesQuietFloor {
            try await Task.sleep(for: .seconds(Self.changesQuietFloor))
          }
          changesRetry = AccountChangesRetry()
        } catch {
          guard !Task.isCancelled, changesGeneration == generation, userId == owner else { return }
          let step = changesRetry.step(
            after: error, of: asked, inBackground: UIApplication.shared.applicationState == .background
          )
          if step.isReported {
            var context = ["area": "account-projects-watch", "category": step.pause == nil ? "stopped" : "retrying"]
            if case .server(let status)? = error as? AccountProjectsClient.ListError { context["status"] = String(status) }
            CrashReporting.capture(error, context: context, withText: false)
          }
          guard let pause = step.pause else { return }
          changesBackingOff = true
          try? await Task.sleep(for: .seconds(pause))
          await Self.appIsOpen()
          guard changesGeneration == generation else { return }
          changesBackingOff = false
        }
      }
    }
  }

  private func performRefresh() async {
#if DEBUG
    // A fixture screen keeps its seeded list and never reaches Clerk.
    if isPreviewSeeded { return }
#endif
    guard let requestedUserId = userId else { return }
    guard let baseURL = AccountConfig.directoryBaseURL else {
      phase = .unconfigured
      return
    }
    let startedAt = Date()
    lastAttemptAt = startedAt
    let account = AccountService.shared
    guard let session = await account.pairingSession(),
          session.authorization.ownerId == requestedUserId,
          userId == requestedUserId else {
      if userId == requestedUserId { recordFailure() }
      return
    }
    do {
      let response = try await client.list(
        baseURL: baseURL,
        token: session.token,
        since: state.cursor,
        refreshToken: {
          guard account.isPairingCommitAuthorized(session.authorization) else { return nil }
          return try? await account.freshRelaySession(expectedAuthorization: session.authorization).token
        }
      )
      // An account switch while the read ran: the answer is the old account's.
      guard userId == requestedUserId, account.isPairingCommitAuthorized(session.authorization) else { return }
      failureCount = 0
      var next = state.applying(response)
      for (id, change) in pendingChanges {
        if response.cursor < change.cursor {
          next.put(change.row, previous: next.rows[id])
        } else {
          pendingChanges[id] = nil
        }
      }
      let changed = next != state || phase != .ready
      lastSuccessStartedAt = startedAt
      publish(state: next, display: display, lastSuccessAt: Date(), phase: .ready)
      watchChanges(baseURL: baseURL, authorization: session.authorization)
      // An unchanged list (most foreground reads) writes nothing: the cache
      // only needs a time to say it holds a list.
      guard changed else { return }
      accountProjectsLog.info(
        "account_projects.read rows=\(response.projects.count, privacy: .public) reset=\(response.reset, privacy: .public) live=\(self.liveProjects.count, privacy: .public)"
      )
      writeCache()
    } catch let error as AccountProjectsClient.ListError {
      guard userId == requestedUserId else { return }
      if error == .unsupported {
        accountProjectsLog.notice("account_projects.unsupported")
        publish(state: state, display: display, lastSuccessAt: lastSuccessAt, phase: .unsupported)
        return
      }
      accountProjectsLog.notice("account_projects.read_failed error=\(String(describing: error), privacy: .public)")
      if case .server(let status) = error, status >= 500 {
        CrashReporting.breadcrumb("account-projects", message: "list read failed", data: ["status": String(status)])
      }
      if error == .unreadable {
        CrashReporting.capture(error, context: ["area": "account-projects-list"])
      }
      recordFailure()
    } catch {
      guard userId == requestedUserId else { return }
      recordFailure()
    }
  }

  /// Show the saved icon immediately. Only a delta read advances the cursor.
  func setIcon(projectId: String, png: Data) async throws {
    let url = "data:image/png;base64," + png.base64EncodedString()
    guard state.rows[projectId]?.isLive == true, url.utf8.count <= 24 * 1024 else {
      throw AccountProjectsClient.ChangeError(status: nil, message: "Could not save this project icon.")
    }
    let response = try await performChange { client, baseURL, token, refresh in
      try await client.setIcon(baseURL: baseURL, token: token, id: projectId, url: url, refreshToken: refresh)
    }
    applyChanged(response.project, cursor: response.cursor)
    Task { await refresh(after: response.cursor) }
  }

  @discardableResult
  func publishDirect(projectId: String, owner: String? = nil, name: String, description: String? = nil,
                     isPrivate: Bool, existingEmptyRepo: Bool = false) async throws -> MobilePublishProjectResult {
    let response = try await performChange { client, baseURL, token, refresh in
      try await client.publishDirect(baseURL: baseURL, token: token, projectId: projectId, owner: owner,
                                     name: name, description: description, isPrivate: isPrivate,
                                     existingEmptyRepo: existingEmptyRepo, refreshToken: refresh)
    }
    applyChanged(response.project, cursor: response.cursor)
    Task { await refresh(after: response.cursor) }
    return response.result
  }

  func createHosted(name: String, requestId: String? = nil) async throws -> AccountProject {
    let response = try await performChange { client, baseURL, token, refresh in
      try await client.createHosted(baseURL: baseURL, token: token, name: name, requestId: requestId, refreshToken: refresh)
    }
    applyChanged(response.project, cursor: response.cursor)
    Task { await refresh(after: response.cursor) }
    return response.project
  }

  /// Makes a private project once per name: a try after a lost answer sends
  /// the first try's id, so the server answers with the project it made. The
  /// id goes when the server gave a final answer.
  func createHostedOnce(name: String) async throws -> AccountProject {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping
    let key = "\(userId ?? "")\n\(trimmed)"
    let requestId = hostedRequestIds[key] ?? UUID().uuidString
    hostedRequestIds[key] = requestId
    do {
      let project = try await createHosted(name: trimmed, requestId: requestId)
      hostedRequestIds[key] = nil
      return project
    } catch {
      // A sign-in, timeout or rate refusal says nothing about an earlier try.
      if let status = (error as? AccountProjectsClient.ChangeError)?.status,
         (400..<500).contains(status), ![401, 408, 429].contains(status) {
        hostedRequestIds[key] = nil
      }
      throw error
    }
  }

  /// Where making a GitHub repository stopped.
  enum UnfinishedRepository: Equatable {
    /// GitHub's answer was lost: it may exist.
    case unconfirmed
    /// Unconfirmed, then GitHub did not show it: the person may create it.
    case notFound
    /// It exists, but the account does not list it yet.
    case created(GitHubDirectClient.CreatedProjectRepository)
  }

  func unfinishedRepository(owner: String, name: String) -> UnfinishedRepository? {
    unfinishedRepositories[repositoryKey(owner: owner, name: name)]
  }

  /// `account`: who was signed in when the work began. A result that arrives
  /// after a sign-out or a switch is not the next account's.
  func setUnfinishedRepository(_ next: UnfinishedRepository?, owner: String, name: String, account: String?) {
    guard let account, account == userId else { return }
    unfinishedRepositories[repositoryKey(owner: owner, name: name)] = next
  }

  private func repositoryKey(owner: String, name: String) -> String {
    "\(userId ?? "")\n\(owner)/\(name)".lowercased()
  }

  func add(_ identity: AccountProjectIdentity) async throws -> AccountProjectAddResponse {
    let response = try await performChange { client, baseURL, token, refresh in
      try await client.add(baseURL: baseURL, token: token, identity: identity, refreshToken: refresh)
    }
    applyChanged(response.project, cursor: response.cursor)
    accountProjectsLog.info("account_projects.added created=\(response.created, privacy: .public) revived=\(response.revived, privacy: .public)")
    Task { await refresh(after: response.cursor) }
    return response
  }

  /// Removes a project from the account. The Hub hides it at once; the
  /// folders on the computers stay.
  func remove(projectId: String, confirmHostedDeletion: Bool) async throws {
    let response = try await performChange { client, baseURL, token, refresh in
      try await client.remove(baseURL: baseURL, token: token, projectId: projectId,
                              confirmHostedDeletion: confirmHostedDeletion, refreshToken: refresh)
    }
    applyChanged(response.project, cursor: response.cursor)
    accountProjectsLog.info("account_projects.removed")
    Task { await refresh(after: response.cursor) }
  }

  private func performChange<Response>(
    _ call: (AccountProjectsClient, URL, String, @escaping () async -> String?) async throws -> Response
  ) async throws -> Response {
    guard let requestedUserId = userId, let baseURL = AccountConfig.directoryBaseURL else {
      throw AccountProjectsClient.ChangeError(status: nil, message: "Sign in to \(Brand.name) to change your projects.")
    }
    let account = AccountService.shared
    guard let session = await account.pairingSession(),
          session.authorization.ownerId == requestedUserId,
          userId == requestedUserId else {
      throw AccountProjectsClient.ChangeError(status: nil, message: "Sign in to \(Brand.name) again, then try again.")
    }
    let response = try await call(client, baseURL, session.token) {
      guard account.isPairingCommitAuthorized(session.authorization) else { return nil }
      return try? await account.freshRelaySession(expectedAuthorization: session.authorization).token
    }
    // An account switch while the call ran: the answer is the old account's.
    guard userId == requestedUserId, account.isPairingCommitAuthorized(session.authorization) else {
      throw AccountProjectsClient.ChangeError(status: nil, message: "You switched accounts. Try again.")
    }
    return response
  }

  private func applyChanged(_ project: AccountProject, cursor: Int) {
    // A list read or an earlier change already holds this change or a later
    // one: an older answer must not undo it.
    if let applied = state.cursor, applied >= cursor { return }
    if let pending = pendingChanges[project.id], pending.cursor >= cursor { return }
    pendingChanges[project.id] = (project, cursor)
    var next = state
    next.put(project, previous: state.rows[project.id])
    publish(state: next, display: display, lastSuccessAt: lastSuccessAt, phase: phase == .loading ? .ready : phase)
#if DEBUG
    if isPreviewSeeded { return }
#endif
    writeCache()
  }

  private func recordFailure() {
    failureCount += 1
    publish(state: state, display: display, lastSuccessAt: lastSuccessAt, phase: .offline)
  }

  private func publish(
    state next: AccountProjectListState,
    display nextDisplay: [String: AccountProjectDisplay],
    lastSuccessAt nextSuccess: Date?,
    phase nextPhase: Phase
  ) {
    let rowsChanged = next.rows != state.rows
    state = next
    if rowsChanged {
      liveProjects = next.liveProjects
      removedProjects = next.removedProjects
      mergedTargets = next.mergedTargets
      readMachinesForUnknownCopies()
    }
    let fallback = nextDisplay.filter { next.rows[$0.key]?.isLive == true && next.rows[$0.key]?.iconSource == nil }
    if fallback != display { display = fallback }
    if nextSuccess != lastSuccessAt { lastSuccessAt = nextSuccess }
    let phaseChanged = phase != nextPhase
    if phaseChanged { phase = nextPhase }
    if rowsChanged || phaseChanged { revision &+= 1 }
  }

  /// Account machine keys a copy named before the account's machine list had them.
  private var machineKeysReadFor: Set<String> = []

  /// A copy on a computer the account's machine list does not have yet (a lane
  /// just started on ADE Cloud from another computer): read the list once for
  /// it, so the phone can pair and show that computer. Runs when the rows
  /// change and again when the machine list loads, so a copy that arrived
  /// before the first machine read is not missed.
  func readMachinesForUnknownCopies() {
    let account = AccountService.shared
    guard account.machinesState == .loaded else { return }
    let known = Set(account.machines.map { $0.machineKey.lowercased() })
    let unknown = Set(liveProjects.flatMap(\.copies).map { $0.machineKey.lowercased() })
      .subtracting(known)
      .subtracting(machineKeysReadFor)
    guard !unknown.isEmpty else { return }
    machineKeysReadFor.formUnion(unknown)
    Task { await account.loadMachines() }
  }

  // MARK: Cache file

  private struct CacheFile: Codable {
    var version: Int
    var userId: String
    var fetchedAt: Date?
    var state: AccountProjectListState
    var display: [String: AccountProjectDisplay]
  }

  private func cacheURL(userId: String) -> URL? {
    guard let support = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
    let digest = SHA256.hash(data: Data(userId.utf8)).map { String(format: "%02x", $0) }.joined()
    return support
      .appendingPathComponent("ADE", isDirectory: true)
      .appendingPathComponent("account-projects", isDirectory: true)
      .appendingPathComponent("\(digest.prefix(16)).json")
  }

  /// A launch reads the list ahead of `activate`, off the main thread. Shows
  /// and changes nothing.
  func preloadCache(userId: String) {
    guard AccountConfig.directoryBaseURL != nil, let url = cacheURL(userId: userId) else { return }
    launchRead.start(userId) {
      (try? Data(contentsOf: url)).flatMap { AccountProjectStore.decodeCache($0, userId: userId) }
    }
  }

  private func readCache(userId: String) -> (state: AccountProjectListState, display: [String: AccountProjectDisplay], fetchedAt: Date?)? {
    if let preloaded = launchRead.take(userId) { return preloaded }
    guard let url = cacheURL(userId: userId),
          let data = try? Data(contentsOf: url) else { return nil }
    guard let cached = Self.decodeCache(data, userId: userId) else {
      accountProjectsLog.notice("account_projects.cache_unreadable")
      try? fileManager.removeItem(at: url)
      return nil
    }
    return cached
  }

  /// A version 1 file is from before the projects DAEX hosts. Its rows still
  /// show offline; without its cursor the next read gets the whole list.
  nonisolated static func decodeCache(
    _ data: Data,
    userId: String
  ) -> (state: AccountProjectListState, display: [String: AccountProjectDisplay], fetchedAt: Date?)? {
    guard var file = try? JSONDecoder().decode(CacheFile.self, from: data),
          (1...2).contains(file.version), file.userId == userId else { return nil }
    if file.version == 1 { file.state.cursor = nil }
    return (file.state, file.display, file.fetchedAt)
  }

  private func writeCache() {
    guard let userId, let url = cacheURL(userId: userId) else { return }
    let file = CacheFile(version: 2, userId: userId, fetchedAt: lastSuccessAt, state: state, display: display)
    Self.cacheQueue.async {
      do {
        let data = try JSONEncoder().encode(file)
        try FileManager.default.createDirectory(
          at: url.deletingLastPathComponent(),
          withIntermediateDirectories: true
        )
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      } catch {
        accountProjectsLog.error("account_projects.cache_write_failed")
      }
    }
  }

  private func deleteCache(userId: String) {
    guard let url = cacheURL(userId: userId) else { return }
    // On the write queue, so a write already queued cannot bring it back.
    Self.cacheQueue.async { try? FileManager.default.removeItem(at: url) }
  }

#if DEBUG
  private var isPreviewSeeded = false

  /// A fixture screen's list. Nothing is read or written.
  func seedPreview(projects: [AccountProject], display: [String: AccountProjectDisplay], phase: Phase, lastSuccessAt: Date?) {
    isPreviewSeeded = true
    userId = "preview"
    var seeded = AccountProjectListState(cursor: 1)
    for project in projects { seeded.rows[project.id] = project }
    publish(state: seeded, display: display, lastSuccessAt: lastSuccessAt, phase: phase)
  }
#endif
}
