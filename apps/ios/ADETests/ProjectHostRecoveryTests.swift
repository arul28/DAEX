import XCTest
@testable import ADE

final class ProjectHostRecoveryTests: XCTestCase {
  // A repair that restarts the brain and finds the same conflict still there
  // must reopen the conflict card. Holding `.recovering` for any non-ready
  // snapshot stranded the phone on the spinner with no way out.
  func testASurvivingConflictReopensTheCardInsteadOfHoldingTheSpinner() {
    let conflict = SyncHostConflictPublic(
      reason: "lock",
      ownerKind: .development,
      ownerLabel: "Development runtime",
      projectLabel: "improving-browser lane",
      impact: "May interrupt improving-browser lane.",
      recoveryEligible: true,
      technicalDetail: "reason: lock"
    )
    let snapshot = SyncHostReadinessSnapshot(
      state: .conflict,
      headline: "Another ADE is blocking this machine",
      body: "A development runtime is using the connection your phone needs.",
      conflict: conflict,
      recoveryEligible: true
    )
    // What the helper does when the caller has already recognised the conflict.
    XCTAssertEqual(
      nextProjectHostPhase(current: .takeover, snapshot: snapshot),
      .takeover
    )
    // And the trap it still has to hold for a repair genuinely in progress.
    let starting = SyncHostReadinessSnapshot(
      state: .starting,
      headline: "Starting this machine",
      body: "This machine is still starting its project connection.",
      conflict: nil,
      recoveryEligible: true
    )
    XCTAssertEqual(
      nextProjectHostPhase(current: .recovering, snapshot: starting),
      .recovering
    )
  }

  func testParsesConflictSnapshotWithoutPidInBody() {
    let snapshot = parseSyncHostReadinessSnapshot([
      "state": "conflict",
      "headline": "Another ADE is blocking this machine",
      "body": "A development runtime is using the connection your phone needs.",
      "recoveryEligible": true,
      "conflict": [
        "reason": "listener",
        "ownerKind": "development",
        "ownerLabel": "Development runtime",
        "projectLabel": "improving-browser lane",
        "impact": "May interrupt improving-browser lane.",
        "recoveryEligible": true,
        "technicalDetail": "pid: 4242",
      ],
    ])
    XCTAssertEqual(snapshot?.state, .conflict)
    XCTAssertEqual(snapshot?.conflict?.ownerLabel, "Development runtime")
    XCTAssertFalse(snapshot?.body.contains("4242") == true)
    XCTAssertTrue(snapshot?.conflict?.technicalDetail.contains("4242") == true)
    XCTAssertTrue(projectHostShouldTakeOverImmediately(snapshot))
    XCTAssertEqual(
      nextProjectHostPhase(current: .ready, snapshot: snapshot),
      .takeover
    )
  }

  func testGenericStartingRetriesThenTakesOver() {
    let starting = parseSyncHostReadinessSnapshot([
      "state": "starting",
      "headline": "Starting services",
      "body": "This machine is starting its project connection.",
      "conflict": NSNull(),
      "recoveryEligible": false,
    ])
    XCTAssertEqual(nextProjectHostPhase(current: .ready, snapshot: starting), .retrying)
    XCTAssertEqual(
      nextProjectHostPhase(current: .retrying, snapshot: starting, retriesExhausted: true),
      .takeover
    )
  }

  func testUnwrapPreservesHostUnavailableSnapshot() {
    let raw: [String: Any] = [
      "commandId": "cmd-1",
      "ok": false,
      "error": [
        "code": "host_unavailable",
        "message": "A development runtime is using the connection your phone needs.",
        "reason": "conflict",
        "recoveryEligible": true,
        "snapshot": [
          "state": "conflict",
          "headline": "Another ADE is blocking this machine",
          "body": "A development runtime is using the connection your phone needs.",
          "recoveryEligible": true,
          "conflict": [
            "reason": "listener",
            "ownerKind": "development",
            "ownerLabel": "Development runtime",
            "projectLabel": "improving-browser lane",
            "recoveryEligible": true,
            "technicalDetail": "pid: 4242",
          ],
        ],
      ],
    ]
    XCTAssertThrowsError(try unwrapSyncCommandResponse(raw)) { error in
      let nsError = error as NSError
      XCTAssertEqual(nsError.userInfo["ADEErrorCode"] as? String, "host_unavailable")
      XCTAssertEqual(nsError.userInfo["ADEErrorReason"] as? String, "conflict")
      XCTAssertTrue(isSyncHostUnavailableError(error))
      let snapshot = syncHostReadinessSnapshot(from: error)
      XCTAssertEqual(snapshot?.state, .conflict)
      XCTAssertEqual(SyncUserFacingError.message(for: error), snapshot?.body)
      XCTAssertFalse(SyncUserFacingError.message(for: error).localizedCaseInsensitiveContains("project sync host"))
    }
  }

