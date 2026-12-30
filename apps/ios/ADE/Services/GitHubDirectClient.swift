import Foundation
import os

private let githubDirectLog = Logger(subsystem: "com.ade.ios", category: "github-direct")

// Direct GitHub reads with the ADE account's GitHub App sign-in, with no ADE
// computer in between: the PRs of a project whose computers are all offline,
// and the repository list of Add project. A Swift port of the read paths of
// `apps/desktop/src/shared/github/directClient.ts`, with the same rules:
//
// - ETag per URL, in memory (200 pages, least recently used goes first). Every
//   GET sends `If-None-Match`; a `304` reuses the stored page, and GitHub does
//   not count a `304` against the rate limit.
// - Pages by `Link: rel="next"` on the API origin only: 5 pages for a list,
//   3 for the reviews, comments and checks of one PR.
// - The rate limit from `x-ratelimit-*`. Below 10 % remaining, background reads
//   (the 60 s refresh) stop until the reset. A `403`/`429` rate limit blocks
//   every read until it ends, with no request.
// - One retry after a `401`, with the token the server answers for the
//   rejected one.
// - A `404` on a repository is refined into the state the person sees (the App
//   is not installed on the owner, or the repository is not in it).
//
// Nothing here logs a token or puts one in an answer.

// MARK: - Shapes

struct GitHubDirectRepoRef: Hashable {
  let owner: String
  let name: String

  /// GitHub's rules for a login and a repository name; anything else never
  /// reaches a path.
  init?(owner: String?, name: String?) {
    let owner = (owner ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let name = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard owner.range(of: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}$", options: .regularExpression) != nil,
          name.range(of: "^[A-Za-z0-9._-]{1,100}$", options: .regularExpression) != nil,
          name != ".", name != ".."
    else { return nil }
    self.owner = owner
    self.name = name
  }

  var fullName: String { "\(owner)/\(name)" }
  var key: String { fullName.lowercased() }
  var webURL: URL? { URL(string: "https://github.com/\(owner)/\(name)") }
}

enum GitHubDirectErrorKind: String, Equatable {
  case notConnected = "not_connected"
  case signInExpired = "sign_in_expired"
  case appNotInstalled = "app_not_installed"
  case rightsNotAccepted = "rights_not_accepted"
  case repoNotReachable = "repo_not_reachable"
  case rateLimited = "rate_limited"
  case githubUnavailable = "github_unavailable"
  case forbidden
  case notFound = "not_found"
  case invalidRequest = "invalid_request"
}

struct GitHubDirectError: Error, Equatable {
  var kind: GitHubDirectErrorKind
  var retryAt: Date? = nil
  var owner: String? = nil
  var name: String? = nil
  /// `signed_out`, `unsupported`, `read_only`, `background_paused`, or nil.
  var reason: String? = nil
  var sso = false
  var manageUrl: String? = nil
  var accountType: String? = nil
  /// Raw GitHub error message when GitHub explained a refusal (e.g. 405/422 merge refusal).
  var message: String? = nil
}

struct GitHubDirectPull: Identifiable, Equatable, Hashable {
  let number: Int
  let title: String
  let state: String
  let draft: Bool
  let merged: Bool
  let author: String?
  let authorAvatarUrl: String?
  let headRef: String
  let headSha: String
  let baseRef: String
  let labels: [String]
  let createdAt: String?
  let updatedAt: String?
  let htmlUrl: String?
  var id: Int { number }
}

struct GitHubDirectPullDetail: Equatable {
  let pull: GitHubDirectPull
  let body: String
  let mergeable: Bool?
  let mergeableState: String?
  let additions: Int?
  let deletions: Int?
  let changedFiles: Int?
  let commits: Int?
  let requestedReviewers: [String]
  var nodeId: String? = nil
}

struct GitHubDirectPullMergeState: Equatable {
  let nodeId: String?
  let mergeStateStatus: PrMergeStateStatus?
  let mergeableUnknown: Bool
  let reviewDecision: PrReviewDecisionValue?
  let approvalsCount: Int?
  let requiredApprovals: Int?
  let canBypass: Bool?
  let headSha: String?
  let autoMergeAllowed: Bool
  let autoMergeEnabled: Bool
  let autoMergeMethod: String?
  let allowedMergeMethods: [String]?
  let inMergeQueue: Bool
}

struct GitHubDirectMergePullResult: Equatable {
  let merged: Bool
  let sha: String?
  let message: String?
}

struct GitHubDirectUpdateBranchResult: Equatable {
  let updated: Bool
  let message: String?
}

struct GitHubDirectCheckRun: Equatable, Identifiable {
  let name: String
  let status: String
  let conclusion: String?
  let appName: String?
  let htmlUrl: String?
  var id: String { "\(appName ?? "")/\(name)" }
}

struct GitHubDirectStatusContext: Equatable, Identifiable {
  let context: String
  let state: String
  let description: String?
  let targetUrl: String?
  var id: String { context }
}

struct GitHubDirectChecks: Equatable {
  let runs: [GitHubDirectCheckRun]
  let statuses: [GitHubDirectStatusContext]
  /// `success`, `pending`, `failure`, `error`, or nil with no statuses.
  let combinedState: String?
}

struct GitHubDirectReview: Equatable, Identifiable {
  let id: Int
  let author: String?
  let state: String
  let body: String
  let submittedAt: String?
}

struct GitHubDirectComment: Equatable, Identifiable {
  let id: Int
  /// `issue` (the conversation) or `review` (on a line of the diff).
  let kind: String
  let author: String?
  let body: String
  let createdAt: String?
  let path: String?
  let line: Int?
  let htmlUrl: String?
}

struct GitHubDirectRepository: Equatable, Identifiable {
  let owner: String
  let name: String
  let fullName: String
  let isPrivate: Bool
  let defaultBranch: String?
  let pushedAt: String?
  var id: String { fullName.lowercased() }
}

/// The App on one owner, from `GET /user/installations`.
struct GitHubAppInstallationGrant: Equatable {
  static let requiredPermissions: [String: String] = [
    "metadata": "read",
    "contents": "write",
    "pull_requests": "write",
    "issues": "write",
  ]
  static let notInstalled = GitHubAppInstallationGrant(
    installed: false,
    installationId: nil,
    accountType: nil,
    permissions: [:],
    repositorySelection: nil,
    suspended: false,
    manageUrl: nil
  )

  let installed: Bool
  let installationId: Int?
  let accountType: String?
  let permissions: [String: String]
  let repositorySelection: String?
  let suspended: Bool
  let manageUrl: String?

  /// The required rights the installation does not grant yet.
  var missingPermissions: [String] {
    guard installed, !suspended else { return [] }
    return Self.requiredPermissions.keys.sorted().filter { permission in
      let granted = permissions[permission]
      return Self.requiredPermissions[permission] == "read" ? (granted != "read" && granted != "write") : granted != "write"
    }
  }

  var needsApproval: Bool { !missingPermissions.isEmpty }

