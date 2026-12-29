import XCTest
@testable import ADE

/// Table-driven coverage for the Work-tab canonical session vocabulary — the
/// iOS mirror of desktop `sessionCanonicalState.ts`. Locks the precedence chain,
/// the exact 3-hour stale boundary, and the single-derivation contract between
/// `workSessionRowPresentation` and its wrappers.
final class WorkSessionCanonicalStateTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: 1_780_000_000)

  private func iso(_ date: Date) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: date)
  }

  /// lastActivityAt for a session that has been silent for `seconds`.
  private func silentFor(_ seconds: TimeInterval) -> String {
    iso(now.addingTimeInterval(-seconds))
  }

  /// The attention third of the vocabulary: the phases something downstream may
  /// reasonably treat as "act on this". `CanonicalSessionState` carries a phase
  /// and nothing else, so "this state is calm" is asserted here rather than
  /// against a presentation field riding along on the state value.
  private func isAttentionPhase(_ phase: CanonicalSessionPhase) -> Bool {
    phase == .needsYou || phase == .failed || phase == .stale
  }

  /// The capsule word a phase wears, read out of the exact table the row renders
  /// from — so a reworded vocabulary entry fails here too.
  private func phaseLabel(_ phase: CanonicalSessionPhase) -> String {
    ActivityPhaseVocabulary.presentation(for: workActivityPhase(for: phase)).label
  }

  // MARK: - Precedence

  func testDeterministicNeedsInputBeatsEverything() {
    struct Case {
      let name: String
      let status: String
      let runtimeState: String?
      let toolType: String?
      let pendingInputItemId: String?
      let lastActivityAt: String?
      let exitCode: Int?
    }

    let cases: [Case] = [
      Case(
        name: "pendingInput beats stale",
        status: "running",
        runtimeState: "running",
        toolType: "codex",
        pendingInputItemId: "item-1",
        lastActivityAt: silentFor(sessionStaleAfterSeconds + 60),
        exitCode: nil
      ),
      Case(
        name: "pendingInput beats a non-zero exit (deterministic ask still actionable)",
        status: "ended",
        runtimeState: "running",
        toolType: "codex",
        pendingInputItemId: "item-2",
        lastActivityAt: iso(now),
        exitCode: 7
      ),
    ]

    for c in cases {
      let state = workCanonicalSessionState(
        status: c.status,
        runtimeState: c.runtimeState,
        toolType: c.toolType,
        pendingInputItemId: c.pendingInputItemId,
        lastActivityAt: c.lastActivityAt,
        exitCode: c.exitCode,
        now: now
      )
      XCTAssertEqual(state.phase, .needsYou, c.name)
      XCTAssertTrue(isAttentionPhase(state.phase), c.name)
      XCTAssertEqual(phaseLabel(state.phase), "Needs you", c.name)
    }
  }

  func testRuntimeWaitingInputAloneDoesNotRaiseAttention() {
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "running",
        runtimeState: "waiting-input",
        toolType: "codex",
        lastActivityAt: silentFor(sessionStaleAfterSeconds + 60),
        now: now
      ).phase,
      .stale
    )
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "running",
        runtimeState: "waiting-input",
        toolType: "codex-chat",
        lastActivityAt: iso(now),
        now: now
      ).phase,
      .running
    )
  }

  func testStoppedDisposedSessionsAreNotFailed() {
    let disposed = workCanonicalSessionState(status: "disposed", runtimeState: "killed", toolType: "codex", exitCode: nil, now: now)
    XCTAssertEqual(disposed.phase, .stopped)

    let userStop = workCanonicalSessionState(status: "disposed", runtimeState: "killed", toolType: "codex", exitCode: 130, now: now)
    XCTAssertEqual(userStop.phase, .stopped)
  }

  func testFailedOnlyForEndedNonCleanExitOrKilled() {
    // Non-zero exit on an ended session → failed.
    let failedExit = workCanonicalSessionState(status: "ended", runtimeState: "exited", toolType: "codex", exitCode: 1, now: now)
    XCTAssertEqual(failedExit.phase, .failed)
    XCTAssertEqual(phaseLabel(failedExit.phase), "Failed")

    // Killed runtime → failed even with a nil exit code.
    let killed = workCanonicalSessionState(status: "ended", runtimeState: "killed", toolType: "codex", exitCode: nil, now: now)
    XCTAssertEqual(killed.phase, .failed)

    // Clean exit (0) → ended: process completion is not a lifecycle declaration.
    let clean = workCanonicalSessionState(status: "ended", runtimeState: "exited", toolType: "codex", exitCode: 0, now: now)
    XCTAssertEqual(clean.phase, .ended)

    // A non-zero exit while still running is ignored (failure is an ended-only
    // signal); the session stays running.
    let runningWithCode = workCanonicalSessionState(status: "running", runtimeState: "running", toolType: "codex", lastActivityAt: iso(now), exitCode: 5, now: now)
    XCTAssertEqual(runningWithCode.phase, .running)
  }

  func testStaleBoundaryIsExactlyThreeHours() {
    // Just under 3 hours of silence → still running (no capsule).
    let justUnder = workCanonicalSessionState(
      status: "running",
      runtimeState: "running",
      toolType: "codex",
      lastActivityAt: silentFor(sessionStaleAfterSeconds - 1),
      now: now
    )
    XCTAssertEqual(justUnder.phase, .running)

    // Exactly at the threshold → stale.
    let exactly = workCanonicalSessionState(
      status: "running",
      runtimeState: "running",
      toolType: "codex",
      lastActivityAt: silentFor(sessionStaleAfterSeconds),
      now: now
    )
    XCTAssertEqual(exactly.phase, .stale)
    XCTAssertTrue(isAttentionPhase(exactly.phase))
    XCTAssertEqual(phaseLabel(exactly.phase), "Stale")
  }

  func testRestingSessionIsStaleOnlyWhileItClaimsBackgroundWork() {
    let silent = silentFor(sessionStaleAfterSeconds + 60)
    // A reply waiting on the user does not age into "Stale".
    XCTAssertEqual(
      workCanonicalSessionState(status: "running", runtimeState: "idle", toolType: "codex-chat", lastActivityAt: silent, now: now).phase,
      .ready
    )
    XCTAssertEqual(
      workCanonicalSessionState(status: "running", runtimeState: "idle", toolType: "codex", lastActivityAt: silent, now: now).phase,
      .idle
    )
    // A resting chat that still claims background work, silent past the bar,
    // is stale: the claim is what went quiet.
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "running", runtimeState: "idle", toolType: "codex-chat",
        lastActivityAt: silent, backgroundTaskCount: 1, now: now
      ).phase,
      .stale
    )
  }

  func testStaleBeatsRunningPreviewHeuristic() {
    // Silent past threshold AND a prompt-like preview → stale wins (heuristic is
    // consulted only for otherwise-plain running sessions).
    let state = workCanonicalSessionState(
      status: "running",
      runtimeState: "running",
      toolType: "codex",
      lastOutputPreview: "Continue? (y/n)",
      lastActivityAt: silentFor(sessionStaleAfterSeconds + 60),
      now: now
    )
    XCTAssertEqual(state.phase, .stale)
  }

  // MARK: - Prompt previews are observational only

  func testPreviewHeuristicIgnoredForEndedSessions() {
    // A prompt-like preview never resurrects an ended session — the heuristic
    // only upgrades a live running session.
    let state = workCanonicalSessionState(
      status: "ended",
      runtimeState: "exited",
      toolType: "codex",
      lastOutputPreview: "Continue? (y/n)",
      exitCode: 0,
      now: now
    )
    XCTAssertEqual(state.phase, .ended)
  }

  // MARK: - Calm states are not attention states

  func testCalmStatesCarryNoAttention() {
    // Fresh running CLI.
    let running = workCanonicalSessionState(status: "running", runtimeState: "running", toolType: "codex", lastActivityAt: iso(now), now: now)
    XCTAssertEqual(running.phase, .running)

    // Idle chat rests between turns → ready.
    let idleChat = workCanonicalSessionState(status: "running", runtimeState: "idle", toolType: "codex-chat", lastActivityAt: iso(now), now: now)
    XCTAssertEqual(idleChat.phase, .ready)

    // Idle CLI → idle (calm, no deterministic ask).
    let idleCli = workCanonicalSessionState(status: "running", runtimeState: "idle", toolType: "codex", lastActivityAt: iso(now), now: now)
    XCTAssertEqual(idleCli.phase, .idle)

    // Ended chat rests, ready for input — never "ended".
    let endedChat = workCanonicalSessionState(status: "ended", runtimeState: "exited", toolType: "codex-chat", exitCode: 0, now: now)
    XCTAssertEqual(endedChat.phase, .ready)
  }

  // MARK: - The full status vocabulary
  //
  // The row's `badge` is the whole vocabulary it renders, not just the attention
  // third, and every word and hue in it comes from the shared
  // `ActivityPhaseVocabulary`, not from a second table here.

  /// A raised hand outranks an appointment. Desktop returns
  /// `PHASE_PRESENTATION.needs_you` before `sessionStatusPresentation` ever
  /// reaches its usage-limit branch (gated on ready/idle/failed), and a chat can
  /// genuinely be both parked on a limit and holding a question — quieting it to
  /// "Resumes 7:31 PM" would also cost the row its actionable badge.
  func testNeedsYouOutranksTheUsageLimitOverlay() {
    let session = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat")
    var summary = makeChatSummary(status: "active", awaitingInput: true)
    summary.usageLimitResume = AgentChatUsageLimitResume(
      state: .armed,
      provider: "claude",
      fireAt: iso(now.addingTimeInterval(180))
    )

    let row = workSessionRowPresentation(session: session, summary: summary, now: now)
    XCTAssertEqual(row.phase, .needsYou)
    XCTAssertEqual(row.status?.label, "Needs you")
    XCTAssertEqual(row.status?.kind, .needsYou)
    XCTAssertEqual(row.status?.prominent, true)
    XCTAssertEqual(row.badge?.kind, .needsYou, "the actionable badge survives the limit")
    XCTAssertEqual(row.tone, .amber)

    // Paused is the amber overlay, and it loses to the raised hand just the same.
    summary.usageLimitResume = AgentChatUsageLimitResume(
      state: .paused,
      provider: "claude",
      attempts: 2
    )
    XCTAssertEqual(
      workSessionRowPresentation(session: session, summary: summary, now: now).status?.label,
      "Needs you"
    )
  }

  /// A live turn outranks the appointment too. Desktop gates its usage-limit
  /// branch on `ready`/`idle`/`failed`, so a row that is visibly working never
  /// claims it is waiting on a reset — the limit is only the whole story once
  /// the turn is over.
  func testRunningOutranksTheUsageLimitOverlay() {
    let session = makeSession(
      status: "running",
      runtimeState: "running",
      toolType: "codex",
      startedAt: iso(now)
    )
    var summary = makeChatSummary(status: "active", awaitingInput: false)
    summary.usageLimitResume = AgentChatUsageLimitResume(
      state: .armed,
      provider: "claude",
      fireAt: iso(now.addingTimeInterval(180))
    )

    let row = workSessionRowPresentation(session: session, summary: summary, now: now)
    XCTAssertEqual(row.phase, .running)
    XCTAssertEqual(row.badge?.kind, .working, "the working capsule survives the limit")
    XCTAssertEqual(row.status?.kind, .working)
    XCTAssertNotEqual(row.status?.glyph, .parked)
    XCTAssertEqual(row.status?.showsElapsed, true, "a live turn still counts")
  }

  // MARK: - The status slot (`WorkSessionRowPresentation.status`)
  //
  // The row renders ONE status slot, and it needs the two fields `SessionBadge`
  // drops: `showsElapsed` and `prominent`. Prominence drives the recede rule —
  // non-prominent rows fade to 70% — so getting it wrong is what makes a list
  // read as undifferentiated noise.

  func testAgentActivityRefinesRunningStatusAndKeepsNeedsYouAhead() {
    let values = ["planning", "implementing", "testing", "reviewing", "debugging", "monitoring"]
    let glyphs: [String: ActivityGlyph] = [
      "planning": .planning,
      "implementing": .implementing,
      "testing": .testing,
      "reviewing": .reviewing,
      "debugging": .debugging,
      "monitoring": .monitoring,
    ]
    XCTAssertEqual(Set(glyphs.values.map(\.systemImage)).count, values.count)
    for value in values {
      var session = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat")
      session.activityStatus = SessionActivityReport(
        value: value,
        source: "agent",
        updatedAt: iso(now.addingTimeInterval(-60))
      )
      var summary = makeChatSummary(status: "active", awaitingInput: false)
      summary.currentTurnStartedAt = iso(now.addingTimeInterval(-120))
      let status = workSessionRowPresentation(session: session, summary: summary, now: now).status
      XCTAssertEqual(status?.label, value.capitalized, value)
      XCTAssertEqual(status?.tone, value == "planning" ? .violet : .blue, value)
      XCTAssertEqual(status?.glyph, glyphs[value], value)
      XCTAssertEqual(status?.showsElapsed, true, value)
    }

    var blocked = makeSession(
      status: "running",
      runtimeState: "waiting-input",
      toolType: "codex-chat",
      pendingInputItemId: "ask-1"
    )
    blocked.activityStatus = SessionActivityReport(
      value: "testing",
      source: "agent",
      updatedAt: iso(now.addingTimeInterval(-60))
    )
    let status = workSessionRowPresentation(
      session: blocked,
      summary: makeChatSummary(status: "active", awaitingInput: false),
      now: now
    ).status
    XCTAssertEqual(status?.label, "Needs you")
    XCTAssertEqual(status?.kind, .needsYou)
  }

  func testAgentActivityDoesNotOverrideSnoozeOrAReportFromAnEarlierTurn() {
    var snoozed = snoozedSession(untilOffset: 1_800, atOffset: -60)
    snoozed.activityStatus = SessionActivityReport(
      value: "monitoring",
      source: "agent",
      updatedAt: iso(now.addingTimeInterval(-30))
    )
    XCTAssertEqual(
      workSessionRowPresentation(session: snoozed, summary: nil, now: now).status?.label,
      "wakes in 30m"
    )

    var running = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat")
    running.activityStatus = SessionActivityReport(
      value: "testing",
      source: "agent",
      updatedAt: iso(now.addingTimeInterval(-120))
    )
    var summary = makeChatSummary(status: "active", awaitingInput: false)
    summary.currentTurnStartedAt = iso(now.addingTimeInterval(-60))
    XCTAssertEqual(
      workSessionRowPresentation(session: running, summary: summary, now: now).status?.label,
      "Working"
    )

    var backgroundSession = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat")
    backgroundSession.activityStatus = SessionActivityReport(
      value: "testing",
      source: "agent",
      updatedAt: iso(now.addingTimeInterval(-30))
    )
    var backgroundSummary = makeChatSummary(status: "active", awaitingInput: false)
    backgroundSummary.activeBackgroundTaskCount = 1
    let backgroundStatus = workSessionRowPresentation(
      session: backgroundSession,
      summary: backgroundSummary,
      now: now
    ).status
    XCTAssertEqual(backgroundStatus?.label, "Working")
    XCTAssertEqual(backgroundStatus?.glyph, .working)
  }

  func testCodexSteeringInputStaysWorkingInsteadOfNeedsYou() {
    let session = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat")
    var summary = makeChatSummary(status: "active", awaitingInput: false)
    summary.steeringInput = true
    let row = workSessionRowPresentation(session: session, summary: summary, now: now)
    XCTAssertEqual(row.phase, .running)
    XCTAssertEqual(row.badge?.kind, .working)
    XCTAssertNotEqual(row.phase, .needsYou)
  }

  func testSteeringInputUsesEitherSessionOrChatSummary() {
    XCTAssertFalse(workCombineSteeringInput(session: nil, chatSummary: nil))
    XCTAssertFalse(workCombineSteeringInput(session: false, chatSummary: nil))
    XCTAssertTrue(workCombineSteeringInput(session: false, chatSummary: true))
    XCTAssertTrue(workCombineSteeringInput(session: true, chatSummary: false))
  }

  /// Planning is a presentation fact derived from the provider's current
  /// structured mode, exactly as on desktop — it never becomes a canonical phase.
  func testPlanningNeverBecomesACanonicalPhase() {
    let session = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat", startedAt: iso(now))
    let summary = makeChatSummary(status: "active", awaitingInput: false, codexEffectiveCollaborationMode: "plan")

    XCTAssertEqual(workCanonicalSessionState(session: session, summary: summary, now: now).phase, .running)
    XCTAssertEqual(
      workSessionRowPresentation(session: session, summary: summary, now: now).badge?.kind,
      .planning
    )
  }

  func testDetectedExploringKeepsNativePlanningButAgentActivityCanRefineIt() {
    var session = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat", startedAt: iso(now))
    var summary = makeChatSummary(status: "active", awaitingInput: false, codexEffectiveCollaborationMode: "plan")
    summary.currentTurnStartedAt = iso(now)
    session.activityStatus = SessionActivityReport(value: "exploring", source: "detected", updatedAt: iso(now))

    XCTAssertEqual(workSessionRowPresentation(session: session, summary: summary, now: now).status?.label, "Planning")

    session.activityStatus = SessionActivityReport(
      value: "testing",
      source: "agent",
      updatedAt: iso(now),
      reportedAt: iso(now)
    )
    XCTAssertEqual(workSessionRowPresentation(session: session, summary: summary, now: now).status?.label, "Testing")
  }

  /// A blocked session is amber whatever mode it is in — planning must never
  /// outvote a raised hand.
  func testNeedsYouOutranksPlanning() {
    let session = makeSession(
      status: "running",
      runtimeState: "running",
      toolType: "codex-chat",
      pendingInputItemId: "approval-1"
    )
    let summary = makeChatSummary(status: "active", awaitingInput: false, codexEffectiveCollaborationMode: "plan")

    XCTAssertEqual(
      workSessionRowPresentation(session: session, summary: summary, now: now).badge?.kind,
      .needsYou
    )
  }

  func testCodexPlanningRequiresTheModeAcceptedByTheActiveTurn() {
    let session = makeSession(status: "running", runtimeState: "running", toolType: "codex-chat", startedAt: iso(now))
    let requestedPlanAcceptedDefault = makeChatSummary(
      status: "active",
      awaitingInput: false,
      interactionMode: "plan",
      codexEffectiveCollaborationMode: "default"
    )
    let requestedPlanBeforeAcceptance = makeChatSummary(
      status: "active",
      awaitingInput: false,
      interactionMode: "plan"
    )
    let acceptedPlan = makeChatSummary(
      status: "active",
      awaitingInput: false,
      interactionMode: "default",
      codexEffectiveCollaborationMode: "plan"
    )

    XCTAssertEqual(workSessionRowPresentation(session: session, summary: requestedPlanAcceptedDefault, now: now).status?.label, "Working")
    XCTAssertEqual(workSessionRowPresentation(session: session, summary: requestedPlanBeforeAcceptance, now: now).status?.label, "Working")
    XCTAssertEqual(workSessionRowPresentation(session: session, summary: acceptedPlan, now: now).status?.label, "Planning")
  }

  func testPlanningUsesTheSameProviderSpecificSignalsAsDesktop() {
    let acpModePlan = RemoteJSONValue.object(["currentModeId": .string("plan")])
    let acpConfigOptionPlan = RemoteJSONValue.object([
      "configOptions": .array([
        .object(["id": .string("mode"), "currentValue": .string("plan")]),
      ]),
    ])
    let acpBooleanMode = RemoteJSONValue.object([
      "configOptions": .array([
        .object(["id": .string("mode"), "currentValue": .bool(true)]),
      ]),
    ])
    let cursorSnapshotPlan = RemoteJSONValue.object(["currentModeId": .string("plan")])
    let cursorSnapshotNonCanonical = RemoteJSONValue.object(["currentModeId": .string(" plan ")])
    let cases: [(String, AgentChatSessionSummary, Bool)] = [
      ("Claude interaction mode", makeChatSummary(status: "active", awaitingInput: false, provider: "claude", interactionMode: "plan"), true),
      ("Claude permission posture", makeChatSummary(status: "active", awaitingInput: false, provider: "claude", interactionMode: "default", permissionMode: "plan"), false),
      ("Codex accepted mode", makeChatSummary(status: "active", awaitingInput: false, provider: "codex", codexEffectiveCollaborationMode: "plan"), true),
      ("Cursor current mode id", makeChatSummary(status: "active", awaitingInput: false, provider: "cursor", cursorModeId: "plan"), true),
      ("Cursor explicit plan id wins over snapshot", makeChatSummary(status: "active", awaitingInput: false, provider: "cursor", cursorModeSnapshot: .object(["currentModeId": .string("agent")]), cursorModeId: "plan"), true),
      ("Cursor current snapshot", makeChatSummary(status: "active", awaitingInput: false, provider: "cursor", cursorModeSnapshot: cursorSnapshotPlan), true),
      ("Cursor snapshot mode id is exact", makeChatSummary(status: "active", awaitingInput: false, provider: "cursor", cursorModeSnapshot: cursorSnapshotNonCanonical), false),
      ("Cursor explicit agent id suppresses stale plan snapshot", makeChatSummary(status: "active", awaitingInput: false, provider: "cursor", cursorModeSnapshot: cursorSnapshotPlan, cursorModeId: "agent"), false),
      ("Cursor explicit clear suppresses stale plan snapshot", makeChatSummary(status: "active", awaitingInput: false, provider: "cursor", cursorModeSnapshot: cursorSnapshotPlan, cursorModeIdWasCleared: true), false),
      ("Droid interaction mode", makeChatSummary(status: "active", awaitingInput: false, provider: "droid", interactionMode: "plan"), true),
      ("Droid read-only permission", makeChatSummary(status: "active", awaitingInput: false, provider: "droid", droidPermissionMode: "read-only"), false),
      ("OpenCode native permission mode", makeChatSummary(status: "active", awaitingInput: false, provider: "opencode", opencodePermissionMode: "plan"), true),
      ("OpenCode legacy permission", makeChatSummary(status: "active", awaitingInput: false, provider: "opencode", interactionMode: "plan", permissionMode: "plan"), false),
      ("Qwen native mode", makeChatSummary(status: "active", awaitingInput: false, provider: "qwen", acpConfigSnapshot: acpModePlan), true),
      ("Kimi mode option", makeChatSummary(status: "active", awaitingInput: false, provider: "kimi", acpConfigSnapshot: acpConfigOptionPlan), true),
      ("Copilot permission level", makeChatSummary(status: "active", awaitingInput: false, provider: "copilot", copilotPermissionMode: "plan"), true),
      ("Copilot ignores an ACP mode snapshot", makeChatSummary(status: "active", awaitingInput: false, provider: "copilot", copilotPermissionMode: "ask", acpConfigSnapshot: acpModePlan), false),
      ("ACP boolean option", makeChatSummary(status: "active", awaitingInput: false, provider: "qwen", acpConfigSnapshot: acpBooleanMode), false),
      ("Grok has no trustworthy mode", makeChatSummary(status: "active", awaitingInput: false, provider: "grok", acpConfigSnapshot: acpModePlan), false),
      ("Pi has no provider mode", makeChatSummary(status: "active", awaitingInput: false, provider: "pi", interactionMode: "plan"), false),
    ]

    for (name, summary, expected) in cases {
      XCTAssertEqual(workSessionIsPlanning(summary: summary), expected, name)
    }
  }

  // MARK: - Local echo rendering

  func testImageOnlyLocalEchoDedupeIncludesAttachmentIdentity() {
    let first = AgentChatFileRef(path: "/project/.ade/attachments/first.jpg", type: "image", url: nil)
    let second = AgentChatFileRef(path: "/project/.ade/attachments/second.jpg", type: "image", url: nil)
    XCTAssertNotEqual(
      workLocalEchoDedupeKey(text: "Attached image.", attachments: [first]),
      workLocalEchoDedupeKey(text: "Attached image.", attachments: [second])
    )
    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: [
        WorkChatEnvelope(
          sessionId: "chat-1",
          timestamp: iso(now),
          sequence: 1,
          event: .userMessage(
            text: "Attached image.",
            attachments: [first],
            turnId: nil,
            steerId: nil,
            deliveryState: nil,
            processed: nil
          )
        )
      ],
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: [
        WorkLocalEchoMessage(text: "Attached image.", timestamp: iso(now), deliveryState: nil, attachments: [first]),
        WorkLocalEchoMessage(text: "Attached image.", timestamp: iso(now), deliveryState: nil, attachments: [second]),
      ]
    )
    let visibleUserMessages = snapshot.timeline.compactMap { entry -> WorkChatMessage? in
      if case .message(let message) = entry.payload, message.role == "user" { return message }
      return nil
    }

    XCTAssertEqual(visibleUserMessages.count, 2)
    XCTAssertTrue(visibleUserMessages.contains { $0.attachments == [first] })
    XCTAssertTrue(visibleUserMessages.contains { $0.attachments == [second] })
  }

  func testQueuedImageSteerDedupeIncludesAttachmentIdentity() {
    let first = AgentChatFileRef(path: "/project/.ade/attachments/first.jpg", type: "image", url: nil)
    let second = AgentChatFileRef(path: "/project/.ade/attachments/second.jpg", type: "image", url: nil)
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: iso(now),
        sequence: 1,
        event: .userMessage(
          text: "Attached image.",
          attachments: [first],
          turnId: nil,
          steerId: "steer-1",
          deliveryState: "queued",
          processed: nil
        )
      )
    ]
    XCTAssertEqual(derivePendingWorkSteers(from: transcript).first?.attachments, [first])

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: transcript,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: [
        WorkLocalEchoMessage(text: "Attached image.", timestamp: iso(now), deliveryState: "queued", attachments: [first]),
        WorkLocalEchoMessage(text: "Attached image.", timestamp: iso(now), deliveryState: "queued", attachments: [second]),
      ]
    )
    let visibleUserMessages = snapshot.timeline.compactMap { entry -> WorkChatMessage? in
      if case .message(let message) = entry.payload, message.role == "user" { return message }
      return nil
    }

    XCTAssertEqual(visibleUserMessages.count, 1)
    XCTAssertEqual(visibleUserMessages.filter { $0.attachments == [first] }.count, 0)
    XCTAssertEqual(visibleUserMessages.filter { $0.attachments == [second] }.count, 1)
  }

  /// Two sends of the *same* text share one dedupe key, unlike the attachment
  /// cases above. Suppression counts represented rows instead of testing set
  /// membership, so the first matching transcript row retires exactly one echo —
  /// `sending` now releases as soon as the host accepts a message, which makes
  /// back-to-back identical sends easy to produce.
  func testIdenticalEchoesAreRetiredOneRowAtATime() {
    let echoes = [
      WorkLocalEchoMessage(text: "continue", timestamp: iso(now)),
      WorkLocalEchoMessage(text: "continue", timestamp: iso(now.addingTimeInterval(1))),
    ]
    let transcript = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: iso(now),
        sequence: 1,
        event: .userMessage(
          text: "continue",
          attachments: nil,
          turnId: nil,
          steerId: nil,
          deliveryState: nil,
          processed: nil
        )
      )
    ]

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: transcript,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: echoes
    )
    let visibleUserMessages = snapshot.timeline.compactMap { entry -> WorkChatMessage? in
      if case .message(let message) = entry.payload, message.role == "user" { return message }
      return nil
    }
    // One transcript row plus the still-unrepresented second echo.
    XCTAssertEqual(visibleUserMessages.count, 2)
    XCTAssertEqual(visibleUserMessages.filter { $0.markdown == "continue" }.count, 2)

    let remaining = workUnrepresentedLocalEchoMessages(
      echoes,
      representedKeyCounts: workRepresentedEchoKeyCounts(from: transcript)
    )
    XCTAssertEqual(remaining.count, 1)
    XCTAssertEqual(remaining.first?.id, echoes[1].id, "the newer echo must survive")
  }

  /// Reconciliation runs repeatedly against the same transcript — `loadTranscript`
  /// reconciles, then the post-send pass reconciles again — so retiring by a
  /// consumed count would retire the survivor on the second call.
  func testRepeatedReconciliationAgainstOneRowKeepsTheUnrepresentedEcho() {
    var echoes = [
      WorkLocalEchoMessage(text: "continue", timestamp: iso(now)),
      WorkLocalEchoMessage(text: "continue", timestamp: iso(now.addingTimeInterval(1))),
    ]
    let oneRow = [
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: iso(now),
        sequence: 1,
        event: .userMessage(
          text: "continue",
          attachments: nil,
          turnId: nil,
          steerId: nil,
          deliveryState: nil,
          processed: nil
        )
      )
    ]

    for pass in 1...3 {
      echoes = workLocalEchoesRetiredByTranscript(echoes, transcript: oneRow)
      XCTAssertEqual(
        echoes.count, 2,
        "pass \(pass): one canonical row must not retire both identical echoes"
      )
    }
    // The rendered timeline still shows one row and one echo, not two of each.
    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: oneRow,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: echoes
    )
    let userMessages = snapshot.timeline.filter { entry in
      if case .message(let message) = entry.payload { return message.role == "user" }
      return false
    }
    XCTAssertEqual(userMessages.count, 2)
  }

  func testBothIdenticalEchoesRetireOnceBothRowsArrive() {
    let echoes = [
      WorkLocalEchoMessage(text: "continue", timestamp: iso(now)),
      WorkLocalEchoMessage(text: "continue", timestamp: iso(now.addingTimeInterval(1))),
    ]
    let transcript = (1...2).map { sequence in
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: iso(now.addingTimeInterval(TimeInterval(sequence))),
        sequence: sequence,
        event: .userMessage(
          text: "continue",
          attachments: nil,
          turnId: nil,
          steerId: nil,
          deliveryState: nil,
          processed: nil
        )
      )
    }

    let counts = workRepresentedEchoKeyCounts(from: transcript)
    XCTAssertEqual(counts.values.reduce(0, +), 2)
    XCTAssertTrue(workUnrepresentedLocalEchoMessages(echoes, representedKeyCounts: counts).isEmpty)
  }

  // MARK: - Fixtures

  private func makeSession(
    status: String,
    runtimeState: String,
    toolType: String?,
    exitCode: Int? = nil,
    pendingInputItemId: String? = nil,
    lastOutputPreview: String? = nil,
    startedAt: String? = nil,
    settledAt: String? = nil
  ) -> TerminalSessionSummary {
    TerminalSessionSummary(
      id: "s-1",
      laneId: "lane-1",
      laneName: "feature/work",
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: nil,
      toolType: toolType,
      title: "Session",
      status: status,
      startedAt: startedAt ?? iso(now),
      endedAt: nil,
      archivedAt: nil,
      settledAt: settledAt,
      exitCode: exitCode,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: lastOutputPreview,
      summary: nil,
      runtimeState: runtimeState,
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil,
      chatSessionId: nil,
      pendingInputItemId: pendingInputItemId
    )
  }

  private func makeChatSummary(
    status: String,
    awaitingInput: Bool?,
    pendingInputItemId: String? = nil,
    provider: String = "codex",
    interactionMode: String? = nil,
    permissionMode: String? = nil,
    codexEffectiveCollaborationMode: String? = nil,
    opencodePermissionMode: String? = nil,
    droidPermissionMode: String? = nil,
    cursorModeSnapshot: RemoteJSONValue? = nil,
    cursorModeId: String? = nil,
    cursorModeIdWasCleared: Bool? = nil,
    copilotPermissionMode: String? = nil,
    acpConfigSnapshot: RemoteJSONValue? = nil,
    acpConfigSnapshotWasCleared: Bool? = nil
  ) -> AgentChatSessionSummary {
    var summary = AgentChatSessionSummary(
      sessionId: "chat-1",
      laneId: "lane-1",
      provider: provider,
      model: "gpt-5.4",
      modelId: nil,
      sessionProfile: nil,
      title: nil,
      goal: nil,
      reasoningEffort: nil,
      codexFastMode: nil,
      fastMode: nil,
      executionMode: nil,
      permissionMode: permissionMode,
      interactionMode: interactionMode,
      claudePermissionMode: nil,
      codexApprovalPolicy: nil,
      codexSandbox: nil,
      codexConfigSource: nil,
      codexEffectiveCollaborationMode: codexEffectiveCollaborationMode,
      opencodePermissionMode: opencodePermissionMode,
      droidPermissionMode: droidPermissionMode,
      cursorModeSnapshot: cursorModeSnapshot,
      cursorModeId: cursorModeId,
      cursorModeIdWasCleared: cursorModeIdWasCleared,
      cursorConfigValues: nil,
      acpConfigSnapshot: acpConfigSnapshot,
      acpConfigSnapshotWasCleared: acpConfigSnapshotWasCleared,
      identityKey: nil,
      surface: nil,
      automationId: nil,
      automationRunId: nil,
      capabilityMode: nil,
      computerUse: nil,
      completion: nil,
      status: status,
      idleSinceAt: nil,
      startedAt: iso(now),
      endedAt: nil,
      archivedAt: nil,
      lastActivityAt: iso(now),
      lastOutputPreview: nil,
      summary: nil,
      awaitingInput: awaitingInput,
      pendingInputItemId: pendingInputItemId,
      threadId: nil,
      requestedCwd: nil
    )
    summary.copilotPermissionMode = copilotPermissionMode
    return summary
  }

  // MARK: - Codex web_search results contract (desktop chat.ts parity)

  /// Newer host emits `results`/`resultsTotal` alongside `actions`; both must
  /// decode and survive onto the event.
  func testWebSearchEventDecodesResultsFromNewerHost() throws {
    let json = """
    {
      "type": "web_search",
      "query": "swift structured concurrency",
      "action": "openPage",
      "actions": [{ "type": "openPage", "url": "https://a.example", "title": "A" }],
      "results": [
        { "url": "https://b.example", "title": "B", "snippet": "hello" },
        { "url": "https://c.example" }
      ],
      "resultsTotal": 2,
      "itemId": "ws-1",
      "logicalItemId": "logical-1",
      "turnId": "turn-1",
      "status": "completed"
    }
    """
    let event = try JSONDecoder().decode(AgentChatEvent.self, from: Data(json.utf8))
    guard case let .webSearch(query, _, actions, results, resultsTotal, itemId, _, _, status) = event else {
      return XCTFail("expected .webSearch, got \(event)")
    }
    XCTAssertEqual(query, "swift structured concurrency")
    XCTAssertEqual(actions?.count, 1)
    XCTAssertEqual(results?.count, 2)
    XCTAssertEqual(results?.first, CodexWebSearchResult(url: "https://b.example", title: "B", snippet: "hello"))
    XCTAssertEqual(results?.last, CodexWebSearchResult(url: "https://c.example", title: nil, snippet: nil))
    XCTAssertEqual(resultsTotal, 2)
    XCTAssertEqual(itemId, "ws-1")
    XCTAssertEqual(status, "completed")
  }

  /// A single malformed entry inside `results` (e.g. a non-object hit from a
  /// future host shape) must be dropped by the ADELossyArray decode WITHOUT
  /// failing the whole event — otherwise the tool card would vanish entirely.
  func testWebSearchEventDropsMalformedResultEntryButKeepsEvent() throws {
    let json = """
    {
      "type": "web_search",
      "query": "q",
      "results": [
        { "url": "https://ok.example", "title": "OK" },
        42,
        "not-an-object"
      ],
      "itemId": "ws-2",
      "status": "running"
    }
    """
    let event = try JSONDecoder().decode(AgentChatEvent.self, from: Data(json.utf8))
    guard case let .webSearch(_, _, _, results, resultsTotal, itemId, _, _, status) = event else {
      return XCTFail("expected .webSearch, got \(event)")
    }
    XCTAssertEqual(results?.count, 1, "malformed entries must be dropped, valid hit retained")
    XCTAssertEqual(results?.first?.url, "https://ok.example")
    XCTAssertNil(resultsTotal)
    XCTAssertEqual(itemId, "ws-2")
    XCTAssertEqual(status, "running")
  }

  /// Older host omits `results`/`resultsTotal` entirely; decode must succeed
  /// with both nil (fields are optional on the wire).
  func testWebSearchEventDecodesFromOlderHostWithoutResults() throws {
    let json = """
    {
      "type": "web_search",
      "query": "q",
      "actions": [{ "type": "openPage", "url": "https://a.example", "title": "A" }],
      "itemId": "ws-3",
      "status": "completed"
    }
    """
    let event = try JSONDecoder().decode(AgentChatEvent.self, from: Data(json.utf8))
    guard case let .webSearch(_, _, actions, results, resultsTotal, _, _, _, _) = event else {
      return XCTFail("expected .webSearch, got \(event)")
    }
    XCTAssertEqual(actions?.count, 1)
    XCTAssertNil(results)
    XCTAssertNil(resultsTotal)
  }

  // MARK: - Settle override tri-state (desktop sessionCanonicalState.ts parity)
  //
  // Mirrors `describe("settle override tri-state")`.

  func testNullOverrideLeavesCleanExitEnded() {
    XCTAssertEqual(
      cleanExitState(settleOverride: nil).phase, .ended,
      "no override: a clean exit remains ended"
    )
    XCTAssertEqual(cleanExitState(settleOverride: "").phase, .ended, "blank override reads as none")
    XCTAssertEqual(
      cleanExitState(settleOverride: "nonsense").phase, .ended,
      "unknown override values must not invent a state"
    )
  }

  func testActiveOverrideKeepsCleanExitEnded() {
    let result = cleanExitState(settleOverride: "active")
    XCTAssertEqual(result.phase, .ended)
  }

  func testActiveOverrideAlsoSuppressesDeclaredSettle() {
    XCTAssertEqual(
      cleanExitState(settledAt: "2026-07-06T11:00:00.000Z", settleOverride: "active").phase,
      .ended
    )
  }

  func testSettledOverrideBehavesLikeDeclaredSettleWithoutSettledAt() {
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "detached", runtimeState: nil, toolType: "codex",
        exitCode: 2, settleOverride: "settled", now: now
      ).phase,
      .settled,
      "a 'settled' override outranks the non-clean exit failure"
    )
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "running", runtimeState: "idle", toolType: "claude-chat",
        settleOverride: "settled", now: now
      ).phase,
      .settled
    )
  }

  func testSettledOverrideIsStillOnlyHonoredAtRest() {
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "running", runtimeState: "running", toolType: "claude-chat",
        lastActivityAt: iso(now), settleOverride: "settled", now: now
      ).phase,
      .running
    )
  }

  func testDeterministicAttentionStillOutranksEveryOverride() {
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "running", runtimeState: "idle", toolType: "codex",
        pendingInputItemId: "i-1", settleOverride: "settled", now: now
      ).phase,
      .needsYou,
      "an escalated ask outranks a 'settled' override"
    )
    XCTAssertEqual(
      workCanonicalSessionState(
        status: "running", runtimeState: "idle", toolType: "codex",
        settleOverride: "active", attentionRequestedAt: iso(now), now: now
      ).phase,
      .needsYou,
      "an escalated ask outranks an 'active' override too"
    )
  }

  /// The desktop `cleanExit` fixture: a detached PTY that exited 0.
  private func cleanExitState(
    settledAt: String? = nil,
    settleOverride: String? = nil
  ) -> CanonicalSessionState {
    workCanonicalSessionState(
      status: "detached",
      runtimeState: "exited",
      toolType: "codex",
      exitCode: 0,
      settledAt: settledAt,
      settleOverride: settleOverride,
      now: now
    )
  }

  // MARK: - Snooze is a visibility overlay, not a phase

  func testSnoozeNeverChangesTheCanonicalPhase() {
    // Snooze columns are deliberately absent from the canonical inputs; this
    // asserts the contract holds for the row a snoozed session represents.
    let session = snoozedSession(
      untilOffset: 60,
      atOffset: -60,
      status: "running",
      runtimeState: "running",
      lastOutputPreview: "compiling..."
    )
    XCTAssertEqual(
      workCanonicalSessionState(session: session, summary: nil, now: now).phase,
      .running
    )
    XCTAssertTrue(session.isSnoozed(now: now))
  }

  func testSnoozeExpiryIsDerivedFromSnoozedUntilWithNoScheduler() {
    let until = now.addingTimeInterval(60)
    let state = SessionSnoozeState(snoozedUntil: iso(until), snoozedAt: iso(now.addingTimeInterval(-60)))
    XCTAssertTrue(isSessionSnoozed(state, now: now))
    XCTAssertFalse(isSessionSnoozeExpired(state, now: now))

    // The deadline itself, and one millisecond past it, flip both — purely
    // from the clock, with no timer anywhere.
    XCTAssertFalse(isSessionSnoozed(state, now: until))
    XCTAssertTrue(isSessionSnoozeExpired(state, now: until))
    XCTAssertFalse(isSessionSnoozed(state, now: until.addingTimeInterval(0.001)))
    XCTAssertTrue(isSessionSnoozeExpired(state, now: until.addingTimeInterval(0.001)))
  }

  func testMissingOrUnparseableDeadlineIsNotSnoozed() {
    XCTAssertFalse(isSessionSnoozed(SessionSnoozeState(), now: now))
    XCTAssertFalse(isSessionSnoozed(SessionSnoozeState(snoozedUntil: nil), now: now))
    XCTAssertFalse(isSessionSnoozed(SessionSnoozeState(snoozedUntil: "   "), now: now))
    XCTAssertFalse(isSessionSnoozed(SessionSnoozeState(snoozedUntil: "not-a-date"), now: now))
    XCTAssertFalse(isSessionSnoozeExpired(SessionSnoozeState(snoozedUntil: "not-a-date"), now: now))
  }

  // MARK: - Snooze filing yields to a raised hand
  //
  // Regression: an "Until I'm asked" snooze (~100 years) hid a needs-you row
  // forever. Every early-wake trigger was chat-only, and a tracked CLI row's
  // needs-input state is explicit or provider-structured, so the filing rule
  // must bring a genuinely blocked row back.

  // MARK: - Re-deriving the groups when a deadline lapses
  //
  // Expiry stays derived from the clock, but `WorkRootScreen` CACHES the
  // grouped output, so it has to be told when to re-derive. These cover the
  // scheduling input for that single wait.

  // MARK: - Woke marker + settle override projection on the row model

  func testResolvedSettleOverrideParsesTolerantly() {
    var session = snoozedSession(untilOffset: nil, atOffset: nil)
    XCTAssertNil(session.resolvedSettleOverride)
    session.settleOverride = "  Active "
    XCTAssertEqual(session.resolvedSettleOverride, .active)
    session.settleOverride = "settled"
    XCTAssertEqual(session.resolvedSettleOverride, .settled)
    session.settleOverride = "paused"
    XCTAssertNil(session.resolvedSettleOverride)
  }

  // MARK: - Snooze duration presets

  private func snoozedSession(
    untilOffset: TimeInterval?,
    atOffset: TimeInterval?,
    status: String = "running",
    runtimeState: String = "running",
    lastOutputPreview: String? = nil
  ) -> TerminalSessionSummary {
    TerminalSessionSummary(
      id: "s-1",
      laneId: "lane-1",
      laneName: "lane",
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: nil,
      toolType: "codex",
      title: "Session",
      status: status,
      startedAt: iso(now),
      endedAt: nil,
      snoozedUntil: untilOffset.map { iso(now.addingTimeInterval($0)) },
      snoozedAt: atOffset.map { iso(now.addingTimeInterval($0)) },
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: lastOutputPreview,
      summary: nil,
      runtimeState: runtimeState,
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil
    )
  }

  // MARK: - MobileUsageQuotaSnapshot.spendControlReached (desktop usage.ts parity)

  /// Newer host reports the Codex spend-control flag; decode it as true.
  func testMobileUsageQuotaSnapshotDecodesSpendControlReached() throws {
    let json = """
    { "windows": [], "lastPolledAt": "2026-07-16T00:00:00Z", "errors": [], "spendControlReached": true }
    """
    let snapshot = try JSONDecoder().decode(MobileUsageQuotaSnapshot.self, from: Data(json.utf8))
    XCTAssertEqual(snapshot.spendControlReached, true)
  }

  /// Older host omits the flag (desktop only includes it when boolean); decode
  /// must succeed with the field nil rather than throwing.
  func testMobileUsageQuotaSnapshotDecodesWithoutSpendControlReached() throws {
    let json = """
    { "windows": [], "lastPolledAt": "2026-07-16T00:00:00Z", "errors": [] }
    """
    let snapshot = try JSONDecoder().decode(MobileUsageQuotaSnapshot.self, from: Data(json.utf8))
    XCTAssertNil(snapshot.spendControlReached)
  }

  // MARK: - Pending sync rows, orphan sanitization, and archived singletons

  func testPendingChatCreationRowNeverRendersRunningOrOrphaned() {
    let remoteLaneId = workRemoteLaneId(machineKey: "machine:27abc", laneId: "lane-42")
    let markedProjectId = syncFleetMarkedProjectId(machineKey: "machine:27abc", projectId: "proj-ade")
    let creation = PendingChatCreation(
      id: "cmd-1",
      projectId: markedProjectId,
      projectRootPath: "/Users/dev/ADE",
      laneId: remoteLaneId,
      name: "Long saved prompt that must remain recoverable",
      provider: "claude",
      model: "claude-opus-4-6",
      queuedAt: iso(now.addingTimeInterval(-300))
    )

    // Matches plain project id after failover as well as fleet-marked id.
    XCTAssertTrue(workPendingChatCreationMatchesProject(
      creation,
      projectId: "proj-ade",
      projectRootPath: nil
    ))

    let optimistic = workPendingChatCreationOptimisticSession(creation, lane: nil)
    XCTAssertEqual(optimistic.status, "idle")
    XCTAssertEqual(optimistic.runtimeState, "idle")
    XCTAssertEqual(optimistic.laneName, "lane-42")
    XCTAssertFalse(optimistic.laneName.contains("fleet|"))

    let presentation = workSessionRowPresentation(session: optimistic, summary: nil, now: now)
    XCTAssertEqual(presentation.phase, .ready)
    XCTAssertEqual(presentation.status?.label, "Pending sync")
    XCTAssertEqual(presentation.status?.showsElapsed, false)
    XCTAssertEqual(presentation.status?.prominent, true)

    // Unmatched pending creation must NOT land in an orphaned section with raw fleet id.
    let groups = workSessionGroups(
      organization: .byLane,
      sessions: [optimistic],
      chatSummaries: [:],
      archivedSessionIds: [],
      orderedLanes: [],
      now: now
    )
    XCTAssertEqual(groups.count, 1)
    XCTAssertEqual(groups[0].id, workPendingSyncSectionId)
    XCTAssertEqual(groups[0].label, "Pending sync")
    XCTAssertFalse(groups[0].isOrphaned)

    // By-status grouping and the Duo Kanban board must never file a pending-sync row under Done.
    let byStatusGroups = workSessionGroups(
      organization: .byStatus,
      sessions: [optimistic],
      chatSummaries: [:],
      archivedSessionIds: [],
      orderedLanes: [],
      now: now
    )
    XCTAssertEqual(byStatusGroups.count, 1)
    XCTAssertEqual(byStatusGroups[0].id, workPendingSyncSectionId)
    XCTAssertEqual(byStatusGroups[0].label, "Pending sync")

    let board = duoWorkBoardColumns(
      sessions: [optimistic],
      chatSummaries: [:],
      archivedSessionIds: [],
      laneWaitingReasonByLaneId: [:],
      busySubagentParentIds: [],
      now: now
    )
    XCTAssertEqual(board.columns.first(where: { $0.filter == .waiting })?.sessions.map(\.id), [optimistic.id])
    XCTAssertEqual(board.waitingReasons[optimistic.id], .pendingSync)
    XCTAssertTrue(board.columns.first(where: { $0.filter == .done })?.sessions.isEmpty ?? true)

    // Orphan lane label sanitizer strips composite fleet prefixes while keeping real names.
    XCTAssertEqual(workSanitizedOrphanLaneLabel(nil, fallback: remoteLaneId), "lane-42")
    XCTAssertEqual(workSanitizedOrphanLaneLabel(remoteLaneId, fallback: remoteLaneId), "lane-42")
    XCTAssertEqual(workSanitizedOrphanLaneLabel("My Feature", fallback: remoteLaneId), "My Feature")
  }

  func testArchivedSingleSessionLaneUsesHeaderlessSingletonWhenAwakeAndFoldsWhenQuiet() {
    let archivedLane = LaneSummary(
      id: "lane-arch-1",
      name: "Pricing v3 integration",
      description: nil,
      laneType: "feature",
      baseRef: "main",
      branchRef: "feat/pricing-v3",
      worktreePath: "/tmp/pricing-v3",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: nil,
      icon: nil,
      emoji: nil,
      tags: [],
      folder: nil,
      linearIssue: nil,
      linearIssueLinks: nil,
      createdAt: iso(now.addingTimeInterval(-3600)),
      archivedAt: iso(now.addingTimeInterval(-600)),
      devicesOpen: nil
    )
    let awakeSession = TerminalSessionSummary(
      id: "chat-arch-1",
      laneId: archivedLane.id,
      laneName: archivedLane.name,
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: nil,
      toolType: "claude-chat",
      title: "Pricing v3 integration lane",
      status: "idle",
      startedAt: iso(now.addingTimeInterval(-1200)),
      endedAt: nil,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: "idle",
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil
    )

    let awakePresentation = buildWorkRootSessionPresentation(
      sessions: [awakeSession],
      optimisticSessions: [:],
      chatSummaries: [:],
      archivedSessionIds: [],
      selectedStatus: .all,
      selectedLaneId: "all",
      searchText: "",
      outputSearchBySessionId: [:],
      organization: .byLane,
      orderedLanes: [],
      archivedLanes: [archivedLane],
      pullRequests: [],
      githubPrs: [],
      deletingLaneIds: [],
      now: now
    )
    XCTAssertEqual(awakePresentation.sessionGroups.count, 1)
    guard let awakeGroup = awakePresentation.sessionGroups.first else { return }
    XCTAssertTrue(awakeGroup.isHeaderless)
    XCTAssertFalse(awakeGroup.isQuiet)

    let quietPresentation = buildWorkRootSessionPresentation(
      sessions: [awakeSession],
      optimisticSessions: [:],
      chatSummaries: [:],
      archivedSessionIds: [awakeSession.id],
      selectedStatus: .archived,
      selectedLaneId: "all",
      searchText: "",
      outputSearchBySessionId: [:],
      organization: .byLane,
      orderedLanes: [],
      archivedLanes: [archivedLane],
      pullRequests: [],
      githubPrs: [],
      deletingLaneIds: [],
      now: now
    )
    XCTAssertEqual(quietPresentation.sessionGroups.count, 1)
    let quietGroup = quietPresentation.sessionGroups.first!
    XCTAssertTrue(quietGroup.isQuiet)
    XCTAssertFalse(quietGroup.isHeaderless)
  }

  func testStreamingTextMergePreservesShortRepeatedTokensAndSequenceOrder() {
    // Adjacent tokens in JSON/JS scenes and Markdown must never have 1-char overlaps eaten.
    XCTAssertEqual(mergeWorkStreamingText("{\"a\": 1}", "\n}"), "{\"a\": 1}\n}")
    XCTAssertEqual(mergeWorkStreamingText("foo}", "}"), "foo}}")
    XCTAssertEqual(mergeWorkStreamingText("line 1\n", "\nline 2"), "line 1\n\nline 2")
    XCTAssertEqual(mergeWorkStreamingText("How does the *", "*PR follow"), "How does the **PR follow")
    XCTAssertEqual(mergeWorkStreamingText("waiting: nul", "l"), "waiting: null")
    XCTAssertEqual(mergeWorkStreamingText("count: 10", "0"), "count: 100")

    // Genuine >=24-char multi-word replay suffix still collapses without duplicating.
    let repeatedSentence = "This is a repeated streaming sentence from a replay."
    XCTAssertEqual(
      mergeWorkStreamingText("Intro. " + repeatedSentence, repeatedSentence),
      "Intro. " + repeatedSentence
    )

    // Sequence-first transcript merge never lets timestamp skew splice scene JS into prose.
    let sceneChunk = WorkChatEnvelope(
      sessionId: "s-1",
      timestamp: "2026-12-08T20:32:01.900Z",
      sequence: 10,
      event: .assistantText(text: "```scene\n{ prState: null }\n```\n", turnId: "t-1", itemId: nil)
    )
    let proseChunk = WorkChatEnvelope(
      sessionId: "s-1",
      timestamp: "2026-12-08T20:32:01.100Z",
      sequence: 11,
      event: .assistantText(text: "2. How does the **PR follow-up** feel?", turnId: "t-1", itemId: nil)
    )
    let merged = mergeWorkChatTranscripts(base: [], live: [proseChunk, sceneChunk])
    XCTAssertEqual(merged.map(\.sequence), [10, 11])
  }

  func testOptimisticSendImmediatelyActivatesStreamingEvenWhenHostHintWasFalse() {
    XCTAssertTrue(
      workChatIsStreaming(
        sessionStatus: "idle",
        isLive: true,
        transcriptIndicatesActiveTurn: false,
        liveTurnActiveHint: false,
        transcriptLatestTurnEnded: true,
        rowEndedAfterLatestTranscript: true,
        optimisticSendInFlight: true
      )
    )
    XCTAssertFalse(
      workChatIsStreaming(
        sessionStatus: "ended",
        isLive: true,
        transcriptIndicatesActiveTurn: false,
        liveTurnActiveHint: false,
        optimisticSendInFlight: true
      )
    )
  }

  func testAntigravityChatAccentMatchesDesktopBlueInsteadOfNeutralGrey() {
    let agy = ADEColor.chatSurfaceAccent(modelId: "antigravity/gemini-4-neon", provider: "antigravity")
    let neutral = ADEColor.chatSurfaceAccent(modelId: nil, provider: "unknown-provider")
    XCTAssertNotEqual(
      ADEColor.chatAccentLuminance(agy),
      ADEColor.chatAccentLuminance(neutral),
      accuracy: 0.001
    )
  }
}