  func testDomainFailureCopyDropsHydrationJargon() {
    let status = SyncDomainStatus(phase: .failed, lastError: "Timed out loading fresh data.")
    XCTAssertEqual(status.inlineHydrationFailureNotice(for: .work)?.title, "Couldn't load your chats")
    XCTAssertEqual(status.inlineHydrationFailureNotice(for: .lanes)?.title, "Couldn't load your lanes")
  }

  func testConflictImpactSurvivesParsingSoTheScreenCanShowIt() {
    let snapshot = parseSyncHostReadinessSnapshot([
      "state": "conflict",
      "headline": "Another ADE is blocking this machine",
      "body": "A development runtime is using the connection your phone needs.",
      "recoveryEligible": true,
      "conflict": [
        "reason": "listener",
        "ownerKind": "development",
        "ownerLabel": "Development runtime",
        "projectLabel": "improving-browser lane",
        "impact": "May interrupt improving-browser lane.",
        "recoveryEligible": true,
        "technicalDetail": "pid: 4242",
      ],
    ])
    XCTAssertEqual(snapshot?.conflict?.impact, "May interrupt improving-browser lane.")
    XCTAssertNil(projectHostBlockedReason(snapshot))
    XCTAssertNil(projectHostIneligibleGuidance(snapshot))
  }

  func testStepStatusWordsNeverReachTheUser() {
    XCTAssertEqual(projectHostRecoveryStepMark("done"), .done)
    XCTAssertEqual(projectHostRecoveryStepMark("active"), .active)
    XCTAssertEqual(projectHostRecoveryStepMark("pending"), .pending)
    XCTAssertEqual(projectHostRecoveryStepMark("failed"), .failed)
    XCTAssertNil(projectHostRecoveryStepMark("skipped"))
    for mark in [ProjectHostRecoveryStepMark.done, .active, .pending, .failed] {
      XCTAssertFalse(mark.symbol.isEmpty)
    }
  }

  func testSkippedStepsAreHiddenAndLabelsStayHuman() {
    let rows = projectHostRecoveryStepRows([
      SyncHostRecoveryStep(id: "diagnose", status: "done", detail: nil),
      SyncHostRecoveryStep(id: "stop", status: "done", detail: nil),
      SyncHostRecoveryStep(id: "wait", status: "skipped", detail: nil),
      SyncHostRecoveryStep(id: "restart", status: "active", detail: nil),
      SyncHostRecoveryStep(id: "prove", status: "pending", detail: nil),
    ])
    XCTAssertEqual(rows.map(\.id), ["diagnose", "stop", "restart", "prove"])
    XCTAssertEqual(rows.map(\.mark), [.done, .done, .active, .pending])
    XCTAssertEqual(rows[1].label, "Stopped blocking runtime")
    XCTAssertEqual(rows[2].label, "Restarting this machine")
    XCTAssertEqual(rows[3].label, "Checking chats")
    for row in rows {
      XCTAssertFalse(row.label.contains(row.mark.rawValue))
      XCTAssertNotEqual(row.label, row.id)
    }
  }

  /// A blocked host whose runtime the phone cannot stop: who owns the runtime
  /// decides the dead-end reason and its guidance.
  private func ineligibleConflict(ownerKind: String, technicalDetail: String) -> SyncHostReadinessSnapshot? {
    parseSyncHostReadinessSnapshot([
      "state": "conflict",
      "headline": "Another ADE is blocking this machine",
      "body": "Another ADE runtime is using the connection your phone needs.",
      "recoveryEligible": false,
      "conflict": [
        "reason": "listener",
        "ownerKind": ownerKind,
        "ownerLabel": "Another ADE runtime",
        "recoveryEligible": false,
        "technicalDetail": technicalDetail,
      ],
    ])
  }

