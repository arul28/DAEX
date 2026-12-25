import Combine
import XCTest
@testable import ADE

@MainActor
final class WorkThreadEntityCacheTests: XCTestCase {
  override func setUp() {
    super.setUp()
    workResetThreadEntityCacheForTesting()
    workPurgeMarkdownRenderCaches()
  }

  override func tearDown() {
    workResetThreadEntityCacheForTesting()
    workPurgeMarkdownRenderCaches()
    super.tearDown()
  }

  private func makeLane(id: String, name: String, color: String? = nil) -> LaneSummary {
    LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: "worktree",
      baseRef: "main",
      branchRef: "ade/\(name)",
      worktreePath: "/tmp/\(id)",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(
        dirty: false,
        ahead: 0,
        behind: 0,
        remoteBehind: 0,
        rebaseInProgress: false
      ),
      color: color,
      icon: nil,
      tags: [],
      folder: nil,
      createdAt: "2026-03-25T00:00:00.000Z",
      archivedAt: nil
    )
  }

  private func makeSession(
    id: String,
    laneId: String = "11111111-1111-1111-1111-111111111111",
    title: String,
    status: String = "idle",
    runtimeState: String = "idle",
    attentionRequestedAt: String? = nil
  ) -> TerminalSessionSummary {
    var summary = TerminalSessionSummary(
      id: id,
      laneId: laneId,
      laneName: "perf-lane",
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: nil,
      toolType: "codex-chat",
      title: title,
      status: status,
      startedAt: "2026-03-25T00:00:00.000Z",
      endedAt: nil,
      archivedAt: nil,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: runtimeState,
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil,
      chatSessionId: id
    )
    summary.attentionRequestedAt = attentionRequestedAt
    return summary
  }

  func testCacheHitSkipsMarkdownParsingAndEntityScanning() {
    let text = "Updated `cache-key` handling in **PR #42** with *zero* regressions."
    let lookup = WorkThreadEntityLookup.empty

    let first = workThreadEntityRenderResult(
      text,
      intermediate: false,
      lookup: lookup,
      lookupRevision: 1,
      revealedTimes: []
    )
    XCTAssertEqual(workThreadEntityParseMissCount, 1)
    XCTAssertTrue(first.mayContainEntity)
    XCTAssertTrue(first.referencedEntityKeys.isEmpty)
    XCTAssertTrue(workThreadEntityCacheHolds(text, lookupRevision: 1))

    // Re-rendering the same paragraph at the same structural revision must hit
    // `workThreadEntityCache` directly without incrementing parse misses.
    let second = workThreadEntityRenderResult(
      text,
      intermediate: false,
      lookup: lookup,
      lookupRevision: 1,
      revealedTimes: []
    )
    XCTAssertEqual(second.attributed, first.attributed)
    XCTAssertEqual(workThreadEntityParseMissCount, 1, "Cache hit must not re-run markdown or entity parsing")
    XCTAssertTrue(workThreadEntityCacheHolds(text, lookupRevision: 1))

    // Uppercase custom deeplink schemes still enter the entity pass.
    XCTAssertTrue(workTextMayContainThreadEntity("Open ADE://pr/42 now"))
    XCTAssertTrue(workTextMayContainThreadEntity("See DAEX://session/abc123"))
    XCTAssertFalse(workTextMayContainThreadEntity("Plain prose without triggers"))

    // Memory-warning purge drops both caches together.
    workPurgeMarkdownRenderCaches()
    XCTAssertFalse(workMarkdownSharedCacheHolds(text))
    XCTAssertFalse(workThreadEntityCacheHolds(text, lookupRevision: 1))
  }

  func testBackgroundSessionLiveTransitionsPreserveCacheAndStructureRevision() {
    let directory = WorkThreadEntityDirectory()
    let laneId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    let referencedSessionId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    let bgSessionId = "cccccccc-cccc-cccc-cccc-cccccccccccc"

    var structureEvents: [Int] = []
    var factEvents: [Set<String>] = []
    var cancellables: Set<AnyCancellable> = []
    directory.structurePublisher.sink { structureEvents.append($0) }.store(in: &cancellables)
    directory.factsPublisher.sink { factEvents.append($0) }.store(in: &cancellables)

    let lane = makeLane(id: laneId, name: "alpha-lane", color: "#3b82f6")
    directory.record(
      lanes: [lane],
      sessions: [
        makeSession(id: referencedSessionId, laneId: laneId, title: "Target Chat"),
        makeSession(id: bgSessionId, laneId: laneId, title: "Background Chat"),
      ]
    )
    let initialStructureRevision = directory.structureRevision
    XCTAssertEqual(structureEvents.count, 1)
    structureEvents.removeAll()
    factEvents.removeAll()

    // Seed 100 negative-match paragraphs (with `-` and backticks) + 1 paragraph referencing `referencedSessionId`.
    let negativeParagraphs = (0..<100).map { i in
      "Paragraph \(i): inspect `non-matching-token-\(i)` and check #\(1000 + i) notes."
    }
    let referencedParagraph = "Follow up in `\(referencedSessionId)` when ready."

    for text in negativeParagraphs {
      let result = workThreadEntityRenderResult(
        text,
        intermediate: false,
        lookup: directory.lookup,
        lookupRevision: directory.structureRevision,
        revealedTimes: []
      )
      XCTAssertTrue(result.referencedEntityKeys.isEmpty)
    }
    let refResult = workThreadEntityRenderResult(
      referencedParagraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertEqual(refResult.referencedEntityKeys, ["chat:\(referencedSessionId)"])
    let missesAfterWarmup = workThreadEntityParseMissCount
    XCTAssertEqual(missesAfterWarmup, 101)

    // Cycle the unrelated background session through running -> waiting -> title change -> idle,
    // also reordering the sessions array (as Work's activity sort does when a background session wakes).
    let transitions: [(String, String, String, String?, Bool)] = [
      ("Background Chat", "running", "running", nil, true),
      ("Background Chat", "running", "waiting-input", "2026-03-25T00:01:00.000Z", true),
      ("Background Chat Renamed", "running", "running", nil, false),
      ("Background Chat Renamed", "idle", "idle", nil, false),
    ]
    for (title, status, runtimeState, attention, reorderFirst) in transitions {
      let refSession = makeSession(id: referencedSessionId, laneId: laneId, title: "Target Chat")
      let bgSession = makeSession(
        id: bgSessionId,
        laneId: laneId,
        title: title,
        status: status,
        runtimeState: runtimeState,
        attentionRequestedAt: attention
      )
      directory.record(
        lanes: [lane],
        sessions: reorderFirst ? [bgSession, refSession] : [refSession, bgSession]
      )
    }

    XCTAssertEqual(
      directory.structureRevision,
      initialStructureRevision,
      "Background session live/title transitions must not bump structureRevision"
    )
    XCTAssertTrue(structureEvents.isEmpty, "structurePublisher must stay silent on background live/title churn")
    XCTAssertEqual(factEvents.count, transitions.count)
    for keys in factEvents {
      XCTAssertEqual(keys, ["chat:\(bgSessionId)"])
    }

    // Re-rendering all 100 negative-match paragraphs AND the referencedSessionId paragraph
    // must hit cache 100% with ZERO re-parses.
    for text in negativeParagraphs {
      _ = workThreadEntityRenderResult(
        text,
        intermediate: false,
        lookup: directory.lookup,
        lookupRevision: directory.structureRevision,
        revealedTimes: []
      )
    }
    _ = workThreadEntityRenderResult(
      referencedParagraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertEqual(
      workThreadEntityParseMissCount,
      missesAfterWarmup,
      "Background session live/title changes must cause 0 re-parses for unrelated and negative-match paragraphs"
    )
  }

  func testReferencedSessionLiveBadgeUpdatesWhileUnrelatedParagraphStaysCached() {
    let directory = WorkThreadEntityDirectory()
    let laneId = "dddddddd-dddd-dddd-dddd-dddddddddddd"
    let sessionId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"
    let lane = makeLane(id: laneId, name: "live-badge-lane")

    directory.record(
      lanes: [lane],
      sessions: [makeSession(id: sessionId, laneId: laneId, title: "Build Runner", status: "idle", runtimeState: "idle")]
    )

    let entityParagraph = "See `\(sessionId)` for output."
    let negativeParagraph = "No entity here, just `foo-bar` code."

    let idleRender = workThreadEntityRenderResult(
      entityParagraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    _ = workThreadEntityRenderResult(
      negativeParagraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertTrue(String(idleRender.attributed.characters).contains("Build Runner"))
    XCTAssertFalse(String(idleRender.attributed.characters).contains("●"))
    XCTAssertEqual(workThreadEntityParseMissCount, 2)

    var receivedFactKeys: [Set<String>] = []
    let cancellable = directory.factsPublisher.sink { receivedFactKeys.append($0) }
    defer { cancellable.cancel() }

    // Transition referenced session to running.
    directory.record(
      lanes: [lane],
      sessions: [makeSession(id: sessionId, laneId: laneId, title: "Build Runner", status: "running", runtimeState: "running")]
    )
    XCTAssertEqual(receivedFactKeys, [["chat:\(sessionId)"]])

    let runningRender = workThreadEntityRenderResult(
      entityParagraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertTrue(String(runningRender.attributed.characters).contains("●"), "Referenced running session must show live dot")
    XCTAssertEqual(workThreadEntityParseMissCount, 3, "Only the referenced paragraph should re-parse")

    // Negative paragraph remains a cache hit.
    _ = workThreadEntityRenderResult(
      negativeParagraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertEqual(workThreadEntityParseMissCount, 3)

    // Transition back to idle removes the live dot.
    directory.record(
      lanes: [lane],
      sessions: [makeSession(id: sessionId, laneId: laneId, title: "Build Runner", status: "idle", runtimeState: "idle")]
    )
    let returnedIdle = workThreadEntityRenderResult(
      entityParagraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertFalse(String(returnedIdle.attributed.characters).contains("●"))
    XCTAssertEqual(workThreadEntityParseMissCount, 4)
  }

  func testNewLaneBumpsStructureRevisionAndMatchesPreviouslyNegativeParagraph() {
    let directory = WorkThreadEntityDirectory()
    let bgLaneId = "aaaaaaaa-0000-0000-0000-000000000001"
    let bgSessionId = "bbbbbbbb-0000-0000-0000-000000000001"
    let newLaneId = "ffffffff-ffff-ffff-ffff-ffffffffffff"
    let paragraph = "Working inside `new-feature-lane` right now."

    var structureEvents: [Int] = []
    let cancellable = directory.structurePublisher.sink { structureEvents.append($0) }
    defer { cancellable.cancel() }

    // Seed an existing lane + idle session (revision == 1, structureRevision == 1).
    let bgLane = makeLane(id: bgLaneId, name: "bg-lane")
    directory.record(
      lanes: [bgLane],
      sessions: [makeSession(id: bgSessionId, laneId: bgLaneId, title: "BG", status: "idle", runtimeState: "idle")]
    )
    XCTAssertEqual(directory.revision, 1)
    XCTAssertEqual(directory.structureRevision, 1)

    // A background live-state flip bumps `revision` to 2 while `structureRevision` stays 1.
    directory.record(
      lanes: [bgLane],
      sessions: [makeSession(id: bgSessionId, laneId: bgLaneId, title: "BG", status: "running", runtimeState: "running")]
    )
    XCTAssertEqual(directory.revision, 2)
    XCTAssertEqual(directory.structureRevision, 1)

    // Both `workAssistantMarkdownLinks` (message link menu) and `WorkInlineMarkdownText`
    // share `workThreadEntityCache` keyed by `structureRevision` (1). Passing `revision` (2)
    // here would poison revision 2 with a negative match before the new lane is added.
    let linksBefore = workAssistantMarkdownLinks(
      [paragraph],
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision
    )
    XCTAssertTrue(linksBefore.isEmpty)
    let before = workThreadEntityRenderResult(
      paragraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertTrue(before.referencedEntityKeys.isEmpty)

    // Adding `new-feature-lane` bumps `structureRevision` to 2.
    directory.record(
      lanes: [bgLane, makeLane(id: newLaneId, name: "new-feature-lane")],
      sessions: [makeSession(id: bgSessionId, laneId: bgLaneId, title: "BG", status: "running", runtimeState: "running")]
    )
    XCTAssertEqual(structureEvents, [1, 2])
    XCTAssertEqual(directory.structureRevision, 2)

    let after = workThreadEntityRenderResult(
      paragraph,
      intermediate: false,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: []
    )
    XCTAssertEqual(after.referencedEntityKeys, ["lane:\(newLaneId)"])
    let linksAfter = workAssistantMarkdownLinks(
      [paragraph],
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision
    )
    XCTAssertEqual(linksAfter.count, 1)
  }

  func testCacheCapacityHoldsDenseReplyWithoutThrashing() {
    let lookup = WorkThreadEntityLookup.empty
    let paragraphs = (0..<600).map { i in
      "Dense reply row \(i): verify `token-\(i)` and **bold-\(i)** output."
    }

    for text in paragraphs {
      _ = workThreadEntityRenderResult(
        text,
        intermediate: false,
        lookup: lookup,
        lookupRevision: 1,
        revealedTimes: []
      )
    }
    XCTAssertEqual(workThreadEntityParseMissCount, 600)

    // With countLimit = 1024, re-reading all 600 paragraphs hits cache 100%
    // (previously countLimit = 256 evicted entries and thrashed on every pass).
    for text in paragraphs {
      _ = workThreadEntityRenderResult(
        text,
        intermediate: false,
        lookup: lookup,
        lookupRevision: 1,
        revealedTimes: []
      )
    }
    XCTAssertEqual(workThreadEntityParseMissCount, 600)
  }

  // MARK: - Streaming Markdown Incremental Prefix Equivalence

  func testStreamingMarkdownPrefixCacheMatchesFullParserAtEveryStep() {
    let document = """
    Intro paragraph with **bold** and https://example.com/docs link.

    # Heading One

    - First item
      - Nested bullet
    - Second item

    > Quoted line one
    > Quoted line two

    | Col A | Col B |
    | --- | ---: |
    | val 1 | 42 |
    | val 2 | 99 |

    ```swift
    func greet() {
      print("hello 🚀")
    }
    ```

    ---

    Closing paragraph with `inline_code` and trailing prose across
    two lines.
    """

    let cacheKey = "streaming-equiv-\(UUID().uuidString)"
    let scalars = Array(document)
    var prefix = ""
    // Feed small deterministic 7-character chunks (crossing fences, lists, tables, emoji, and blank lines).
    var index = 0
    while index < scalars.count {
      let nextIndex = min(index + 7, scalars.count)
      prefix.append(contentsOf: scalars[index..<nextIndex])
      index = nextIndex
      let streamed = parseMarkdownBlocksForStreaming(prefix, cacheKey: cacheKey, appendOnly: true)
      let authoritative = parseMarkdownBlocks(prefix)
      XCTAssertEqual(streamed, authoritative, "mismatch at prefix length \(prefix.count)")
    }

    // Rewrite (non-append) under same cacheKey must fall back to exact authoritative parse.
    let rewritten = "# Rewritten\n\nCompletely replaced body."
    XCTAssertEqual(
      parseMarkdownBlocksForStreaming(rewritten, cacheKey: cacheKey, appendOnly: true),
      parseMarkdownBlocks(rewritten)
    )

    // Canonical-equivalent strings with distinct UTF-8 bytes must not alias cached digests.
    let byteKey = "streaming-utf8-bytes-\(UUID().uuidString)"
    let angstrom = "# \u{212B}"
    let decomposed = "# A\u{030A}"
    for appendOnly in [true, false] {
      let first = parseMarkdownBlocksForStreaming(angstrom, cacheKey: byteKey, appendOnly: appendOnly)
      let second = parseMarkdownBlocksForStreaming(decomposed, cacheKey: byteKey, appendOnly: appendOnly)
      XCTAssertEqual(first, parseMarkdownBlocks(angstrom))
      XCTAssertEqual(second, parseMarkdownBlocks(decomposed))
      XCTAssertNotEqual(first.first?.digest, second.first?.digest)
    }

    // Rewriting a lookahead line that ended a list must not reuse stale settled list blocks.
    let listRewriteKey = "streaming-list-rewrite-\(UUID().uuidString)"
    let initialList = "- one\n\nend\n"
    let rewrittenList = "- one\n\n  end\n"
    XCTAssertEqual(
      parseMarkdownBlocksForStreaming(initialList, cacheKey: listRewriteKey, appendOnly: true),
      parseMarkdownBlocks(initialList)
    )
    XCTAssertEqual(
      parseMarkdownBlocksForStreaming(rewrittenList, cacheKey: listRewriteKey, appendOnly: true),
      parseMarkdownBlocks(rewrittenList)
    )
  }

  // MARK: - ChatThreadEngine Unattached Deferral & Incremental Fold Parity

  func testChatThreadEngineUnattachedDeferralAndIncrementalFoldParity() async throws {
    let key = ChatThreadKey(machineKey: "mac-1", sessionId: "defer-sess", scope: .project("p1"))
    let frameCounter = LockedIntBox()
    let resumeCounter = LockedIntBox()
    let engine = ChatThreadEngine(key: key, store: nil, initiallyAttached: false) { signal in
      switch signal {
      case .frame:
        frameCounter.increment()
      case .resumeState:
        resumeCounter.increment()
      case .needsSnapshot, .needsBoundaryPage:
        break
      }
    }

    func makeLive(_ seq: Int, _ body: [String: Any]) throws -> ChatThreadLiveEvent {
      let dict: [String: Any] = [
        "sessionId": "defer-sess",
        "timestamp": String(format: "2026-06-01T10:00:%02d.000Z", seq),
        "sequence": seq,
        "event": body,
      ]
      return try XCTUnwrap(chatThreadDecodeLiveEvent(dict))
    }

    // Ingest live turn events while unattached: must persist/track resumeState without building frames.
    try await engine.ingest(.live([
      makeLive(1, ["type": "user_message", "text": "Run checks", "turnId": "t1"]),
      makeLive(2, ["type": "approval_request", "itemId": "gate-1", "kind": "command", "description": "Approve shell?", "turnId": "t1"]),
      makeLive(3, ["type": "text", "text": "Checking now...", "itemId": "msg-1", "turnId": "t1"]),
    ]))
    XCTAssertEqual(frameCounter.value, 0, "unattached engine must defer frame building")
    XCTAssertGreaterThan(resumeCounter.value, 0, "unattached engine must sync resumeState")
    let resume = await engine.resumePoint
    XCTAssertEqual(resume?.sinceSequence, 3)

    // Attach flushes once synchronously and produces exact parity with full from-scratch fold.
    let attachedFrame = await engine.setAttached(true, generation: 2)
    XCTAssertNotNil(attachedFrame)
    XCTAssertEqual(frameCounter.value, 1)
    // Out-of-order stale detach (lower generation) must NOT freeze an attached engine.
    await engine.setAttached(false, generation: 1)
    let stillAttached = await engine.isAttached
    XCTAssertTrue(stillAttached, "stale detach generation must be ignored")
    if let frame = attachedFrame {
      let full = buildWorkChatTimelineSnapshot(
        transcript: frame.transcript,
        fallbackEntries: [],
        artifacts: [],
        localEchoMessages: [],
        usageLimitTurnId: nil
      )
      XCTAssertEqual(frame.snapshot.pendingInputQueue, full.pendingInputQueue)
      XCTAssertEqual(frame.snapshot.transcriptHasInterruptibleActivity, full.transcriptHasInterruptibleActivity)
      XCTAssertEqual(frame.activityPresentation, WorkActivityIndicator.derivePresentation(from: frame.transcript))
      // Single-pass rowRevisions must match direct workChatTranscriptRowRevision on every row.
      for entry in frame.presentation.renderEntries {
        XCTAssertEqual(frame.rowRevisions[entry.id], workChatTranscriptRowRevision(entry))
      }
    }

    // Resolving the gate and finishing the turn incrementally must still match full fold.
    try await engine.ingest(.live([
      makeLive(4, ["type": "pending_input_resolved", "itemId": "gate-1", "resolution": "accepted"]),
      makeLive(5, ["type": "done", "status": "completed", "turnId": "t1"]),
    ]))
    let finalFrame = await engine.flush()
    if let frame = finalFrame {
      let full = buildWorkChatTimelineSnapshot(
        transcript: frame.transcript,
        fallbackEntries: [],
        artifacts: [],
        localEchoMessages: [],
        usageLimitTurnId: nil
      )
      XCTAssertEqual(frame.snapshot.pendingInputQueue, full.pendingInputQueue)
      XCTAssertTrue(frame.snapshot.pendingInputQueue.items.isEmpty)
      XCTAssertEqual(frame.snapshot.transcriptHasInterruptibleActivity, full.transcriptHasInterruptibleActivity)
    }

    // Older-host snapshot omitting `turnActive` must still derive detached live-turn protection from the log.
    let olderHostKey = ChatThreadKey(machineKey: "mac-1", sessionId: "older-host-sess", scope: .project("p1"))
    let olderHostEngine = ChatThreadEngine(key: olderHostKey, store: nil, initiallyAttached: false)
    let startedEvent = try makeLive(1, ["type": "status", "turnStatus": "started", "turnId": "t-old"])
    await olderHostEngine.ingest(.snapshot(ChatThreadSnapshotInput(
      sessionId: "older-host-sess",
      events: [startedEvent],
      resumed: false,
      turnActive: nil
    )))
    let activeOnOlderHost = await olderHostEngine.hasLiveTurn
    XCTAssertTrue(activeOnOlderHost, "detached engine without turnActive hint must protect active turn from log")
    let doneEvent = try makeLive(2, ["type": "done", "status": "completed", "turnId": "t-old"])
    await olderHostEngine.ingest(.snapshot(ChatThreadSnapshotInput(
      sessionId: "older-host-sess",
      events: [startedEvent, doneEvent],
      resumed: false,
      turnActive: nil
    )))
    let doneOnOlderHost = await olderHostEngine.hasLiveTurn
    XCTAssertFalse(doneOnOlderHost, "detached engine without turnActive hint must release protection after done")
  }

  // MARK: - WorkRoot Off-Main Merge, Bounded Summary Concurrency & Seen Cache

  func testWorkFetchLaneChatSummariesEnforcesMaxConcurrencyAndDeduplicates() async {
    let tracker = ConcurrencyTracker()
    let laneIds = (0..<12).map { "lane-\($0)" } + ["lane-0", "lane-3"]
    let results = await workFetchLaneChatSummariesBounded(laneIds: laneIds, maxConcurrent: 4) { laneId in
      tracker.enter(laneId)
      await Task.yield()
      await Task.yield()
      tracker.exit()
      return []
    }
    XCTAssertTrue(results.isEmpty)
    XCTAssertEqual(tracker.uniqueFetches, 12, "duplicate lane ids must be deduplicated")
    XCTAssertLessThanOrEqual(tracker.peakInFlight, 4, "in-flight fetches must never exceed cap of 4")
  }

  func testWorkSeenStoreWriteThroughCacheRoundTripAndClear() {
    let suiteName = "ade.tests.workSeenStore.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let now = Date(timeIntervalSince1970: 1_765_000_000)
    WorkSeenStore.stamp(["s-1", "s-2"], at: now, defaults: defaults)
    let loaded = WorkSeenStore.load(defaults)
    XCTAssertEqual(loaded["s-1"]?.timeIntervalSince1970 ?? 0, now.timeIntervalSince1970, accuracy: 0.001)
    XCTAssertEqual(loaded["s-2"]?.timeIntervalSince1970 ?? 0, now.timeIntervalSince1970, accuracy: 0.001)

    WorkSeenStore.clear(defaults)
    XCTAssertTrue(WorkSeenStore.load(defaults).isEmpty)
  }

  func testWorkPrepareAndBuildRootSessionPresentationProducesExpectedRows() {
    let lane = makeLane(id: "lane-1", name: "Primary")
    let session = makeSession(
      id: "sess-1",
      laneId: "lane-1",
      title: "Fix bug",
      status: "running",
      runtimeState: "running"
    )
    // No summary is loaded (a launch, or its computer is asleep) and its roster
    // row carries no mark, so only the known id says this chat is a scout's.
    // Its terminal goes with it.
    let scout = makeSession(id: "scout-chat", laneId: "lane-1", title: "Scout")
    var scoutShell = makeSession(id: "scout-shell", laneId: "lane-1", title: "npm test")
    scoutShell.toolType = "shell"
    scoutShell.chatSessionId = "scout-chat"
    let roster = RemoteRosterProject(
      projectId: "p1", rootPath: "/tmp/p1", displayName: "P1", iconDataUrl: nil, lastOpenedAt: nil,
      booted: true, runningCount: 0, attentionCount: 0,
      lanes: [RemoteRosterLane(id: "lane-1", name: "Primary", color: nil, icon: nil, laneType: "worktree", branchRef: "main")],
      chats: [RemoteRosterChat(id: "scout-chat", laneId: "lane-1", title: "Scout", provider: "claude", model: nil, toolType: "claude-chat", status: .idle, lastActivityAt: nil)]
    )
    let input = WorkRootPresentationBuildInput(
      localSessions: [session, scout, scoutShell],
      localLanes: [lane],
      localArchivedLanes: [],
      localChatSummaries: [:],
      syncChatSummaryCache: [:],
      activeRoster: roster,
      focusedListed: true,
      remoteMachineRepos: [],
      activeLaunches: [],
      sideChatPointerOverrides: [:],
      knownSideChatSessionIds: [],
      knownIdentitySessionIds: ["scout-chat"],
      deletingLaneIds: [],
      focusedRosterLive: false,
      pullRequests: [],
      githubPrs: [],
      optimisticSessions: [:],
      includeFocusedOptimistic: true,
      pendingCreationOptimisticSessions: [:],
      archivedSessionIdsStorage: "",
      selectedStatus: .all,
      selectedLaneId: "all",
      machineFilterStorage: "",
      machineFilterOptions: [],
      searchText: "",
      terminalBuffers: [:],
      organization: .byLane,
      pinnedLaneIds: [],
      foldBusyLanes: true,
      laneReturnState: .empty,
      seenAtBySessionIdOverride: [:]
    )
    let built = workPrepareAndBuildRootSessionPresentation(input: input)
    XCTAssertEqual(built.presentation.mergedSessions.map(\.id), ["sess-1"])
    XCTAssertTrue(built.startedElsewhereIds.isEmpty)
  }

  func testWorkSessionDestinationSyncInputsIsolatesUnrelatedSessionsAndMachines() {
    let base = WorkSessionDestinationSyncInputs(
      focusedMachineKey: "mac-1",
      isActiveProjectForContext: true,
      routedRemoteMachineKey: nil,
      remoteChatMachineKey: nil,
      isRemoteMachineChat: false,
      isRemoteMachineChatOfOpenProject: false,
      chatMachineName: "Studio",
      threadKey: ChatThreadKey(machineKey: "mac-1", sessionId: "open-chat", scope: .project("p1")),
      botChatActive: false,
      connectionIsConnected: true,
      hostReachable: true,
      showsHostLive: true,
      showsHostUnreachable: false,
      hostIsConnecting: false,
      transportHealth: .connected,
      shouldSuppressDomainHydrationNotices: false,
      remoteChatConnectionId: nil,
      hostDisplayName: "Studio",
      isCloudFleetKey: false,
      cloudAccountMachineKey: nil,
      chatSendsThroughCloudAccount: false,
      savedCloudCopyAccountKey: nil,
      cloudServerLastReadFailed: false,
      cloudServerInstance: nil,
      cloudReplacementInstance: nil,
      cloudWakeFailure: nil,
      cloudMachineIsWaking: false,
      cloudFleetMachineIsLive: false,
      cloudMovedMachineKey: nil,
      cloudDeletedMachineKey: nil,
      cachedChatSummary: nil,
      remoteRosterMeta: WorkDestinationRemoteRosterMeta(
        RemoteRosterChat(
          id: "open-chat",
          laneId: "lane-1",
          chatSessionId: nil,
          title: "Open Chat",
          provider: "claude",
          model: "claude-opus",
          toolType: "claude-chat",
          status: .running,
          awaitingInput: false,
          pinned: nil,
          archived: nil,
          lastActivityAt: "2026-06-01T10:00:00Z",
          preview: "tick 1"
        )
      ),
      reportingParentTitle: nil,
      threadComments: [],
      sideChatSessionId: nil,
      sideChatAnswering: false,
      sideChatTurnsBehind: 0,
      supportsSideChat: true,
      prsProjectionRevision: 1,
      prsRemoteRevision: 1,
      cloudLanePrsRevision: 0,
      laneShareState: nil,
      laneShareMenuTarget: nil,
      composer: WorkComposerSyncInputs(),
      account: WorkDestinationAccountInputs(
        isMuted: false,
        freeModels: nil,
        adsMayShow: false,
        phoneOn: false,
        livePhoneId: nil,
        heldMessages: [],
        laneState: nil,
        sendBlockedReason: nil
      ),
      capabilitiesMask: 0xFF
    )
    // Volatile preview & lastActivityAt changes do NOT alter WorkDestinationRemoteRosterMeta.
    var volatileTick = base
    volatileTick.remoteRosterMeta = WorkDestinationRemoteRosterMeta(
      RemoteRosterChat(
        id: "open-chat",
        laneId: "lane-1",
        chatSessionId: nil,
        title: "Open Chat",
        provider: "claude",
        model: "claude-opus",
        toolType: "claude-chat",
        status: .running,
        awaitingInput: false,
        pinned: nil,
        archived: nil,
        lastActivityAt: "2026-06-01T10:00:59Z",
        preview: "tick 999"
      )
    )
    XCTAssertEqual(base, volatileTick)

    // Real state change on the open chat flips equality immediately.
    var titleChanged = base
    titleChanged.remoteRosterMeta?.title = "Renamed Chat"
    XCTAssertNotEqual(base, titleChanged)
  }

  // MARK: - Workstream Group 4-Shelf Parity, Focus Folding & Sort Stability

  private func makeGroupSession(
    id: String,
    laneId: String,
    laneName: String,
    group: SessionWorkGroup,
    toolType: String = "claude-chat",
    status: String = "running",
    runtimeState: String = "idle",
    startedAt: String = "2026-12-09T10:00:00.000Z",
    lastActivityAt: String? = nil,
    pinned: Bool = false,
    configure: (inout TerminalSessionSummary) -> Void = { _ in }
  ) -> TerminalSessionSummary {
    var session = makeSession(
      id: id,
      laneId: laneId,
      title: id,
      status: status,
      runtimeState: runtimeState
    )
    session.laneName = laneName
    session.toolType = toolType
    session.startedAt = startedAt
    session.lastActivityAt = lastActivityAt ?? startedAt
    session.pinned = pinned
    session.chatSessionId = nil
    session.workGroup = group
    configure(&session)
    return session
  }

  private func makeChatSummary(
    sessionId: String,
    laneId: String,
    status: String = "idle",
    awaitingOwnWorkAt: String? = nil,
    nextWakeAt: String? = nil
  ) -> AgentChatSessionSummary {
    var summary = AgentChatSessionSummary(
      sessionId: sessionId,
      laneId: laneId,
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: nil,
      sessionProfile: nil,
      title: sessionId,
      goal: nil,
      reasoningEffort: nil,
      codexFastMode: nil,
      fastMode: nil,
      executionMode: nil,
      permissionMode: nil,
      interactionMode: nil,
      claudePermissionMode: nil,
      codexApprovalPolicy: nil,
      codexSandbox: nil,
      codexConfigSource: nil,
      opencodePermissionMode: nil,
      droidPermissionMode: nil,
      cursorModeSnapshot: nil,
      cursorModeId: nil,
      cursorConfigValues: nil,
      identityKey: nil,
      surface: "mobile",
      automationId: nil,
      automationRunId: nil,
      capabilityMode: nil,
      computerUse: nil,
      completion: nil,
      status: status,
      idleSinceAt: nil,
      startedAt: "2026-12-09T10:00:00.000Z",
      endedAt: nil,
      lastActivityAt: "2026-12-09T10:00:00.000Z",
      lastOutputPreview: nil,
      summary: nil,
      awaitingInput: false,
      threadId: nil,
      requestedCwd: nil
    )
    summary.awaitingOwnWorkAt = awaitingOwnWorkAt
    summary.nextWakeAt = nextWakeAt
    return summary
  }

  func testWorkStreamGroupFourShelvesFocusAndUnfilteredSearchStability() {
    let now = workParsedDate("2026-12-09T12:00:00.000Z")!
    let laneA = makeLane(id: "lane-a", name: "Alpha")
    let laneB = makeLane(id: "lane-b", name: "Beta")
    let lanePinned = makeLane(id: "lane-pinned", name: "Pinned")

    let workingGroup = SessionWorkGroup(id: createSessionWorkGroupId("Working Group"), name: "Working Group")
    let holdoutGroup = SessionWorkGroup(id: createSessionWorkGroupId("Holdout Group"), name: "Holdout Group")
    let pinnedGroup = SessionWorkGroup(id: createSessionWorkGroupId("Pinned Group"), name: "Pinned Group")
    let snoozedGroup = SessionWorkGroup(id: createSessionWorkGroupId("Snoozed Group"), name: "Snoozed Group")
    let settledGroup = SessionWorkGroup(id: createSessionWorkGroupId("Settled Group"), name: "Settled Group")
    let shellOnlyGroup = SessionWorkGroup(id: createSessionWorkGroupId("Shell Group"), name: "Shell Group")
    let awaitOwnGroup = SessionWorkGroup(id: createSessionWorkGroupId("Await Own"), name: "Await Own")

    // Busy agent + cleanly finished + stopped siblings still fold into Working.
    let workingBusy = makeGroupSession(
      id: "wg-busy", laneId: laneA.id, laneName: laneA.name, group: workingGroup,
      status: "running", runtimeState: "running"
    )
    let workingDone = makeGroupSession(
      id: "wg-done", laneId: laneB.id, laneName: laneB.name, group: workingGroup,
      status: "running", runtimeState: "idle"
    )
    let workingStopped = makeGroupSession(
      id: "wg-stopped", laneId: laneB.id, laneName: laneB.name, group: workingGroup,
      status: "disposed", runtimeState: "killed"
    )

    // Busy agent + needsYou sibling stays Active.
    let holdoutBusy = makeGroupSession(
      id: "hg-busy", laneId: laneA.id, laneName: laneA.name, group: holdoutGroup,
      status: "running", runtimeState: "running"
    )
    let holdoutNeeds = makeGroupSession(
      id: "hg-needs", laneId: laneB.id, laneName: laneB.name, group: holdoutGroup,
      status: "running", runtimeState: "idle"
    ) { $0.pendingInputItemId = "ask-1" }

    // Busy agent in a pinned lane stays Active.
    let pinnedBusy = makeGroupSession(
      id: "pg-busy", laneId: lanePinned.id, laneName: lanePinned.name, group: pinnedGroup,
      status: "running", runtimeState: "running"
    )

    // Snoozed tie (1 snoozed + 1 settled) lands in Snoozed; settled majority lands in Settled.
    let sn1 = makeGroupSession(id: "sn-1", laneId: laneA.id, laneName: laneA.name, group: snoozedGroup) {
      $0.snoozedUntil = "2026-12-09T15:00:00.000Z"
      $0.snoozedAt = "2026-12-09T11:00:00.000Z"
    }
    let sn2 = makeGroupSession(id: "sn-2", laneId: laneA.id, laneName: laneA.name, group: snoozedGroup) {
      $0.settledAt = "2026-12-09T11:00:00.000Z"
    }
    let st1 = makeGroupSession(id: "st-1", laneId: laneB.id, laneName: laneB.name, group: settledGroup) {
      $0.settledAt = "2026-12-09T11:00:00.000Z"
    }
    let st2 = makeGroupSession(id: "st-2", laneId: laneB.id, laneName: laneB.name, group: settledGroup) {
      $0.settledAt = "2026-12-09T11:05:00.000Z"
    }
    let st3 = makeGroupSession(id: "st-3", laneId: laneB.id, laneName: laneB.name, group: settledGroup) {
      $0.snoozedUntil = "2026-12-09T16:00:00.000Z"
      $0.snoozedAt = "2026-12-09T11:00:00.000Z"
    }

    // Plain running shell alone (0 busy agents) stays Active.
    let shellRunning = makeGroupSession(
      id: "sh-1", laneId: laneA.id, laneName: laneA.name, group: shellOnlyGroup,
      toolType: "shell", status: "running", runtimeState: "running"
    )

    // Resting agent with awaitingOwnWorkAt + busy launched child across allSessions folds to Working.
    let awaitParent = makeGroupSession(
      id: "aw-parent", laneId: laneA.id, laneName: laneA.name, group: awaitOwnGroup,
      status: "running", runtimeState: "idle"
    )
    var launchedBusy = makeSession(
      id: "aw-child", laneId: laneB.id, title: "Child", status: "running", runtimeState: "running"
    )
    launchedBusy.launchedBySessionId = awaitParent.id
    let summaries = [
      awaitParent.id: makeChatSummary(
        sessionId: awaitParent.id, laneId: laneA.id, awaitingOwnWorkAt: "2026-12-09T11:55:00.000Z"
      )
    ]

    // Build full presentation with 0 ungrouped folded/snoozed/settled lanes to verify shelf synthesis.
    let presentation = buildWorkRootSessionPresentation(
      sessions: [
        workingBusy, workingDone, workingStopped,
        holdoutBusy, holdoutNeeds, pinnedBusy,
        sn1, sn2, st1, st2, st3,
        shellRunning, awaitParent, launchedBusy,
      ],
      optimisticSessions: [:],
      chatSummaries: summaries,
      archivedSessionIds: [],
      selectedStatus: .all,
      selectedLaneId: "all",
      searchText: "",
      organization: .byLane,
      orderedLanes: [laneA, laneB, lanePinned],
      pinnedLaneIds: [lanePinned.id],
      foldBusyLanes: true,
      now: now
    )

    let shelfByName = Dictionary(uniqueKeysWithValues: presentation.workStreamGroups.map { ($0.group.name, $0.shelf) })
    XCTAssertEqual(shelfByName["Working Group"], .working)
    XCTAssertEqual(shelfByName["Await Own"], .working)
    XCTAssertEqual(shelfByName["Holdout Group"], .active)
    XCTAssertEqual(shelfByName["Pinned Group"], .active)
    XCTAssertEqual(shelfByName["Shell Group"], .active)
    XCTAssertEqual(shelfByName["Snoozed Group"], .snoozed)
    XCTAssertEqual(shelfByName["Settled Group"], .settled)

    // Working, Snoozed, and Settled shelves exist and count Workstream Group members.
    let workingShelf = presentation.sessionGroups.first { $0.id == workWorkingSectionId }
    let snoozedShelf = presentation.sessionGroups.first { $0.id == workSnoozedSectionId }
    let settledShelf = presentation.sessionGroups.first { $0.id == workSettledSectionId }
    // Working shelf counts workingGroup (3) + awaitOwnGroup (1) + ungrouped laneB (launchedBusy: 1) = 5.
    XCTAssertEqual(workingShelf?.displayCount, 5)
    XCTAssertEqual(snoozedShelf?.displayCount, 2)
    XCTAssertNotNil(snoozedShelf?.shelfDetail)
    XCTAssertEqual(settledShelf?.displayCount, 3)

    // Opening a shelved group opens both its parent shelf and the group itself.
    let workingBucket = presentation.workStreamGroups.first { $0.group.name == "Working Group" }!
    let settledBucket = presentation.workStreamGroups.first { $0.group.name == "Settled Group" }!
    let openedWorking = workCollapsedSectionIdsOpeningGroup(["work-group:\(workCollapseMarkerKey(workingBucket.canonicalKey))"], bucket: workingBucket)
    XCTAssertTrue(openedWorking.contains("shelf-open:\(workWorkingSectionId)"))
    XCTAssertFalse(workingBucket.isCollapsed(markers: openedWorking))
    let openedSettled = workCollapsedSectionIdsOpeningGroup([], bucket: settledBucket)
    XCTAssertTrue(openedSettled.contains("shelf-open:\(workSettledSectionId)"))
    XCTAssertFalse(settledBucket.isCollapsed(markers: openedSettled))

    // Unseen failure holds out; seen failure folds; nested needsYou child holds out.
    let failGroup = SessionWorkGroup(id: createSessionWorkGroupId("Fail Group"), name: "Fail Group")
    let failBusy = makeGroupSession(
      id: "fg-busy", laneId: laneA.id, laneName: laneA.name, group: failGroup,
      status: "running", runtimeState: "running"
    )
    let failErr = makeGroupSession(
      id: "fg-err", laneId: laneA.id, laneName: laneA.name, group: failGroup,
      status: "running", runtimeState: "idle", lastActivityAt: "2026-12-09T11:30:00.000Z"
    ) { $0.lastTurnFailedAt = "2026-12-09T11:30:00.000Z" }
    XCTAssertEqual(
      buildWorkStreamGroupBuckets(
        sessions: [failBusy, failErr], chatSummaries: [:], archivedSessionIds: [],
        foldBusyLanes: true, now: now
      ).first?.shelf,
      .active
    )
    XCTAssertEqual(
      buildWorkStreamGroupBuckets(
        sessions: [failBusy, failErr], chatSummaries: [:], archivedSessionIds: [],
        foldBusyLanes: true, seenAtBySessionId: [failErr.id: now], now: now
      ).first?.shelf,
      .working
    )
    var nestedAsk = makeSession(id: "fg-child", laneId: laneA.id, title: "Nested", status: "running", runtimeState: "idle")
    nestedAsk.orchestrationParentSessionId = failBusy.id
    nestedAsk.spawnKind = .subagent
    nestedAsk.pendingInputItemId = "ask-nested"
    XCTAssertEqual(
      buildWorkStreamGroupBuckets(
        sessions: [failBusy], allSessions: [failBusy, nestedAsk],
        chatSummaries: [:], archivedSessionIds: [], foldBusyLanes: true, now: now
      ).first?.shelf,
      .active
    )

    // Unfiltered stability during search: filtering to ONLY the running member must
    // NOT teleport a holdout group into Working, and filtering to ONLY a settled
    // member of a mixed group must NOT drop it into Settled.
    let searchFilteredHoldout = buildWorkStreamGroupBuckets(
      sessions: [holdoutBusy],
      allSessions: [holdoutBusy, holdoutNeeds],
      chatSummaries: [:],
      archivedSessionIds: [],
      foldBusyLanes: true,
      now: now
    )
    XCTAssertEqual(searchFilteredHoldout.first?.shelf, .active)

    let mixedLive = makeGroupSession(
      id: "mx-live", laneId: laneA.id, laneName: laneA.name, group: holdoutGroup,
      status: "running", runtimeState: "idle"
    )
    let mixedSettled = makeGroupSession(
      id: "mx-settled", laneId: laneA.id, laneName: laneA.name, group: holdoutGroup
    ) { $0.settledAt = "2026-12-09T11:00:00.000Z" }
    let searchFilteredMixed = buildWorkStreamGroupBuckets(
      sessions: [mixedSettled],
      allSessions: [mixedLive, mixedSettled],
      chatSummaries: [:],
      archivedSessionIds: [],
      foldBusyLanes: true,
      now: now
    )
    XCTAssertEqual(searchFilteredMixed.first?.shelf, .active)
  }

  func testWorkStreamGroupSortStabilityAcrossActivityTicksAndKeepingPlaces() {
    let now = workParsedDate("2026-12-09T12:00:00.000Z")!
    let lane1 = makeLane(id: "lane-1", name: "Lane 1")
    let lane2 = makeLane(id: "lane-2", name: "Lane 2")
    let lanePin = makeLane(id: "lane-pin", name: "Lane Pin")

    let sprint2 = SessionWorkGroup(id: createSessionWorkGroupId("Sprint 2"), name: "Sprint 2")
    let sprint10 = SessionWorkGroup(id: createSessionWorkGroupId("Sprint 10"), name: "Sprint 10")
    let pinnedGrp = SessionWorkGroup(id: createSessionWorkGroupId("Alpha Pinned"), name: "Alpha Pinned")

    // Sprint 10 was created newer than Sprint 2, even when Sprint 2 gets a newer lastActivityAt tick.
    let s10a = makeGroupSession(
      id: "s10-older", laneId: lane1.id, laneName: lane1.name, group: sprint10,
      status: "running", runtimeState: "running",
      startedAt: "2026-12-09T10:30:00.000Z", lastActivityAt: "2026-12-09T10:35:00.000Z", pinned: true
    )
    let s10b = makeGroupSession(
      id: "s10-newer", laneId: lane1.id, laneName: lane1.name, group: sprint10,
      status: "running", runtimeState: "running",
      startedAt: "2026-12-09T11:00:00.000Z", lastActivityAt: "2026-12-09T11:05:00.000Z"
    )
    let s2OldTick = makeGroupSession(
      id: "s2-a", laneId: lane2.id, laneName: lane2.name, group: sprint2,
      status: "running", runtimeState: "running",
      startedAt: "2026-12-09T09:00:00.000Z", lastActivityAt: "2026-12-09T09:05:00.000Z"
    )
    var s2NewTick = s2OldTick
    s2NewTick.lastActivityAt = "2026-12-09T11:59:59.000Z"
    let sPin = makeGroupSession(
      id: "sp-1", laneId: lanePin.id, laneName: lanePin.name, group: pinnedGrp,
      status: "running", runtimeState: "running",
      startedAt: "2026-12-09T08:00:00.000Z", lastActivityAt: "2026-12-09T08:05:00.000Z"
    )

    let beforeTick = buildWorkStreamGroupBuckets(
      sessions: [s2OldTick, s10b, s10a, sPin],
      chatSummaries: [:], archivedSessionIds: [],
      pinnedLaneIds: [lanePin.id], sortMode: .created, now: now
    )
    let afterTick = buildWorkStreamGroupBuckets(
      sessions: [s2NewTick, s10a, s10b, sPin],
      chatSummaries: [:], archivedSessionIds: [],
      pinnedLaneIds: [lanePin.id], sortMode: .created, now: now
    )
    // Pinned lane group leads, then newest creation anchor desc — immune to lastActivityAt ticks.
    XCTAssertEqual(beforeTick.map(\.group.name), ["Alpha Pinned", "Sprint 10", "Sprint 2"])
    XCTAssertEqual(afterTick.map(\.group.name), ["Alpha Pinned", "Sprint 10", "Sprint 2"])
    // Inside a cluster, pinned chat leads before startedAt desc, regardless of input order.
    XCTAssertEqual(beforeTick[1].laneClusters.first?.sessions.map(\.id), ["s10-older", "s10-newer"])
    XCTAssertEqual(afterTick[1].laneClusters.first?.sessions.map(\.id), ["s10-older", "s10-newer"])

    // `.name` sorts naturally (Sprint 2 before Sprint 10); `.activity` uses latestActivityAt desc.
    let byName = buildWorkStreamGroupBuckets(
      sessions: [s2NewTick, s10b, sPin],
      chatSummaries: [:], archivedSessionIds: [],
      pinnedLaneIds: [], sortMode: .name, now: now
    )
    XCTAssertEqual(byName.map(\.group.name), ["Alpha Pinned", "Sprint 2", "Sprint 10"])

    let byActivity = buildWorkStreamGroupBuckets(
      sessions: [s2NewTick, s10b, sPin],
      chatSummaries: [:], archivedSessionIds: [],
      pinnedLaneIds: [], sortMode: .activity, now: now
    )
    XCTAssertEqual(byActivity.map(\.group.name), ["Sprint 2", "Sprint 10", "Alpha Pinned"])

    // Shelf change updates renderSignature + placesSignature, and keepingPlaces holds the old shelf.
    let activePres = buildWorkRootSessionPresentation(
      sessions: [s2OldTick], optimisticSessions: [:], chatSummaries: [:], archivedSessionIds: [],
      selectedStatus: .all, selectedLaneId: "all", searchText: "", organization: .byLane,
      orderedLanes: [lane2], foldBusyLanes: false, now: now
    )
    let workingPres = buildWorkRootSessionPresentation(
      sessions: [s2OldTick], optimisticSessions: [:], chatSummaries: [:], archivedSessionIds: [],
      selectedStatus: .all, selectedLaneId: "all", searchText: "", organization: .byLane,
      orderedLanes: [lane2], foldBusyLanes: true, now: now
    )
    XCTAssertNotEqual(activePres, workingPres)
    XCTAssertFalse(activePres.hasSamePlaces(as: workingPres))
    let kept = workingPres.keepingPlaces(of: activePres)
    XCTAssertTrue(kept.hasSamePlaces(as: activePres))
    XCTAssertEqual(kept.workStreamGroups.first?.shelf, .active)
  }
}

private final class LockedIntBox: @unchecked Sendable {
  private let lock = NSLock()
  private var storage = 0
  var value: Int {
    lock.lock(); defer { lock.unlock() }
    return storage
  }
  func increment() {
    lock.lock(); defer { lock.unlock() }
    storage += 1
  }
}

private final class ConcurrencyTracker: @unchecked Sendable {
  private let lock = NSLock()
  private var inFlight = 0
  private var peak = 0
  private var seen: Set<String> = []
  var peakInFlight: Int {
    lock.lock(); defer { lock.unlock() }
    return peak
  }
  var uniqueFetches: Int {
    lock.lock(); defer { lock.unlock() }
    return seen.count
  }
  func enter(_ id: String) {
    lock.lock(); defer { lock.unlock() }
    seen.insert(id)
    inFlight += 1
    if inFlight > peak { peak = inFlight }
  }
  func exit() {
    lock.lock(); defer { lock.unlock() }
    inFlight -= 1
  }
}