// MARK: - Spawn nesting

/// Which rows the Work list files under a chat, and which stay rows of their
/// own. Mirrors desktop `sessionSpawnNesting.ts`: a row that waits on the user
/// or still works must never leave the list with a quiet chat.
extension WorkSessionCanonicalStateTests {
  private func row(
    _ id: String,
    toolType: String = "claude-chat",
    under parentId: String? = nil,
    shellOf chatId: String? = nil,
    configure: (inout TerminalSessionSummary) -> Void = { _ in }
  ) -> TerminalSessionSummary {
    var session = makeSession(status: "idle", runtimeState: "idle", toolType: toolType, startedAt: silentFor(600))
    session.id = id
    session.lastActivityAt = session.startedAt
    session.orchestrationParentSessionId = parentId
    session.spawnKind = parentId == nil ? nil : .subagent
    session.chatSessionId = chatId
    configure(&session)
    return session
  }

  private func settled(_ session: inout TerminalSessionSummary) { session.settleOverride = "settled" }
  private func working(_ session: inout TerminalSessionSummary) {
    session.status = "running"
    session.runtimeState = "running"
  }
  private func asking(_ session: inout TerminalSessionSummary) { session.pendingInputItemId = "item-1" }

  private func nesting(_ sessions: [TerminalSessionSummary]) -> WorkSpawnNestingIndex {
    workIndexNestedSubagents(sessions: sessions, chatSummaries: [:], now: now, visibleParentIds: Set(sessions.map(\.id)))
  }
  private func rootById(_ sessions: [TerminalSessionSummary]) -> [String: String] {
    nesting(sessions).nestedChildToRootParentId
  }