  /// The installation on `owner` (case-insensitive). Pure.
  static func forOwner(_ json: Any?, owner: String) -> GitHubAppInstallationGrant {
    guard let installations = (json as? [String: Any])?["installations"] as? [Any] else { return .notInstalled }
    let wanted = owner.lowercased()
    for entry in installations {
      guard let installation = entry as? [String: Any],
            let account = installation["account"] as? [String: Any],
            let login = account["login"] as? String,
            login.lowercased() == wanted else { continue }
      let id = (installation["id"] as? NSNumber)?.intValue
      var permissions: [String: String] = [:]
      for (permission, level) in installation["permissions"] as? [String: Any] ?? [:] {
        guard let level = level as? String else { continue }
        if level == "read" || level == "write" { permissions[permission] = level }
        // GitHub says "admin" for some rights; it includes write.
        else if level == "admin" { permissions[permission] = "write" }
      }
      let type = account["type"] as? String
      let selection = installation["repository_selection"] as? String
      let suspended = (installation["suspended_at"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
      let manageUrl = id.map { id in
        type == "Organization"
          ? "https://github.com/organizations/\(login.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? login)/settings/installations/\(id)"
          : "https://github.com/settings/installations/\(id)"
      }
      return GitHubAppInstallationGrant(
        installed: true,
        installationId: id,
        accountType: type,
        permissions: permissions,
        repositorySelection: selection == "all" || selection == "selected" ? selection : nil,
        suspended: suspended,
        manageUrl: manageUrl
      )
    }
    return .notInstalled
  }
}

enum GitHubAppRepoPermissionCause: String, Equatable {
  case appNotInstalled = "app_not_installed"
  case repoNotSelected = "repo_not_selected"
  case missingPermissions = "missing_permissions"
  case orgApprovalPending = "org_approval_pending"
  case installationSuspended = "installation_suspended"
}

struct GitHubAppRepoPermissionIssue: Equatable, Identifiable {
  let owner: String
  let name: String
  let fullName: String
  let cause: GitHubAppRepoPermissionCause
  let accountType: String?
  let installationId: Int?
  let missingPermissions: [String]
  let fixUrl: String

  var id: String { fullName.lowercased() }
}

struct GitHubDirectRepositoriesDiagnosis: Equatable {
  let checkedCount: Int
  let issues: [GitHubAppRepoPermissionIssue]
  let incomplete: Bool
}

let githubAppInstallURLString = "https://github.com/apps/\(Brand.githubAppSlug)/installations/new"
let githubInstallationsSettingsURLString = "https://github.com/settings/installations"

/// Checks a batch of repositories against the App's installations and, for
/// `repository_selection == "selected"`, its selected-repositories list (which
/// catches both private and public excluded repos). Pure.
func githubDiagnoseRepositoriesAccess(
  repos: [GitHubDirectRepoRef],
  installations: Any?,
  selectedReposByInstallation: [Int: (fullNames: Set<String>, truncated: Bool)],
  installationsTruncated: Bool = false,
  installUrl: String = githubAppInstallURLString,
  manageFallbackUrl: String = githubInstallationsSettingsURLString
) -> GitHubDirectRepositoriesDiagnosis {
  var issues: [GitHubAppRepoPermissionIssue] = []
  var incomplete = false

  for repo in repos {
    let fullName = "\(repo.owner)/\(repo.name)"
    let grant = GitHubAppInstallationGrant.forOwner(installations, owner: repo.owner)
    if !grant.installed {
      if installationsTruncated {
        incomplete = true
        continue
      }
      issues.append(GitHubAppRepoPermissionIssue(
        owner: repo.owner,
        name: repo.name,
        fullName: fullName,
        cause: .appNotInstalled,
        accountType: nil,
        installationId: nil,
        missingPermissions: [],
        fixUrl: installUrl
      ))
      continue
    }
    let manageUrl = grant.manageUrl ?? manageFallbackUrl
    if grant.suspended {
      issues.append(GitHubAppRepoPermissionIssue(
        owner: repo.owner,
        name: repo.name,
        fullName: fullName,
        cause: .installationSuspended,
        accountType: grant.accountType,
        installationId: grant.installationId,
        missingPermissions: [],
        fixUrl: manageUrl
      ))
      continue
    }
    if grant.repositorySelection == "selected", let installationId = grant.installationId {
      let selected = selectedReposByInstallation[installationId]
      let inSelected = selected?.fullNames.contains(fullName.lowercased()) ?? false
      if !inSelected {
        if selected?.truncated == true {
          incomplete = true
        } else {
          issues.append(GitHubAppRepoPermissionIssue(
            owner: repo.owner,
            name: repo.name,
            fullName: fullName,
            cause: .repoNotSelected,
            accountType: grant.accountType,
            installationId: grant.installationId,
            missingPermissions: [],
            fixUrl: manageUrl
          ))
          continue
        }
      }
    }
    let missing = grant.missingPermissions
    if !missing.isEmpty {
      issues.append(GitHubAppRepoPermissionIssue(
        owner: repo.owner,
        name: repo.name,
        fullName: fullName,
        cause: grant.accountType == "Organization" ? .orgApprovalPending : .missingPermissions,
        accountType: grant.accountType,
        installationId: grant.installationId,
        missingPermissions: missing,
        fixUrl: manageUrl
      ))
    }
  }

  return GitHubDirectRepositoriesDiagnosis(checkedCount: repos.count, issues: issues, incomplete: incomplete)
}

/// Which state a repository is in for the person (spec section 5). Pure.
/// Order: no installation (or a public repository read without one), then a
/// suspended or unreachable repository, then rights not accepted.
func githubDiagnoseRepositoryAccess(
  repo: GitHubDirectRepoRef,
  grant: GitHubAppInstallationGrant,
  repoStatus: Int,
  repoIsPrivate: Bool?,
  sso: Bool
) -> GitHubDirectError? {
  let answered = (200..<300).contains(repoStatus)
  if !grant.installed {
    if answered && repoIsPrivate == false {
      return GitHubDirectError(kind: .appNotInstalled, owner: repo.owner, name: repo.name, reason: "read_only")
    }
    return GitHubDirectError(kind: .appNotInstalled, owner: repo.owner, name: repo.name)
  }
  if grant.suspended {
    return GitHubDirectError(kind: .repoNotReachable, owner: repo.owner, name: repo.name, reason: "installation_suspended", manageUrl: grant.manageUrl, accountType: grant.accountType)
  }
  if !answered {
    return GitHubDirectError(kind: .repoNotReachable, owner: repo.owner, name: repo.name, sso: sso, manageUrl: grant.manageUrl, accountType: grant.accountType)
  }
  if grant.needsApproval {
    return GitHubDirectError(kind: .rightsNotAccepted, owner: repo.owner, name: repo.name, manageUrl: grant.manageUrl, accountType: grant.accountType)
  }
  return nil
}

/// What a GitHub answer means, or nil for a success (2xx or 304). Pure.
func githubClassifyDirectResponse(
  status: Int,
  header: (String) -> String?,
  message: String,
  now: Date,
  repo: GitHubDirectRepoRef?
) -> GitHubDirectError? {
  if (200..<300).contains(status) || status == 304 { return nil }
  func int(_ name: String) -> Int? { header(name).flatMap { Int($0.trimmingCharacters(in: .whitespaces)) } }
  var error = GitHubDirectError(
    kind: .forbidden,
    owner: repo?.owner,
    name: repo?.name,
    message: message.isEmpty ? nil : String(message.prefix(300))
  )
  switch status {
  case 401:
    error.kind = .signInExpired
  case 403, 429:
    if let retryAfter = int("retry-after") {
      error.kind = .rateLimited
      error.retryAt = now.addingTimeInterval(TimeInterval(retryAfter))
    } else if int("x-ratelimit-remaining") == 0 {
      error.kind = .rateLimited
      error.retryAt = int("x-ratelimit-reset").map { Date(timeIntervalSince1970: TimeInterval($0)) }
    } else if status == 429 || message.range(of: "secondary rate limit|abuse", options: [.regularExpression, .caseInsensitive]) != nil {
      error.kind = .rateLimited
      error.retryAt = now.addingTimeInterval(60)
    } else if header("x-github-sso") != nil {
      error.kind = .repoNotReachable
      error.sso = true
    } else if message.range(of: "resource not accessible by integration", options: .caseInsensitive) != nil {
      error.kind = .rightsNotAccepted
    }
  case 404, 410:
    error.kind = .notFound
  case 400, 422:
    error.kind = .invalidRequest
  case 500...:
    error.kind = .githubUnavailable
    error.retryAt = int("retry-after").map { now.addingTimeInterval(TimeInterval($0)) }
  default:
    break
  }
  return error
}

/// The next page's URL from a `Link` header, only on the API origin. Pure.
func githubNextPageURL(_ link: String?, apiHost: String) -> URL? {
  guard let link else { return nil }
  for part in link.split(separator: ",") {
    let text = part.trimmingCharacters(in: .whitespaces)
    guard text.range(of: #"rel="?next"?"#, options: .regularExpression) != nil,
          let open = text.firstIndex(of: "<"), let close = text.firstIndex(of: ">"), open < close else { continue }
    let url = URL(string: String(text[text.index(after: open)..<close]))
    return url?.scheme == "https" && url?.host == apiHost ? url : nil
  }
  return nil
}

// MARK: - Client

@MainActor
final class GitHubDirectClient {
  private static var _shared: GitHubDirectClient?

  static var shared: GitHubDirectClient {
    if let existing = _shared { return existing }
    let created = GitHubDirectClient()
    _shared = created
    return created
  }

  static func clearIfInitialized() {
    _shared?.clear()
  }

  static func invalidateDiagnosesIfInitialized() {
    _shared?.invalidateDiagnoses()
  }

  static func forgetInstallationsIfInitialized() {
    _shared?.forgetInstallations()
  }

  #if DEBUG
  /// Returns the shared client only if it has already been instantiated, so
  /// Debug preview checks and unit tests can observe it without constructing a
  /// `URLSession` on the main thread (`ADE-IOS-3D`).
  static var existingShared: GitHubDirectClient? { _shared }

  static func resetSharedForTesting() {
    if let existing = _shared {
      existing.clear()
      existing.session.invalidateAndCancel()
      _shared = nil
    }
  }
  #endif

  static let apiBase = URL(string: "https://api.github.com")!
  private static let apiVersion = "2022-11-28"
  private static let etagCacheMax = 200
  private static let listMaxPages = 5
  private static let sublistMaxPages = 3
  private static let lowRateLimitShare = 0.1
  private static let diagnosisTTL: TimeInterval = 5 * 60
  private static let restingPullFloor: TimeInterval = 60

  private struct CachedPage {
    let etag: String
    let body: Data
    let next: URL?
  }

  private struct Page {
    let status: Int
    let body: Data
    let next: URL?
    let notModified: Bool
    let headers: [String: String]
  }

  private struct Rejected: Error { let token: String }

  private var pages: [String: CachedPage] = [:]
  private var pageOrder: [String] = []
  private var inFlight: [String: Task<Result<Page, GitHubDirectError>, Never>] = [:]
  /// Bumps on `clear()`: a read started under the sign-in that ended neither
  /// joins a new read nor fills the cache.
  private var signInEpoch = 0
  /// Bumps on `clear()` and `invalidateDiagnoses()`: prevents an in-flight
  /// diagnosis read that completed before invalidation from repopulating
  /// cleared diagnosis caches with pre-change results.
  private var diagnosisGeneration = 0
  private var diagnoses: [String: (at: Date, error: GitHubDirectError?)] = [:]
  private var batchDiagnoses: [String: (at: Date, diagnosis: GitHubDirectRepositoriesDiagnosis)] = [:]
  private var rateLimit: (limit: Int, remaining: Int, resetAt: Date?)?
  private struct PendingEmptyRepoInit {
    let repoId: Int
    let marker: String
  }

  /// Repositories whose first commit was sent and has no answer yet
  /// (`useExistingEmptyRepository`), each with its original repo id and init marker.
  private var firstCommitsSent: [String: PendingEmptyRepoInit] = [:]
  private var blockedUntil: Date?
  /// The last read of each pull request for a resting chat (`restingPull`).
  private var restingPulls: [String: (at: Date, read: Task<Result<GitHubDirectPullDetail, GitHubDirectError>, Never>)] = [:]
  private let session: URLSession
  /// Token and account-scope source for `read(...)`; defaults to
  /// `GitHubAccountConnection.shared` and is injectable for deterministic
  /// cross-sign-in epoch isolation tests.
  private let accountUserIdProvider: @MainActor () -> String?
  private let tokenProvider: @MainActor (String?) async -> Result<String, GitHubAccountTokenFailure>
#if DEBUG
  /// Fixture screens: canned answers instead of requests
  /// (`GitHubDirectPreviewAnswers`, `HubAccountPreviews.swift`).
  var preview: GitHubDirectPreviewAnswers?
  /// Fixture screens: canned folders, files and commits (`CloudAtRestPreviews.swift`).
  var contentsPreview: GitHubContentsPreviewAnswers?
  /// Fixture screens: canned batch repository permission diagnostics for Settings › Integrations › GitHub.
  var repoDiagnosticsPreview: Result<GitHubDirectRepositoriesDiagnosis, GitHubDirectError>?
#endif

  init(
    session customSession: URLSession? = nil,
    accountUserIdProvider: (@MainActor () -> String?)? = nil,
    tokenProvider: (@MainActor (String?) async -> Result<String, GitHubAccountTokenFailure>)? = nil
  ) {
    if let customSession {
      session = customSession
    } else {
      let configuration = URLSessionConfiguration.ephemeral
      // The client keeps its own ETags; a URL cache would turn a 304 into a 200.
      configuration.urlCache = nil
      configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
      configuration.timeoutIntervalForRequest = 20
      configuration.httpMaximumConnectionsPerHost = 6
      session = URLSession(configuration: configuration)
    }
    self.accountUserIdProvider = accountUserIdProvider ?? { GitHubAccountConnection.shared.accountUserId }
    self.tokenProvider = tokenProvider ?? { rejected in
      if let rejected {
        return await GitHubAccountConnection.shared.token(afterRejected: rejected)
      }
      return await GitHubAccountConnection.shared.token()
    }
  }

  /// Creation is an explicit one-shot action. Never replay a timed-out POST.
  struct CreatedProjectRepository: Equatable {
    let identity: AccountProjectIdentity
    let isPrivate: Bool
  }

  func checkRepoCreateAccess(owner: String) async throws -> (allowed: Bool, manageUrl: String) {
    let answer: Result<GitHubAppInstallationGrant, GitHubDirectError> = await read(repo: nil, background: false) { token, scope, epoch in
      let pages = try await self.list(path: "/user/installations", query: ["per_page": "100"],
                                      maxPages: 10, token: token, scope: scope, repo: nil, epoch: epoch)
      return .success(GitHubAppInstallationGrant.forOwner(["installations": pages.items], owner: owner))
    }
    let grant: GitHubAppInstallationGrant
    switch answer {
    case .success(let installation): grant = installation
    case .failure(let error) where error.kind == .forbidden: grant = .notInstalled
    case .failure(let error): throw error
    }
    let allowed = grant.installed && !grant.suspended
      && (grant.permissions["repository_creation"] == "write" || grant.permissions["administration"] == "write")
    let manage = grant.manageUrl ?? (grant.installed
      ? "https://github.com/settings/installations" : "https://github.com/apps/\(Brand.githubAppSlug)/installations/new")
    return (allowed, manage)
  }

  /// `ChangeError.code` when the create request went out and GitHub's answer
  /// was lost or unreadable: the repository may exist. Never sent again by itself.
  static let unconfirmedCreateCode = "github_repo_create_unconfirmed"

  /// A repository as GitHub describes it, only when it is `owner/name` and
  /// its id and visibility are readable.
  nonisolated static func createdRepository(from body: [String: Any]?, owner: String, name: String) -> CreatedProjectRepository? {
    guard let body, let id = body["id"] as? Int, id > 0,
          let actual = body["name"] as? String, actual.caseInsensitiveCompare(name) == .orderedSame,
          let account = (body["owner"] as? [String: Any])?["login"] as? String,
          account.caseInsensitiveCompare(owner) == .orderedSame,
          let isPrivate = body["private"] as? Bool else { return nil }
    return CreatedProjectRepository(
      identity: AccountProjectIdentity(owner: account, name: actual, repoId: id, defaultBranch: body["default_branch"] as? String),
      isPrivate: isPrivate
    )
  }

  /// Reads a repository whose create had no clear answer. Nil: GitHub does
  /// not show it under that owner and name.
  func findProjectRepository(owner: String, name: String) async throws -> CreatedProjectRepository? {
    let failed = AccountProjectsClient.ChangeError(status: nil, message: "\(Brand.name) could not check GitHub right now. Try again.")
    guard let repo = GitHubDirectRepoRef(owner: owner, name: name) else { throw failed }
    let answer: Result<CreatedProjectRepository?, GitHubDirectError> = await read(repo: nil, background: false) { token, scope, epoch in
      do {
        let body = try await self.single(path: "/repos/\(repo.owner)/\(repo.name)", token: token, scope: scope, repo: nil, epoch: epoch) as? [String: Any]
        guard body?["id"] != nil else { return .failure(GitHubDirectError(kind: .githubUnavailable)) }
        return .success(Self.createdRepository(from: body, owner: owner, name: name))
      } catch let error as GitHubDirectError where error.kind == .notFound {
        return .success(nil)
      }
    }
    guard case .success(let found) = answer else { throw failed }
    return found
  }

  func createProjectRepository(owner: String, name: String, description: String? = nil, isPrivate: Bool) async throws -> CreatedProjectRepository {
    let connection = GitHubAccountConnection.shared
    let denied = AccountProjectsClient.ChangeError(status: nil, message: "Check the GitHub owner, repository name and permission to create repositories.")
    guard let scope = connection.accountUserId, let login = connection.state.login,
          GitHubOwnerName.isValid(owner), ProjectRepositoryName.isValid(name) else { throw denied }
    let epoch = signInEpoch
    let (allowed, manage) = try await checkRepoCreateAccess(owner: owner)
    func approval(_ reason: String? = nil) -> AccountProjectsClient.ChangeError {
      let prefix = reason.map { $0 + " " } ?? ""
      return AccountProjectsClient.ChangeError(status: 403, message: prefix + "Approve repository creation on GitHub at " + manage,
        code: "github_app_repo_create_needs_approval", manageUrl: manage, githubNewUrl: "https://github.com/new?name=" + name)
    }
    guard allowed else { throw approval() }
    guard case .success(let token) = await connection.token(), connection.accountUserId == scope,
          epoch == signInEpoch else { throw denied }
    let route = owner.lowercased() == login.lowercased() ? "/user/repos" : "/orgs/\(owner)/repos"
    guard let url = URL(string: "https://api.github.com" + route) else { throw denied }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var fields: [String: Any] = ["name": name, "private": isPrivate, "auto_init": true]
    if let description = description?.trimmingCharacters(in: .whitespacesAndNewlines), !description.isEmpty {
      fields["description"] = description
    }
    request.httpBody = try JSONSerialization.data(withJSONObject: fields)
    let unconfirmed = AccountProjectsClient.ChangeError(
      status: nil,
      message: "GitHub did not confirm the new repository. It may exist. Check for it before you create it again.",
      unconfirmed: true,
      code: Self.unconfirmedCreateCode
    )
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await session.data(for: request)
    } catch {
      // With no connection the request never left the phone.
      let neverSent: [URLError.Code] = [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
                                        .dataNotAllowed, .internationalRoamingOff, .secureConnectionFailed]
      if let code = (error as? URLError)?.code, neverSent.contains(code) {
        throw AccountProjectsClient.ChangeError(status: nil, message: "\(Brand.name) can't reach GitHub right now. Try again.")
      }
      throw unconfirmed
    }
    guard connection.accountUserId == scope, epoch == signInEpoch else { throw denied }
    guard let http = response as? HTTPURLResponse, http.statusCode < 500 else { throw unconfirmed }
    let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    guard http.statusCode == 201 else {
      let detail = (payload?["errors"] as? [[String: Any]])?.first?["message"] as? String
      let message = detail ?? (payload?["message"] as? String)
      if http.statusCode == 403, http.value(forHTTPHeaderField: "X-RateLimit-Remaining") != "0",
         http.value(forHTTPHeaderField: "Retry-After") == nil { throw approval(message) }
      throw AccountProjectsClient.ChangeError(status: http.statusCode,
        message: message ?? "GitHub could not create the repository (HTTP \(http.statusCode)).")
    }
    guard let created = Self.createdRepository(from: payload, owner: owner, name: name) else { throw unconfirmed }
    return created
  }

  /// What GitHub says about an empty repository the person made.
  private enum EmptyRepositoryAnswer {
    case ready(CreatedProjectRepository)
    /// The first commit is there: an earlier try made it, its answer was lost.
    case initialized(CreatedProjectRepository)
    case needsAccess(manageUrl: String)
    case mismatch
    case notEmpty
  }

  private static let firstCommitMessage = "Initial commit"

  /// Uses the empty repository the person made on GitHub for a new project:
  /// checks the App's access, the person's write access, the owner, who can
  /// see it and that it has no branch or tag, then makes its first commit.
  /// That commit is sent once; after a lost answer the next try reads first.
  func useExistingEmptyRepository(owner: String, name: String, isPrivate: Bool) async throws -> CreatedProjectRepository {
    typealias ChangeError = AccountProjectsClient.ChangeError
    let connection = GitHubAccountConnection.shared
    let changed = ChangeError(status: nil, message: "Your GitHub sign-in changed. Check the owner, then try again.")
    let unread = ChangeError(status: nil, message: "\(Brand.name) could not check this repository on GitHub. Try again.")
    guard let scope = connection.accountUserId, GitHubOwnerName.isValid(owner), ProjectRepositoryName.isValid(name),
          let repo = GitHubDirectRepoRef(owner: owner, name: name) else { throw changed }
    let epoch = signInEpoch
    let sentKey = "\(scope)\n\(repo.key)"
    let pendingInit = firstCommitsSent[sentKey]
    let path = "/repos/\(repo.owner)/\(repo.name)"

    let answer: Result<EmptyRepositoryAnswer, GitHubDirectError> = await read(repo: nil, background: false) { token, scope, epoch in
      func one(_ path: String, _ query: [String: String] = [:]) async throws -> Any? {
        try await self.single(path: path, query: query, token: token, scope: scope, repo: nil, epoch: epoch)
      }
      func array(_ path: String, _ query: [String: String]) async throws -> [Any] {
        // An answer that is no list proves nothing about the repository.
        guard let values = try await one(path, query) as? [Any] else { throw GitHubDirectError(kind: .githubUnavailable) }
        return values
      }
      let installations = try await self.list(
        path: "/user/installations", query: ["per_page": "100"], maxPages: 10, token: token, scope: scope, repo: nil, epoch: epoch
      )
      let grant = GitHubAppInstallationGrant.forOwner(["installations": installations.items], owner: owner)
      let needsAccess = EmptyRepositoryAnswer.needsAccess(manageUrl: grant.manageUrl ?? (grant.installed
        ? "https://github.com/settings/installations" : "https://github.com/apps/\(Brand.githubAppSlug)/installations/new"))
      guard grant.installed, !grant.suspended, let installationId = grant.installationId,
            grant.permissions["contents"] == "write" else { return .success(needsAccess) }
      let body: [String: Any]?
      do {
        body = try await one(path) as? [String: Any]
      } catch let error as GitHubDirectError where error.kind == .notFound {
        return .success(needsAccess)
      }
      guard let body else { return .failure(GitHubDirectError(kind: .githubUnavailable)) }
      guard let found = Self.createdRepository(from: body, owner: owner, name: name), found.isPrivate == isPrivate,
            (body["permissions"] as? [String: Any])?["push"] as? Bool == true,
            body["archived"] as? Bool != true, body["disabled"] as? Bool != true else { return .success(.mismatch) }
      let installed = try await self.list(
        path: "/user/installations/\(installationId)/repositories", query: ["per_page": "100"],
        maxPages: 100, token: token, scope: scope, repo: nil, epoch: epoch
      )
      guard installed.items.contains(where: { ($0 as? [String: Any])?["id"] as? Int == found.identity.repoId }) else {
        return .success(needsAccess)
      }
      let branches = try await array(path + "/branches", ["per_page": "2"])
      let tags = try await array(path + "/tags", ["per_page": "1"])
      if branches.isEmpty, tags.isEmpty { return .success(.ready(found)) }
      guard let pendingInit, let foundRepoId = found.identity.repoId, pendingInit.repoId == foundRepoId,
            branches.count == 1, tags.isEmpty else { return .success(.notEmpty) }
      let commits = try await array(path + "/commits", ["per_page": "2"])
      guard commits.count == 1,
            let commitObj = commits.first as? [String: Any],
            let sha = commitObj["sha"] as? String,
            let detail = try await one(path + "/commits/\(sha)") as? [String: Any],
            let parents = detail["parents"] as? [Any], parents.isEmpty,
            let message = (detail["commit"] as? [String: Any])?["message"] as? String,
            message.contains("DAEX-Init: \(pendingInit.marker)"),
            let files = detail["files"] as? [[String: Any]],
            files.count == 1,
            files.first?["filename"] as? String == "README.md",
            let treeSha = ((detail["commit"] as? [String: Any])?["tree"] as? [String: Any])?["sha"] as? String,
            let tree = try await one(path + "/git/trees/\(treeSha)") as? [String: Any],
            let treeItems = tree["tree"] as? [[String: Any]],
            treeItems.count == 1,
            treeItems.first?["path"] as? String == "README.md",
            treeItems.first?["type"] as? String == "blob" else {
        return .success(.notEmpty)
      }
      return .success(.initialized(found))
    }
    guard connection.accountUserId == scope, epoch == signInEpoch else { throw changed }
    guard case .success(let checked) = answer else { throw unread }
    let repository: CreatedProjectRepository
    switch checked {
    case .ready(let found): repository = found
    case .initialized(let found):
      firstCommitsSent.removeValue(forKey: sentKey)
      return found
    case .needsAccess(let manageUrl):
      throw ChangeError(
        status: 403,
        message: "\(Brand.name) can't use \(owner)/\(name) yet. Create it on GitHub, or let \(Brand.name) access it there, then try again.",
        code: "github_app_repo_create_needs_approval",
        manageUrl: manageUrl,
        githubNewUrl: "https://github.com/new?name=" + name
      )
    case .mismatch:
      firstCommitsSent.removeValue(forKey: sentKey)
      throw ChangeError(
        status: nil,
        message: "Check that \(owner)/\(name) is \(isPrivate ? "private" : "public"), not archived, and that you can write to it."
      )
    case .notEmpty:
      firstCommitsSent.removeValue(forKey: sentKey)
      throw ChangeError(
        status: nil, message: "Choose an empty GitHub repository without branches or tags.", code: "destination_not_empty"
      )
    }

    guard case .success(let token) = await connection.token(), connection.accountUserId == scope,
          epoch == signInEpoch, let url = Self.url(path: path + "/contents/README.md", query: [:]) else { throw changed }
    let initMarker = UUID().uuidString
    var request = URLRequest(url: url)
    request.httpMethod = "PUT"
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "message": "\(Self.firstCommitMessage)\n\nDAEX-Init: \(initMarker)",
      "content": Data("# \(repository.identity.name)\n".utf8).base64EncodedString(),
    ])
    guard let repoId = repository.identity.repoId else { throw unread }
    firstCommitsSent[sentKey] = PendingEmptyRepoInit(repoId: repoId, marker: initMarker)
    let response: URLResponse
    do {
      (_, response) = try await session.data(for: request)
    } catch {
      throw ChangeError(status: nil, message: "GitHub did not confirm the first commit. Use the existing repository again to check it.")
    }
    guard connection.accountUserId == scope, epoch == signInEpoch else { throw changed }
    let status = (response as? HTTPURLResponse)?.statusCode
    guard status == 201 else {
      // A refusal made no commit; a server error may have.
      if let status, status < 500 { firstCommitsSent.removeValue(forKey: sentKey) }
      throw ChangeError(status: nil, message: "GitHub could not set up this repository. Try again.")
    }
    firstCommitsSent.removeValue(forKey: sentKey)
    return repository
  }