  func testUnauthorizedAndUnidentifiedRuntimesGetTheirOwnDeadEndGuidance() throws {
    let unauthorized = ineligibleConflict(ownerKind: "unknown", technicalDetail: projectHostRedactedConflictDetail)
    let unidentified = ineligibleConflict(ownerKind: "installed", technicalDetail: "reason: listener\npid: 4242")
    XCTAssertEqual(projectHostBlockedReason(unauthorized), .unauthorized)
    XCTAssertEqual(projectHostBlockedReason(unidentified), .unidentified)
    let unauthorizedCopy = try XCTUnwrap(projectHostIneligibleGuidance(unauthorized))
    let unidentifiedCopy = try XCTUnwrap(projectHostIneligibleGuidance(unidentified))
    XCTAssertFalse(unauthorizedCopy.isEmpty)
    XCTAssertFalse(unidentifiedCopy.isEmpty)
    XCTAssertNotEqual(unauthorizedCopy, unidentifiedCopy)
    for copy in [unauthorizedCopy, unidentifiedCopy] {
      XCTAssertFalse(copy.localizedCaseInsensitiveContains("pid"))
      XCTAssertFalse(copy.contains("4242"))
    }
  }

  func testInlineHydrationFailureKeepsRawTextOutOfTheBody() {
    let raw = "sync.listLanes failed: ECONNRESET at 127.0.0.1:8787"
    let status = SyncDomainStatus(phase: .failed, lastError: raw)
    let notice = status.inlineHydrationFailureNotice(for: .lanes)
    XCTAssertEqual(notice?.title, "Couldn't load your lanes")
    XCTAssertEqual(notice?.technicalDetail, raw)
    XCTAssertFalse(notice?.message.contains("ECONNRESET") == true)
    XCTAssertEqual(
      notice?.message,
      "DAEX couldn't get fresh lanes from your computer. You're seeing the ones it loaded last."
    )
    XCTAssertEqual(adeWhatToDoSteps(notice?.nextAction).count, 2)
  }

  func testBlankHydrationErrorLeavesNoEmptyTechnicalFold() {
    let status = SyncDomainStatus(phase: .failed, lastError: "  \n ")
    let notice = status.inlineHydrationFailureNotice(for: .prs)
    XCTAssertNil(notice?.technicalDetail)
    XCTAssertEqual(
      notice?.message,
      "DAEX couldn't get fresh pull requests from your computer. You're seeing the ones it loaded last."
    )
  }

  func testWhatToDoListIsCappedAtTwoLines() {
    XCTAssertEqual(adeWhatToDoSteps(nil), [])
    XCTAssertEqual(adeWhatToDoSteps("   "), [])
    XCTAssertEqual(adeWhatToDoSteps("Tap Retry."), ["Tap Retry."])
    XCTAssertEqual(adeWhatToDoSteps("One\n\nTwo\nThree"), ["One", "Two"])
  }

  func testFailedTurnDefaultTitleIsNotError() {
    XCTAssertEqual(errorPresentation(for: "unknown").title, "This turn stopped")
    XCTAssertFalse(errorPresentation(for: "unknown").title.localizedCaseInsensitiveContains("error"))
  }

  func testWorkPresentedChatFailureReadsHostPresentation() {
    let presented = workPresentedChatFailure(
      message: "Local SDK sandboxing was requested",
      detail: nil,
      errorInfo: .object([
        "category": .string("unknown"),
        "presentation": .object([
          "title": .string("Couldn't start this turn"),
          "body": .string("This DAEX runtime can't use the provider sandbox. DAEX still blocks writes through its own hooks."),
          "nextAction": .string("Retry the turn."),
          "technicalDetail": .string("sandboxing is not supported"),
        ]),
      ])
    )
    XCTAssertEqual(presented.title, "Couldn't start this turn")
    XCTAssertTrue(presented.body.contains("can't use the provider sandbox"))
    XCTAssertEqual(presented.technicalDetail, "sandboxing is not supported")
  }

  // Reopening a chat replays the persisted rows. Reading `errorInfo` there the
  // way the live mapper does is what keeps one failed turn from showing the
  // host's copy while live and generic local copy after a reload.
  func testReplayedErrorKeepsTheHostPresentation() throws {
    let transcript = parseWorkChatTranscript("""
    {
      "sessionId": "chat-1",
      "timestamp": "2026-09-11T00:00:00.000Z",
      "sequence": 1,
      "event": {
        "type": "error",
        "turnId": "turn-1",
        "message": "Local SDK sandboxing was requested",
        "errorInfo": {
          "category": "configuration",
          "provider": "Codex",
          "presentation": {
            "title": "Couldn't start this turn",
            "body": "This DAEX runtime can't use the provider sandbox.",
            "nextAction": "Retry the turn.",
            "technicalDetail": "sandboxing is not supported"
          }
        }
      }
    }
    """)
    let replayed = try XCTUnwrap(transcript.last)
    guard case .error(let message, let detail, let category, _, let title, let nextAction) = replayed.event else {
      return XCTFail("the persisted row has to decode as an error")
    }
    XCTAssertEqual(title, "Couldn't start this turn")
    XCTAssertEqual(message, "This DAEX runtime can't use the provider sandbox.")
    XCTAssertEqual(nextAction, "Retry the turn.")
    XCTAssertEqual(detail, "sandboxing is not supported")
    XCTAssertEqual(category, "configuration")
  }

