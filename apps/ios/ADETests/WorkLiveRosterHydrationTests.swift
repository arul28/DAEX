import Combine
import XCTest
@testable import ADE

final class WorkLiveRosterHydrationTests: XCTestCase {
  /// A machine's second clone is listed too, the account's main copy first, and
  /// the machine stays one choice of the Machine filter.
  func testEveryCheckoutOfAMachineIsListedUnderOneMachine() {
    func project(_ id: String, origin: String?) -> RemoteRosterProject {
      RemoteRosterProject(
        projectId: id, rootPath: "/\(id)/Repo", displayName: "Repo", iconDataUrl: nil, lastOpenedAt: nil,
        booted: false, runningCount: 0, attentionCount: 0, lanes: [], chats: [], repoOriginUrl: origin
      )
    }
    let origin = "https://github.com/owner/repo.git"
    let checkouts = workMatchedCheckouts(
      [project("clone", origin: origin), project("main", origin: origin), project("name-only", origin: nil)],
      identity: "owner/repo",
      folderKey: "repo",
      account: nil,
      copies: (ids: ["clone", "main"], main: "main")
    )
    XCTAssertEqual(checkouts.map(\.projectId), ["main", "clone"], "A folder that only shares the name is no second checkout.")

    let filters = workMachineFilterOptions(
      workspaceOwnerName: "MacBook",
      workspaceIsLive: true,
      remote: [("studio", "main"), ("studio", "clone"), ("macbook", "clone")].map { key, id in
        WorkRemoteMachineRepo(machineKey: key, machineName: key, projectId: id, rootPath: nil, lanes: [], chats: [])
      },
      isLive: { _ in true },
      workspaceMachineKey: "macbook"
    )
    XCTAssertEqual(
      workExpandMachineFilter(["macbook"], options: filters),
      [workOpenCheckoutFilterId, "macbook"]
    )
  }

