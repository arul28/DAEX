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

  // MARK: - Workstream Group Cross-Device & Shelf Visibility Contracts

  func testWorkStreamGroupCrossDeviceFocusAndShelfVisibilityContracts() {
    let now = workParsedDate("2026-12-09T12:00:00.000Z")!
    let laneA = makeLane(id: "lane-a", name: "Alpha")
    let lanePr = makeLane(id: "lane-pr", name: "Pending PR")
    let remoteLaneId = "fleet|mac2|lane-b"

    func groupChat(
      _ id: String,
      laneId: String = laneA.id,
      title: String? = nil,
      group: SessionWorkGroup? = nil,
      status: String = "running",
      runtimeState: String = "idle",
      pinned: Bool = false,
      configure: (inout TerminalSessionSummary) -> Void = { _ in }
    ) -> TerminalSessionSummary {
      var session = makeSession(
        id: id,
        laneId: laneId,
        title: title ?? id,
        status: status,
        runtimeState: runtimeState
      )
      session.toolType = "claude-chat"
      session.chatSessionId = nil
      session.pinned = pinned
      session.workGroup = group
      configure(&session)
      return session
    }

    let remoteGroup = SessionWorkGroup(id: createSessionWorkGroupId("Remote Coord"), name: "Remote Coord")
    let prGroup = SessionWorkGroup(id: createSessionWorkGroupId("PR Resting"), name: "PR Resting")
    let pinnedGroup = SessionWorkGroup(id: createSessionWorkGroupId("Pinned Settled"), name: "Pinned Settled")
    let quietGroup = SessionWorkGroup(id: createSessionWorkGroupId("Quiet Majority"), name: "Quiet Majority")
    let archivedGroup = SessionWorkGroup(id: createSessionWorkGroupId("Archived Group"), name: "Archived Group")

    // 1. Cross-machine `remote:<device>:<chat>` busy subagent folds resting coordinator into Working without awaitingOwnWorkAt.
    let coord = groupChat("coord-1", group: remoteGroup)
    let remoteChild = groupChat("remote-child", laneId: remoteLaneId, runtimeState: "running") {
      $0.spawnKind = .subagent
      $0.orchestrationParentSessionId = "remote:mac1:\(coord.id)"
    }

    // 2. Resting chat on a lane with a pending-CI PR does NOT fold its group into Working.
    let prResting = groupChat("pr-rest", laneId: lanePr.id, group: prGroup)
    let pendingPr = PullRequestListItem(
      id: "pr-1", laneId: lanePr.id, laneName: lanePr.name, projectId: "proj-1",
      repoOwner: "arul", repoName: "ade", githubPrNumber: 42,
      githubUrl: "https://github.com/arul/ade/pull/42", title: "Pending CI",
      state: "open", baseBranch: lanePr.baseRef, headBranch: lanePr.branchRef,
      checksStatus: "pending", reviewStatus: "none", additions: 1, deletions: 0,
      lastSyncedAt: nil, createdAt: "2026-12-09T10:00:00.000Z", updatedAt: "2026-12-09T11:00:00.000Z",
      adeKind: "single", linkedGroupId: nil, linkedGroupType: nil, linkedGroupName: nil,
      linkedGroupPosition: nil, linkedGroupCount: 0, workflowDisplayState: nil, cleanupState: nil
    )
    XCTAssertEqual(workLaneWaitingReasonByLaneId(lanes: [lanePr], pullRequests: [pendingPr])[lanePr.id], .ci)

    // 3. Pinned settled chat stays live in Active instead of moving to Settled.
    let pinnedSettled = groupChat("pin-settled", group: pinnedGroup, pinned: true) {
      $0.settledAt = "2026-12-09T11:00:00.000Z"
    }

    // 4. Unfiltered dominant quiet shelf (2 settled > 1 snoozed) stays Settled even when search matches only the snoozed row.
    let st1 = groupChat("st-1", group: quietGroup) { $0.settledAt = "2026-12-09T11:00:00.000Z" }
    let st2 = groupChat("st-2", group: quietGroup) { $0.settledAt = "2026-12-09T11:05:00.000Z" }
    let sn1 = groupChat("sn-1", title: "needle-snooze", group: quietGroup) {
      $0.snoozedUntil = "2026-12-09T15:00:00.000Z"
      $0.snoozedAt = "2026-12-09T11:00:00.000Z"
    }

    // 4b. An idle Lead of that group sits on the Leads shelf, so it must not wake the group up, also while search hides it.
    let quietLead = groupChat("quiet-lead", group: quietGroup) {
      $0.lead = createDefaultLeadConfig(seed: "quiet-lead", promotedAt: "2026-12-09T09:00:00Z")
    }

    // 4c. A search that hides a lane's newest chat keeps the lane's place inside its group.
    let orderGroup = SessionWorkGroup(id: createSessionWorkGroupId("Lane Order"), name: "Lane Order")
    let orderNewest = groupChat("order-a-new", group: orderGroup) { $0.startedAt = "2026-12-09T11:00:00.000Z" }
    let orderOldest = groupChat("order-a-old", title: "needle-snooze a", group: orderGroup) { $0.startedAt = "2026-12-09T09:00:00.000Z" }
    let orderMiddle = groupChat("order-b", laneId: lanePr.id, title: "needle-snooze b", group: orderGroup) { $0.startedAt = "2026-12-09T10:00:00.000Z" }

    // 5. Grouped archived chat stays visible in `.active` under `selectedStatus == .archived`.
    let archRow = groupChat("arch-1", group: archivedGroup) {
      $0.archivedAt = "2026-12-09T11:30:00.000Z"
      $0.settledAt = "2026-12-09T11:00:00.000Z"
    }

    let allRows = [coord, remoteChild, prResting, pinnedSettled, st1, st2, sn1, quietLead, orderNewest, orderOldest, orderMiddle, archRow]
    let mainPres = buildWorkRootSessionPresentation(
      sessions: allRows, optimisticSessions: [:], chatSummaries: [:],
      archivedSessionIds: [archRow.id], selectedStatus: .all, selectedLaneId: "all",
      searchText: "", organization: .byLane, orderedLanes: [laneA, lanePr],
      pullRequests: [pendingPr], foldBusyLanes: true, now: now
    )
    let bucketsByName = Dictionary(uniqueKeysWithValues: mainPres.workStreamGroups.map { ($0.group.name, $0) })
    XCTAssertEqual(bucketsByName["Remote Coord"]?.shelf, .working)
    XCTAssertEqual(bucketsByName["PR Resting"]?.shelf, .active)
    XCTAssertEqual(bucketsByName["Pinned Settled"]?.shelf, .active)
    XCTAssertEqual(bucketsByName["Pinned Settled"]?.liveMemberCount, 1)
    XCTAssertEqual(bucketsByName["Quiet Majority"]?.shelf, .settled)
    XCTAssertEqual(mainPres.leadSessions.map(\.id), ["quiet-lead"])
    XCTAssertEqual(bucketsByName["Quiet Majority"]?.members.contains { $0.id == "quiet-lead" }, false)
    XCTAssertEqual(bucketsByName["Quiet Majority"]?.allMemberIds.contains("quiet-lead"), true)

    let searchPres = buildWorkRootSessionPresentation(
      sessions: allRows, optimisticSessions: [:], chatSummaries: [:],
      archivedSessionIds: [archRow.id], selectedStatus: .all, selectedLaneId: "all",
      searchText: "needle-snooze", organization: .byLane, orderedLanes: [laneA, lanePr],
      pullRequests: [pendingPr], foldBusyLanes: true, now: now
    )
    let searchedQuiet = searchPres.workStreamGroups.first { $0.group.name == "Quiet Majority" }
    XCTAssertEqual(searchedQuiet?.shelf, .settled)
    XCTAssertEqual(searchedQuiet?.snoozedMembers.map(\.id), ["sn-1"])
    XCTAssertEqual(searchedQuiet?.displayCount, 1)
    XCTAssertEqual(bucketsByName["Lane Order"]?.laneClusters.map(\.laneId), [laneA.id, lanePr.id])
    let searchedOrder = searchPres.workStreamGroups.first { $0.group.name == "Lane Order" }
    XCTAssertEqual(searchedOrder?.laneClusters.map(\.laneId), [laneA.id, lanePr.id])
    XCTAssertEqual(searchedOrder?.members.map(\.id), ["order-a-old", "order-b"])

    let archivedPres = buildWorkRootSessionPresentation(
      sessions: allRows, optimisticSessions: [:], chatSummaries: [:],
      archivedSessionIds: [archRow.id], selectedStatus: .archived, selectedLaneId: "all",
      searchText: "", organization: .byLane, orderedLanes: [laneA, lanePr],
      foldBusyLanes: true, now: now
    )
    let archivedBucket = archivedPres.workStreamGroups.first { $0.group.name == "Archived Group" }
    XCTAssertEqual(archivedBucket?.shelf, .active)
    XCTAssertEqual(archivedBucket?.laneClusters.flatMap(\.sessions).map(\.id), ["arch-1"])
    XCTAssertFalse(archivedPres.sessionGroups.contains { $0.id == workSettledSectionId })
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