  // An older host sends `errorInfo` with no presentation and no `detail`. Its
  // provider codes have to stay recoverable from the transcript.
  func testLegacyErrorInfoStillFillsTheTechnicalFold() throws {
    let presented = workPresentedChatFailure(
      message: "Request failed",
      detail: nil,
      errorInfo: .object([
        "category": .string("network"),
        "provider": .string("Codex"),
        "code": .string("ECONNRESET"),
      ])
    )
    let technical = try XCTUnwrap(presented.technicalDetail)
    XCTAssertTrue(technical.contains("ECONNRESET"))
    XCTAssertEqual(presented.body, "Request failed")
    XCTAssertFalse(presented.body.contains("ECONNRESET"))

    // The same payload replayed from a persisted row.
    let transcript = parseWorkChatTranscript("""
    {
      "sessionId": "chat-1",
      "timestamp": "2026-09-11T00:00:00.000Z",
      "sequence": 1,
      "event": {
        "type": "error",
        "turnId": "turn-1",
        "message": "Request failed",
        "errorInfo": { "category": "network", "provider": "Codex", "code": "ECONNRESET" }
      }
    }
    """)
    guard case .error(let message, let detail, _, _, _, _) = try XCTUnwrap(transcript.last).event else {
      return XCTFail("the persisted row has to decode as an error")
    }
    XCTAssertEqual(message, "Request failed")
    XCTAssertTrue(try XCTUnwrap(detail).contains("ECONNRESET"))
  }

  // The fold never repeats the body, and an empty `detail` must not shadow the
  // legacy `errorInfo` payload behind it.
  func testTechnicalFoldNeitherRepeatsTheBodyNorSwallowsErrorInfo() throws {
    let repeated = workPresentedChatFailure(
      message: "Request failed",
      detail: "Request failed",
      errorInfo: nil
    )
    XCTAssertNil(repeated.technicalDetail)

    let blankDetail = workPresentedChatFailure(
      message: "Request failed",
      detail: "   ",
      errorInfo: .object(["code": .string("ECONNRESET")])
    )
    XCTAssertTrue(try XCTUnwrap(blankDetail.technicalDetail).contains("ECONNRESET"))
  }

  // `as? Bool` also matches the numbers 0 and 1, so a replayed flag would turn
  // into a number without the CoreFoundation check.
  func testRemoteJSONValueConversionKeepsBoolsAndNumbersApart() {
    XCTAssertEqual(remoteJSONValue(from: ["retryable": true]), .object(["retryable": .bool(true)]))
    XCTAssertEqual(remoteJSONValue(from: ["attempts": 1]), .object(["attempts": .number(1)]))
    XCTAssertEqual(remoteJSONValue(from: ["codes": ["a", NSNull()]]), .object(["codes": .array([.string("a"), .null])]))
    XCTAssertNil(remoteJSONValue(from: nil))
    XCTAssertNil(remoteJSONValue(from: NSNull()))
  }