  /// The rows the by-lane list draws at the top level.
  private func topLevelIds(_ sessions: [TerminalSessionSummary]) -> Set<String> {
    let index = nesting(sessions)
    let shells = workAttachedShellGroupsByParentId(
      sessions: sessions,
      nestedChildToRootParentId: index.nestedChildToRootParentId,
      chatSummaries: [:],
      now: now
    )
    let listed = Set(sessions.map(\.id)).subtracting(index.nestedChildIds).subtracting(shells.filedShellIds)
    // The count that decides a lane's header reads the same rule.
    let rosterById = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })
    let counted = sessions.filter {
      workIsTopLevelWorkSession(session: $0, rosterById: rosterById, nesting: index, chatSummaries: [:], now: now)
    }
    XCTAssertEqual(Set(counted.map(\.id)), listed)
    return listed
  }

  func testUnfinishedDescendantsLeaveAQuietRootInAnyOrder() {
    let tree = [
      row("root", configure: settled),
      row("done-child", under: "root"),
      row("working", under: "done-child", configure: working),
      row("its-done-child", under: "working"),
      row("its-asking-grandchild", under: "its-done-child", configure: asking),
      row("done-grandchild", under: "done-child"),
    ]
    let expected = [
      "done-child": "root",
      "done-grandchild": "root",
      // A pulled-up row keeps its own tree: it is not quiet itself.
      "its-done-child": "working",
      "its-asking-grandchild": "working",
    ]
    for sessions in [tree, tree.reversed(), [tree[4], tree[2], tree[5], tree[0], tree[3], tree[1]]] {
      XCTAssertEqual(rootById(sessions), expected, "\(sessions.map(\.id))")
      XCTAssertEqual(topLevelIds(sessions), ["root", "working"])
    }

    // An awake root keeps the whole tree.
    let awake = [row("root")] + tree.dropFirst()
    XCTAssertEqual(Set(rootById(awake).values), ["root"])

    // Two chats that name each other never nest, and never loop.
    XCTAssertEqual(rootById([row("a", under: "b"), row("b", under: "a"), row("c", under: "a", configure: working)]), [:])
  }

  func testAChatIsNeverAnAttachedShell() {
    let sessions = [
      row("chat"),
      row("claude", shellOf: "chat"),
      row("cursor", toolType: "cursor", shellOf: "chat"),
      row("shell", toolType: "shell", shellOf: "chat"),
      row("remote-shell", toolType: "shell", shellOf: "remote:device-1:chat-9"),
    ]
    XCTAssertEqual(topLevelIds(sessions), ["chat", "claude", "cursor"])
  }

  func testAShellThatAsksLeavesOnlyAQuietChat() {
    let shells = [
      row("asking", toolType: "shell", shellOf: "child", configure: asking),
      row("calm", toolType: "shell", shellOf: "child"),
      row("archived", toolType: "shell", shellOf: "child") {
        self.asking(&$0)
        $0.archivedAt = $0.startedAt
      },
    ]
    // The shell's chat is itself filed under the root, so the root decides.
    let quiet = [row("root", configure: settled), row("child", under: "root")] + shells
    XCTAssertEqual(topLevelIds(quiet), ["root", "asking"])
    let awake = [row("root"), row("child", under: "root")] + shells
    // With no shell drawer on iPhone, a working/asking shell keeps a row of its
    // own under either parent state.
    XCTAssertEqual(topLevelIds(awake), ["root", "asking"])
    let drawer = workAttachedShellGroupsByParentId(
      sessions: awake,
      nestedChildToRootParentId: rootById(awake),
      chatSummaries: [:],
      now: now
    ).groupsByParentId["root"]
    XCTAssertEqual(drawer?.children.map(\.id), ["calm"])
    XCTAssertEqual(drawer?.status, WorkNestedStatus.none)
  }
}