  /// Drops every stored page and diagnosis (sign-out, account switch, a new sign-in).
  func clear() {
    signInEpoch &+= 1
    diagnosisGeneration &+= 1
    for task in inFlight.values { task.cancel() }
    inFlight = [:]
    pages = [:]
    pageOrder = []
    diagnoses = [:]
    batchDiagnoses = [:]
    firstCommitsSent = [:]
    blockedUntil = nil
    for entry in restingPulls.values { entry.read.cancel() }
    restingPulls = [:]
    // The rate limit belongs to the GitHub user of the sign-in that ends here.
    rateLimit = nil
  }

  /// Clears the 5-minute repository access diagnosis caches (and cancels any
  /// pre-change in-flight page fetches) so the next read or permission check
  /// reflects changes made on GitHub.
  func invalidateDiagnoses() {
    diagnosisGeneration &+= 1
    for task in inFlight.values { task.cancel() }
    inFlight = [:]
    diagnoses = [:]
    batchDiagnoses = [:]
  }

  /// The person changed the App's installations on GitHub.
  func forgetInstallations() {
    invalidateDiagnoses()
  }

  /// When background reads may run again, or nil when they may run now.
  var backgroundPausedUntil: Date? {
    guard let rateLimit, rateLimit.limit > 0 else { return nil }
    if let reset = rateLimit.resetAt, reset <= Date() { return nil }
    return Double(rateLimit.remaining) < Double(rateLimit.limit) * Self.lowRateLimitShare ? rateLimit.resetAt : nil
  }