  // The repair restarts the machine, so the command's own socket usually dies
  // before `command_result` comes back. Reading that as failure made the phone
  // report the restart it asked for as the end of the repair.
  func testRestartInducedSocketDropIsNotAFailedRepair() {
    let dropped = NSError(
      domain: "ADE",
      code: 26,
      userInfo: [NSLocalizedDescriptionKey: "Connection closed."]
    )
    XCTAssertTrue(
      syncProjectHostRecoveryLostTransport(
        error: dropped,
        sentAtConnectionGeneration: 7,
        currentConnectionGeneration: 8
      )
    )
    // A timeout does not always tear the socket down, so the generation alone
    // would miss it.
    XCTAssertTrue(
      syncProjectHostRecoveryLostTransport(
        error: SyncRequestTimeout.error(),
        sentAtConnectionGeneration: 7,
        currentConnectionGeneration: 7
      )
    )
    // Same socket, no timeout: nothing was lost.
    XCTAssertFalse(
      syncProjectHostRecoveryLostTransport(
        error: dropped,
        sentAtConnectionGeneration: 7,
        currentConnectionGeneration: 7
      )
    )
    // A write the host is still running on the open link lost no transport.
    XCTAssertTrue(
      syncProjectHostRecoveryLostTransport(
        error: SyncRequestTimeout.stillRunningError(machineName: "Mac Studio"),
        sentAtConnectionGeneration: 7,
        currentConnectionGeneration: 7
      )
    )
    // A socket close is code 24 too: it is not a running write, so the same
    // generation leaves nothing to hold.
    XCTAssertFalse(
      syncProjectHostRecoveryLostTransport(
        error: syncSocketCloseError(closeCodeRawValue: 1006, reason: nil),
        sentAtConnectionGeneration: 7,
        currentConnectionGeneration: 7
      )
    )
  }

  func testAnsweredRejectionStillEndsTheRepair() {
    let rejected = NSError(
      domain: "ADE",
      code: 17,
      userInfo: [
        "ADEErrorCode": "not_allowed",
        NSLocalizedDescriptionKey: "This device can't manage runtimes on that machine.",
      ]
    )
    XCTAssertTrue(isRemoteCommandApplicationError(rejected))
    // Even a reconnect in the same moment must not turn an answer into a hold.
    XCTAssertFalse(
      syncProjectHostRecoveryLostTransport(
        error: rejected,
        sentAtConnectionGeneration: 7,
        currentConnectionGeneration: 9
      )
    )
    let unavailable = NSError(
      domain: "ADE",
      code: 17,
      userInfo: [
        "ADEErrorCode": "host_unavailable",
        "ADEErrorReason": "conflict",
        NSLocalizedDescriptionKey: "A development runtime is using the connection your phone needs.",
      ]
    )
    XCTAssertFalse(
      syncProjectHostRecoveryLostTransport(
        error: unavailable,
        sentAtConnectionGeneration: 7,
        currentConnectionGeneration: 9
      )
    )
  }

  // The ramp is a budget for a slow host. A repair in progress has none: the
  // phone asked for the restart and must keep checking until the machine is
  // ready or the user acts.
  func testSilentRetryKeepsCheckingWhileARepairIsRunning() {
    XCTAssertEqual(projectHostSilentRetryStep(phase: .retrying, completedAttempts: 0), .check(afterSeconds: 2))
    XCTAssertEqual(projectHostSilentRetryStep(phase: .retrying, completedAttempts: 2), .check(afterSeconds: 8))
    XCTAssertEqual(projectHostSilentRetryStep(phase: .retrying, completedAttempts: 3), .exhausted)

    XCTAssertEqual(projectHostSilentRetryStep(phase: .recovering, completedAttempts: 0), .check(afterSeconds: 2))
    XCTAssertEqual(projectHostSilentRetryStep(phase: .recovering, completedAttempts: 3), .check(afterSeconds: 8))
    XCTAssertEqual(projectHostSilentRetryStep(phase: .recovering, completedAttempts: 40), .check(afterSeconds: 8))

    XCTAssertEqual(projectHostSilentRetryStep(phase: .takeover, completedAttempts: 0), .stop)
    XCTAssertEqual(projectHostSilentRetryStep(phase: .ready, completedAttempts: 0), .stop)
  }