  /// A machine with two clones of the repository: a command for a lane goes to
  /// the clone that holds it, never to the main one because it is first.
  func testLaneCommandGoesToTheCheckoutThatHoldsTheLane() throws {
    func lane(_ id: String) throws -> RemoteRosterLane {
      try JSONDecoder().decode(RemoteRosterLane.self, from: Data(#"{"id":"\#(id)","name":"\#(id)"}"#.utf8))
    }
    func checkout(_ projectId: String, lanes: [String]) throws -> WorkRemoteMachineRepo {
      WorkRemoteMachineRepo(
        machineKey: "mac-b", machineName: "Mac", projectId: projectId, rootPath: "/\(projectId)",
        lanes: try lanes.map(lane), chats: []
      )
    }
    var checkouts = [try checkout("main", lanes: ["lane-main"]), try checkout("clone", lanes: ["lane-clone"])]
    // "lane@clone" is a lane id that names its copy.
    func owner(
      _ laneIds: [String],
      named: String? = nil,
      answeredBy: [String: Set<String>] = [:],
      openProject: Set<String>? = nil
    ) throws -> String? {
      let ids = laneIds.map { id in
        let parts = id.split(separator: "@").map(String.init)
        return workRemoteLaneId(machineKey: "mac-b", laneId: parts[0], checkoutProjectId: parts.count > 1 ? parts[1] : nil)
      }
      // Read first: `XCTUnwrap` records a throw as a failure, also an expected one.
      let parsed = try syncRemoteLaneTarget(args: ["laneIds": ids])
      let target = try XCTUnwrap(parsed)
      return try syncLaneCheckout(
        for: target,
        in: checkouts,
        namedProjectId: named,
        answeredBy: { answeredBy[$0] ?? [] },
        openProject: openProject.map { held in (ids: ["open"], holds: { held.contains($0) }) }
      )?.projectId
    }

    XCTAssertEqual(try owner(["lane-clone"]), "clone")
    XCTAssertEqual(try owner(["lane-clone"], named: "main"), "main", "The caller knows of an archived lane no roster lists.")
    let archived = workRemoteLaneId(machineKey: "mac-b", laneId: "lane-archived")
    XCTAssertEqual(try owner(["lane-archived"], answeredBy: [archived: ["clone"]]), "clone")
    XCTAssertThrowsError(try owner(["lane-archived"], answeredBy: [archived: ["clone", "main"]]))
    let listed = workRemoteLaneId(machineKey: "mac-b", laneId: "lane-main")
    XCTAssertThrowsError(try owner(["lane-main"], answeredBy: [listed: ["clone"]]), "Listed in one copy, archived in the other.")
    XCTAssertThrowsError(try owner(["lane-new"], named: "gone"), "Another copy never stands in for the named one.")
    XCTAssertEqual(try owner(["lane-new"], named: "clone"), "clone")
    XCTAssertEqual(try owner(["lane-new"]), "main")
    XCTAssertThrowsError(try owner(["lane-main", "lane-clone"]), "No one project can serve both.")

    // Two clones with a lane of the same id: the one the caller named, never a guess.
    checkouts = [try checkout("main", lanes: ["lane-both"]), try checkout("clone", lanes: ["lane-both", "lane-clone"])]
    XCTAssertEqual(try owner(["lane-both"], named: "clone"), "clone")
    XCTAssertThrowsError(try owner(["lane-both"]))
    XCTAssertThrowsError(try owner(["lane-clone"], openProject: ["lane-clone"]))

    // On the open computer the open project keeps its own and unknown lanes.
    XCTAssertEqual(try owner(["lane-clone"], openProject: ["lane-open"]), "clone")
    XCTAssertNil(try owner(["lane-open"], openProject: ["lane-open"]))
    XCTAssertNil(try owner(["lane-new"], openProject: ["lane-open"]))
    XCTAssertThrowsError(try owner(["lane-open", "lane-clone"], openProject: ["lane-open"]))
    XCTAssertNil(try owner(["lane-both"], named: "open", openProject: ["lane-both"]))

    // A lane id that names its copy goes there or nowhere, on either computer.
    XCTAssertEqual(try owner(["lane-both@clone"]), "clone")
    XCTAssertEqual(try owner(["lane-both@clone"], named: "main", openProject: ["lane-both"]), "clone")
    XCTAssertNil(try owner(["lane-both@open"], openProject: ["lane-both"]))
    XCTAssertThrowsError(try owner(["lane-both@gone"]), "Another copy never stands in for one that is gone.")
    XCTAssertThrowsError(try owner(["lane-both@gone"], openProject: ["lane-both"]))

    // With a lane whose id names none: that lane has to be in the same copy.
    XCTAssertEqual(try owner(["lane-both@clone", "lane-clone"]), "clone")
    XCTAssertThrowsError(try owner(["lane-both@main", "lane-clone"]))
    XCTAssertThrowsError(try owner(["lane-both@open", "lane-clone"], openProject: ["lane-both"]))
    XCTAssertThrowsError(try owner(["lane-both@clone", "lane-open"], openProject: ["lane-both", "lane-open"]))
    XCTAssertThrowsError(try owner(["lane-both@main", "lane-both@clone"]))

    // The reply names the copy that was asked, so the next command goes there too.
    let reply = syncTagRemoteLaneIds(
      in: ["laneId": "lane-both", "baseLaneId": "lane-clone"], machineKey: "mac-b", projectId: "clone", namedLaneIds: ["lane-both"]
    ) as? [String: String]
    XCTAssertEqual(reply, [
      "laneId": workRemoteLaneId(machineKey: "mac-b", laneId: "lane-both", checkoutProjectId: "clone"),
      "baseLaneId": workRemoteLaneId(machineKey: "mac-b", laneId: "lane-clone"),
    ])
  }

  func testNewerLocalActivityDoesNotReplaceNewerRemoteAwaitingLifecycle() {
    var remote = makeRosterChat(id: "chat-1", laneId: "lane-1")
    remote.title = "Remote title"
    remote.status = .awaiting
    remote.awaitingInput = true
    remote.lastActivityAt = "2026-07-22T12:04:00.000Z"
    remote.lifecycleUpdatedAt = "2026-07-22T12:04:00.000Z"
    remote.preview = "Remote preview"
    remote.attentionRequestedAt = "2026-07-22T12:04:00.000Z"

    var local = makeRosterChat(id: "chat-1", laneId: "lane-1")
    local.title = "Stale title"
    local.status = .running
    local.awaitingInput = false
    local.lastActivityAt = "2026-07-22T12:05:00.000Z"
    local.lifecycleUpdatedAt = "2026-07-22T12:00:00.000Z"
    local.preview = "Stale preview"
    local.activityStatus = SessionActivityReport(
      value: "testing",
      source: "agent",
      updatedAt: "2026-07-22T12:05:00.000Z"
    )

    let merged = remote.merging(local: local)

    XCTAssertEqual(merged.status, .awaiting)
    XCTAssertEqual(merged.awaitingInput, true)
    XCTAssertEqual(merged.title, "Remote title")
    XCTAssertEqual(merged.preview, "Remote preview")
    XCTAssertEqual(merged.attentionRequestedAt, "2026-07-22T12:04:00.000Z")
    XCTAssertEqual(merged.activityStatus?.value, "testing")
    XCTAssertEqual(merged.lastActivityAt, "2026-07-22T12:05:00.000Z")
  }

  func testExplicitLocalActivityClearBeatsStaleRemoteReport() {
    var remote = makeRosterChat(id: "chat-1", laneId: "lane-1")
    remote.title = "Remote title"
    remote.status = .awaiting
    remote.awaitingInput = true
    remote.lastActivityAt = "2026-07-22T12:04:00.000Z"
    remote.lifecycleUpdatedAt = "2026-07-22T12:04:00.000Z"
    remote.activityStatus = SessionActivityReport(
      value: "monitoring",
      source: "agent",
      updatedAt: "2026-07-22T12:02:00.000Z"
    )
    remote.activityStatusChangedAt = "2026-07-22T12:02:00.000Z"

    var local = makeRosterChat(id: "chat-1", laneId: "lane-1")
    local.title = "Older local title"
    local.status = .running
    local.awaitingInput = false
    local.lastActivityAt = "2026-07-22T12:05:00.000Z"
    local.lifecycleUpdatedAt = "2026-07-22T12:03:00.000Z"
    local.activityStatus = nil
    local.activityStatusChangedAt = "2026-07-22T12:05:00.000Z"

    let merged = remote.merging(local: local)

    XCTAssertEqual(merged.status, .awaiting)
    XCTAssertEqual(merged.awaitingInput, true)
    XCTAssertEqual(merged.title, "Remote title")
    XCTAssertNil(merged.activityStatus)
    XCTAssertEqual(merged.activityStatusChangedAt, "2026-07-22T12:05:00.000Z")
    XCTAssertEqual(merged.lastActivityAt, "2026-07-22T12:05:00.000Z")
  }

  /// A fresher local row wins lifecycle (settle, attention, failure), but
  /// running vs idle on both sides is turn liveness: the local side read it off
  /// a stale phone-only `runtime_state`, so the host's live value must survive.
  func testFresherLocalRowKeepsHostTurnLivenessButWinsLifecycle() {
    let cases: [(name: String, remote: RemoteRosterChatStatus, local: RemoteRosterChatStatus, localSettledAt: String?, expected: RemoteRosterChatStatus)] = [
      ("host started a turn", .running, .idle, nil, .running),
      ("host finished a turn", .idle, .running, nil, .idle),
      ("local settle still wins", .running, .ended, "2026-07-22T12:05:00.000Z", .ended),
    ]
    for testCase in cases {
      var remote = makeRosterChat(id: "chat-1", laneId: "lane-1")
      remote.status = testCase.remote
      remote.lifecycleUpdatedAt = "2026-07-22T12:04:00.000Z"
      var local = makeRosterChat(id: "chat-1", laneId: "lane-1")
      local.status = testCase.local
      local.settledAt = testCase.localSettledAt
      local.lifecycleUpdatedAt = "2026-07-22T12:05:00.000Z"

      let merged = remote.merging(local: local)

      XCTAssertEqual(merged.status, testCase.expected, testCase.name)
      XCTAssertEqual(merged.settledAt, testCase.localSettledAt, testCase.name)
      XCTAssertEqual(merged.lifecycleUpdatedAt, "2026-07-22T12:05:00.000Z", testCase.name)
    }

    // Without a live host roster (legacy host after pull-to-refresh), local liveness updates.
    var cachedRunning = makeRosterChat(id: "chat-1", laneId: "lane-1")
    cachedRunning.status = .running
    cachedRunning.lifecycleUpdatedAt = "2026-07-22T12:04:00.000Z"
    var refreshedIdle = makeRosterChat(id: "chat-1", laneId: "lane-1")
    refreshedIdle.status = .idle
    refreshedIdle.lifecycleUpdatedAt = "2026-07-22T12:04:00.000Z"
    XCTAssertEqual(cachedRunning.merging(local: refreshedIdle, preserveRemoteTurnLiveness: false).status, .idle)
  }

  func testActivityReportOnlyFreshnessDoesNotBecomeLifecycleWhenMaterialized() {
    var chat = makeRosterChat(id: "chat-1", laneId: "lane-1")
    chat.lastActivityAt = "2026-07-22T12:05:00.000Z"
    chat.activityStatus = SessionActivityReport(
      value: "testing",
      source: "agent",
      updatedAt: "2026-07-22T12:05:00.000Z"
    )

    let session = chat.asTerminalSessionSummary(laneName: "Lane")

    XCTAssertEqual(session.startedAt, "")
    XCTAssertNil(session.endedAt)
    XCTAssertNil(session.lastActivityAt)
    XCTAssertEqual(session.activityStatus?.updatedAt, "2026-07-22T12:05:00.000Z")
  }

  @MainActor
  func testActiveProjectLocalRosterUsesLastActivityForLifecycleFreshness() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at)
      values ('project-1', '/tmp/project-1', 'Project', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z');
    """)

    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-1")
    let lane = makeLane(id: "lane-1", name: "Feature")
    try database.replaceLaneSnapshots([lane])

    var session = makeSession(id: "chat-1", laneId: lane.id, laneName: lane.name)
    session.lastActivityAt = "2026-07-22T12:05:00.000Z"
    try database.replaceTerminalSessions([session])

    let chat = try XCTUnwrap(service.buildActiveProjectLocalRoster()?.chats.first)
    XCTAssertEqual(chat.lifecycleUpdatedAt, "2026-07-22T12:05:00.000Z")
    XCTAssertEqual(chat.lastActivityAt, "2026-07-22T12:05:00.000Z")
  }

  func testAuthoritativeRosterChatLaneBeatsEarlierStaleLaneAndBranchHints() {
    let project = makeProject(id: "project-1", name: "ADE")
    let stale = makeRosterLane(id: "lane-stale", name: "Stale", branch: "feature/stale")
    let authoritative = makeRosterLane(id: "lane-authoritative", name: "Authoritative", branch: "feature/current")
    let roster = makeRoster(projectId: project.id, name: project.displayName, lanes: [stale, authoritative], chats: [makeRosterChat(id: "chat-1", laneId: authoritative.id)])

    let target = resolveRosterSessionNavigationTarget(projects: [project], rosterProjects: [roster], sessionId: "chat-1", laneId: stale.id, repoOwner: nil, repoName: nil, branch: stale.branchRef)

    XCTAssertEqual(target?.lane?.id, authoritative.id)
    XCTAssertEqual(target?.chat.laneId, authoritative.id)
  }

  func testExpectedProjectHydrationWritesRefuseAfterProjectSwitchWithoutMutatingNewProject() throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    database.setActiveProjectId("project-b")
    let baselineLane = makeLane(id: "lane-b", name: "B baseline")
    let baselineSession = makeSession(id: "session-b", laneId: baselineLane.id, laneName: baselineLane.name)
    let baselinePullRequest = makePullRequest(id: "pr-b", laneId: baselineLane.id, projectId: "project-b")
    let baselineDetail = makeLaneDetail(lane: baselineLane, signature: "detail-b")
    let baselineWorkspace = FilesWorkspace(
      id: "workspace-b",
      kind: "primary",
      laneId: nil,
      name: "B",
      rootPath: "/tmp/b",
      isReadOnlyByDefault: false
    )
    try database.replaceLaneSnapshots([baselineLane])
    try database.replaceTerminalSessions([baselineSession])
    try database.replacePullRequestHydration(makePullRequestPayload([baselinePullRequest]))
    try database.replaceLaneDetail(baselineDetail)
    try database.replaceFilesWorkspaces([baselineWorkspace])

    XCTAssertThrowsError(try database.replaceLaneSnapshots([makeLane(id: "lane-a", name: "A stale")], expectedProjectId: "project-a")) { error in
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertThrowsError(try database.replaceTerminalSessions([makeSession(id: "session-a", laneId: "lane-a", laneName: "A stale")], expectedProjectId: "project-a")) { error in
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertThrowsError(try database.replacePullRequestHydration(makePullRequestPayload([]), expectedProjectId: "project-a")) { error in
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertThrowsError(try database.replaceLaneDetail(makeLaneDetail(lane: makeLane(id: "lane-a", name: "A stale")), expectedProjectId: "project-a")) { error in
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertThrowsError(try database.replaceFilesWorkspaces([], expectedProjectId: "project-a")) { error in
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertEqual(database.fetchLanes(includeArchived: false).map(\.id), [baselineLane.id])
    XCTAssertEqual(database.fetchSessions().map(\.id), [baselineSession.id])
    XCTAssertEqual(database.fetchPullRequests().map(\.id), [baselinePullRequest.id])
    XCTAssertEqual(database.fetchLaneDetail(laneId: baselineLane.id), baselineDetail)
    XCTAssertEqual(database.listWorkspaces(), [baselineWorkspace])
  }

  @MainActor
  func testSuspendedLaneDetailRefreshCancelsWithoutOverwritingNewProjectStatusOrCache() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    let baselineLane = makeLane(id: "lane-b", name: "B baseline")
    let baselineDetail = makeLaneDetail(lane: baselineLane, signature: "detail-b")
    try database.replaceLaneSnapshots([baselineLane])
    try database.replaceLaneDetail(baselineDetail)

    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    try database.replaceLaneSnapshots([makeLane(id: "lane-a", name: "A baseline")])
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    let previousLaneStatus = service.status(for: .lanes)
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let refresh = Task { try await service.refreshLaneDetail(laneId: "lane-a") }
    // Both requests follow a cache read on the service's database queue.
    let firstRequestId = try await awaitCapturedCommand(service, index: 0)
    service.completeCapturedRequestForTesting(
      requestId: firstRequestId,
      result: ["notModified": true, "signature": "detail-a"]
    )
    let retryId = try await awaitCapturedCommand(service, index: 1)
    let requestIds = service.capturedOutboundRequestIdsForTesting(type: "command")
    XCTAssertEqual(
      requestIds.map { service.capturedOutboundProjectIdForTesting(requestId: $0) },
      ["project-a", "project-a"]
    )
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    // Rehydrate B after the project transition. Replacing A's lane snapshot
    // intentionally pruned B's global detail cache earlier in the fixture.
    try database.replaceLaneSnapshots([baselineLane])
    try database.replaceLaneDetail(baselineDetail)
    service.completeCapturedRequestForTesting(
      requestId: retryId,
      result: ["notModified": false]
    )

    do {
      _ = try await refresh.value
      XCTFail("Expected the old-project lane-detail refresh to cancel.")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertEqual(service.status(for: .lanes), previousLaneStatus)
    XCTAssertNotEqual(service.status(for: .lanes).phase, .hydrating)
    XCTAssertEqual(database.fetchLaneDetail(laneId: baselineLane.id), baselineDetail)
  }

  @MainActor
  func testSuspendedWorkspaceRefreshCannotPruneNewProjectWorkspaceCache() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    let baselineWorkspace = FilesWorkspace(
      id: "workspace-b",
      kind: "primary",
      laneId: nil,
      name: "B",
      rootPath: "/tmp/b",
      isReadOnlyByDefault: false
    )
    try database.replaceFilesWorkspaces([baselineWorkspace])

    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let refresh = Task { try await service.listWorkspaces() }
    var requestId: String?
    for _ in 0..<20 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "file_request").first
    }
    let capturedRequestId = try XCTUnwrap(requestId)
    XCTAssertEqual(
      service.capturedOutboundProjectIdForTesting(requestId: capturedRequestId),
      "project-a"
    )
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    service.completeCapturedRequestForTesting(
      requestId: capturedRequestId,
      result: [Any]()
    )

    do {
      _ = try await refresh.value
      XCTFail("Expected the old-project workspace refresh to cancel.")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertEqual(database.listWorkspaces(), [baselineWorkspace])
  }

  @MainActor
  func testProjectSwitchTeardownRetiresOldPendingRequestBeforeItsTimeoutCanProbeNewSocket() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let request = Task { try await service.getModelFavorites() }
    var requestId: String?
    for _ in 0..<20 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "command").first
    }
    let capturedRequestId = try XCTUnwrap(requestId)
    let retiredGeneration = try XCTUnwrap(
      service.pendingRequestGenerationForTesting(requestId: capturedRequestId)
    )

    service.teardownSocketForTesting()
    XCTAssertNil(service.pendingRequestGenerationForTesting(requestId: capturedRequestId))
    XCTAssertGreaterThan(service.connectionGenerationForTesting(), retiredGeneration)

    service.configureConnectedTransportForTesting()
    let replacementGeneration = service.connectionGenerationForTesting()
    service.firePendingRequestTimeoutForTesting(requestId: capturedRequestId)
    XCTAssertEqual(service.connectionGenerationForTesting(), replacementGeneration)
    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertFalse(service.hasTransportProbeForTesting())

    do {
      _ = try await request.value
      XCTFail("Expected the retired request to fail with its old connection.")
    } catch {
      XCTAssertEqual(error.localizedDescription, "Test teardown.")
    }
  }

  @MainActor
  func testFailedAnalyticsOptOutOnRetiredSocketLeavesItsReplacementConnected() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    let service = SyncService(database: database)
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "host-1", "deviceName": "Mac Studio"],
      "features": [
        "commandRouting": [
          "mode": "allowlisted",
          "actions": [[
            "action": "analytics.setClientEnabled",
            "scope": "runtime",
            "policy": ["viewerAllowed": true],
          ]],
        ],
      ],
    ])
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }
    XCTAssertTrue(service.supportsRemoteAction("analytics.setClientEnabled"))

    let optOut = Task { await service.setProductAnalyticsClientEnabled(false) }
    var requestId: String?
    for _ in 0..<20 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "command").first
    }
    XCTAssertNotNil(requestId)

    // A project switch replaces the socket right after its hello: the opt-out
    // sent on the old socket fails with it, and must not close the new one.
    service.teardownSocketForTesting()
    service.configureConnectedTransportForTesting()
    let replacementGeneration = service.connectionGenerationForTesting()

    let acknowledged = await optOut.value
    XCTAssertFalse(acknowledged)
    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.connectionGenerationForTesting(), replacementGeneration)
  }

  @MainActor
  func testSuspendedWorkRefreshCancelsAfterProjectSwitchWithoutMutatingNewProject() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    let baselineLane = makeLane(id: "lane-b", name: "B baseline")
    let baselineSession = makeSession(id: "session-b", laneId: baselineLane.id, laneName: baselineLane.name)
    try database.replaceLaneSnapshots([baselineLane])
    try database.replaceTerminalSessions([baselineSession])

    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    let previousWorkStatus = service.status(for: .work)
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }
    let refresh = Task { try await service.refreshWorkSessions() }
    var requestId: String?
    for _ in 0..<20 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "command").first
    }
    let capturedRequestId = try XCTUnwrap(requestId)
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    service.completeCapturedRequestForTesting(requestId: capturedRequestId, result: [Any]())

    do {
      try await refresh.value
      XCTFail("Expected refresh to cancel after the active project switched.")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertEqual(service.status(for: .work), previousWorkStatus)
    XCTAssertNotEqual(service.status(for: .work).phase, .hydrating)
    XCTAssertEqual(database.fetchLanes(includeArchived: false).map(\.id), [baselineLane.id])
    XCTAssertEqual(database.fetchSessions().map(\.id), [baselineSession.id])
  }

  @MainActor
  func testStaleNotModifiedWorkListAsksAgainInsteadOfClearingRows() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    let lane = makeLane(id: "lane-a", name: "A")
    try database.replaceLaneSnapshots([lane])
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }
    func rows(_ ids: [String]) throws -> [Any] {
      try ids.map { id in
        try JSONSerialization.jsonObject(with: JSONEncoder().encode(makeSession(id: id, laneId: lane.id, laneName: lane.name)))
      }
    }
    func nextRequestId(after count: Int) async throws -> String {
      var ids: [String] = []
      for _ in 0..<40 where ids.count <= count {
        await Task.yield()
        ids = service.capturedOutboundRequestIdsForTesting(type: "command")
      }
      return try XCTUnwrap(ids.count > count ? ids[count] : nil, "Expected work list request \(count + 1).")
    }

    let initial = Task { try await service.refreshWorkSessions() }
    service.completeCapturedRequestForTesting(
      requestId: try await nextRequestId(after: 0),
      result: ["sessions": try rows(["s1", "s2"]), "signature": "list-1", "notModified": false] as [String: Any]
    )
    try await initial.value

    // Two refreshes both ask with list-1; the second one's newer list lands first.
    let older = Task { try await service.refreshWorkSessions() }
    let olderRequestId = try await nextRequestId(after: 1)
    let newer = Task { try await service.refreshWorkSessions() }
    let newerRequestId = try await nextRequestId(after: 2)
    service.completeCapturedRequestForTesting(
      requestId: newerRequestId,
      result: ["sessions": try rows(["s1", "s2", "s3"]), "signature": "list-2", "notModified": false] as [String: Any]
    )
    try await newer.value
    // "Not modified" names list-1, which the app no longer holds: it asks again.
    service.completeCapturedRequestForTesting(
      requestId: olderRequestId,
      result: ["signature": "list-1", "notModified": true] as [String: Any]
    )
    service.completeCapturedRequestForTesting(
      requestId: try await nextRequestId(after: 3),
      result: ["sessions": try rows(["s1", "s2", "s3"]), "signature": "list-2", "notModified": false] as [String: Any]
    )
    try await older.value

    XCTAssertEqual(database.fetchSessions().map(\.id).sorted(), ["s1", "s2", "s3"])
  }

  @MainActor
  func testMultipleSuspendedWorkRefreshesRestoreOriginalStatusAfterProjectSwitch() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    let previousWorkStatus = service.status(for: .work)
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let first = Task { try await service.refreshWorkSessions() }
    await Task.yield()
    let second = Task { try await service.refreshWorkSessions() }
    var requestIds: [String] = []
    for _ in 0..<40 where requestIds.count < 2 {
      await Task.yield()
      requestIds = service.capturedOutboundRequestIdsForTesting(type: "command")
    }
    guard requestIds.count == 2 else {
      return XCTFail("Expected two captured work refresh requests.")
    }
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    requestIds.forEach { service.completeCapturedRequestForTesting(requestId: $0, result: [Any]()) }

    for refresh in [first, second] {
      do {
        try await refresh.value
        XCTFail("Expected the old-project refresh to cancel.")
      } catch {
        XCTAssertTrue(error is CancellationError)
      }
    }
    XCTAssertEqual(service.status(for: .work), previousWorkStatus)
    XCTAssertNotEqual(service.status(for: .work).phase, .hydrating)
  }

  @MainActor
  func testFailedOldProjectRefreshCancelsAndRestoresOriginalStatus() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    let previousWorkStatus = service.status(for: .work)
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let refresh = Task { try await service.refreshWorkSessions() }
    var requestId: String?
    for _ in 0..<20 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "command").first
    }
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    service.failCapturedRequestForTesting(
      requestId: try XCTUnwrap(requestId),
      error: NSError(domain: "ADETests", code: 42, userInfo: nil)
    )

    do {
      try await refresh.value
      XCTFail("Expected the old-project refresh to cancel.")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertEqual(service.status(for: .work), previousWorkStatus)
    XCTAssertNotEqual(service.status(for: .work).phase, .hydrating)
  }

  @MainActor
  func testSuspendedPullRequestRefreshCancelsAfterProjectSwitchWithoutPruningNewProject() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    let baselineLane = makeLane(id: "lane-b", name: "B baseline")
    let baselinePullRequest = makePullRequest(id: "pr-b", laneId: baselineLane.id, projectId: "project-b")
    try database.replaceLaneSnapshots([baselineLane])
    try database.replacePullRequestHydration(makePullRequestPayload([baselinePullRequest]))

    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    try database.replaceLaneSnapshots([makeLane(id: "lane-a", name: "A baseline")])
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    let previousPrStatus = service.status(for: .prs)
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let refresh = Task { try await service.refreshPullRequestSnapshots() }
    var requestId: String?
    for _ in 0..<20 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "command").first
    }
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    let emptyRefresh: [String: Any] = [
      "refreshedCount": 0,
      "prs": [Any](),
      "snapshots": [Any](),
    ]
    service.completeCapturedRequestForTesting(
      requestId: try XCTUnwrap(requestId),
      result: emptyRefresh
    )

    do {
      try await refresh.value
      XCTFail("Expected the old-project PR refresh to cancel.")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertEqual(service.status(for: .prs), previousPrStatus)
    XCTAssertNotEqual(service.status(for: .prs).phase, .hydrating)
    XCTAssertEqual(database.fetchPullRequests().map(\.id), [baselinePullRequest.id])
  }

  /// A `roster_delta` that re-sends a project unchanged must not publish:
  /// every SyncService publish re-evaluates every observer, and unconditional
  /// writes here were a steady ~6 publishes a second on a connected phone.
  @MainActor
  func testRosterDeltaWithUnchangedContentDoesNotPublish() {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    let service = SyncService(database: database)
    defer { database.close() }
    let chat = makeRosterChat(id: "chat-a", laneId: "lane-a")
    let roster = makeRoster(
      projectId: "p",
      name: "P",
      lanes: [makeRosterLane(id: "lane-a", name: "A", branch: "main")],
      chats: [chat]
    )
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: [roster]))
    let revision = service.rosterRevision

    var publishes = 0
    let cancellable = service.objectWillChange.sink { _ in publishes += 1 }
    defer { cancellable.cancel() }
    service.applyRosterDelta(RemoteRosterDeltaPayload(seq: 2, changed: [roster], removed: nil))
    XCTAssertEqual(publishes, 0)
    XCTAssertEqual(service.rosterRevision, revision)

    var renamed = roster
    renamed.displayName = "Renamed"
    service.applyRosterDelta(RemoteRosterDeltaPayload(seq: 3, changed: [renamed], removed: nil))
    XCTAssertGreaterThan(publishes, 0)
    XCTAssertEqual(service.rosterProjects.first?.displayName, "Renamed")
    XCTAssertEqual(service.rosterRevision, revision + 1)
  }

  /// Each message of a working chat moves its preview, activity time and
  /// lifecycle time together (`rosterBuilder.ts`), and puts the chat first in
  /// its project. That reaches the rows through `RosterChatLiveMetaStore` and
  /// must not publish or move `rosterRevision`: either one redraws every
  /// screen and rebuilds Work and the Hub several times a second.
  @MainActor
  func testStreamingPreviewOnlyRosterDeltaUpdatesLiveMetaWithoutRosterRevision() {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    let service = SyncService(database: database)
    defer {
      RosterChatLiveMetaStore.shared.removeAll()
      database.close()
    }
    var chat = makeRosterChat(id: "chat-streaming", laneId: "lane-a")
    chat.status = .running
    chat.lifecycleUpdatedAt = "2026-12-14T10:00:00.000Z"
    chat.lastActivityAt = "2026-12-14T10:00:01.000Z"
    chat.preview = "Reading the"
    var second = makeRosterChat(id: "chat-second", laneId: "lane-a")
    second.status = .running
    second.lifecycleUpdatedAt = "2026-12-14T10:00:00.500Z"
    second.lastActivityAt = "2026-12-14T10:00:00.500Z"
    var quiet = makeRosterChat(id: "chat-quiet", laneId: "lane-a")
    quiet.lifecycleUpdatedAt = "2026-12-14T09:00:00.000Z"
    quiet.lastActivityAt = "2026-12-14T09:00:00.000Z"
    let roster = makeRoster(
      projectId: "p",
      name: "P",
      lanes: [makeRosterLane(id: "lane-a", name: "A", branch: "main")],
      chats: [chat, second, quiet]
    )
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: [roster]))
    let revision = service.rosterRevision
    let box = RosterChatLiveMetaStore.shared.box(for: chat.id)
    XCTAssertEqual(box.meta?.preview, "Reading the")

    var publishes = 0
    let cancellable = service.objectWillChange.sink { _ in publishes += 1 }
    defer { cancellable.cancel() }
    var streamed = roster
    streamed.chats[0].preview = "Reading the sync service"
    streamed.chats[0].lastActivityAt = "2026-12-14T10:00:02.000Z"
    streamed.chats[0].lifecycleUpdatedAt = "2026-12-14T10:00:02.000Z"
    service.applyRosterDelta(RemoteRosterDeltaPayload(seq: 2, changed: [streamed], removed: nil))
    XCTAssertEqual(publishes, 0)
    XCTAssertEqual(service.rosterRevision, revision)
    XCTAssertEqual(box.meta?.preview, "Reading the sync service")
    XCTAssertEqual(box.meta?.lastActivityAt, "2026-12-14T10:00:02.000Z")
    // The rows are kept, so the next structural publish carries them.
    XCTAssertEqual(service.rosterProjects.first?.chats.first?.preview, "Reading the sync service")

    // The other working chat answers and passes the first one.
    var passed = streamed
    passed.chats[1].preview = "Running the tests"
    passed.chats[1].lastActivityAt = "2026-12-14T10:00:03.000Z"
    passed.chats[1].lifecycleUpdatedAt = "2026-12-14T10:00:03.000Z"
    passed.chats.swapAt(0, 1)
    service.applyRosterDelta(RemoteRosterDeltaPayload(seq: 3, changed: [passed], removed: nil))
    XCTAssertEqual(publishes, 0)
    XCTAssertEqual(service.rosterProjects.first?.chats.map(\.id), ["chat-second", "chat-streaming", "chat-quiet"])

    // A structural change (the turn ends) still publishes and moves the revision.
    var ended = passed
    ended.chats[0].status = .idle
    service.applyRosterDelta(RemoteRosterDeltaPayload(seq: 4, changed: [ended], removed: nil))
    XCTAssertGreaterThan(publishes, 0)
    XCTAssertEqual(service.rosterRevision, revision + 1)

    // A time that moves a chat past a resting one is structural: the lists
    // sort by it.
    for time in [\RemoteRosterChat.lastActivityAt, \RemoteRosterChat.lifecycleUpdatedAt] {
      var reordered = ended
      reordered.chats[2][keyPath: time] = "2026-12-14T11:00:00.000Z"
      XCTAssertFalse(rosterChangeIsLiveMetaOnly(previous: [ended], next: [reordered]))
    }
  }

  @MainActor
  func testRosterCacheIsIsolatedByLegacyHostPortWhenProjectIdentityMatches() {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    let service = SyncService(database: database)
    service.clearSavedProfilesForTesting()
    let hostA = HostConnectionProfile(
      hostIdentity: nil, hostName: "Legacy Host", port: 8787,
      authKind: "paired", pairedDeviceId: "phone", lastRemoteDbVersion: 0,
      lastHostDeviceId: nil, lastSuccessfulAddress: "192.168.1.10",
      savedAddressCandidates: ["192.168.1.10"], discoveredLanAddresses: ["192.168.1.10"], tailscaleAddress: nil
    )
    let hostB = HostConnectionProfile(
      hostIdentity: nil, hostName: "Legacy Host", port: 8788,
      authKind: "paired", pairedDeviceId: "phone", lastRemoteDbVersion: 0,
      lastHostDeviceId: nil, lastSuccessfulAddress: "192.168.1.10",
      savedAddressCandidates: ["192.168.1.10"], discoveredLanAddresses: ["192.168.1.10"], tailscaleAddress: nil
    )
    var cacheKeys: [String] = []
    defer {
      cacheKeys.forEach(RosterCacheStore.shared.remove(_:))
      service.clearSavedProfilesForTesting()
      database.close()
    }

    service.installSavedProfileForTesting(hostA, token: "secret-a", makeActive: true)
    service.setActiveProjectForTesting(projectId: "shared-project", rootPath: "/tmp/shared-project")
    let roster = makeRoster(projectId: "shared-project", name: "Shared", lanes: [makeRosterLane(id: "lane-a", name: "A", branch: "main")], chats: [makeRosterChat(id: "chat-a", laneId: "lane-a")])
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: [roster]))
    service.persistRosterForTesting()
    cacheKeys.append(service.rosterCacheKeyForTesting())
    XCTAssertTrue(service.rosterSupported)

    service.installSavedProfileForTesting(hostB, token: "secret-b", makeActive: true)
    service.setActiveProjectForTesting(projectId: "shared-project", rootPath: "/tmp/shared-project")
    cacheKeys.append(service.rosterCacheKeyForTesting())
    XCTAssertNotEqual(cacheKeys[0], cacheKeys[1])
    XCTAssertTrue(service.rosterProjects.isEmpty)
    XCTAssertFalse(service.rosterSupported)

    service.installSavedProfileForTesting(hostA, token: "secret-a", makeActive: true)
    // Cached rows render immediately, but protocol support is re-proven by the
    // next live snapshot rather than inherited across a reconnect.
    XCTAssertFalse(service.rosterSupported)
    XCTAssertEqual(service.rosterProjects, [roster])
  }

  func testActiveProjectRosterOverlayKeepsLocalRowsAndAppendsMissingRosterRowsInSourceOrder() {
    let localLane = makeLane(id: "lane-local", name: "Local lane")
    let localSession = makeSession(id: "local-chat", laneId: localLane.id, laneName: localLane.name)
    var identityChat = makeRosterChat(id: "cto-chat", laneId: localLane.id)
    identityChat.identityKey = "cto"
    let roster = makeRoster(projectId: "project-1", name: "Project", lanes: [
      makeRosterLane(id: localLane.id, name: "Stale local", branch: "main"),
      makeRosterLane(id: "lane-roster-1", name: "Roster one", branch: "feature/one"),
      makeRosterLane(id: "lane-roster-2", name: "Roster two", branch: "feature/two"),
    ], chats: [
      makeRosterChat(id: localSession.id, laneId: localLane.id),
      identityChat,
      makeRosterChat(id: "roster-chat-1", laneId: "lane-roster-2"),
      makeRosterChat(id: "roster-chat-2", laneId: "lane-roster-1"),
    ])
    let projection = overlayActiveProjectRoster(localSessions: [localSession], localLanes: [localLane], roster: roster)
    XCTAssertEqual(projection.lanes.map(\.id), ["lane-local", "lane-roster-1", "lane-roster-2"])
    XCTAssertEqual(projection.sessions.map(\.id), ["local-chat", "roster-chat-1", "roster-chat-2"])
  }

  /// A chat's replicated row says `status = "running"` between turns; only the
  /// live roster knows whether a turn is streaming. The Work row must follow
  /// it without a pull-to-refresh.
  func testActiveProjectRosterOverlayTakesLiveTurnStateForKnownChats() {
    let lane = makeLane(id: "lane-1", name: "Lane")
    let cases: [(name: String, localRuntime: String, settledAt: String?, failedAt: String?, roster: RemoteRosterChatStatus, expectedRuntime: String, expected: CanonicalSessionPhase)] = [
      ("done chat starts a turn", "idle", nil, nil, .running, "running", .running),
      ("settled chat gets a message", "idle", "2026-07-22T01:00:00.000Z", nil, .running, "running", .running),
      ("live turn recovers a previous failure", "running", nil, "2026-07-22T01:01:00.000Z", .running, "running", .running),
      ("working chat finishes its turn", "running", nil, nil, .idle, "idle", .ready),
      // The replicated row can still claim `runtimeState: running` from an
      // earlier full refresh. The host's failed state must clear that stale
      // liveness before the shared derivation sees the persisted failure.
      ("failed turn retires stale local liveness", "running", nil, "2026-07-22T01:01:00.000Z", .failed, "idle", .failed),
    ]
    for testCase in cases {
      var local = makeSession(id: "chat-1", laneId: lane.id, laneName: lane.name)
      local.runtimeState = testCase.localRuntime
      local.settledAt = testCase.settledAt
      local.lastTurnFailedAt = testCase.failedAt
      var rosterChat = makeRosterChat(id: local.id, laneId: lane.id)
      rosterChat.status = testCase.roster
      let roster = makeRoster(projectId: "project-1", name: "Project", lanes: [], chats: [rosterChat])

      let projection = overlayActiveProjectRoster(localSessions: [local], localLanes: [lane], roster: roster)

      XCTAssertEqual(projection.sessions.count, 1, testCase.name)
      XCTAssertEqual(projection.sessions[0].runtimeState, testCase.expectedRuntime, testCase.name)
      let phase = workCanonicalSessionState(session: projection.sessions[0], summary: nil).phase
      XCTAssertEqual(phase, testCase.expected, testCase.name)
    }
  }

  func testActiveProjectRosterOverlayExcludesKnownIdentityRowsFromLocalState() {
    let lane = makeLane(id: "lane-cto", name: "CTO lane")
    let ctoSession = makeSession(id: "cto-chat", laneId: lane.id, laneName: lane.name)

    let projection = overlayActiveProjectRoster(
      localSessions: [ctoSession],
      localLanes: [lane],
      roster: nil,
      identitySessionIds: Set([ctoSession.id])
    )

    XCTAssertTrue(projection.sessions.isEmpty)
  }

  func testRosterNavigationUsesChatIdentityBeforeHintsAndScopedRepositoryBeforeBranch() {
    let ade = makeProject(id: "ade", name: "ADE")
    let versic = makeProject(id: "versic", name: "Versic")
    let adeLane = makeRosterLane(id: "ade-main", name: "ADE main", branch: "main")
    let versicLane = makeRosterLane(id: "versic-lane", name: "Versic", branch: "main")
    let rosters = [
      makeRoster(projectId: ade.id, name: ade.displayName, lanes: [adeLane], chats: []),
      makeRoster(projectId: versic.id, name: versic.displayName, lanes: [versicLane], chats: [makeRosterChat(id: "foreign-chat", laneId: versicLane.id)]),
    ]
    let known = resolveRosterSessionNavigationTarget(projects: [ade, versic], rosterProjects: rosters, sessionId: "foreign-chat", laneId: adeLane.id, repoOwner: nil, repoName: nil, branch: adeLane.branchRef)
    XCTAssertEqual(known?.project.id, versic.id)
    XCTAssertEqual(known?.lane?.id, versicLane.id)
    let scoped = resolveRosterSessionNavigationTarget(projects: [ade, versic], rosterProjects: rosters, sessionId: "new-chat", laneId: nil, repoOwner: nil, repoName: versic.displayName, branch: "main")
    XCTAssertEqual(scoped?.project.id, versic.id)
    XCTAssertEqual(scoped?.lane?.id, versicLane.id)
  }

  func testRepositoryScopedNavigationRequiresMatchingVerifiedOwnerAndName() {
    let ownerA = makeProject(id: "owner-a-foo", name: "Foo", owner: "owner-a", repoName: "Foo")
    let ownerB = makeProject(id: "owner-b-foo", name: "Foo", owner: "owner-b", repoName: "Foo")
    let unverified = makeProject(id: "unknown-foo", name: "Foo")
    let laneA = makeRosterLane(id: "lane-a", name: "A", branch: "main")
    let laneB = makeRosterLane(id: "lane-b", name: "B", branch: "main")
    let rosters = [
      makeRoster(projectId: ownerA.id, name: ownerA.displayName, lanes: [laneA], chats: []),
      makeRoster(projectId: ownerB.id, name: ownerB.displayName, lanes: [laneB], chats: []),
      makeRoster(projectId: unverified.id, name: unverified.displayName, lanes: [], chats: []),
    ]

    let target = resolveRosterSessionNavigationTarget(
      projects: [ownerA, ownerB, unverified], rosterProjects: rosters,
      sessionId: "new-chat", laneId: nil, repoOwner: "OWNER-B", repoName: "foo", branch: "main"
    )
    XCTAssertEqual(target?.project.id, ownerB.id)
    XCTAssertEqual(target?.lane?.id, laneB.id)

    let unavailable = resolveRosterSessionNavigationTarget(
      projects: [ownerA, unverified], rosterProjects: rosters,
      sessionId: "new-chat", laneId: nil, repoOwner: "owner-b", repoName: "Foo", branch: "main"
    )
    XCTAssertNil(unavailable)

    let staleLane = makeRosterLane(id: "stale-owner-b-lane", name: "Stale B", branch: "main")
    let staleRoster = makeRoster(
      projectId: "stale-owner-b-project",
      name: "Foo",
      lanes: [staleLane],
      chats: [makeRosterChat(id: "stale-owner-b-chat", laneId: staleLane.id)]
    )
    let ownerScopedTarget = resolveRosterSessionNavigationTarget(
      projects: [ownerA], rosterProjects: [staleRoster],
      sessionId: "stale-owner-b-chat", laneId: staleLane.id,
      repoOwner: "owner-a", repoName: "Foo", branch: "main"
    )
    XCTAssertEqual(ownerScopedTarget?.project.id, ownerA.id)
    XCTAssertNil(ownerScopedTarget?.lane)
    XCTAssertNil(ownerScopedTarget?.chat.toolType)

    var hydratedOwnerA = ownerA
    hydratedOwnerA.repoOwner = nil
    hydratedOwnerA.repoName = nil
    let unresolvedCatalogKey = rosterNavigationCatalogRevisionKey([hydratedOwnerA])
    hydratedOwnerA.repoOwner = ownerA.repoOwner
    hydratedOwnerA.repoName = ownerA.repoName
    XCTAssertNotEqual(
      unresolvedCatalogKey,
      rosterNavigationCatalogRevisionKey([hydratedOwnerA])
    )
  }

  func testRepositoryScopeBeatsCoincidentallyMatchingActiveSessionId() {
    XCTAssertEqual(
      workSessionNavigationDestination(
        hasActiveSession: true,
        targetIsActiveProject: false,
        targetIsKnownChat: true,
        hasRepositoryScope: true
      ),
      .hub
    )
    XCTAssertEqual(
      workSessionNavigationDestination(
        hasActiveSession: true,
        targetIsActiveProject: nil,
        targetIsKnownChat: false,
        hasRepositoryScope: true
      ),
      .hub
    )
  }

  // After the app comes back, computers reconnecting one by one would each
  // re-sort the Hub. The cards wait until every computer has answered or
  // failed, but a chat that newly needs the person must never wait.
  func testResumeSettleHoldsReordersButNeverANewApproval() {
    let project = makeProject(id: "project-1", name: "App")
    let lane = makeRosterLane(id: "lane-1", name: "Main", branch: "main")
    var older = makeRosterChat(id: "chat-a", laneId: "lane-1")
    older.lastActivityAt = "2026-12-01T10:00:00.000Z"
    var newer = makeRosterChat(id: "chat-b", laneId: "lane-1")
    newer.lastActivityAt = "2026-12-01T09:00:00.000Z"
    func cards(_ chats: [RemoteRosterChat]) -> [HubProjectPresentation] {
      [buildHubProjectPresentation(
        project: project,
        roster: makeRoster(projectId: "project-1", name: "App", lanes: [lane], chats: chats),
        isActive: true,
        isSwitching: false
      )]
    }
    let shown = cards([older, newer])

    var reordered = newer
    reordered.lastActivityAt = "2026-12-01T11:00:00.000Z"
    var asking = reordered
    asking.status = .awaiting
    asking.awaitingInput = true

    var settle = HubResumeSettle()
    XCTAssertFalse(settle.holds(shown: shown, next: cards([older, reordered])))
    settle.begin(waitingFor: ["machine:one", "machine:two"])
    XCTAssertTrue(settle.holds(shown: shown, next: cards([older, reordered])))
    XCTAssertFalse(settle.holds(shown: shown, next: cards([older, asking])))
    XCTAssertFalse(settle.holds(shown: [], next: cards([older, reordered])))
    settle.settle { $0 == "machine:one" }
    XCTAssertTrue(settle.holds(shown: shown, next: cards([older, reordered])))
    // One that answered and dropped again is not waited for twice.
    settle.settle { $0 == "machine:two" }
    XCTAssertFalse(settle.holds(shown: shown, next: cards([older, reordered])))
  }

  private func makeProject(id: String, name: String, owner: String? = nil, repoName: String? = nil) -> MobileProjectSummary {
    MobileProjectSummary(id: id, displayName: name, rootPath: "/tmp/\(id)", repoOwner: owner, repoName: repoName, laneCount: 1, isAvailable: true, isCached: true)
  }

  private func makeRoster(projectId: String, name: String, lanes: [RemoteRosterLane], chats: [RemoteRosterChat]) -> RemoteRosterProject {
    RemoteRosterProject(projectId: projectId, rootPath: "/tmp/\(name)", displayName: name, iconDataUrl: nil, lastOpenedAt: nil, booted: true, runningCount: 0, attentionCount: 0, lanes: lanes, chats: chats)
  }

  private func makeRosterLane(id: String, name: String, branch: String) -> RemoteRosterLane {
    RemoteRosterLane(id: id, name: name, color: nil, icon: nil, laneType: "worktree", branchRef: branch)
  }

  private func makeRosterChat(id: String, laneId: String) -> RemoteRosterChat {
    RemoteRosterChat(id: id, laneId: laneId, chatSessionId: nil, title: "Chat", provider: "codex", model: nil, toolType: "codex-chat", status: .idle, awaitingInput: nil, pinned: nil, archived: nil, lastActivityAt: nil, preview: nil)
  }

  private func makeLane(id: String, name: String) -> LaneSummary {
    LaneSummary(id: id, name: name, description: nil, laneType: "worktree", baseRef: "main", branchRef: "feature/\(id)", worktreePath: "/tmp/\(id)", attachedRootPath: nil, isEditProtected: false, status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false), color: nil, icon: nil, tags: [], folder: nil, linearIssue: nil, linearIssueLinks: nil, createdAt: "", archivedAt: nil, devicesOpen: nil)
  }

  private func makeSession(id: String, laneId: String, laneName: String) -> TerminalSessionSummary {
    TerminalSessionSummary(id: id, laneId: laneId, laneName: laneName, ptyId: nil, tracked: true, pinned: false, manuallyNamed: nil, goal: nil, toolType: "codex-chat", title: "Chat", status: "running", startedAt: "2026-07-22T00:00:00.000Z", endedAt: nil, archivedAt: nil, exitCode: nil, transcriptPath: "", headShaStart: nil, headShaEnd: nil, lastOutputPreview: nil, summary: nil, runtimeState: "running", resumeCommand: nil, resumeMetadata: nil, chatIdleSinceAt: nil, chatSessionId: nil, pendingInputItemId: nil)
  }

  private func makeLaneDetail(
    lane: LaneSummary,
    signature: String? = nil
  ) -> LaneDetailPayload {
    LaneDetailPayload(
      lane: lane,
      runtime: LaneRuntimeSummary(
        bucket: "none",
        runningCount: 0,
        awaitingInputCount: 0,
        endedCount: 0,
        sessionCount: 0
      ),
      stateSnapshot: nil,
      conflictStatus: nil,
      overlaps: [],
      syncStatus: nil,
      conflictState: nil,
      recentCommits: [],
      diffChanges: nil,
      stashes: [],
      envInitProgress: nil,
      sessions: [],
      chatSessions: [],
      signature: signature
    )
  }

  // The host used to answer an argument-less prs.refresh with every stored
  // snapshot (17 MB on a real project) and close the socket over it. The phone
  // now asks for the bounded form, and a refresh that brings back fewer
  // snapshots must not drop the ones it simply did not ask for.
  @MainActor
  func testPullRequestHydrationRequestsBoundedSnapshotsAndKeepsUnrequestedOnes() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    let lane = makeLane(id: "lane-a", name: "A")
    try database.replaceLaneSnapshots([lane])
    var merged = makePullRequest(id: "pr-merged", laneId: lane.id, projectId: "project-a")
    merged.state = "merged"
    let open = makePullRequest(id: "pr-open", laneId: lane.id, projectId: "project-a")
    try database.replacePullRequestHydration(PullRequestRefreshPayload(
      refreshedCount: 1,
      prs: [merged],
      snapshots: [makeSnapshot(prId: merged.id)]
    ))
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: merged.id))

    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }

    let refresh = Task { try await service.refreshPullRequestSnapshots() }
    let requestId = try await awaitCapturedCommandRequestId(service)
    let args = try XCTUnwrap(service.capturedCommandArgsForTesting(requestId: requestId))
    XCTAssertEqual(args["includeSnapshots"] as? String, "active")
    XCTAssertNil(args["prId"])

    let encoder = JSONEncoder()
    let result: [String: Any] = [
      "refreshedCount": 2,
      "prs": try [merged, open].map { try JSONSerialization.jsonObject(with: encoder.encode($0)) },
      "snapshots": [try JSONSerialization.jsonObject(with: encoder.encode(makeSnapshot(prId: open.id)))],
      "snapshotScope": "active",
      "omittedSnapshotPrIds": [String](),
    ]
    service.completeCapturedRequestForTesting(requestId: requestId, result: result)
    try await refresh.value

    XCTAssertEqual(Set(database.fetchPullRequests().map(\.id)), [merged.id, open.id])
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: open.id))
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: merged.id), "a bounded refresh must not prune snapshots it did not ask for")
  }

  @MainActor
  func testResultTooLargeFailsOnlyThatCallWithoutReconnectOrRetry() async throws {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    defer { database.close() }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
    }
    // A reused simulator may already have offline work. A refused refresh
    // must leave the entire pre-existing queue unchanged.
    let queuedBefore = service.pendingOperationsForTesting().map(\.id)
    let generation = service.connectionGenerationForTesting()

    let refresh = Task { try await service.refreshPullRequestSnapshots() }
    let requestId = try await awaitCapturedCommandRequestId(service)
    service.completeCapturedRequestForTesting(requestId: requestId, result: [
      "commandId": requestId,
      "ok": false,
      "error": [
        "code": "result_too_large",
        "message": "The reply to prs.refresh was 16.3 MB, over the 12.0 MB sync limit.",
        "bytes": 17_052_554,
        "limitBytes": 12_582_912,
      ],
    ] as [String: Any])

    do {
      try await refresh.value
      XCTFail("Expected result_too_large to fail the refresh.")
    } catch {
      XCTAssertTrue(isSyncResultTooLargeError(error))
      XCTAssertFalse(isSyncRequestTimeoutError(error))
      XCTAssertTrue(SyncUserFacingError.message(for: error).contains("too large"))
      XCTAssertTrue(SyncUserFacingError.message(for: error).contains("16.3 MB"))
    }
    XCTAssertEqual(service.connectionState, .connected)
    XCTAssertEqual(service.connectionGenerationForTesting(), generation)
    XCTAssertEqual(service.status(for: .prs).phase, .failed)
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "command"), 1, "must not retry the same request")
    XCTAssertEqual(service.pendingOperationsForTesting().map(\.id), queuedBefore, "must not queue the refused command for replay")
    XCTAssertFalse(service.hasScheduledReconnectWorkForTesting())
  }

  // The owner's installed brain ignores `includeSnapshots`; an argument-less
  // prs.refresh there is still 17 MB. With `prs.list` advertised the phone
  // never sends that call.
  @MainActor
  func testPullRequestHydrationIsTwoStepAndBatchedWhenHostHasPrsList() async throws {
    let (database, service) = try makeTwoStepPrService()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
      database.close()
    }
    let lane = makeLane(id: "lane-a", name: "A")
    var archivedLane = makeLane(id: "lane-archived", name: "Archived")
    archivedLane.archivedAt = "2026-07-22T00:00:00.000Z"
    try database.replaceLaneSnapshots([lane, archivedLane])
    var mergedGone = makePullRequest(id: "pr-merged-archived", laneId: archivedLane.id, projectId: "project-a")
    mergedGone.state = "merged"
    // Cached snapshot for a PR that will not be asked for.
    try database.replacePullRequestHydration(PullRequestRefreshPayload(
      refreshedCount: 1, prs: [mergedGone], snapshots: [makeSnapshot(prId: mergedGone.id)]
    ))
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: mergedGone.id))
    XCTAssertEqual(database.fetchLanes(includeArchived: false).map(\.id), [lane.id])

    var openPrs = (0..<30).map { makePullRequest(id: "pr-open-\($0)", laneId: lane.id, projectId: "project-a") }
    var mergedLive = makePullRequest(id: "pr-merged-live", laneId: lane.id, projectId: "project-a")
    mergedLive.state = "merged"
    openPrs.append(mergedLive)
    let listed = openPrs + [mergedGone]

    let refresh = Task { try await service.refreshPullRequestSnapshots() }
    let listId = try await awaitCapturedCommand(service, index: 0)
    XCTAssertEqual(service.capturedCommandForTesting(requestId: listId)?.action, "prs.list")
    // The first PR load of a session asks for the open PRs only; this host is
    // older and answers with every PR as a bare array.
    XCTAssertEqual(service.capturedCommandArgsForTesting(requestId: listId)?["activeOnly"] as? Bool, true)
    service.completeCapturedRequestForTesting(requestId: listId, result: try encodeJSON(listed))

    var requestedBatches: [[String]] = []
    for index in 1...2 {
      let refreshId = try await awaitCapturedCommand(service, index: index)
      XCTAssertEqual(service.capturedCommandForTesting(requestId: refreshId)?.action, "prs.refresh")
      let args = try XCTUnwrap(service.capturedCommandArgsForTesting(requestId: refreshId))
      XCTAssertEqual(args["includeSnapshots"] as? String, "active")
      let batch = try XCTUnwrap(args["prIds"] as? [String])
      requestedBatches.append(batch)
      // An old brain answers with the whole list and only the asked-for snapshots.
      service.completeCapturedRequestForTesting(requestId: refreshId, result: [
        "refreshedCount": batch.count,
        "prs": try encodeJSON(listed),
        "snapshots": try encodeJSON(batch.map { makeSnapshot(prId: $0) }),
      ] as [String: Any])
    }
    try await refresh.value

    XCTAssertEqual(requestedBatches.map(\.count), [25, 6])
    XCTAssertEqual(Set(requestedBatches.flatMap { $0 }), Set(openPrs.map(\.id)))
    XCTAssertFalse(requestedBatches.flatMap { $0 }.contains(mergedGone.id))
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "command"), 3)
    XCTAssertEqual(Set(database.fetchPullRequests().map(\.id)), Set(listed.map(\.id)))
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: "pr-open-29"))
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: mergedLive.id))
    XCTAssertNotNil(database.fetchPullRequestSnapshot(prId: mergedGone.id), "must keep snapshots it did not ask for")
    XCTAssertEqual(service.status(for: .prs).phase, .ready)
  }

  @MainActor
  func testPullRequestHydrationSkipsRefreshWhenNothingIsActive() async throws {
    let (database, service) = try makeTwoStepPrService()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
      database.close()
    }
    var archivedLane = makeLane(id: "lane-archived", name: "Archived")
    archivedLane.archivedAt = "2026-07-22T00:00:00.000Z"
    try database.replaceLaneSnapshots([makeLane(id: "lane-a", name: "A"), archivedLane])
    var merged = makePullRequest(id: "pr-merged", laneId: "lane-archived", projectId: "project-a")
    merged.state = "merged"

    let refresh = Task { try await service.refreshPullRequestSnapshots() }
    let listId = try await awaitCapturedCommand(service, index: 0)
    service.completeCapturedRequestForTesting(requestId: listId, result: try encodeJSON([merged]))
    try await refresh.value

    // An old brain would read an empty prIds as "every PR".
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "command"), 1)
    XCTAssertEqual(service.status(for: .prs).phase, .ready)
  }

  func testPullRequestRefreshBatchesAndActiveRule() {
    XCTAssertEqual(syncPullRequestRefreshBatches([]), [])
    XCTAssertEqual(syncPullRequestRefreshBatches(["a", "b", "c"], size: 2), [["a", "b"], ["c"]])
    XCTAssertEqual(syncPullRequestRefreshBatches((0..<50).map(String.init)).map(\.count), [25, 25])
    var draft = makePullRequest(id: "draft", laneId: "x", projectId: "p")
    draft.state = "draft"
    var closedLive = makePullRequest(id: "closed-live", laneId: "live", projectId: "p")
    closedLive.state = "closed"
    var mergedDead = makePullRequest(id: "merged-dead", laneId: "dead", projectId: "p")
    mergedDead.state = "merged"
    XCTAssertEqual(
      syncActivePullRequestIds([draft, closedLive, mergedDead], liveLaneIds: ["live"]),
      ["draft", "closed-live"]
    )
  }

  @MainActor
  private func makeTwoStepPrService() throws -> (DatabaseService, SyncService) {
    let database = DatabaseService(baseURL: makeTemporaryDirectory())
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z');
    """)
    let service = SyncService(database: database)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    let policy = SyncRemoteCommandPolicy(viewerAllowed: true, requiresApproval: nil, localOnly: nil, queueable: nil)
    service.setRemoteCommandDescriptorsForTesting([
      SyncRemoteCommandDescriptor(action: "prs.list", policy: policy),
      SyncRemoteCommandDescriptor(action: "prs.refresh", policy: policy),
    ])
    service.configureConnectedTransportForTesting()
    service.beginOutboundEnvelopeCaptureForTesting()
    return (database, service)
  }