  // MARK: Reads

  func listPulls(_ repo: GitHubDirectRepoRef, background: Bool = false) async -> Result<(pulls: [GitHubDirectPull], truncated: Bool), GitHubDirectError> {
    #if DEBUG
    if let preview { return preview.listPulls() }
    #endif
    return await read(repo: repo, background: background) { token, scope, epoch in
      let items = try await self.list(path: "/repos/\(repo.owner)/\(repo.name)/pulls", query: ["state": "open", "per_page": "50"], maxPages: Self.listMaxPages, token: token, scope: scope, repo: repo, epoch: epoch)
      return .success((items.items.compactMap(Self.pull), items.truncated))
    }
  }

  func getPull(_ repo: GitHubDirectRepoRef, number: Int, background: Bool = false) async -> Result<GitHubDirectPullDetail, GitHubDirectError> {
    #if DEBUG
    if let preview { return preview.getPull(number) }
    #endif
    return await read(repo: repo, background: background) { token, scope, epoch in
      let body = try await self.single(path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)", token: token, scope: scope, repo: repo, epoch: epoch)
      guard let detail = Self.pullDetail(body) else { return .failure(GitHubDirectError(kind: .notFound)) }
      return .success(detail)
    }
  }

  /// The pull request of a chat whose computer rests. Every sync change asks
  /// for it, so GitHub is read at most once every 60 s for each pull request.
  /// In between, the last answer, also a failed one, comes back with no
  /// request. `force`: the person asks, which always reads. The read is not
  /// part of the caller's task: the next sync change cancels that one.
  func restingPull(_ repo: GitHubDirectRepoRef, number: Int, force: Bool, now: Date = Date()) async -> Result<GitHubDirectPullDetail, GitHubDirectError> {
    restingPulls = restingPulls.filter { now.timeIntervalSince($0.value.at) < Self.restingPullFloor }
    let key = "\(repo.key)#\(number)"
    let epoch = signInEpoch
    if !force, let last = restingPulls[key] {
      let result = await last.read.value
      guard epoch == signInEpoch else { return .failure(GitHubDirectError(kind: .githubUnavailable)) }
      return result
    }
    let read = Task { await self.getPull(repo, number: number, background: !force) }
    restingPulls[key] = (now, read)
    let result = await read.value
    guard epoch == signInEpoch else { return .failure(GitHubDirectError(kind: .githubUnavailable)) }
    return result
  }

