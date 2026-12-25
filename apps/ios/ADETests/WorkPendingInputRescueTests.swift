import XCTest
@testable import ADE

/// Parity coverage for the desktop pending-input turn-boundary fix
/// (`resolvePendingInputs` in `pendingInput.ts`, `resolvedInputStates` in
/// `AgentChatMessageList.tsx`).
///
/// Two contracts, both load-bearing and both invisible in a screenshot:
///
///  1. A gate swept at a turn boundary WITHOUT a `pending_input_resolved`
///     receipt is not gone — it is unproven. The transcript alone must not show
///     it, and the session summary's `pendingInputItemId` must be able to bring
///     it back. Without the rescue, a blocking approval whose asker outlived its
///     turn disappears from the strip while the host still counts it: the
///     composer unlocks, the send is refused, and there is no card left to
///     answer.
///  2. A second receipt for one itemId is a late click settled by the host's
///     `settleUnclaimedPendingInput` (which downgrades an accept to
///     `cancelled`), not a re-answer. First one wins, and it paints one ribbon,
///     not two contradicting ones.
final class WorkPendingInputRescueTests: XCTestCase {
  private let permissionDetail = """
  {"request":{"itemId":"perm-1","kind":"permissions","tool":"functions.GitHub","description":"Allow GitHub MCP"}}
  """

  private func approvalRequest(
    itemId: String,
    detail: String? = nil,
    turnId: String,
    sequence: Int
  ) -> WorkChatEnvelope {
    WorkChatEnvelope(
      sessionId: "chat-1",
      timestamp: "2026-08-25T00:00:0\(sequence).000Z",
      sequence: sequence,
      event: .approvalRequest(
        description: "Allow",
        detail: detail,
        itemId: itemId,
        turnId: turnId
      )
    )
  }

  private func done(status: String, turnId: String, sequence: Int) -> WorkChatEnvelope {
    WorkChatEnvelope(
      sessionId: "chat-1",
      timestamp: "2026-08-25T00:00:0\(sequence).000Z",
      sequence: sequence,
      event: .done(
        status: status,
        summary: "",
        usage: nil,
        turnId: turnId,
        model: nil,
        modelId: nil,
        terminalReason: nil
      )
    )
  }

  private func resolved(
    itemId: String,
    resolution: String,
    turnId: String,
    sequence: Int
  ) -> WorkChatEnvelope {
    WorkChatEnvelope(
      sessionId: "chat-1",
      timestamp: "2026-08-25T00:00:0\(sequence).000Z",
      sequence: sequence,
      event: .pendingInputResolved(itemId: itemId, resolution: resolution, turnId: turnId)
    )
  }

  // MARK: - Turn-boundary sweep is evidence, not proof