  @MainActor
  private func awaitCapturedCommand(_ service: SyncService, index: Int) async throws -> String {
    var ids: [String] = []
    for _ in 0..<200 where ids.count <= index {
      // Hydration writes run on the service's serial off-main database queue;
      // a job queued behind them returns once they have finished.
      _ = await service.readDatabaseOffMain { _ in 0 }
      await Task.yield()
      ids = service.capturedOutboundRequestIdsForTesting(type: "command")
    }
    XCTAssertGreaterThan(ids.count, index, "expected command #\(index)")
    return try XCTUnwrap(ids.count > index ? ids[index] : nil)
  }

  private func encodeJSON<T: Encodable>(_ value: T) throws -> Any {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
  }

  @MainActor
  private func awaitCapturedCommandRequestId(_ service: SyncService) async throws -> String {
    var requestId: String?
    for _ in 0..<50 where requestId == nil {
      await Task.yield()
      requestId = service.capturedOutboundRequestIdsForTesting(type: "command").first
    }
    return try XCTUnwrap(requestId)
  }

  private func makeSnapshot(prId: String) -> PullRequestSnapshotHydration {
    PullRequestSnapshotHydration(
      prId: prId,
      detail: nil,
      status: nil,
      checks: [],
      reviews: [],
      comments: [],
      files: [],
      commits: [],
      updatedAt: "2026-07-22T00:00:02.000Z"
    )
  }

  private func makePullRequest(id: String, laneId: String, projectId: String) -> PrSummary {
    PrSummary(
      id: id,
      laneId: laneId,
      projectId: projectId,
      repoOwner: "owner",
      repoName: "repo",
      githubPrNumber: 42,
      githubUrl: "https://github.com/owner/repo/pull/42",
      githubNodeId: nil,
      title: "Baseline PR",
      state: "open",
      baseBranch: "main",
      headBranch: "feature/test",
      checksStatus: "pending",
      reviewStatus: "requested",
      additions: 1,
      deletions: 0,
      lastSyncedAt: "2026-07-22T00:00:01.000Z",
      createdAt: "2026-07-22T00:00:00.000Z",
      updatedAt: "2026-07-22T00:00:01.000Z"
    )
  }

  private func makePullRequestPayload(_ pullRequests: [PrSummary]) -> PullRequestRefreshPayload {
    PullRequestRefreshPayload(
      refreshedCount: pullRequests.count,
      prs: pullRequests,
      snapshots: []
    )
  }

  private func makeTemporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }
}