  func listChecks(_ repo: GitHubDirectRepoRef, sha: String) async -> Result<GitHubDirectChecks, GitHubDirectError> {
    #if DEBUG
    if let preview { return .success(preview.checks) }
    #endif
    guard sha.range(of: "^[0-9a-fA-F]{7,40}$", options: .regularExpression) != nil else {
      return .failure(GitHubDirectError(kind: .invalidRequest))
    }
    let base = "/repos/\(repo.owner)/\(repo.name)/commits/\(sha.lowercased())"
    return await read(repo: repo, background: false) { token, scope, epoch in
      let runs = try await self.list(path: "\(base)/check-runs", query: ["per_page": "100"], maxPages: Self.sublistMaxPages, token: token, scope: scope, repo: repo, epoch: epoch)
      let status = try await self.single(path: "\(base)/status", query: ["per_page": "100"], token: token, scope: scope, repo: repo, epoch: epoch)
      let statusObject = status as? [String: Any] ?? [:]
      let contexts = (statusObject["statuses"] as? [Any] ?? []).compactMap { entry -> GitHubDirectStatusContext? in
        guard let entry = entry as? [String: Any] else { return nil }
        return GitHubDirectStatusContext(
          context: entry["context"] as? String ?? "",
          state: entry["state"] as? String ?? "",
          description: entry["description"] as? String,
          targetUrl: entry["target_url"] as? String
        )
      }
      return .success(GitHubDirectChecks(
        runs: runs.items.compactMap(Self.checkRun),
        statuses: contexts,
        combinedState: contexts.isEmpty ? nil : statusObject["state"] as? String
      ))
    }
  }

  func listReviews(_ repo: GitHubDirectRepoRef, number: Int) async -> Result<[GitHubDirectReview], GitHubDirectError> {
    #if DEBUG
    if let preview { return .success(preview.reviews) }
    #endif
    return await read(repo: repo, background: false) { token, scope, epoch in
      let items = try await self.list(path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)/reviews", query: ["per_page": "100"], maxPages: Self.sublistMaxPages, token: token, scope: scope, repo: repo, epoch: epoch)
      return .success(items.items.compactMap(Self.review))
    }
  }

  func listComments(_ repo: GitHubDirectRepoRef, number: Int) async -> Result<[GitHubDirectComment], GitHubDirectError> {
    #if DEBUG
    if let preview { return .success(preview.comments) }
    #endif
    return await read(repo: repo, background: false) { token, scope, epoch in
      let issue = try await self.list(path: "/repos/\(repo.owner)/\(repo.name)/issues/\(number)/comments", query: ["per_page": "100"], maxPages: Self.sublistMaxPages, token: token, scope: scope, repo: repo, epoch: epoch)
      let review = try await self.list(path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)/comments", query: ["per_page": "100"], maxPages: Self.sublistMaxPages, token: token, scope: scope, repo: repo, epoch: epoch)
      let comments = issue.items.compactMap { Self.comment($0, kind: "issue") } + review.items.compactMap { Self.comment($0, kind: "review") }
      return .success(comments.sorted { ($0.createdAt ?? "") < ($1.createdAt ?? "") })
    }
  }

  func listPullFiles(_ repo: GitHubDirectRepoRef, number: Int) async -> Result<(files: [PrFile], truncated: Bool), GitHubDirectError> {
    #if DEBUG
    if let preview { return .success((preview.files, false)) }
    #endif
    return await read(repo: repo, background: false) { token, scope, epoch in
      let items = try await self.list(
        path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)/files",
        query: ["per_page": "100"],
        maxPages: Self.sublistMaxPages,
        token: token,
        scope: scope,
        repo: repo,
        epoch: epoch
      )
      return .success((items.items.compactMap(Self.pullFile), items.truncated))
    }
  }

  /// Authoritative GraphQL merge-box state for a direct PR (single request).
  func getPullMergeState(_ repo: GitHubDirectRepoRef, number: Int) async -> Result<GitHubDirectPullMergeState, GitHubDirectError> {
    let query = """
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    viewerPermission
    autoMergeAllowed
    squashMergeAllowed
    mergeCommitAllowed
    rebaseMergeAllowed
    pullRequest(number:$number){
      id mergeable mergeStateStatus reviewDecision headRefOid
      viewerCanMergeAsAdmin
      mergeQueueEntry { state }
      autoMergeRequest { mergeMethod }
      baseRef { branchProtectionRule { requiredApprovingReviewCount } }
      latestOpinionatedReviews(first:100){ nodes { state } }
    }
  }
}
"""
    return await read(repo: repo, background: false) { token, _, epoch in
      let data = try await self.postGraphql(
        query: query,
        variables: ["owner": repo.owner, "name": repo.name, "number": number],
        token: token,
        repo: repo,
        epoch: epoch,
        accept: "application/vnd.github.merge-info-preview+json",
        allowPartialData: true
      )
      guard let repository = data["repository"] as? [String: Any],
            let pull = repository["pullRequest"] as? [String: Any] else {
        return .failure(GitHubDirectError(kind: .notFound, owner: repo.owner, name: repo.name))
      }
      let rawMergeState = (pull["mergeStateStatus"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let mergeStateStatus = rawMergeState.flatMap(PrMergeStateStatus.init(rawValue:))
      let rawDecision = (pull["reviewDecision"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let reviewDecision = rawDecision.flatMap(PrReviewDecisionValue.init(rawValue:))
      let requiredApprovals = (((pull["baseRef"] as? [String: Any])?["branchProtectionRule"] as? [String: Any])?["requiredApprovingReviewCount"] as? NSNumber)?.intValue
      let reviewNodes = ((pull["latestOpinionatedReviews"] as? [String: Any])?["nodes"] as? [[String: Any]]) ?? []
      let approvalsCount: Int? = (!reviewNodes.isEmpty || requiredApprovals != nil)
        ? reviewNodes.filter { ($0["state"] as? String)?.uppercased() == "APPROVED" }.count
        : nil
      let hasAllMethodFlags = repository["squashMergeAllowed"] is Bool
        && repository["mergeCommitAllowed"] is Bool
        && repository["rebaseMergeAllowed"] is Bool
      var allowed: [String] = []
      if repository["squashMergeAllowed"] as? Bool == true { allowed.append("squash") }
      if repository["mergeCommitAllowed"] as? Bool == true { allowed.append("merge") }
      if repository["rebaseMergeAllowed"] as? Bool == true { allowed.append("rebase") }
      let autoMethod = ((pull["autoMergeRequest"] as? [String: Any])?["mergeMethod"] as? String)?.lowercased()
      let canBypass: Bool?
      if let explicit = pull["viewerCanMergeAsAdmin"] as? Bool {
        canBypass = explicit
      } else if (repository["viewerPermission"] as? String)?.uppercased() == "ADMIN" {
        canBypass = true
      } else {
        canBypass = nil
      }
      return .success(GitHubDirectPullMergeState(
        nodeId: pull["id"] as? String,
        mergeStateStatus: mergeStateStatus,
        mergeableUnknown: (pull["mergeable"] as? String)?.uppercased() == "UNKNOWN",
        reviewDecision: reviewDecision,
        approvalsCount: approvalsCount,
        requiredApprovals: requiredApprovals,
        canBypass: canBypass,
        headSha: pull["headRefOid"] as? String,
        autoMergeAllowed: repository["autoMergeAllowed"] as? Bool == true,
        autoMergeEnabled: pull["autoMergeRequest"] != nil && !(pull["autoMergeRequest"] is NSNull),
        autoMergeMethod: autoMethod,
        allowedMergeMethods: hasAllMethodFlags && !allowed.isEmpty ? allowed : nil,
        inMergeQueue: pull["mergeQueueEntry"] != nil && !(pull["mergeQueueEntry"] is NSNull)
      ))
    }
  }

  /// Merge a pull request directly via GitHub REST API, falling back to GraphQL
  /// `mergePullRequest` when `bypassRules` is set and REST returns a rule/405 block.
  func mergePull(
    _ repo: GitHubDirectRepoRef,
    number: Int,
    method: String,
    commitTitle: String? = nil,
    commitBody: String? = nil,
    expectedHeadSha: String? = nil,
    bypassRules: Bool = false,
    pullRequestNodeId: String? = nil
  ) async -> Result<GitHubDirectMergePullResult, GitHubDirectError> {
    guard ["merge", "squash", "rebase"].contains(method) else {
      return .failure(GitHubDirectError(kind: .invalidRequest, owner: repo.owner, name: repo.name))
    }
    return await read(repo: repo, background: false) { token, scope, epoch in
      var body: [String: Any] = ["merge_method": method]
      if method != "rebase" {
        if let title = commitTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
          body["commit_title"] = title
        }
        if let commitBody, !commitBody.isEmpty {
          body["commit_message"] = commitBody
        }
      }
      if let sha = expectedHeadSha?.trimmingCharacters(in: .whitespacesAndNewlines), !sha.isEmpty {
        body["sha"] = sha
      }
      do {
        let answer = try await self.sendJson(
          method: "PUT",
          path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)/merge",
          body: body,
          token: token,
          repo: repo,
          epoch: epoch
        )
        self.clearRepoPages(repo)
        let dict = answer as? [String: Any] ?? [:]
        return .success(GitHubDirectMergePullResult(
          merged: (dict["merged"] as? Bool) ?? true,
          sha: dict["sha"] as? String,
          message: dict["message"] as? String
        ))
      } catch let restError as GitHubDirectError {
        let msg = restError.message ?? ""
        let isConflictOrHead = msg.range(of: "head branch was modified|merge conflict", options: [.regularExpression, .caseInsensitive]) != nil
        if bypassRules && !isConflictOrHead && (restError.kind == .forbidden || restError.kind == .invalidRequest || restError.kind == .rightsNotAccepted) {
          var nodeId = pullRequestNodeId
          if nodeId == nil {
            if let pullObj = try? await self.single(path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)", token: token, scope: scope, repo: repo, epoch: epoch) as? [String: Any] {
              nodeId = pullObj["node_id"] as? String
            }
          }
          if let nodeId, !nodeId.isEmpty {
            var input: [String: Any] = [
              "pullRequestId": nodeId,
              "mergeMethod": method.uppercased(),
            ]
            if method != "rebase" {
              if let title = commitTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                input["commitHeadline"] = title
              }
              if let commitBody, !commitBody.isEmpty {
                input["commitBody"] = commitBody
              }
            }
            if let sha = expectedHeadSha?.trimmingCharacters(in: .whitespacesAndNewlines), !sha.isEmpty {
              input["expectedHeadOid"] = sha
            }
            if let gqlData = try? await self.postGraphql(
              query: "mutation($input:MergePullRequestInput!){ mergePullRequest(input:$input){ pullRequest { merged mergeCommit { oid } } } }",
              variables: ["input": input],
              token: token,
              repo: repo,
              epoch: epoch
            ),
               let mergeObj = gqlData["mergePullRequest"] as? [String: Any],
               let prObj = mergeObj["pullRequest"] as? [String: Any],
               prObj["merged"] as? Bool == true {
              self.clearRepoPages(repo)
              let sha = (prObj["mergeCommit"] as? [String: Any])?["oid"] as? String
              return .success(GitHubDirectMergePullResult(merged: true, sha: sha, message: "Pull Request successfully merged"))
            }
          }
        }
        throw restError
      }
    }
  }