  func testCompletedTurnSweepsApprovalWithoutReceiptButKeepsItRescuable() {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      done(status: "completed", turnId: "t-1", sequence: 2),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertEqual(queue.sweptItemIds, ["perm-1"])
    XCTAssertTrue(queue.liveItems.isEmpty, "The transcript alone cannot prove the gate is still open.")
    XCTAssertTrue(
      pendingWorkInputItemIds(from: transcript).isEmpty,
      "Transcript-only callers must keep treating a swept id as closed."
    )

    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: nil).map(\.itemId),
      [],
      "A host that has stopped claiming the gate leaves it swept."
    )
    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: "  perm-1  ").map(\.itemId),
      ["perm-1"],
      "The host still counting the gate must bring the card back."
    )
    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: "   ").map(\.itemId),
      [],
      "A blank id is not a claim."
    )
    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: "some-other-item").map(\.itemId),
      [],
      "A claim on a different item must not rescue this one."
    )
  }

  func testInterruptedTurnSweepsQuestionsAndApprovalsAlike() {
    let questionDetail = """
    {"request":{"itemId":"q-1","kind":"question","questions":[{"questionId":"a","question":"Ship it?","options":[],"allowsFreeform":true}]}}
    """
    let transcript = [
      approvalRequest(itemId: "q-1", detail: questionDetail, turnId: "t-1", sequence: 1),
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 2),
      done(status: "interrupted", turnId: "t-1", sequence: 3),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertEqual(queue.sweptItemIds, ["q-1", "perm-1"])
    XCTAssertTrue(queue.liveItems.isEmpty)
    XCTAssertEqual(queue.resolved(hostPendingInputItemId: "q-1").map(\.itemId), ["q-1"])
  }

  func testReceiptDeletesOutrightAndIsNotRescuable() {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      resolved(itemId: "perm-1", resolution: "accepted", turnId: "t-1", sequence: 2),
      done(status: "completed", turnId: "t-1", sequence: 3),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertTrue(queue.items.isEmpty, "An explicit receipt is a hard delete, not a sweep.")
    XCTAssertTrue(queue.sweptItemIds.isEmpty)
    XCTAssertTrue(queue.resolved(hostPendingInputItemId: "perm-1").isEmpty)
  }

  func testReRequestUnderTheSameIdClearsTheSweep() {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      done(status: "completed", turnId: "t-1", sequence: 2),
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-2", sequence: 3),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertTrue(queue.sweptItemIds.isEmpty, "A fresh ask is not a swept one.")
    XCTAssertEqual(queue.liveItems.map(\.itemId), ["perm-1"])
  }

  func testToolResultSweepStaysSweptWithoutAHostClaim() {
    // A provider approval shares its tool call's itemId, so the tool resolving
    // moots it — but leaves no receipt. The host will not be claiming it, which
    // is exactly what keeps this stale card out of the strip.
    let transcript = [
      approvalRequest(itemId: "call_abc", detail: permissionDetail, turnId: "t-1", sequence: 1),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-08-25T00:00:02.000Z",
        sequence: 2,
        event: .toolResult(
          tool: "functions.GitHub",
          resultText: "ok",
          itemId: "call_abc",
          parentItemId: nil,
          turnId: "t-1",
          status: .completed,
          sources: nil,
          sourceRefsOmittedForMobile: nil
        )
      ),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertEqual(queue.sweptItemIds, ["call_abc"])
    XCTAssertTrue(queue.resolved(hostPendingInputItemId: nil).isEmpty)
  }

  func testUnsweptGateNeedsNoHostClaim() {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertTrue(queue.sweptItemIds.isEmpty)
    XCTAssertEqual(queue.resolved(hostPendingInputItemId: nil).map(\.itemId), ["perm-1"])
  }

  // MARK: - A second receipt is a late click, not a re-answer

  func testDuplicateReceiptPaintsOneRibbonWithTheFirstOutcome() {
    // Permission gates do NOT fold their resolution inline, so the standalone
    // "Input resolved" ribbon is the only place the outcome shows. The host's
    // `settleUnclaimedPendingInput` can now write a second, downgraded receipt
    // for a gate that was already answered.
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      resolved(itemId: "perm-1", resolution: "accepted", turnId: "t-1", sequence: 2),
      resolved(itemId: "perm-1", resolution: "cancelled", turnId: "t-1", sequence: 3),
    ]

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: transcript,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: []
    )
    let ribbons = snapshot.eventCards.filter { $0.kind == "pendingInputResolved" }
    XCTAssertEqual(ribbons.count, 1, "Two receipts for one gate must not read as two answers.")
    XCTAssertEqual(ribbons.first?.metadata, [pendingInputResolutionLabel(for: "accepted")])
  }

  func testDuplicateReceiptKeepsTheFirstOutcomeOnAnInlineFoldedCard() {
    // Generic approvals DO fold inline, and drop the ribbon entirely. The inline
    // outcome must be the first receipt for the same reason.
    let approvalDetail = """
    {"request":{"requestId":"3","itemId":"call_abc","source":"codex","kind":"approval","description":"Approve file changes","questions":[],"allowsFreeform":false,"blocking":true}}
    """
    let transcript = [
      approvalRequest(itemId: "call_abc", detail: approvalDetail, turnId: "t-1", sequence: 1),
      resolved(itemId: "call_abc", resolution: "accepted", turnId: "t-1", sequence: 2),
      resolved(itemId: "call_abc", resolution: "cancelled", turnId: "t-1", sequence: 3),
    ]

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: transcript,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: []
    )
    XCTAssertFalse(
      snapshot.eventCards.contains { $0.kind == "pendingInputResolved" },
      "An inline-folded gate keeps painting zero standalone ribbons."
    )
    let approvalCard = snapshot.eventCards.first { $0.kind == "approval" }
    XCTAssertEqual(approvalCard?.resolution, "accepted")
  }
}