  /// Reconnects that retain `rosterSeq` for `sinceSeq` delta resume must not let
  /// stale SQLite `runtime_state = "running"` poison `.idle` before the delta lands,
  /// while legacy hosts (`!rosterSupported`, `rosterSeq == nil`) must let
  /// `refreshWorkSessions()` update `.running` -> `.idle` across pull-to-refresh.
  @MainActor
  func testLocalRosterMergePreservesReconnectBaselineAndUpdatesAfterLegacyRefresh() async throws {
    func makeTempDir() -> URL {
      let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
      try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
      return url
    }
    let lane = LaneSummary(
      id: "lane-1", name: "Main", description: nil, laneType: "worktree", baseRef: "main",
      branchRef: "feature/lane-1", worktreePath: "/tmp/lane-1", attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: nil, icon: nil, tags: [], folder: nil, linearIssue: nil, linearIssueLinks: nil,
      createdAt: "", archivedAt: nil, devicesOpen: nil
    )
    var staleRunning = TerminalSessionSummary(
      id: "chat-1", laneId: lane.id, laneName: lane.name, ptyId: nil, tracked: true, pinned: false,
      manuallyNamed: nil, goal: nil, toolType: "codex-chat", title: "Chat", status: "running",
      startedAt: "2026-07-22T00:00:00.000Z", endedAt: nil, archivedAt: nil, exitCode: nil,
      transcriptPath: "", headShaStart: nil, headShaEnd: nil, lastOutputPreview: nil, summary: nil,
      runtimeState: "running", resumeCommand: nil, resumeMetadata: nil, chatIdleSinceAt: nil,
      chatSessionId: nil, pendingInputItemId: nil
    )
    staleRunning.lastActivityAt = "2026-07-22T12:04:00.000Z"

    // 1. Reconnect with retained `rosterSeq` preserves `.idle` against stale local SQLite.
    let db = DatabaseService(baseURL: makeTempDir())
    defer { db.close() }
    try db.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at)
      values ('project-1', '/tmp/project-1', 'Project', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z');
    """)
    let service = SyncService(database: db)
    service.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-1")
    try db.replaceLaneSnapshots([lane])
    try db.replaceTerminalSessions([staleRunning])

    var hostIdle = RemoteRosterChat(
      id: "chat-1", laneId: lane.id, chatSessionId: nil, title: "Chat", provider: "codex",
      model: nil, toolType: "codex-chat", status: .idle, awaitingInput: nil, pinned: nil,
      archived: nil, lastActivityAt: "2026-07-22T12:04:00.000Z", preview: nil
    )
    hostIdle.lifecycleUpdatedAt = "2026-07-22T12:04:00.000Z"
    let rosterProject = RemoteRosterProject(
      projectId: "project-1", rootPath: "/tmp/project-1", displayName: "Project",
      iconDataUrl: nil, lastOpenedAt: nil, booted: true, runningCount: 0, attentionCount: 0,
      lanes: [RemoteRosterLane(id: lane.id, name: lane.name, color: nil, icon: nil, laneType: nil, branchRef: "feature/lane-1")],
      chats: [hostIdle]
    )
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 10, projects: [rosterProject]))
    service.teardownSocketForTesting()
    XCTAssertFalse(service.rosterLiveOnConnection)
    XCTAssertTrue(service.preservesRemoteTurnLiveness(forProjectId: "project-1"))
    _ = service.buildActiveProjectLocalRoster()
    XCTAssertEqual(service.rosterProjects.first?.chats.first?.status, .idle)

    // 2. Legacy host (no roster feed): refreshWorkSessions updates SQLite to `idle` and unfreezes turn liveness.
    let legacyDb = DatabaseService(baseURL: makeTempDir())
    defer { legacyDb.close() }
    try legacyDb.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at)
      values ('project-1', '/tmp/project-1', 'Project', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z');
    """)
    let legacy = SyncService(database: legacyDb)
    legacy.setActiveProjectForTesting(projectId: "project-1", rootPath: "/tmp/project-1")
    try legacyDb.replaceLaneSnapshots([lane])
    try legacyDb.replaceTerminalSessions([staleRunning])
    _ = legacy.buildActiveProjectLocalRoster()
    XCTAssertEqual(legacy.rosterProjects.first?.chats.first?.status, .running)

    legacy.configureConnectedTransportForTesting()
    legacy.beginOutboundEnvelopeCaptureForTesting()
    defer {
      legacy.endOutboundEnvelopeCaptureForTesting()
      legacy.disconnect(clearCredentials: false)
    }
    var refreshedIdle = staleRunning
    refreshedIdle.runtimeState = "idle"
    let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode([refreshedIdle]))
    let refreshTask = Task { try await legacy.refreshWorkSessions() }
    var reqId: String?
    for _ in 0..<40 where reqId == nil {
      await Task.yield()
      reqId = legacy.capturedOutboundRequestIdsForTesting(type: "command").first
    }
    legacy.completeCapturedRequestForTesting(
      requestId: try XCTUnwrap(reqId),
      result: ["sessions": encoded, "signature": "s1", "notModified": false] as [String: Any]
    )
    try await refreshTask.value
    XCTAssertFalse(legacy.preservesRemoteTurnLiveness(forProjectId: "project-1"))
    _ = legacy.buildActiveProjectLocalRoster()
    XCTAssertEqual(legacy.rosterProjects.first?.chats.first?.status, .idle)
  }
}