  func updatePullBranch(
    _ repo: GitHubDirectRepoRef,
    number: Int,
    expectedHeadSha: String? = nil
  ) async -> Result<GitHubDirectUpdateBranchResult, GitHubDirectError> {
    await read(repo: repo, background: false) { token, _, epoch in
      var body: [String: Any] = [:]
      if let sha = expectedHeadSha?.trimmingCharacters(in: .whitespacesAndNewlines), !sha.isEmpty {
        body["expected_head_sha"] = sha
      }
      let answer = try await self.sendJson(
        method: "PUT",
        path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)/update-branch",
        body: body,
        token: token,
        repo: repo,
        epoch: epoch
      )
      self.clearRepoPages(repo)
      let dict = answer as? [String: Any] ?? [:]
      return .success(GitHubDirectUpdateBranchResult(updated: true, message: dict["message"] as? String))
    }
  }

  func setPullState(_ repo: GitHubDirectRepoRef, number: Int, state: String) async -> Result<GitHubDirectPullDetail, GitHubDirectError> {
    guard state == "open" || state == "closed" else {
      return .failure(GitHubDirectError(kind: .invalidRequest, owner: repo.owner, name: repo.name))
    }
    return await read(repo: repo, background: false) { token, _, epoch in
      let answer = try await self.sendJson(
        method: "PATCH",
        path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)",
        body: ["state": state],
        token: token,
        repo: repo,
        epoch: epoch
      )
      self.clearRepoPages(repo)
      guard let detail = Self.pullDetail(answer) else {
        return .failure(GitHubDirectError(kind: .githubUnavailable, owner: repo.owner, name: repo.name))
      }
      return .success(detail)
    }
  }

  func createPullComment(_ repo: GitHubDirectRepoRef, number: Int, body text: String) async -> Result<GitHubDirectComment, GitHubDirectError> {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      return .failure(GitHubDirectError(kind: .invalidRequest, owner: repo.owner, name: repo.name))
    }
    return await read(repo: repo, background: false) { token, _, epoch in
      let answer = try await self.sendJson(
        method: "POST",
        path: "/repos/\(repo.owner)/\(repo.name)/issues/\(number)/comments",
        body: ["body": trimmed],
        token: token,
        repo: repo,
        epoch: epoch
      )
      self.clearRepoPages(repo)
      guard let comment = answer.flatMap({ Self.comment($0, kind: "issue") }) else {
        return .failure(GitHubDirectError(kind: .githubUnavailable, owner: repo.owner, name: repo.name))
      }
      return .success(comment)
    }
  }

  func submitPullReview(_ repo: GitHubDirectRepoRef, number: Int, event: String, body text: String?) async -> Result<GitHubDirectReview, GitHubDirectError> {
    guard ["APPROVE", "REQUEST_CHANGES", "COMMENT"].contains(event) else {
      return .failure(GitHubDirectError(kind: .invalidRequest, owner: repo.owner, name: repo.name))
    }
    let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if event != "APPROVE" && trimmed.isEmpty {
      return .failure(GitHubDirectError(kind: .invalidRequest, owner: repo.owner, name: repo.name))
    }
    return await read(repo: repo, background: false) { token, _, epoch in
      var payload: [String: Any] = ["event": event]
      if !trimmed.isEmpty { payload["body"] = trimmed }
      let answer = try await self.sendJson(
        method: "POST",
        path: "/repos/\(repo.owner)/\(repo.name)/pulls/\(number)/reviews",
        body: payload,
        token: token,
        repo: repo,
        epoch: epoch
      )
      self.clearRepoPages(repo)
      guard let review = answer.flatMap(Self.review) else {
        return .failure(GitHubDirectError(kind: .githubUnavailable, owner: repo.owner, name: repo.name))
      }
      return .success(review)
    }
  }

  /// The repositories the GitHub sign-in can see, most recently pushed first.
  func listRepositories() async -> Result<[GitHubDirectRepository], GitHubDirectError> {
    await read(repo: nil, background: false) { token, scope, epoch in
      let items = try await self.list(path: "/user/repos", query: ["per_page": "100", "sort": "pushed"], maxPages: Self.listMaxPages, token: token, scope: scope, repo: nil, epoch: epoch)
      return .success(items.items.compactMap(Self.repository))
    }
  }

  /// One repository by its address, as the account's GitHub sign-in sees it.
  /// A hidden one answers its access state (`appNotInstalled`, `repoNotReachable`),
  /// so a typed address is never saved when DAEX can't clone it.
  func lookUpRepository(_ repo: GitHubDirectRepoRef) async -> Result<GitHubDirectRepository, GitHubDirectError> {
    await read(repo: repo, background: false) { token, scope, epoch in
      let body = try await self.single(path: "/repos/\(repo.owner)/\(repo.name)", token: token, scope: scope, repo: repo, epoch: epoch)
      guard let found = body.flatMap(Self.repository) else { return .failure(GitHubDirectError(kind: .notFound, owner: repo.owner, name: repo.name)) }
      return .success(found)
    }
  }

  /// Checks which of the person's DAEX project repositories the GitHub App
  /// cannot work with due to missing installation, selection, permissions,
  /// org approval, or suspension. Reuses ETag and 5-minute TTL caches.
  func diagnoseRepositories(_ repos: [GitHubDirectRepoRef], force: Bool = false) async -> Result<GitHubDirectRepositoriesDiagnosis, GitHubDirectError> {
    #if DEBUG
    if let repoDiagnosticsPreview { return repoDiagnosticsPreview }
    #endif
    var seen: Set<String> = []
    var unique: [GitHubDirectRepoRef] = []
    var reposTruncated = false
    for repo in repos {
      if seen.contains(repo.key) { continue }
      if unique.count >= 500 {
        reposTruncated = true
        continue
      }
      seen.insert(repo.key)
      unique.append(repo)
    }
    guard !unique.isEmpty else {
      return .success(GitHubDirectRepositoriesDiagnosis(checkedCount: 0, issues: [], incomplete: reposTruncated))
    }
    return await read(repo: nil, background: false) { token, scope, epoch in
      let cacheKey = "\(scope)\n\(reposTruncated ? "1" : "0")\n" + unique.map(\.key).sorted().joined(separator: "\n")
      if !force, let cached = self.batchDiagnoses[cacheKey], Date().timeIntervalSince(cached.at) < Self.diagnosisTTL {
        return .success(cached.diagnosis)
      }
      let generation = self.diagnosisGeneration
      let installationsResult = try await self.list(path: "/user/installations", query: ["per_page": "100"], maxPages: 3, token: token, scope: scope, repo: nil, epoch: epoch)
      let installationsPayload: [String: Any] = ["installations": installationsResult.items]
      var selectedInstallIds: Set<Int> = []
      for repo in unique {
        let grant = GitHubAppInstallationGrant.forOwner(installationsPayload, owner: repo.owner)
        if grant.installed, !grant.suspended, grant.repositorySelection == "selected", let id = grant.installationId {
          selectedInstallIds.insert(id)
        }
      }
      var selectedByInstallation: [Int: (fullNames: Set<String>, truncated: Bool)] = [:]
      for installationId in selectedInstallIds.sorted() {
        let reposResult = try await self.list(
          path: "/user/installations/\(installationId)/repositories",
          query: ["per_page": "100"],
          maxPages: Self.listMaxPages,
          token: token,
          scope: scope,
          repo: nil,
          epoch: epoch
        )
        var names: Set<String> = []
        for entry in reposResult.items {
          if let dict = entry as? [String: Any], let fullName = dict["full_name"] as? String {
            names.insert(fullName.lowercased())
          }
        }
        selectedByInstallation[installationId] = (names, reposResult.truncated)
      }
      let baseDiagnosis = githubDiagnoseRepositoriesAccess(
        repos: unique,
        installations: installationsPayload,
        selectedReposByInstallation: selectedByInstallation,
        installationsTruncated: installationsResult.truncated
      )
      let diagnosis = reposTruncated && !baseDiagnosis.incomplete
        ? GitHubDirectRepositoriesDiagnosis(checkedCount: baseDiagnosis.checkedCount, issues: baseDiagnosis.issues, incomplete: true)
        : baseDiagnosis
      if self.diagnosisGeneration == generation && self.signInEpoch == epoch {
        self.batchDiagnoses[cacheKey] = (Date(), diagnosis)
      }
      return .success(diagnosis)
    }
  }

  // MARK: Engine

  /// One read with the account's token, the rate-limit pause and the retry
  /// after a 401 (`GitHubDirectClient+Contents.swift` uses it too).
  func read<T>(
    repo: GitHubDirectRepoRef?,
    background: Bool,
    _ work: @escaping (String, String, Int) async throws -> Result<T, GitHubDirectError>
  ) async -> Result<T, GitHubDirectError> {
    if let blockedUntil, blockedUntil > Date() {
      return .failure(GitHubDirectError(kind: .rateLimited, retryAt: blockedUntil))
    }
    blockedUntil = nil
    if background, let until = backgroundPausedUntil {
      return .failure(GitHubDirectError(kind: .rateLimited, retryAt: until, reason: "background_paused"))
    }
    // The account and GitHub sign-in epoch this read belongs to, taken before
    // the token: either an account switch or a GitHub sign-in change while it
    // runs drops the answer and prevents cache/rate-limit contamination.
    let epoch = signInEpoch
    guard let scope = accountUserIdProvider() else {
      return .failure(GitHubDirectError(kind: .notConnected, reason: "signed_out"))
    }
    let changed = GitHubDirectError(kind: .githubUnavailable)
    let token: String
    switch await tokenProvider(nil) {
    case .success(let value): token = value
    case .failure(let failure): return .failure(Self.error(for: failure))
    }
    guard epoch == signInEpoch, accountUserIdProvider() == scope else { return .failure(changed) }

    func attempt(_ token: String) async throws -> Result<T, GitHubDirectError> {
      do {
        return try await work(token, scope, epoch)
      } catch let error as GitHubDirectError {
        guard epoch == signInEpoch, accountUserIdProvider() == scope else { throw CancellationError() }
        var refined = error
        if (error.kind == .notFound || error.kind == .rightsNotAccepted), let repo {
          // Refine 404 or missing integration permissions with the installation's manage URL.
          if let diagnosis = try await diagnose(repo, token: token, scope: scope, epoch: epoch) { refined = diagnosis }
        }
        guard epoch == signInEpoch, accountUserIdProvider() == scope else { throw CancellationError() }
        if refined.kind == .rateLimited {
          blockedUntil = max(blockedUntil ?? .distantPast, refined.retryAt ?? Date().addingTimeInterval(60))
        }
        return .failure(refined)
      }
    }

    do {
      let result = try await attempt(token)
      return (epoch == signInEpoch && accountUserIdProvider() == scope) ? result : .failure(changed)
    } catch let rejected as Rejected {
      guard epoch == signInEpoch, accountUserIdProvider() == scope else { return .failure(changed) }
      let refreshed = await tokenProvider(rejected.token)
      if case .failure(let failure) = refreshed {
        // `tokenProvider` itself clears the client on `needs_reauth` / `not_connected`,
        // which bumps `signInEpoch`. Map the token failure before checking `epoch`
        // so an expired GitHub grant still surfaces `.signInExpired` (reconnect prompt)
        // as long as the same DAEX account is still signed in.
        guard accountUserIdProvider() == scope else { return .failure(changed) }
        return .failure(Self.error(for: failure))
      }
      guard epoch == signInEpoch, accountUserIdProvider() == scope else { return .failure(changed) }
      guard case .success(let replacement) = refreshed,
            replacement != rejected.token else {
        return .failure(GitHubDirectError(kind: .signInExpired))
      }
      do {
        let result = try await attempt(replacement)
        return (epoch == signInEpoch && accountUserIdProvider() == scope) ? result : .failure(changed)
      } catch is Rejected {
        return .failure(GitHubDirectError(kind: .signInExpired))
      } catch {
        return .failure(GitHubDirectError(kind: .githubUnavailable))
      }
    } catch {
      return .failure(GitHubDirectError(kind: .githubUnavailable))
    }
  }

  /// The state behind a `404` on a repository, cached for five minutes.
  /// Nil when the repository is fine (a real "not found" inside it).
  private func diagnose(_ repo: GitHubDirectRepoRef, token: String, scope: String, epoch: Int) async throws -> GitHubDirectError? {
    let key = "\(scope)\n\(repo.key)"
    if let cached = diagnoses[key], Date().timeIntervalSince(cached.at) < Self.diagnosisTTL { return cached.error }
    let generation = diagnosisGeneration
    let installations = try await single(path: "/user/installations", query: ["per_page": "100"], token: token, scope: scope, repo: nil, epoch: epoch)
    let grant = GitHubAppInstallationGrant.forOwner(installations, owner: repo.owner)
    var status = 200
    var isPrivate: Bool?
    var sso = false
    do {
      let body = try await single(path: "/repos/\(repo.owner)/\(repo.name)", token: token, scope: scope, repo: repo, epoch: epoch)
      isPrivate = (body as? [String: Any])?["private"] as? Bool
    } catch let error as GitHubDirectError where error.kind == .notFound || error.kind == .forbidden || error.kind == .repoNotReachable {
      status = error.kind == .notFound ? 404 : 403
      sso = error.sso
    }
    let diagnosis = githubDiagnoseRepositoryAccess(repo: repo, grant: grant, repoStatus: status, repoIsPrivate: isPrivate, sso: sso)
    if diagnosisGeneration == generation && signInEpoch == epoch {
      diagnoses[key] = (Date(), diagnosis)
    }
    return diagnosis
  }

  private func list(
    path: String,
    query: [String: String],
    maxPages: Int,
    token: String,
    scope: String,
    repo: GitHubDirectRepoRef?,
    epoch: Int
  ) async throws -> (items: [Any], truncated: Bool) {
    var url: URL? = Self.url(path: path, query: query)
    var items: [Any] = []
    var read = 0
    var unchanged = 0
    defer {
      githubDirectLog.info("github_direct.list pages=\(read, privacy: .public) not_modified=\(unchanged, privacy: .public)")
    }
    while let current = url, read < maxPages {
      let page = try await fetch(current, token: token, scope: scope, repo: repo, epoch: epoch)
      read += 1
      if page.notModified { unchanged += 1 }
      let json = try? JSONSerialization.jsonObject(with: page.body)
      if let array = json as? [Any] {
        items.append(contentsOf: array)
      } else if let runs = (json as? [String: Any])?["check_runs"] as? [Any] {
        items.append(contentsOf: runs)
      } else if let installations = (json as? [String: Any])?["installations"] as? [Any] {
        items.append(contentsOf: installations)
      } else if let repositories = (json as? [String: Any])?["repositories"] as? [Any] {
        items.append(contentsOf: repositories)
      }
      url = page.next
    }
    return (items, url != nil)
  }

  func single(path: String, query: [String: String] = [:], token: String, scope: String, repo: GitHubDirectRepoRef?, epoch: Int) async throws -> Any? {
    guard let url = Self.url(path: path, query: query) else { throw GitHubDirectError(kind: .invalidRequest) }
    let page = try await fetch(url, token: token, scope: scope, repo: repo, epoch: epoch)
    return try? JSONSerialization.jsonObject(with: page.body)
  }

  /// One GET, joined with an identical one in flight. Throws `Rejected` on a
  /// 401 and a `GitHubDirectError` on any other failure.
  private func fetch(_ url: URL, token: String, scope: String, repo: GitHubDirectRepoRef?, epoch: Int) async throws -> Page {
    guard epoch == signInEpoch else { throw CancellationError() }
    let key = "\(scope)\n\(url.absoluteString)"
    let tokenFingerprint = String(GitHubAccountConnection.sha256Hex(token).prefix(16))
    let flightKey = "\(epoch)\n\(tokenFingerprint)\n\(key)"
    let task: Task<Result<Page, GitHubDirectError>, Never>
    if let joined = inFlight[flightKey] {
      task = joined
    } else {
      let cached = pages[key]
      task = Task { @MainActor [session] in
        var request = URLRequest(url: url)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(Self.apiVersion, forHTTPHeaderField: "X-GitHub-Api-Version")
        if let cached { request.setValue(cached.etag, forHTTPHeaderField: "If-None-Match") }
        do {
          let (data, response) = try await session.data(for: request)
          guard let http = response as? HTTPURLResponse else { return .failure(GitHubDirectError(kind: .githubUnavailable)) }
          var headers: [String: String] = [:]
          for (name, value) in http.allHeaderFields {
            if let name = name as? String, let value = value as? String { headers[name.lowercased()] = value }
          }
          if http.statusCode == 304, let cached {
            return .success(Page(status: 304, body: cached.body, next: cached.next, notModified: true, headers: headers))
          }
          let next = githubNextPageURL(headers["link"], apiHost: Self.apiBase.host ?? "api.github.com")
          return .success(Page(status: http.statusCode, body: data, next: next, notModified: false, headers: headers))
        } catch {
          return .failure(GitHubDirectError(kind: .githubUnavailable))
        }
      }
      inFlight[flightKey] = task
    }
    let result = await task.value
    if inFlight[flightKey] == task { inFlight[flightKey] = nil }
    // The sign-in ended while the read ran: its page belongs to another grant.
    guard epoch == signInEpoch else { throw CancellationError() }
    let page: Page
    switch result {
    case .failure(let error): throw error
    case .success(let value): page = value
    }
    noteRateLimit(page.headers)
    if page.notModified {
      if let cached = pages[key] { remember(key, cached) }
      return page
    }
    if page.status == 401 { throw Rejected(token: token) }
    if (200..<300).contains(page.status) {
      if let etag = page.headers["etag"] { remember(key, CachedPage(etag: etag, body: page.body, next: page.next)) }
      return page
    }
    let message = ((try? JSONSerialization.jsonObject(with: page.body)) as? [String: Any])?["message"] as? String ?? ""
    throw githubClassifyDirectResponse(status: page.status, header: { page.headers[$0] }, message: message, now: Date(), repo: repo)
      ?? GitHubDirectError(kind: .forbidden)
  }

  private func clearRepoPages(_ repo: GitHubDirectRepoRef) {
    let marker = "/repos/\(repo.owner)/\(repo.name)/".lowercased()
    let dropped = pages.keys.filter { $0.lowercased().contains(marker) }
    for key in dropped {
      pages[key] = nil
    }
    if !dropped.isEmpty {
      let droppedSet = Set(dropped)
      pageOrder.removeAll { droppedSet.contains($0) }
    }
  }

  private func sendJson(
    method: String,
    path: String,
    body: [String: Any],
    token: String,
    repo: GitHubDirectRepoRef?,
    epoch: Int,
    accept: String = "application/vnd.github+json"
  ) async throws -> Any? {
    guard epoch == signInEpoch else { throw CancellationError() }
    guard let url = Self.url(path: path, query: [:]) else { throw GitHubDirectError(kind: .invalidRequest) }
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.setValue(accept, forHTTPHeaderField: "Accept")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(Self.apiVersion, forHTTPHeaderField: "X-GitHub-Api-Version")
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await session.data(for: request)
    } catch {
      throw GitHubDirectError(kind: .githubUnavailable, owner: repo?.owner, name: repo?.name)
    }
    guard epoch == signInEpoch else { throw CancellationError() }
    guard let http = response as? HTTPURLResponse else {
      throw GitHubDirectError(kind: .githubUnavailable, owner: repo?.owner, name: repo?.name)
    }
    var headers: [String: String] = [:]
    for (name, value) in http.allHeaderFields {
      if let name = name as? String, let value = value as? String { headers[name.lowercased()] = value }
    }
    noteRateLimit(headers)
    if http.statusCode == 401 { throw Rejected(token: token) }
    let json = try? JSONSerialization.jsonObject(with: data)
    if (200..<300).contains(http.statusCode) { return json }
    let message = (json as? [String: Any])?["message"] as? String ?? ""
    throw githubClassifyDirectResponse(status: http.statusCode, header: { headers[$0] }, message: message, now: Date(), repo: repo)
      ?? GitHubDirectError(kind: .forbidden, owner: repo?.owner, name: repo?.name, message: message.isEmpty ? nil : message)
  }

  private func postGraphql(
    query: String,
    variables: [String: Any],
    token: String,
    repo: GitHubDirectRepoRef,
    epoch: Int,
    accept: String = "application/vnd.github+json",
    allowPartialData: Bool = false
  ) async throws -> [String: Any] {
    let raw = try await sendJson(
      method: "POST",
      path: "/graphql",
      body: ["query": query, "variables": variables],
      token: token,
      repo: repo,
      epoch: epoch,
      accept: accept
    )
    let payload = raw as? [String: Any] ?? [:]
    let data = payload["data"] as? [String: Any]
    if let errors = payload["errors"] as? [[String: Any]], let first = errors.first, !(allowPartialData && data != nil) {
      let msg = first["message"] as? String ?? "GitHub GraphQL request failed."
      let type = (first["type"] as? String)?.uppercased() ?? ""
      if type == "RATE_LIMITED" || msg.range(of: "rate limit", options: .caseInsensitive) != nil {
        throw GitHubDirectError(kind: .rateLimited, retryAt: Date().addingTimeInterval(60), owner: repo.owner, name: repo.name, message: msg)
      }
      if msg.range(of: "resource not accessible by integration", options: .caseInsensitive) != nil {
        throw GitHubDirectError(kind: .rightsNotAccepted, owner: repo.owner, name: repo.name, message: msg)
      }
      if type == "NOT_FOUND" {
        throw GitHubDirectError(kind: .notFound, owner: repo.owner, name: repo.name, message: msg)
      }
      throw GitHubDirectError(kind: .forbidden, owner: repo.owner, name: repo.name, message: msg)
    }
    return data ?? [:]
  }

  private func remember(_ key: String, _ page: CachedPage) {
    pages[key] = page
    pageOrder.removeAll { $0 == key }
    pageOrder.append(key)
    while pageOrder.count > Self.etagCacheMax {
      pages[pageOrder.removeFirst()] = nil
    }
  }

  private func noteRateLimit(_ headers: [String: String]) {
    guard let limit = headers["x-ratelimit-limit"].flatMap(Int.init),
          let remaining = headers["x-ratelimit-remaining"].flatMap(Int.init) else { return }
    let reset = headers["x-ratelimit-reset"].flatMap(Double.init).map { Date(timeIntervalSince1970: $0) }
    rateLimit = (limit, remaining, reset)
    if Double(remaining) < Double(limit) * Self.lowRateLimitShare {
      githubDirectLog.notice("github_direct.rate_limit_low remaining=\(remaining, privacy: .public) limit=\(limit, privacy: .public)")
    }
  }

  private static func url(path: String, query: [String: String]) -> URL? {
    var components = URLComponents(url: apiBase, resolvingAgainstBaseURL: false)
    components?.percentEncodedPath = path
    if !query.isEmpty {
      components?.queryItems = query.keys.sorted().map { URLQueryItem(name: $0, value: query[$0]) }
    }
    return components?.url
  }

  private static func error(for failure: GitHubAccountTokenFailure) -> GitHubDirectError {
    switch failure {
    case .signedOut: return GitHubDirectError(kind: .notConnected, reason: "signed_out")
    case .unsupported: return GitHubDirectError(kind: .notConnected, reason: "unsupported")
    case .notConnected: return GitHubDirectError(kind: .notConnected)
    case .needsReauth: return GitHubDirectError(kind: .signInExpired)
    case .unavailable(let retryAt): return GitHubDirectError(kind: .githubUnavailable, retryAt: retryAt)
    case .accountChanged: return GitHubDirectError(kind: .githubUnavailable)
    }
  }

  // MARK: Mapping

  private static func login(_ value: Any?) -> String? { (value as? [String: Any])?["login"] as? String }

  private static func labels(_ value: Any?) -> [String] {
    (value as? [Any] ?? []).compactMap { ($0 as? [String: Any])?["name"] as? String ?? $0 as? String }
  }

  static func pull(_ value: Any) -> GitHubDirectPull? {
    guard let object = value as? [String: Any], let number = (object["number"] as? NSNumber)?.intValue else { return nil }
    let head = object["head"] as? [String: Any] ?? [:]
    let base = object["base"] as? [String: Any] ?? [:]
    return GitHubDirectPull(
      number: number,
      title: object["title"] as? String ?? "",
      state: object["state"] as? String == "closed" ? "closed" : "open",
      draft: object["draft"] as? Bool == true,
      merged: object["merged"] as? Bool == true || object["merged_at"] is String,
      author: login(object["user"]),
      authorAvatarUrl: (object["user"] as? [String: Any])?["avatar_url"] as? String,
      headRef: head["ref"] as? String ?? "",
      headSha: head["sha"] as? String ?? "",
      baseRef: base["ref"] as? String ?? "",
      labels: labels(object["labels"]),
      createdAt: object["created_at"] as? String,
      updatedAt: object["updated_at"] as? String,
      htmlUrl: object["html_url"] as? String
    )
  }

  private static func pullDetail(_ value: Any?) -> GitHubDirectPullDetail? {
    guard let value, let pull = pull(value), let object = value as? [String: Any] else { return nil }
    return GitHubDirectPullDetail(
      pull: pull,
      body: object["body"] as? String ?? "",
      mergeable: object["mergeable"] as? Bool,
      mergeableState: object["mergeable_state"] as? String,
      additions: (object["additions"] as? NSNumber)?.intValue,
      deletions: (object["deletions"] as? NSNumber)?.intValue,
      changedFiles: (object["changed_files"] as? NSNumber)?.intValue,
      commits: (object["commits"] as? NSNumber)?.intValue,
      requestedReviewers: (object["requested_reviewers"] as? [Any] ?? []).compactMap(login),
      nodeId: object["node_id"] as? String
    )
  }

  private static func checkRun(_ value: Any) -> GitHubDirectCheckRun? {
    guard let object = value as? [String: Any], let name = object["name"] as? String else { return nil }
    return GitHubDirectCheckRun(
      name: name,
      status: object["status"] as? String ?? "unknown",
      conclusion: object["conclusion"] as? String,
      appName: (object["app"] as? [String: Any])?["name"] as? String,
      htmlUrl: object["html_url"] as? String
    )
  }

  private static func review(_ value: Any) -> GitHubDirectReview? {
    guard let object = value as? [String: Any], let id = (object["id"] as? NSNumber)?.intValue else { return nil }
    return GitHubDirectReview(
      id: id,
      author: login(object["user"]),
      state: object["state"] as? String ?? "",
      body: object["body"] as? String ?? "",
      submittedAt: object["submitted_at"] as? String
    )
  }

  private static func comment(_ value: Any, kind: String) -> GitHubDirectComment? {
    guard let object = value as? [String: Any], let id = (object["id"] as? NSNumber)?.intValue else { return nil }
    return GitHubDirectComment(
      id: id,
      kind: kind,
      author: login(object["user"]),
      body: object["body"] as? String ?? "",
      createdAt: object["created_at"] as? String,
      path: kind == "review" ? object["path"] as? String : nil,
      line: kind == "review" ? ((object["line"] as? NSNumber) ?? (object["original_line"] as? NSNumber))?.intValue : nil,
      htmlUrl: object["html_url"] as? String
    )
  }

  private static func pullFile(_ value: Any) -> PrFile? {
    guard let object = value as? [String: Any], let filename = object["filename"] as? String else { return nil }
    return PrFile(
      filename: filename,
      status: object["status"] as? String ?? "modified",
      additions: (object["additions"] as? NSNumber)?.intValue ?? 0,
      deletions: (object["deletions"] as? NSNumber)?.intValue ?? 0,
      patch: object["patch"] as? String,
      previousFilename: object["previous_filename"] as? String
    )
  }

  private static func repository(_ value: Any) -> GitHubDirectRepository? {
    guard let object = value as? [String: Any],
          let owner = login(object["owner"]),
          let name = object["name"] as? String else { return nil }
    return GitHubDirectRepository(
      owner: owner,
      name: name,
      fullName: object["full_name"] as? String ?? "\(owner)/\(name)",
      isPrivate: object["private"] as? Bool == true,
      defaultBranch: object["default_branch"] as? String,
      pushedAt: object["pushed_at"] as? String
    )
  }
}