/// Answer-payload parity with desktop `buildAnswers`
/// (`apps/desktop/src/shared/pendingInputAnswers.ts`).
///
/// The card used to drop a note typed beside a picked option (the `continue`
/// after a selection skipped the per-question freeform) and to discard the
/// shared note on a multi-question card (`if isPaged { return nil }`). Both are
/// silent losses — the model receives a choice the user qualified, or no note
/// at all — so they are pinned here rather than only in a screenshot.
final class WorkQuestionAnswerBuilderTests: XCTestCase {
  private func question(
    id: String,
    options: [String] = [],
    multiSelect: Bool = false
  ) -> WorkPendingQuestion {
    WorkPendingQuestion(
      questionId: id,
      question: id,
      options: options.map { WorkPendingQuestionOption(label: $0, value: $0, description: nil) },
      allowsFreeform: true,
      multiSelect: multiSelect
    )
  }

  func testPickedOptionKeepsTheNoteTypedBesideIt() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [question(id: "q1", options: ["ship", "hold"])],
      selections: ["q1": ["ship"]],
      freeformByQuestion: ["q1": "  after CI  "],
      sharedFreeform: "",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .strings(["ship", "after CI"]))
  }

  func testMultiSelectKeepsEveryPickBeforeTheNote() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [question(id: "q1", options: ["a", "b", "c"], multiSelect: true)],
      selections: ["q1": ["a", "c"]],
      freeformByQuestion: ["q1": "only if green"],
      sharedFreeform: "",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .strings(["a", "c", "only if green"]))
  }

  func testSharedNoteAppendsToTheLastAnsweredQuestion() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [
        question(id: "q1", options: ["yes", "no"]),
        question(id: "q2", options: ["one", "two"]),
      ],
      selections: ["q1": ["yes"], "q2": ["two"]],
      freeformByQuestion: [:],
      sharedFreeform: "ship it",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .string("yes"))
    XCTAssertEqual(payload.answers["q2"], .strings(["two", "ship it"]))
    XCTAssertNil(payload.sharedFreeform)
  }

  func testSharedNoteFallsBackToTheFirstQuestionWhenNoneAnswered() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [
        question(id: "q1", options: ["yes", "no"]),
        question(id: "q2", options: ["one", "two"]),
      ],
      selections: [:],
      freeformByQuestion: [:],
      sharedFreeform: "see ticket",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .string("see ticket"))
    XCTAssertNil(payload.answers["q2"])
    XCTAssertNil(payload.sharedFreeform)
  }

  func testSingleQuestionSharedNoteStillRidesResponseText() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [question(id: "q1", options: ["ship", "hold"])],
      selections: ["q1": ["ship"]],
      freeformByQuestion: [:],
      sharedFreeform: "after CI",
      isPaged: false
    )
    XCTAssertEqual(payload.answers["q1"], .string("ship"))
    XCTAssertEqual(payload.sharedFreeform, "after CI")
  }
}

