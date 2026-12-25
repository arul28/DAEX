import os
import XCTest
@testable import ADE

/// The direct client sends the account's GitHub token with every page it
/// follows, so a next page on another host must never be followed.
final class GitHubDirectClientTests: XCTestCase {
  func testNextPageIsFollowedOnlyOnTheGitHubAPIHost() {
    let api = "api.github.com"
    let cases: [(link: String?, expected: String?)] = [
      (#"<https://api.github.com/repos/o/r/pulls?page=2>; rel="next", <https://api.github.com/repos/o/r/pulls?page=5>; rel="last""#,
       "https://api.github.com/repos/o/r/pulls?page=2"),
      (#"<https://api.github.com/repos/o/r/pulls?page=1>; rel="prev", <https://api.github.com/repos/o/r/pulls?page=3>; rel="next""#,
       "https://api.github.com/repos/o/r/pulls?page=3"),
      (#"<https://evil.example/steal?page=2>; rel="next""#, nil),
      (#"<https://api.github.com.evil.example/x?page=2>; rel="next""#, nil),
      (#"<http://api.github.com/repos/o/r/pulls?page=2>; rel="next""#, nil),
      (#"<https://api.github.com/repos/o/r/pulls?page=5>; rel="last""#, nil),
      (nil, nil),
    ]
    for (index, item) in cases.enumerated() {
      XCTAssertEqual(githubNextPageURL(item.link, apiHost: api)?.absoluteString, item.expected, "case \(index)")
    }
  }

  func testDiagnoseRepositoriesAccessCoversAllFiveCausesAndCleanRepos() {
    let full: [String: String] = ["metadata": "read", "contents": "write", "pull_requests": "write", "issues": "write"]
    let installations: [String: Any] = [
      "installations": [
        ["id": 10, "account": ["login": "clean-org", "type": "Organization"], "repository_selection": "all", "permissions": full],
        ["id": 11, "account": ["login": "sel-org", "type": "Organization"], "repository_selection": "selected", "permissions": full],
        ["id": 12, "account": ["login": "ro-user", "type": "User"], "repository_selection": "all", "permissions": ["metadata": "read", "contents": "read"]],
        ["id": 13, "account": ["login": "pending-org", "type": "Organization"], "repository_selection": "all", "permissions": ["metadata": "read", "contents": "read"]],
        ["id": 14, "account": ["login": "paused-org", "type": "Organization"], "repository_selection": "all", "permissions": full, "suspended_at": "2026-12-01T00:00:00Z"],
      ],
    ]
    let selected: [Int: (fullNames: Set<String>, truncated: Bool)] = [
      11: (["sel-org/in-list"], false),
    ]
    let repos: [GitHubDirectRepoRef] = [
      ("clean-org", "good"),
      ("sel-org", "in-list"),
      ("missing-org", "no-app"),
      ("sel-org", "not-selected"),
      ("ro-user", "read-only"),
      ("pending-org", "org-pending"),
      ("paused-org", "suspended"),
    ].compactMap { GitHubDirectRepoRef(owner: $0.0, name: $0.1) }
    let diagnosis = githubDiagnoseRepositoriesAccess(
      repos: repos,
      installations: installations,
      selectedReposByInstallation: selected
    )
    XCTAssertEqual(diagnosis.checkedCount, 7)
    XCTAssertFalse(diagnosis.incomplete)
    XCTAssertEqual(diagnosis.issues.map(\.cause), [
      .appNotInstalled,
      .repoNotSelected,
      .missingPermissions,
      .orgApprovalPending,
      .installationSuspended,
    ])

    let truncated = githubDiagnoseRepositoriesAccess(
      repos: [GitHubDirectRepoRef(owner: "later-org", name: "repo")!],
      installations: installations,
      selectedReposByInstallation: [:],
      installationsTruncated: true
    )
    XCTAssertTrue(truncated.issues.isEmpty)
    XCTAssertTrue(truncated.incomplete)
  }

  @MainActor
  func testIfInitializedCleanupHelpersDoNotInstantiateSharedClient() {
    GitHubDirectClient.resetSharedForTesting()
    defer { GitHubDirectClient.resetSharedForTesting() }

    XCTAssertNil(GitHubDirectClient.existingShared)
    GitHubDirectClient.clearIfInitialized()
    GitHubDirectClient.invalidateDiagnosesIfInitialized()
    GitHubDirectClient.forgetInstallationsIfInitialized()
    XCTAssertNil(GitHubDirectClient.existingShared)

    let created = GitHubDirectClient.shared
    XCTAssertTrue(GitHubDirectClient.existingShared === created)
    GitHubDirectClient.clearIfInitialized()
    XCTAssertTrue(GitHubDirectClient.existingShared === created)
  }

  @MainActor
  func testReadDropsStaleTokenAcrossSameAccountClearAndCancelsRestingPulls() async {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [GitHubDirectEpochStubURLProtocol.self]
    let stubSession = URLSession(configuration: config)
    defer {
      stubSession.invalidateAndCancel()
      GitHubDirectEpochStubURLProtocol.reset()
    }

    let requestCount = OSAllocatedUnfairLock(initialState: 0)
    GitHubDirectEpochStubURLProtocol.handler = { request in
      requestCount.withLock { $0 += 1 }
      let body = #"{"number":7,"title":"Secret PR","state":"open","draft":false,"merged":false,"head":{"ref":"feat","sha":"abcdef1"},"base":{"ref":"main"},"html_url":"https://github.com/o/r/pull/7"}"#
      let response = HTTPURLResponse(
        url: request.url!,
        statusCode: 200,
        httpVersion: nil,
        headerFields: ["ETag": "\"etag-alice\"", "X-RateLimit-Limit": "5000", "X-RateLimit-Remaining": "10"]
      )!
      return (response, Data(body.utf8))
    }

    var tokenContinuation: CheckedContinuation<Result<String, GitHubAccountTokenFailure>, Never>?
    var tokenEnteredContinuation: CheckedContinuation<Void, Never>?
    let client = GitHubDirectClient(
      session: stubSession,
      accountUserIdProvider: { "same-daex-user" },
      tokenProvider: { _ in
        await withCheckedContinuation { cont in
          tokenContinuation = cont
          tokenEnteredContinuation?.resume()
          tokenEnteredContinuation = nil
        }
      }
    )
    let repo = GitHubDirectRepoRef(owner: "o", name: "r")!

    // 1. `read()` captures `signInEpoch` BEFORE `await tokenProvider`: if `clear()`
    //    runs while awaiting the token (same DAEX user switching GitHub accounts),
    //    the stale token is never sent to GitHub and the read fails cleanly.
    let readTask = Task { await client.getPull(repo, number: 7) }
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
      if tokenContinuation != nil {
        cont.resume()
      } else {
        tokenEnteredContinuation = cont
      }
    }
    client.clear()
    tokenContinuation?.resume(returning: .success("ghu_alice_old_token"))
    tokenContinuation = nil
    let readResult = await readTask.value
    if case .failure(let error) = readResult {
      XCTAssertEqual(error.kind, .githubUnavailable)
    } else {
      XCTFail("Expected stale-epoch read to fail, got \(readResult)")
    }
    XCTAssertEqual(
      requestCount.withLock { $0 },
      0,
      "Stale GitHub token must never reach URLSession after clear()"
    )

    // 2. `clear()` cancels in-flight `restingPull` tasks and never returns stale pull data.
    let restingTask = Task { await client.restingPull(repo, number: 7, force: true) }
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
      if tokenContinuation != nil {
        cont.resume()
      } else {
        tokenEnteredContinuation = cont
      }
    }
    client.clear()
    tokenContinuation?.resume(returning: .success("ghu_alice_resting_token"))
    tokenContinuation = nil
    let restingResult = await restingTask.value
    if case .failure(let error) = restingResult {
      XCTAssertEqual(error.kind, .githubUnavailable)
    } else {
      XCTFail("Expected cleared restingPull to fail, got \(restingResult)")
    }
    XCTAssertEqual(requestCount.withLock { $0 }, 0)
  }

  @MainActor
  func testReadPreservesSignInExpiredWhen401RefreshClearsClient() async {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [GitHubDirectEpochStubURLProtocol.self]
    let stubSession = URLSession(configuration: config)
    defer {
      stubSession.invalidateAndCancel()
      GitHubDirectEpochStubURLProtocol.reset()
    }

    GitHubDirectEpochStubURLProtocol.handler = { request in
      let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
      return (response, Data(#"{"message":"Bad credentials"}"#.utf8))
    }

    var clientBox: GitHubDirectClient?
    let client = GitHubDirectClient(
      session: stubSession,
      accountUserIdProvider: { "same-daex-user" },
      tokenProvider: { rejected in
        if rejected != nil {
          // Simulates `dropToken()` clearing the client when the server answers `needs_reauth`.
          clientBox?.clear()
          return .failure(.needsReauth(nil))
        }
        return .success("ghu_expired_token")
      }
    )
    clientBox = client

    let repo = GitHubDirectRepoRef(owner: "o", name: "r")!
    let result = await client.getPull(repo, number: 7)
    if case .failure(let error) = result {
      XCTAssertEqual(error.kind, .signInExpired)
    } else {
      XCTFail("Expected .signInExpired after 401 -> needs_reauth, got \(result)")
    }
  }
}

private final class GitHubDirectEpochStubURLProtocol: URLProtocol {
  private static let lock = NSLock()
  nonisolated(unsafe) static var handler: ((URLRequest) -> (HTTPURLResponse, Data))?

  static func reset() {
    lock.lock()
    handler = nil
    lock.unlock()
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    Self.lock.lock()
    let current = Self.handler
    Self.lock.unlock()
    guard let (response, data) = current?(request) else {
      client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
      return
    }
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}
