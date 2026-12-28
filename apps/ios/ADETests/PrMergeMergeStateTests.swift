import XCTest
@testable import ADE

/// Covers the GitHub merge-state parity fields on `PrStatus` /
/// `PrActionCapabilities` and the PR list and detail rules around them. The
/// JSON shapes mirror the three desktop scenarios (merge-ready,
/// review-requested, CI-failing) the mobile snapshot carries over sync.
final class PrMergeMergeStateTests: XCTestCase {
  private func decodeStatus(_ json: String) throws -> PrStatus {
    try JSONDecoder().decode(PrStatus.self, from: Data(json.utf8))
  }

  // MARK: - PrStatus decoding (new fields)

  func testMergeReadyStatusDecodesCleanApproved() throws {
    let status = try decodeStatus(#"""
    {
      "prId": "pr-401",
      "state": "open",
      "checksStatus": "passing",
      "reviewStatus": "approved",
      "isMergeable": true,
      "mergeConflicts": false,
      "behindBaseBy": 0,
      "mergeStateStatus": "clean",
      "reviewDecision": "approved",
      "approvalsCount": 2,
      "requiredApprovals": 1,
      "mergeabilityComputing": false,
      "canBypass": false,
      "headSha": "abc123"
    }
    """#)

    XCTAssertEqual(status.mergeStateStatus, .clean)
    XCTAssertEqual(status.reviewDecision, .approved)
    XCTAssertEqual(status.approvalsCount, 2)
    XCTAssertEqual(status.requiredApprovals, 1)
    XCTAssertEqual(status.mergeabilityComputing, false)
    XCTAssertEqual(status.canBypass, false)
    XCTAssertEqual(status.headSha, "abc123")
  }

  func testReviewRequestedStatusDecodesBlocked() throws {
    let status = try decodeStatus(#"""
    {
      "prId": "pr-402",
      "state": "open",
      "checksStatus": "passing",
      "reviewStatus": "requested",
      "isMergeable": false,
      "mergeConflicts": false,
      "behindBaseBy": 0,
      "mergeStateStatus": "blocked",
      "reviewDecision": "review_required",
      "approvalsCount": 0,
      "requiredApprovals": 1,
      "canBypass": true,
      "headSha": "def456"
    }
    """#)

    XCTAssertEqual(status.mergeStateStatus, .blocked)
    XCTAssertEqual(status.reviewDecision, .reviewRequired)
    XCTAssertEqual(status.approvalsCount, 0)
    XCTAssertEqual(status.requiredApprovals, 1)
    XCTAssertEqual(status.canBypass, true)
  }

  func testCiFailingStatusDecodesUnstable() throws {
    let status = try decodeStatus(#"""
    {
      "prId": "pr-403",
      "state": "open",
      "checksStatus": "failing",
      "reviewStatus": "approved",
      "isMergeable": false,
      "mergeConflicts": false,
      "behindBaseBy": 0,
      "mergeStateStatus": "unstable",
      "reviewDecision": "approved",
      "approvalsCount": 1,
      "requiredApprovals": 1
    }
    """#)

    XCTAssertEqual(status.mergeStateStatus, .unstable)
    XCTAssertEqual(status.reviewDecision, .approved)
  }

  func testLegacyStatusWithoutNewFieldsStillDecodes() throws {
    // Older hosts omit every new field; decode must succeed with nils.
    let status = try decodeStatus(#"""
    {
      "prId": "pr-legacy",
      "state": "open",
      "checksStatus": "none",
      "reviewStatus": "none",
      "isMergeable": true,
      "mergeConflicts": false,
      "behindBaseBy": 0
    }
    """#)

    XCTAssertNil(status.mergeStateStatus)
    XCTAssertNil(status.reviewDecision)
    XCTAssertNil(status.approvalsCount)
    XCTAssertNil(status.requiredApprovals)
    XCTAssertNil(status.canBypass)
    XCTAssertNil(status.headSha)
  }

  func testUnknownMergeStateAndReviewDecisionDecodeSafely() throws {
    // A new GitHub enum value must not fail the whole snapshot decode:
    // unknown mergeStateStatus → .unknown, unknown reviewDecision → nil.
    let status = try decodeStatus(#"""
    {
      "prId": "pr-future",
      "state": "open",
      "checksStatus": "passing",
      "reviewStatus": "approved",
      "isMergeable": true,
      "mergeConflicts": false,
      "behindBaseBy": 0,
      "mergeStateStatus": "some_new_value",
      "reviewDecision": "some_new_decision"
    }
    """#)

    XCTAssertEqual(status.mergeStateStatus, .unknown)
    XCTAssertNil(status.reviewDecision)
  }

  func testHasHooksMergeStateDecodesFromSnakeCase() throws {
    let status = try decodeStatus(#"""
    {
      "prId": "pr-hooks",
      "state": "open",
      "checksStatus": "passing",
      "reviewStatus": "approved",
      "isMergeable": true,
      "mergeConflicts": false,
      "behindBaseBy": 0,
      "mergeStateStatus": "has_hooks"
    }
    """#)
    XCTAssertEqual(status.mergeStateStatus, .hasHooks)
  }

  // MARK: - PrActionCapabilities decoding (new fields)

  func testCapabilitiesDecodeNewMergeFields() throws {
    let caps = try JSONDecoder().decode(PrActionCapabilities.self, from: Data(#"""
    {
      "prId": "pr-402",
      "canOpenInGithub": true,
      "canMerge": false,
      "canClose": true,
      "canReopen": false,
      "canRequestReviewers": true,
      "canRerunChecks": true,
      "canComment": true,
      "canUpdateDescription": true,
      "canDelete": false,
      "mergeBlockedReason": "Review required",
      "mergeStateStatus": "blocked",
      "canBypass": true,
      "canUpdateBranch": false,
      "requiresLive": true
    }
    """#.utf8))

    XCTAssertEqual(caps.mergeStateStatus, .blocked)
    XCTAssertEqual(caps.canBypass, true)
    XCTAssertEqual(caps.canUpdateBranch, false)
  }

  func testCapabilitiesDecodeWithoutNewFields() throws {
    let caps = try JSONDecoder().decode(PrActionCapabilities.self, from: Data(#"""
    {
      "prId": "pr-legacy",
      "canOpenInGithub": true,
      "canMerge": true,
      "canClose": true,
      "canReopen": false,
      "canRequestReviewers": true,
      "canRerunChecks": true,
      "canComment": true,
      "canUpdateDescription": true,
      "canDelete": false,
      "requiresLive": true
    }
    """#.utf8))

    XCTAssertNil(caps.mergeStateStatus)
    XCTAssertNil(caps.canBypass)
    XCTAssertNil(caps.canUpdateBranch)
  }

  // MARK: - Checklist derivation

  // MARK: - canAttemptMerge

  // MARK: - Bypass gating

  // MARK: - Default commit message

  // MARK: - Command line

  // MARK: - Mobile GitHub projection reliability

  func testGitHubSnapshotDecodesProjectionHistoryCounts() throws {
    let snapshot = try JSONDecoder().decode(GitHubPrSnapshot.self, from: Data(#"""
    {
      "repo": { "owner": "arul28", "name": "ADE", "defaultBranch": "main" },
      "viewerLogin": "arul28",
      "repoPullRequests": [],
      "externalPullRequests": [],
      "syncedAt": "2026-07-17T12:00:00Z",
      "history": {
        "includeExternalClosed": false,
        "pageLimit": 0,
        "repoPullRequestsLoaded": 2,
        "repoPullRequestsMayHaveMore": false,
        "repoPullRequestCounts": { "open": 2, "closed": 17, "merged": 834 }
      }
    }
    """#.utf8))

    XCTAssertEqual(snapshot.history?.repoPullRequestCounts?.open, 2)
    XCTAssertEqual(snapshot.history?.repoPullRequestCounts?.merged, 834)
    XCTAssertEqual(snapshot.history?.repoPullRequestCounts?.closed, 17)
    XCTAssertNil(snapshot.writeViewerLogin)
  }

  func testGitHubSnapshotDecodesWriteViewerLogin() throws {
    let snapshot = try JSONDecoder().decode(GitHubPrSnapshot.self, from: Data(#"""
    {
      "repo": { "owner": "arul28", "name": "ADE", "defaultBranch": "main" },
      "viewerLogin": "arul28",
      "writeViewerLogin": "ade-bot",
      "repoPullRequests": [],
      "externalPullRequests": [],
      "syncedAt": "2026-08-26T12:00:00Z"
    }
    """#.utf8))

    XCTAssertEqual(snapshot.viewerLogin, "arul28")
    XCTAssertEqual(snapshot.writeViewerLogin, "ade-bot")
  }

  func testPrCommentDecodesReactionSnapshotFields() throws {
    let comment = try JSONDecoder().decode(PrComment.self, from: Data(#"""
    {
      "id": "comment-1",
      "author": "octocat",
      "body": "Looks good",
      "source": "issue",
      "url": "https://github.com/arul28/ADE/pull/1#issuecomment-55",
      "path": null,
      "line": null,
      "createdAt": "2026-08-26T12:00:00Z",
      "updatedAt": "2026-08-26T12:01:00Z",
      "githubId": 55,
      "nodeId": "IC_kwDOComment",
      "reactions": [
        { "id": "roll-up", "content": "+1", "user": "", "count": 3 },
        { "id": "r2", "content": "heart", "user": "arul28" }
      ]
    }
    """#.utf8))

    XCTAssertEqual(comment.githubId, 55)
    XCTAssertEqual(comment.nodeId, "IC_kwDOComment")
    XCTAssertEqual(comment.reactions?.count, 2)
    XCTAssertEqual(comment.reactions?.first?.content, "+1")
    XCTAssertEqual(comment.reactions?.first?.count, 3)
    XCTAssertEqual(comment.reactions?.last?.user, "arul28")
  }

  func testPrCommentDecodesWithoutReactionSnapshotFields() throws {
    let comment = try JSONDecoder().decode(PrComment.self, from: Data(#"""
    {
      "id": "comment-legacy",
      "author": "octocat",
      "body": "Queued",
      "source": "issue",
      "url": null,
      "path": null,
      "line": null,
      "createdAt": "2026-08-26T12:00:00Z",
      "updatedAt": null
    }
    """#.utf8))

    XCTAssertNil(comment.githubId)
    XCTAssertNil(comment.nodeId)
    XCTAssertNil(comment.reactions)
  }

  func testPrDetailDecodesNodeIdAndReactions() throws {
    let detail = try JSONDecoder().decode(PrDetail.self, from: Data(#"""
    {
      "prId": "pr-1",
      "title": "Outside the loaded history",
      "body": "Ship it",
      "nodeId": "PR_kwDOPull",
      "reactions": [
        { "id": "roll-up", "content": "hooray", "user": "", "count": 2 }
      ],
      "assignees": [],
      "author": { "login": "octocat" },
      "isDraft": false,
      "labels": [],
      "requestedReviewers": [],
      "milestone": null,
      "linkedIssues": []
    }
    """#.utf8))

    XCTAssertEqual(detail.title, "Outside the loaded history")
    XCTAssertEqual(detail.nodeId, "PR_kwDOPull")
    XCTAssertEqual(detail.reactions?.first?.content, "hooray")
    XCTAssertEqual(detail.reactions?.first?.count, 2)
  }

  func testPrReviewThreadCommentDecodesReactionSnapshotFields() throws {
    let comment = try JSONDecoder().decode(PrReviewThreadComment.self, from: Data(#"""
    {
      "id": "thread-comment-1",
      "author": "reviewer",
      "authorAvatarUrl": null,
      "body": "nit",
      "url": null,
      "createdAt": "2026-08-26T12:00:00Z",
      "updatedAt": null,
      "githubId": 99,
      "reactions": [
        { "id": "r1", "content": "eyes", "user": "octocat" }
      ]
    }
    """#.utf8))

    XCTAssertEqual(comment.githubId, 99)
    XCTAssertEqual(comment.reactions?.first?.content, "eyes")
    XCTAssertEqual(comment.reactions?.first?.user, "octocat")
  }

  func testReconcileKeepsMappedTerminalPrVisibleWhenProjectionOmitsIt() {
    let mapped = mappedPr(state: "merged")
    let reconciled = prReconcileGitHubPullRequests(snapshotItems: [], mappedPrs: [mapped])

    XCTAssertEqual(reconciled.count, 1)
    XCTAssertEqual(reconciled[0].state, "merged")
    XCTAssertEqual(reconciled[0].linkedPrId, mapped.id)
    XCTAssertEqual(reconciled[0].linkedLaneId, mapped.laneId)
  }

  func testReconcileLetsReplicatedTerminalStateOverrideStaleOpenProjection() {
    let mapped = mappedPr(state: "closed")
    let reconciled = prReconcileGitHubPullRequests(
      snapshotItems: [githubItem(state: "open")],
      mappedPrs: [mapped]
    )

    XCTAssertEqual(reconciled.count, 1)
    XCTAssertEqual(reconciled[0].state, "closed")
    XCTAssertEqual(reconciled[0].linkedPrId, mapped.id)
  }

  func testReconcileLetsNewerReplicatedReopenOverrideStaleClosedProjection() {
    let mapped = mappedPr(state: "open")
    let reconciled = prReconcileGitHubPullRequests(
      snapshotItems: [githubItem(state: "closed")],
      mappedPrs: [mapped]
    )

    XCTAssertEqual(reconciled.count, 1)
    XCTAssertEqual(reconciled[0].state, "open")
    XCTAssertEqual(reconciled[0].updatedAt, mapped.updatedAt)
  }

  /// Another machine's lane fills only a row the workspace owner does not
  /// link; the project link always wins, the first other machine wins over a
  /// later one, and no other machine's PR row id ever becomes `linkedPrId`.
  func testRemoteLaneLinksFillOnlyRowsTheWorkspaceMachineDoesNotLink() {
    func link(_ machineKey: String, owner: String = "arul28", number: Int = 849) -> PrRemoteLaneLink {
      PrRemoteLaneLink(
        repoOwner: owner, repoName: "ADE", githubPrNumber: number,
        laneId: workRemoteLaneId(machineKey: machineKey, laneId: "lane-\(machineKey)"),
        laneName: "lane on \(machineKey)", machineKey: machineKey, machineName: machineKey
      )
    }
    var workspaceLinked = githubItem(state: "open")
    workspaceLinked.linkedPrId = "pr-849"
    workspaceLinked.linkedLaneId = "lane-849"
    var external = githubItem(state: "open")
    external.scope = "external"

    let cases: [(item: GitHubPrListItem, links: [PrRemoteLaneLink], laneId: String?, laneName: String?)] = [
      (githubItem(state: "open"), [link("mac-b")], workRemoteLaneId(machineKey: "mac-b", laneId: "lane-mac-b"), "lane on mac-b"),
      (githubItem(state: "open"), [link("mac-b", owner: "ARUL28")], workRemoteLaneId(machineKey: "mac-b", laneId: "lane-mac-b"), "lane on mac-b"),
      (githubItem(state: "open"), [link("mac-b"), link("pc-c")], workRemoteLaneId(machineKey: "mac-b", laneId: "lane-mac-b"), "lane on mac-b"),
      (githubItem(state: "open"), [link("mac-b", number: 850)], nil, nil),
      (workspaceLinked, [link("mac-b")], "lane-849", nil),
      (external, [link("mac-b")], nil, nil),
    ]
    for (index, testCase) in cases.enumerated() {
      let merged = prApplyRemoteLaneLinks([testCase.item], links: testCase.links)
      XCTAssertEqual(merged.count, 1, "case \(index)")
      XCTAssertEqual(merged[0].linkedLaneId, testCase.laneId, "case \(index)")
      XCTAssertEqual(merged[0].linkedLaneName, testCase.laneName, "case \(index)")
      XCTAssertEqual(merged[0].linkedPrId, testCase.item.linkedPrId, "case \(index)")
    }
  }

  func testSyntheticGitHubRouteRoundTripsCoordinates() {
    let route = prSyntheticGitHubId(repoOwner: "arul28", repoName: "ADE", githubPrNumber: 849)
    let coords = prGitHubCoordinates(fromRouteId: route)

    XCTAssertEqual(route, "gh:arul28/ADE#849")
    XCTAssertEqual(coords?.repoOwner, "arul28")
    XCTAssertEqual(coords?.repoName, "ADE")
    XCTAssertEqual(coords?.githubPrNumber, 849)
  }

  /// The host's `parseSyntheticGithubPrId` is now a strict regex because every
  /// PR mutation resolves through it. The iOS parser decides whether this client
  /// treats a route id as actionable at all, so it has to reject the same ids —
  /// otherwise the detail screen offers Merge and Close for a target the host
  /// will refuse, and a crafted deep link becomes a live-looking action row.
  func testSyntheticGitHubRouteRejectsIdsThatEscapeTheRepoSegment() {
    // The traversal payload the host regex was tightened for: a permissive repo
    // group let this resolve to a caller-chosen API path.
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:x/../../user/repos#999#1"))
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/repo/extra#1"))
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/re#po#1"))
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/.#1"))
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/..#1"))
    XCTAssertNil(prGitHubCoordinates(fromUrl: "https://github.com/owner/../pull/1"))
    XCTAssertNil(prGitHubCoordinates(fromUrl: "javascript://github.com/owner/repo/pull/1"))
    let validUrl = prGitHubCoordinates(fromUrl: "https://github.com/arul28/DAEX/pull/3412")
    XCTAssertEqual(validUrl?.repoOwner, "arul28")
    XCTAssertEqual(validUrl?.repoName, "DAEX")
    XCTAssertEqual(validUrl?.githubPrNumber, 3412)
  }

  /// A tap on a PR that never reached this phone's lists ended in "not
  /// available on this phone". It now opens by its GitHub address.
  func testRequestForAnUnlistedPullRequestOpensByItsGitHubAddress() {
    let project = PrDetailRouteScope(repoOwner: "arul28", repoName: "ADE")
    func route(_ request: PrNavigationRequest, _ repo: PrDetailRouteScope?) -> String? {
      let target = prNavigationTarget(for: request, pullRequests: [], githubItems: [])
      guard !prNavigationRowIsLoaded(target, pullRequests: []) else { return "loaded" }
      return prNavigationGitHubRoute(for: request, projectRepo: repo).map {
        prSyntheticGitHubId(repoOwner: $0.repoOwner, repoName: $0.repoName, githubPrNumber: $0.githubPrNumber)
      }
    }

    // A row on another computer: the sender's address wins over the project's repository.
    let elsewhere = PrNavigationRequest(prId: "row-on-another-mac", prNumber: 7, githubUrl: "https://github.com/acme/web/pull/7")
    XCTAssertEqual(route(elsewhere, project), "gh:acme/web#7")
    XCTAssertEqual(route(PrNavigationRequest(prNumber: 8, repoOwner: "acme", repoName: "web"), project), "gh:acme/web#8")
    XCTAssertEqual(route(PrNavigationRequest(prNumber: 9), project), "gh:arul28/ADE#9")
    XCTAssertNil(route(PrNavigationRequest(prNumber: 9), nil), "a number alone names no pull request")
    XCTAssertNil(route(PrNavigationRequest(prId: "row", prNumber: 9), project), "the row can belong to another project")

    let item = githubItem(state: "open")
    let listed = prNavigationTarget(for: PrNavigationRequest(prNumber: 849), pullRequests: [], githubItems: [item])
    XCTAssertTrue(prNavigationRowIsLoaded(listed, pullRequests: []))
  }

  func testGitHubLinksNameThePageTheyOpen() throws {
    func link(_ address: String) throws -> WorkGitHubLink? { WorkGitHubLink(try XCTUnwrap(URL(string: address))) }
    let files = try XCTUnwrap(link("https://github.com/arul28/ADE/pull/12/files#diff-1"))
    XCTAssertEqual(files.kind, .pullRequest)
    XCTAssertEqual(files.label, "arul28/ADE #12")
    XCTAssertEqual(files.pullRequestTab, .files)
    XCTAssertEqual(try link("https://github.com/arul28/ADE/issues/3014#issuecomment-1")?.kind, .issue)
    for page in ["/pulls", "/issues", "/issues/new", "/pull/12.diff", "/commit/abc", ""] {
      XCTAssertNil(try link("https://github.com/arul28/ADE\(page)"), page)
    }
    XCTAssertNil(try link("https://example.com/arul28/ADE/pull/12"))
  }

  func testSyntheticGitHubRouteRejectsMalformedSegments() {
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:/repo#1"), "empty owner")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/#1"), "empty repo")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:-owner/repo#1"), "leading hyphen owner")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:own er/repo#1"), "space in owner")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/repo#0"), "zero PR number")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/repo#+1"), "signed PR number")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/repo#-1"), "negative PR number")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "gh:owner/repo#"), "missing PR number")
    XCTAssertNil(prGitHubCoordinates(fromRouteId: "owner/repo#1"), "missing gh: prefix")
  }

  func testSyntheticGitHubRouteAcceptsRealGitHubNameGrammar() {
    let dotted = prGitHubCoordinates(fromRouteId: "gh:my-org/my.repo_name-2#12")
    XCTAssertEqual(dotted?.repoOwner, "my-org")
    XCTAssertEqual(dotted?.repoName, "my.repo_name-2")
    XCTAssertEqual(dotted?.githubPrNumber, 12)
  }

  /// Merging no longer deletes the head branch (`LandPrArgs.deleteRemoteBranch`
  /// defaults to false) and closing never did, so the confirmation has to say
  /// the branch survives rather than leave the user guessing.
  func testCloseConfirmationCopyPromisesTheBranchIsKept() {
    XCTAssertEqual(prCloseConfirmationTitle(prNumber: 849), "Close pull request #849?")
    XCTAssertEqual(prCloseConfirmationTitle(prNumber: nil), "Close pull request?")
    XCTAssertEqual(prCloseConfirmationTitle(prNumber: 0), "Close pull request?")

    let message = prCloseConfirmationMessage(headBranch: "ade/prs-tab-ux-ledger")
    XCTAssertTrue(message.contains("ade/prs-tab-ux-ledger"))
    XCTAssertTrue(message.contains("kept"))
    XCTAssertTrue(message.contains("reopen"))
    XCTAssertFalse(prCloseConfirmationMessage(headBranch: "   ").contains("The branch  "))
  }

  func testPartialMobileDetailRetainsLastGoodSidecars() {
    let previous = PullRequestSnapshot(
      detail: nil,
      status: nil,
      checks: [check(name: "CI", conclusion: "success")],
      reviews: [],
      comments: [],
      files: [PrFile(filename: "old.swift", status: "modified", additions: 1, deletions: 0, patch: nil, previousFilename: nil)],
      commits: nil
    )
    let incoming = PullRequestSnapshot(
      detail: nil,
      status: nil,
      checks: [],
      reviews: [],
      comments: [],
      files: [PrFile(filename: "new.swift", status: "added", additions: 2, deletions: 0, patch: nil, previousFilename: nil)],
      commits: nil
    )

    let merged = prMergeMobileGithubSnapshot(
      incoming: incoming,
      previous: previous,
      unavailableParts: ["checks"]
    )

    XCTAssertEqual(merged.checks.map(\.name), ["CI"])
    XCTAssertEqual(merged.files.map(\.filename), ["new.swift"])
  }

  // MARK: - mobileCacheV1 PR chat link snapshots & legacy precedence

  func testMobileCachePrChatLinkSnapshotsOverrideStaleCrrAndClearOnLegacyHydration() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-pr-links-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: dir)
    defer {
      database.close()
      try? FileManager.default.removeItem(at: dir)
    }
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
      values ('project-1', '/tmp/project-1', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z');
      insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at)
      values ('lane-primary', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project-1', 'active', '2026-03-17T00:00:00.000Z');
    """)
    database.setActiveProjectId("project-1")

    let wireJson = """
      {
        "id": "pr-links",
        "laneId": "lane-primary",
        "projectId": "project-1",
        "repoOwner": "arul28",
        "repoName": "ADE",
        "githubPrNumber": 101,
        "githubUrl": "https://github.com/arul28/ADE/pull/101",
        "title": "PR with chat links",
        "state": "open",
        "baseBranch": "main",
        "headBranch": "ade/pr-links",
        "checksStatus": "passing",
        "reviewStatus": "approved",
        "additions": 3,
        "deletions": 1,
        "createdAt": "2026-03-17T00:10:00.000Z",
        "updatedAt": "2026-03-17T00:12:00.000Z",
        "chatSessionIds": ["chat-own", "chat-coord"],
        "crossLaneChatSessionIds": ["chat-coord"],
        "dismissedChatSessionIds": ["chat-unlinked"]
      }
      """
    let decodedPr = try JSONDecoder().decode(PrSummary.self, from: Data(wireJson.utf8))
    XCTAssertEqual(decodedPr.chatSessionIds, ["chat-own", "chat-coord"])
    XCTAssertEqual(decodedPr.crossLaneChatSessionIds, ["chat-coord"])
    XCTAssertEqual(decodedPr.dismissedChatSessionIds, ["chat-unlinked"])

    // Stale legacy CRR rows that predate mobileCacheV1.
    try database.executeSqlForTesting("""
      insert into pull_request_chat_sessions(id, project_id, pr_id, lane_id, session_id, created_at, updated_at)
      values ('crr-edge-1', 'project-1', 'pr-links', 'lane-primary', 'chat-stale-crr', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z');
      insert into pull_request_chat_session_dismissals(id, project_id, pr_id, session_id, created_at, updated_at)
      values ('crr-dismiss-1', 'project-1', 'pr-links', 'chat-stale-dismiss', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z');
    """)

    // mobileCacheV1 hydration persists authoritative link snapshots, overriding stale CRR rows.
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [decodedPr], snapshots: [], snapshotScope: "none"),
      pruneStale: false,
      expectedProjectId: "project-1",
      persistChatLinks: true
    )

    let cached = try XCTUnwrap(database.fetchPullRequestListItems().first(where: { $0.id == "pr-links" }))
    XCTAssertEqual(cached.chatSessionIds, ["chat-own", "chat-coord"])
    XCTAssertEqual(cached.crossLaneChatSessionIds, ["chat-coord"])
    XCTAssertEqual(cached.dismissedChatSessionIds, ["chat-unlinked"])

    // Unlinking the last chat omits chatSessionIds (nil); snapshot stays authoritative
    // and must not resurrect the stale CRR row.
    var unlinkedPr = decodedPr
    unlinkedPr.chatSessionIds = nil
    unlinkedPr.crossLaneChatSessionIds = nil
    unlinkedPr.dismissedChatSessionIds = ["chat-unlinked", "chat-own"]
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [unlinkedPr], snapshots: [], snapshotScope: "none"),
      pruneStale: false,
      expectedProjectId: "project-1",
      persistChatLinks: true
    )

    let afterUnlink = try XCTUnwrap(database.fetchPullRequestListItems().first(where: { $0.id == "pr-links" }))
    XCTAssertNil(afterUnlink.chatSessionIds)
    XCTAssertNil(afterUnlink.crossLaneChatSessionIds)
    XCTAssertEqual(afterUnlink.dismissedChatSessionIds, ["chat-unlinked", "chat-own"])

    // Legacy CRR hydration clears the snapshot so live CRR rows are authoritative again.
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [unlinkedPr], snapshots: [], snapshotScope: "none"),
      pruneStale: false,
      expectedProjectId: "project-1",
      persistChatLinks: false
    )

    let legacy = try XCTUnwrap(database.fetchPullRequestListItems().first(where: { $0.id == "pr-links" }))
    XCTAssertEqual(legacy.chatSessionIds, ["chat-stale-crr"])
    XCTAssertEqual(legacy.dismissedChatSessionIds, ["chat-stale-dismiss"])
  }

  func testMobileCachePrHydrationPersistsMergeConflictsAndPrunesMissingRows() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-pr-conflicts-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: dir)
    defer {
      database.close()
      try? FileManager.default.removeItem(at: dir)
    }
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
      values ('project-1', '/tmp/project-1', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z');
      insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at)
      values ('lane-primary', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project-1', 'active', '2026-03-17T00:00:00.000Z');
    """)
    database.setActiveProjectId("project-1")

    let wireJson = """
      {
        "id": "pr-conflict",
        "laneId": "lane-primary",
        "projectId": "project-1",
        "repoOwner": "arul28",
        "repoName": "ADE",
        "githubPrNumber": 202,
        "githubUrl": "https://github.com/arul28/ADE/pull/202",
        "title": "Conflicting PR",
        "state": "open",
        "baseBranch": "main",
        "headBranch": "ade/pr-conflict",
        "checksStatus": "passing",
        "reviewStatus": "approved",
        "additions": 4,
        "deletions": 2,
        "createdAt": "2026-03-17T00:10:00.000Z",
        "updatedAt": "2026-03-17T00:12:00.000Z",
        "mergeConflicts": true
      }
      """
    let conflictingPr = try JSONDecoder().decode(PrSummary.self, from: Data(wireJson.utf8))
    XCTAssertEqual(conflictingPr.mergeConflicts, true)

    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [conflictingPr], snapshots: [], snapshotScope: "none"),
      pruneStale: true,
      expectedProjectId: "project-1",
      persistChatLinks: true
    )
    XCTAssertEqual(database.fetchPullRequests().first?.mergeConflicts, true)
    XCTAssertEqual(database.fetchPullRequestListItems().first?.mergeConflicts, true)
    XCTAssertEqual(database.fetchActivePullRequestIds(), ["pr-conflict"])

    // Legacy CRR hydration omitting mergeConflicts must keep stored conflict state.
    var omittedConflictPr = conflictingPr
    omittedConflictPr.mergeConflicts = nil
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [omittedConflictPr], snapshots: [], snapshotScope: "none"),
      pruneStale: false,
      expectedProjectId: "project-1",
      persistChatLinks: false
    )
    XCTAssertEqual(database.fetchPullRequestListItems().first?.mergeConflicts, true)

    // mobileCacheV1 hydration authoritatively clears conflicts when false or nil.
    var resolvedPr = conflictingPr
    resolvedPr.mergeConflicts = false
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [resolvedPr], snapshots: [], snapshotScope: "none"),
      pruneStale: false,
      expectedProjectId: "project-1",
      persistChatLinks: true
    )
    XCTAssertEqual(database.fetchPullRequests().first?.mergeConflicts, false)
    XCTAssertEqual(database.fetchPullRequestListItems().first?.mergeConflicts, false)

    var mergedPr = resolvedPr
    mergedPr.state = "merged"
    mergedPr.mergedAt = "2026-03-17T01:00:00.000Z"
    mergedPr.mergeConflicts = nil
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 1, prs: [mergedPr], snapshots: [], snapshotScope: "none"),
      pruneStale: true,
      expectedProjectId: "project-1",
      persistChatLinks: true
    )
    XCTAssertNil(database.fetchPullRequestListItems().first?.mergeConflicts)
    XCTAssertTrue(database.fetchActivePullRequestIds().isEmpty)

    // Full response prunes rows absent from hydratable PRs.
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(refreshedCount: 0, prs: [], snapshots: [], snapshotScope: "none"),
      pruneStale: true,
      expectedProjectId: "project-1",
      persistChatLinks: true
    )
    XCTAssertTrue(database.fetchPullRequests().isEmpty)
  }

  @MainActor
  func testMobileCacheActivePrListReconcilesMissingOpenIdsWithoutGithubRefresh() async throws {
    let keys = ["ade.sync.hostProfile", "ade.sync.hostProfiles", "ade.sync.remoteCommandDescriptors"]
    let defaults = UserDefaults.standard
    let savedDefaults = keys.map { defaults.data(forKey: $0) }
    keys.forEach { defaults.removeObject(forKey: $0) }
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-pr-sync-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: dir)
    let service = SyncService(database: database)
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      database.close()
      try? FileManager.default.removeItem(at: dir)
      for (key, value) in zip(keys, savedDefaults) { defaults.set(value, forKey: key) }
    }
    XCTAssertNil(database.initializationError)

    try database.executeSqlForTesting("""
      insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
      values ('project-1', '/tmp/project-1', 'ADE', 'main', '2026-03-17T00:00:00.000Z', '2026-03-17T00:00:00.000Z');
      insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at)
      values ('lane-primary', 'project-1', 'Primary', 'primary', 'main', 'main', '/tmp/project-1', 'active', '2026-03-17T00:00:00.000Z');
    """)

    service.beginOutboundEnvelopeCaptureForTesting()
    service.configureConnectedTransportForTesting()
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "cache-host", "deviceName": "Desktop"],
      "serverDbSiteId": "cache-site",
      "serverDbVersion": 700,
      "features": ["mobileCacheV1": ["enabled": true]],
    ])
    // Let hello's initial hydration task exit cleanly while activeProjectId is nil.
    await Task.yield()
    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-1")
    service.setNetworkPathForTesting(usesWiFi: false, usesCellular: true, usesWiredEthernet: false, isExpensive: true)
    service.setRemoteCommandDescriptorsForTesting([
      SyncRemoteCommandDescriptor(
        action: "lanes.refreshSnapshots",
        scope: "project",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, queueable: false, readOnly: true)
      ),
      SyncRemoteCommandDescriptor(
        action: "prs.list",
        scope: "project",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, queueable: false, readOnly: true)
      ),
      SyncRemoteCommandDescriptor(
        action: "prs.refresh",
        scope: "project",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, queueable: false, readOnly: true)
      ),
    ])

    func prDict(id: String, number: Int, state: String, mergedAt: String? = nil, mergeConflicts: Bool? = nil) -> [String: Any] {
      var dict: [String: Any] = [
        "id": id,
        "laneId": "lane-primary",
        "projectId": "project-1",
        "repoOwner": "arul28",
        "repoName": "ADE",
        "githubPrNumber": number,
        "githubUrl": "https://github.com/arul28/ADE/pull/\(number)",
        "title": "PR \(number)",
        "state": state,
        "baseBranch": "main",
        "headBranch": "ade/\(id)",
        "checksStatus": "passing",
        "reviewStatus": "approved",
        "additions": 1,
        "deletions": 0,
        "createdAt": "2026-03-17T00:10:00.000Z",
        "updatedAt": "2026-03-17T00:12:00.000Z",
      ]
      if let mergedAt { dict["mergedAt"] = mergedAt }
      if let mergeConflicts { dict["mergeConflicts"] = mergeConflicts }
      return dict
    }

    // Seed local cache with three open PRs and one historical merged PR.
    try database.replacePullRequestHydration(
      PullRequestRefreshPayload(
        refreshedCount: 4,
        prs: [
          PrSummary(
            id: "pr-keep", laneId: "lane-primary", projectId: "project-1",
            repoOwner: "arul28", repoName: "ADE", githubPrNumber: 1,
            githubUrl: "https://github.com/arul28/ADE/pull/1", githubNodeId: nil,
            title: "PR 1", state: "open", baseBranch: "main", headBranch: "ade/pr-keep",
            checksStatus: "passing", reviewStatus: "approved", additions: 1, deletions: 0,
            lastSyncedAt: nil, createdAt: "2026-03-17T00:10:00.000Z", updatedAt: "2026-03-17T00:12:00.000Z",
            mergeConflicts: true
          ),
          PrSummary(
            id: "pr-merged", laneId: "lane-primary", projectId: "project-1",
            repoOwner: "arul28", repoName: "ADE", githubPrNumber: 2,
            githubUrl: "https://github.com/arul28/ADE/pull/2", githubNodeId: nil,
            title: "PR 2", state: "open", baseBranch: "main", headBranch: "ade/pr-merged",
            checksStatus: "passing", reviewStatus: "approved", additions: 1, deletions: 0,
            lastSyncedAt: nil, createdAt: "2026-03-17T00:10:00.000Z", updatedAt: "2026-03-17T00:12:00.000Z"
          ),
          PrSummary(
            id: "pr-deleted", laneId: "lane-primary", projectId: "project-1",
            repoOwner: "arul28", repoName: "ADE", githubPrNumber: 3,
            githubUrl: "https://github.com/arul28/ADE/pull/3", githubNodeId: nil,
            title: "PR 3", state: "open", baseBranch: "main", headBranch: "ade/pr-deleted",
            checksStatus: "passing", reviewStatus: "approved", additions: 1, deletions: 0,
            lastSyncedAt: nil, createdAt: "2026-03-17T00:10:00.000Z", updatedAt: "2026-03-17T00:12:00.000Z"
          ),
          PrSummary(
            id: "pr-history", laneId: "lane-primary", projectId: "project-1",
            repoOwner: "arul28", repoName: "ADE", githubPrNumber: 4,
            githubUrl: "https://github.com/arul28/ADE/pull/4", githubNodeId: nil,
            title: "PR 4", state: "merged", baseBranch: "main", headBranch: "ade/pr-history",
            checksStatus: "passing", reviewStatus: "approved", additions: 1, deletions: 0,
            lastSyncedAt: nil, createdAt: "2026-03-17T00:10:00.000Z", updatedAt: "2026-03-17T00:12:00.000Z",
            mergedAt: "2026-03-17T00:11:00.000Z"
          ),
        ],
        snapshots: [],
        snapshotScope: "none"
      ),
      pruneStale: true,
      expectedProjectId: "project-1",
      persistChatLinks: true
    )

    func prCommandIds(_ action: String) -> [String] {
      service.capturedOutboundRequestIdsForTesting(type: "command").filter {
        service.capturedCommandForTesting(requestId: $0)?.action == action
      }
    }

    // The second request waits on SQLite and decoding off the main actor.
    // Wait for the envelope itself, irrespective of the executor's speed.
    func nextListId(_ index: Int, action: String = "prs.list") async throws -> String {
      let deadline = ContinuousClock.now.advanced(by: .seconds(5))
      while ContinuousClock.now < deadline {
        if let id = prCommandIds(action).dropFirst(index).first { return id }
        await Task.yield()
      }
      return try XCTUnwrap(prCommandIds(action).dropFirst(index).first)
    }

    // 1. Authoritative activeOnly response drops pr-merged and pr-deleted:
    //    must reconcile via a single full prs.list without calling prs.refresh.
    service.resetOutboundEnvelopeCaptureForTesting()
    let reconcileTask = Task { @MainActor in
      try await service.refreshPullRequestSnapshots(listOnlyActive: true)
    }
    defer { reconcileTask.cancel() }
    let firstListId = try await nextListId(0)
    XCTAssertEqual(service.capturedCommandArgsForTesting(requestId: firstListId)?["activeOnly"] as? Bool, true)
    service.completeCapturedRequestForTesting(requestId: firstListId, result: [
      "signature": "active-sig-1",
      "notModified": false,
      "prs": [prDict(id: "pr-keep", number: 1, state: "open", mergeConflicts: false)],
    ])

    let fullListId = try await nextListId(1)
    XCTAssertNil(service.capturedCommandArgsForTesting(requestId: fullListId)?["activeOnly"])
    service.completeCapturedRequestForTesting(requestId: fullListId, result: [
      "signature": "full-sig-1",
      "notModified": false,
      "prs": [
        prDict(id: "pr-keep", number: 1, state: "open", mergeConflicts: false),
        prDict(id: "pr-merged", number: 2, state: "merged", mergedAt: "2026-03-17T02:00:00.000Z"),
        prDict(id: "pr-history", number: 4, state: "merged", mergedAt: "2026-03-17T00:11:00.000Z"),
      ],
    ])
    try await reconcileTask.value

    let afterReconcile = Dictionary(uniqueKeysWithValues: database.fetchPullRequestListItems().map { ($0.id, $0) })
    XCTAssertEqual(Set(afterReconcile.keys), Set(["pr-keep", "pr-merged", "pr-history"]))
    XCTAssertEqual(afterReconcile["pr-keep"]?.mergeConflicts, false)
    XCTAssertEqual(afterReconcile["pr-merged"]?.state, "merged")
    XCTAssertEqual(prCommandIds("prs.refresh").count, 0)

    // 2. Subsequent activeOnly refresh where all open PRs remain active stays
    //    on activeOnly without requesting full history or calling prs.refresh.
    let steadyTask = Task { @MainActor in
      try await service.refreshPullRequestSnapshots(listOnlyActive: true)
    }
    defer { steadyTask.cancel() }
    let steadyListId = try await nextListId(2)
    XCTAssertEqual(service.capturedCommandArgsForTesting(requestId: steadyListId)?["activeOnly"] as? Bool, true)
    service.completeCapturedRequestForTesting(requestId: steadyListId, result: [
      "signature": "active-sig-1",
      "notModified": true,
    ])
    try await steadyTask.value

    XCTAssertEqual(prCommandIds("prs.list").count, 3)
    XCTAssertEqual(prCommandIds("prs.refresh").count, 0)

    // A change while on the Hub must survive selecting the same project,
    // even though the selection generation changes.
    service.showProjectHub()
    try await service.receiveEnvelopeForTesting(type: "invalidation_batch", payload: [
      "fromDbVersion": 700, "toDbVersion": 701, "tables": ["pull_requests"], "fullRefresh": false,
    ])
    XCTAssertEqual(prCommandIds("prs.list").count, 3)
    service.selectProject(MobileProjectSummary(
      id: "project-1", displayName: "ADE", rootPath: "/tmp/project-1",
      defaultBaseRef: "main", lastOpenedAt: "2026-03-17T00:00:00.000Z",
      laneCount: 1, isAvailable: true, isCached: true
    ))
    let resumed = try await nextListId(3)
    XCTAssertEqual(service.capturedCommandArgsForTesting(requestId: resumed)?["ifNoneMatch"] as? String, "active-sig-1")
    XCTAssertTrue(prCommandIds("lanes.refreshSnapshots").isEmpty)
    var incoming = prDict(id: "pr-late", number: 5, state: "open")
    incoming["laneId"] = "lane-late"
    var orphan = prDict(id: "pr-orphan", number: 6, state: "open")
    orphan["laneId"] = "lane-gone"
    service.completeCapturedRequestForTesting(requestId: resumed, result: [
      "signature": "active-sig-2",
      "prs": [prDict(id: "pr-keep", number: 1, state: "open"), incoming, orphan],
    ])
    // The PR list beat the lane identities. Recover once without GitHub,
    // status or decoration requests, retaining merged history on cellular.
    let laneRequest = try await nextListId(0, action: "lanes.refreshSnapshots")
    let laneArgs = service.capturedCommandArgsForTesting(requestId: laneRequest)
    XCTAssertEqual(laneArgs?["includeStatus"] as? Bool, false)
    XCTAssertEqual(laneArgs?["includeConflictStatus"] as? Bool, false)
    let lanes = ["lane-primary", "lane-late"].map { id -> [String: Any] in
      ["id": id, "name": id, "laneType": id == "lane-primary" ? "primary" : "worktree",
       "baseRef": "main", "branchRef": id, "worktreePath": "/tmp/" + id, "isEditProtected": false,
       "tags": [String](), "createdAt": "2026-03-17T00:00:00.000Z",
       "status": ["dirty": false, "ahead": 0, "behind": 0, "remoteBehind": 0, "rebaseInProgress": false] as [String: Any]]
    }
    service.completeCapturedRequestForTesting(requestId: laneRequest, result: ["refreshedCount": 2, "lanes": lanes])
    let deadline = ContinuousClock.now + .seconds(5)
    while !database.fetchActivePullRequestIds().contains("pr-late") && ContinuousClock.now < deadline {
      await Task.yield()
    }
    XCTAssertEqual(Set(database.fetchPullRequestListItems().map(\.id)), ["pr-keep", "pr-history", "pr-merged", "pr-late"])
    XCTAssertEqual(prCommandIds("prs.refresh").count, 0)
    XCTAssertEqual(prCommandIds("prs.list").count, 4)

    // A subsequent 304 must not start a second recovery for the orphan.
    let unchanged = Task { @MainActor in try await service.refreshPullRequestSnapshots(listOnlyActive: true) }
    defer { unchanged.cancel() }
    let unchangedId = try await nextListId(4)
    service.completeCapturedRequestForTesting(requestId: unchangedId, result: [
      "signature": "active-sig-2", "notModified": true,
    ])
    try await unchanged.value
    XCTAssertEqual(prCommandIds("lanes.refreshSnapshots").count, 1)

    // A normal lane read is already on the wire. Deliver the PR first.
    let normal = Task { @MainActor in try await service.refreshLaneSnapshots() }
    defer { normal.cancel() }
    let normalId = try await nextListId(1, action: "lanes.refreshSnapshots")
    let overlapping = Task { @MainActor in try await service.refreshPullRequestSnapshots(listOnlyActive: true) }
    defer { overlapping.cancel() }
    let overlappingId = try await nextListId(5)
    // Another list requested during this refresh must use the signature
    // of the rows committed by it, even when the lane reply is still pending.
    let following = Task { @MainActor in try await service.refreshPullRequestSnapshots(listOnlyActive: true) }
    defer { following.cancel() }
    var other = prDict(id: "pr-overlap", number: 7, state: "open")
    other["laneId"] = "lane-overlap"
    service.completeCapturedRequestForTesting(requestId: overlappingId, result: [
      "signature": "active-sig-3", "prs": [prDict(id: "pr-keep", number: 1, state: "open"), incoming, other],
    ])
    var added = lanes[1]
    added["id"] = "lane-overlap"
    added["name"] = "Overlap"
    added["worktreePath"] = "/tmp/lane-overlap"
    service.completeCapturedRequestForTesting(requestId: normalId, result: [
      "refreshedCount": 3, "lanes": lanes + [added],
    ])
    try await normal.value
    try await overlapping.value
    XCTAssertTrue(database.fetchActivePullRequestIds().contains("pr-overlap"))
    XCTAssertEqual(prCommandIds("lanes.refreshSnapshots").count, 2)
    let followingId = try await nextListId(6)
    XCTAssertEqual(service.capturedCommandArgsForTesting(requestId: followingId)?["ifNoneMatch"] as? String, "active-sig-3")
    service.completeCapturedRequestForTesting(requestId: followingId, result: [
      "signature": "active-sig-3", "notModified": true,
    ])
    try await following.value
    XCTAssertEqual(prCommandIds("prs.list").count, 7)
    XCTAssertTrue(prCommandIds("prs.refresh").isEmpty)
  }

  // MARK: - Helpers

  private func githubItem(state: String) -> GitHubPrListItem {
    GitHubPrListItem(
      id: "node-849", scope: "repo", repoOwner: "arul28", repoName: "ADE",
      githubPrNumber: 849, githubUrl: "https://github.com/arul28/ADE/pull/849",
      title: "Clean up the PR list", state: state, isDraft: false,
      baseBranch: "main", headBranch: "feature/pr-list", headRepoOwner: "arul28",
      headRepoName: "ADE", author: "arul28", createdAt: "2026-07-17T10:00:00Z",
      updatedAt: "2026-07-17T11:00:00Z", linkedPrId: nil, linkedGroupId: nil,
      linkedLaneId: nil, linkedLaneName: nil, adeKind: nil, workflowDisplayState: nil,
      cleanupState: nil, labels: [], isBot: false, commentCount: 3
    )
  }

  private func mappedPr(state: String) -> PullRequestListItem {
    PullRequestListItem(
      id: "pr-849", laneId: "lane-849", laneName: "PR list", projectId: "project-1",
      repoOwner: "arul28", repoName: "ADE", githubPrNumber: 849,
      githubUrl: "https://github.com/arul28/ADE/pull/849", title: "Clean up the PR list",
      state: state, baseBranch: "main", headBranch: "feature/pr-list",
      checksStatus: "passing", reviewStatus: "approved", additions: 12, deletions: 4,
      lastSyncedAt: "2026-07-17T12:00:00Z", createdAt: "2026-07-17T10:00:00Z",
      updatedAt: "2026-07-17T12:00:00Z", adeKind: "single", linkedGroupId: nil,
      linkedGroupType: nil, linkedGroupName: nil, linkedGroupPosition: nil,
      linkedGroupCount: 0, workflowDisplayState: "complete", cleanupState: "none"
    )
  }

  private func check(name: String, conclusion: String) -> PrCheck {
    PrCheck(name: name, status: "completed", conclusion: conclusion, detailsUrl: nil, startedAt: nil, completedAt: nil)
  }

  private func commit(message: String) -> PrCommit {
    PrCommit(
      sha: "sha-\(message.hashValue)", shortSha: "abc1234", message: message,
      authorLogin: "arul28", authorName: "Arul", authorEmail: nil,
      committedDate: "2026-06-17T00:00:00Z", checkStatus: nil
    )
  }
}