final class WorkEmptyThreadBackfillAndModelPickerTests: XCTestCase {
  func testEmptyThreadBackfillKeyFiresOnlyWhenIdleEmptyAndPageable() {
    XCTAssertEqual(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 0,
        transcriptLoadState: .idle,
        canRequestOlderHistory: true,
        hasOlderHistoryError: false
      ),
      "sess-1"
    )
    XCTAssertNil(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 1,
        transcriptLoadState: .idle,
        canRequestOlderHistory: true,
        hasOlderHistoryError: false
      )
    )
    XCTAssertNil(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 0,
        transcriptLoadState: .loading,
        canRequestOlderHistory: true,
        hasOlderHistoryError: false
      )
    )
    XCTAssertNil(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 0,
        transcriptLoadState: .failed("timeout"),
        canRequestOlderHistory: true,
        hasOlderHistoryError: false
      )
    )
    XCTAssertNil(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 0,
        transcriptLoadState: .idle,
        canRequestOlderHistory: false,
        hasOlderHistoryError: false
      )
    )
    XCTAssertNil(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 0,
        transcriptLoadState: .idle,
        canRequestOlderHistory: true,
        hasOlderHistoryError: true
      )
    )
    XCTAssertNil(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 0,
        transcriptLoadState: .idle,
        canRequestOlderHistory: true,
        hasOlderHistoryError: false,
        emptyPageChainLimitReached: true
      )
    )
    XCTAssertNil(
      workChatEmptyThreadBackfillKey(
        sessionId: "sess-1",
        timelineCount: 0,
        transcriptLoadState: .idle,
        canRequestOlderHistory: true,
        hasOlderHistoryError: false,
        awaitingHostSnapshot: true
      )
    )
  }

  func testModelPickerCatalogProjectResolvesFocusedForeignAndAccountScopeProjects() {
    let context = WorkChatCrossProjectContext(
      projectId: "proj-a",
      projectRootPath: "/work/a",
      displayName: "Repo A",
      machineKey: "mac-1"
    )
    // Active open project on focused machine uses nil (open-project cache).
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isFocusedHost: true,
        focusedMachineKey: "mac-1",
        chatContext: context,
        commandScope: (nil, nil),
        isAccountProjectScope: false,
        isActiveProject: { id, root in id == "proj-a" && root == "/work/a" }
      )
    )
    // Account-project tab focused: still passes the chat's explicit computer project.
    XCTAssertEqual(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isFocusedHost: true,
        focusedMachineKey: "mac-1",
        chatContext: context,
        commandScope: (nil, nil),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in true }
      ),
      SyncCatalogProject(id: "proj-a", rootPath: "/work/a")
    )
    // Foreign project / marked focused-machine commandScope unwraps to plain project id.
    let markedFocused = syncFleetMarkedProjectId(machineKey: "mac-1", projectId: "proj-b")
    XCTAssertEqual(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isFocusedHost: true,
        focusedMachineKey: "mac-1",
        chatContext: nil,
        commandScope: (markedFocused, "/work/b"),
        isAccountProjectScope: false,
        isActiveProject: { _, _ in false }
      ),
      SyncCatalogProject(id: "proj-b", rootPath: "/work/b")
    )
    // Marker for a different machine is never sent to the focused computer.
    let markedOther = syncFleetMarkedProjectId(machineKey: "mac-2", projectId: "proj-b")
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isFocusedHost: true,
        focusedMachineKey: "mac-1",
        chatContext: nil,
        commandScope: (markedOther, "/work/b"),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in false }
      )
    )
    // Personal chats and remote-machine chats keep nil (handled by commandScope / catalogMachine).
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: true,
        isFocusedHost: true,
        focusedMachineKey: "mac-1",
        chatContext: context,
        commandScope: ("proj-a", "/work/a"),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in false }
      )
    )
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isFocusedHost: false,
        focusedMachineKey: "mac-1",
        chatContext: context,
        commandScope: ("proj-a", "/work/a"),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in false }
      )
    )
  }

  func testModelPickerShouldStopRefreshMatchesScopeLinkAndCancellationErrorsOnly() {
    for code in [14, 15, 26] {
      XCTAssertTrue(
        workModelPickerShouldStopRefresh(NSError(domain: "ADE", code: code, userInfo: nil)),
        "ADE code \(code)"
      )
    }
    XCTAssertTrue(workModelPickerShouldStopRefresh(CancellationError()))
    XCTAssertTrue(
      workModelPickerShouldStopRefresh(
        NSError(domain: "ProviderProbe", code: 500, userInfo: nil),
        taskCancelled: true
      )
    )
    XCTAssertFalse(workModelPickerShouldStopRefresh(NSError(domain: "ADE", code: 500, userInfo: nil)))
    XCTAssertFalse(workModelPickerShouldStopRefresh(NSError(domain: "OtherDomain", code: 26, userInfo: nil)))
  }

  func testLanePinsNormalizesCheckoutQualifiedStorageAndContainsBothForms() {
    let qualifiedA = workRemoteLaneId(machineKey: "mac-2", laneId: "primary", checkoutProjectId: "proj-a")
    let qualifiedB = workRemoteLaneId(machineKey: "mac-2", laneId: "primary", checkoutProjectId: "proj-b")
    let base = workRemoteLaneId(machineKey: "mac-2", laneId: "primary")

    var pins = LanePins(storage: "\(qualifiedA),local-lane")
    XCTAssertEqual(pins.ids, [base, "local-lane"])
    XCTAssertTrue(pins.contains(base))
    XCTAssertTrue(pins.contains(qualifiedA))
    XCTAssertTrue(pins.contains(qualifiedB))

    pins.toggle(qualifiedB)
    XCTAssertFalse(pins.contains(base))
    XCTAssertEqual(pins.storage, "local-lane")

    pins.toggle(qualifiedA)
    XCTAssertTrue(pins.contains(base))
    XCTAssertEqual(pins.storage, "\(base),local-lane")
  }

  func testWorkMergeCopyLaneIdsQualifiesFocusedSecondCheckoutBeforeRosterAndWhenArchived() {
    let otherCheckout = WorkRemoteMachineRepo(
      machineKey: "mac-1",
      machineName: "MacBook",
      projectId: "proj-b",
      rootPath: "/work/b",
      lanes: [
        RemoteRosterLane(id: "primary", name: "main", color: nil, icon: nil, laneType: "primary", branchRef: "main"),
        RemoteRosterLane(id: "lane-arch", name: "archived", color: nil, icon: nil, laneType: "worktree", branchRef: "arch"),
        RemoteRosterLane(id: "lane-uniq", name: "unique", color: nil, icon: nil, laneType: "worktree", branchRef: "uniq"),
      ],
      chats: [
        RemoteRosterChat(id: "chat-b-primary", laneId: "primary", title: "Primary B", provider: "claude", model: nil, toolType: "claude-chat", status: .running),
        RemoteRosterChat(id: "chat-b-arch", laneId: "lane-arch", title: "Archived B", provider: "claude", model: nil, toolType: "claude-chat", status: .running),
        RemoteRosterChat(id: "chat-b-uniq", laneId: "lane-uniq", title: "Unique B", provider: "claude", model: nil, toolType: "claude-chat", status: .running),
      ]
    )
    let openPrimary = RemoteRosterLane(id: "primary", name: "main", color: nil, icon: nil, laneType: "primary", branchRef: "main").asLaneSummary()
    let openArchived = RemoteRosterLane(id: "lane-arch", name: "archived", color: nil, icon: nil, laneType: "worktree", branchRef: "arch").asLaneSummary()

    let merged = workMergeRemoteMachineRows(
      sessions: [],
      lanes: [openPrimary],
      archivedLanes: [openArchived],
      remote: [otherCheckout],
      focused: nil,
      focusedMachineKey: "mac-1"
    )
    let laneIdsByChat = Dictionary(uniqueKeysWithValues: merged.sessions.map { ($0.id, $0.laneId) })
    XCTAssertEqual(laneIdsByChat["chat-b-primary"], workRemoteLaneId(machineKey: "mac-1", laneId: "primary", checkoutProjectId: "proj-b"))
    XCTAssertEqual(laneIdsByChat["chat-b-arch"], workRemoteLaneId(machineKey: "mac-1", laneId: "lane-arch", checkoutProjectId: "proj-b"))
    XCTAssertEqual(laneIdsByChat["chat-b-uniq"], workRemoteLaneId(machineKey: "mac-1", laneId: "lane-uniq"))
  }

  func testWorkResolveManageLaneSnapshotsMatchesAndQualifiesSharedCheckoutLanes() {
    let repo = WorkRemoteMachineRepo(
      machineKey: "mac-2",
      machineName: "Studio",
      projectId: "proj-b",
      rootPath: "/studio/b",
      lanes: [],
      chats: []
    )
    var primaryLane = RemoteRosterLane(id: "primary", name: "main", color: nil, icon: nil, laneType: "primary", branchRef: "main").asLaneSummary()
    primaryLane.id = workRemoteLaneId(machineKey: "mac-2", laneId: "primary")
    var uniqueLane = RemoteRosterLane(id: "lane-2", name: "feat", color: nil, icon: nil, laneType: "worktree", branchRef: "feat").asLaneSummary()
    uniqueLane.id = workRemoteLaneId(machineKey: "mac-2", laneId: "lane-2")
    let raw = [
      LaneListSnapshot(lane: primaryLane, runtime: syncRemoteLaneEmptyRuntime),
      LaneListSnapshot(lane: uniqueLane, runtime: syncRemoteLaneEmptyRuntime),
    ]
    let targetQualified = workRemoteLaneId(machineKey: "mac-2", laneId: "primary", checkoutProjectId: "proj-b")
    let copyIds = SyncCopyLaneIds(shared: ["mac-2": ["primary"]])
    let resolved = workResolveManageLaneSnapshots(raw, targetLaneId: targetQualified, repo: repo, copyIds: copyIds)
    XCTAssertEqual(resolved?.target.lane.id, targetQualified)
    XCTAssertEqual(resolved?.target.checkoutProjectId, "proj-b")
    XCTAssertEqual(resolved?.snapshots.map(\.lane.id), [targetQualified, workRemoteLaneId(machineKey: "mac-2", laneId: "lane-2")])
  }
}
