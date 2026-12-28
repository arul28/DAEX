import XCTest
@testable import ADE

/// Mobile thread engine (units I2–I4): log merge, incremental fold, disk
/// persistence, overlays, registry eviction and routing. Numbered edge cases
/// refer to `.ade/plans/mobile-thread-engine.md` "Edge cases".
@MainActor
final class ChatThreadEngineTests: XCTestCase {
  func testPendingTranscriptFramesCannotResurrectAnOlderUpdate() throws {
    let first = WorkChatTranscriptRow(id: "a", kind: .entry(index: 0), revision: 1)
    let middle = WorkChatTranscriptRow(id: "b", kind: .entry(index: 1), revision: 1)
    let edit = WorkChatTranscriptRow(id: "b", kind: .entry(index: 1), revision: 2)
    let next = WorkChatTranscriptRow(id: "c", kind: .entry(index: 2), revision: 1)
    let tail = WorkChatTranscriptRow(id: "end", kind: .tail, revision: 1)
    let original = [first, middle, tail]
    var updates = WorkChatTranscriptUpdates()
    _ = updates.replace(with: original)
    XCTAssertTrue(updates.enqueue([first, edit, tail], content: 1, interaction: 1))
    XCTAssertFalse(updates.enqueue(original, content: 2, interaction: 3))
    let frame = try XCTUnwrap(updates.take())
    XCTAssertEqual(frame.rows, updates.lastRows)
    XCTAssertEqual(frame.content, 2)
    XCTAssertEqual(frame.interaction, 3)
    XCTAssertNil(updates.take())

    let change = updates.replace(with: [first, edit, next, tail])
    XCTAssertEqual(change.changed, ["b"])
    XCTAssertEqual(change.inserted, ["c"])
    XCTAssertEqual(change.before, tail.id)
    XCTAssertEqual(updates.orderedRowIds, ["a", "b", "c", "end"])
    XCTAssertEqual(updates.rowsById["b"], edit)
    let duplicate = updates.replace(with: [first, edit, next, middle, tail])
    XCTAssertFalse(duplicate.incremental)
    XCTAssertEqual(updates.lastRows, [first, edit, next, tail])
    XCTAssertEqual(updates.rowsById["b"], edit)
    XCTAssertTrue(updates.enqueue(original, content: 4, interaction: 5))
    updates.cancel()
    XCTAssertNil(updates.take())
  }

  // MARK: - Incremental fold == full rebuild (local-only gate)

  /// Replays the last 1,500 events of real transcripts through the engine, one
  /// live event at a time and in seeded random batches of 1–20, and after
  /// every step requires the engine's frame to equal a from-scratch
  /// `buildWorkChatTimelineSnapshot` + presentation over the frame's own
  /// transcript. Opt-in because it takes minutes: run it with
  /// `TEST_RUNNER_ADE_THREAD_EQUIVALENCE=1 xcodebuild test-without-building
  /// -only-testing:ADETests/ChatThreadEngineTests/testIncrementalFoldMatchesFullRebuildOnRealTranscripts`
  /// after any change to the fold or the timeline builders. Skips on machines
  /// without the transcript folder.
  func testIncrementalFoldMatchesFullRebuildOnRealTranscripts() async throws {
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["ADE_THREAD_EQUIVALENCE"] == "1",
      "set ADE_THREAD_EQUIVALENCE=1 to run the real-transcript equivalence gate"
    )
    let paths = chatThreadEquivalenceTranscriptPaths()
    try XCTSkipIf(paths.isEmpty, "no local transcripts")
    var stepsChecked = 0
    var summary: [String] = []
    for path in paths {
      let events = WorkChatScrollBenchLoader.load(path: path, limit: 2_000)
      guard events.count > 1 else { continue }
      let replayCount = min(1_500, events.count - 1)
      let base = Array(events.dropLast(replayCount))
      let replay = Array(events.suffix(replayCount))
      let name = (path as NSString).lastPathComponent
      var rng = ChatThreadSeededGenerator(seed: 0xC0FFEE)
      var batched: [[ChatThreadLiveEvent]] = []
      var cursor = 0
      while cursor < replay.count {
        let size = Int.random(in: 1...20, using: &rng)
        batched.append(Array(replay[cursor..<min(replay.count, cursor + size)]))
        cursor += size
      }
      for (mode, batches) in [("single", replay.map { [$0] }), ("batched", batched)] {
        let overlays = liveOverlays()
        let engine = ChatThreadEngine(
          key: ChatThreadKey(machineKey: "m", sessionId: base.first?.envelope.sessionId ?? "s", scope: .personal),
          store: nil
        )
        _ = await engine.setOverlays(overlays)
        await engine.ingest(.snapshot(ChatThreadSnapshotInput(
          sessionId: base.first?.envelope.sessionId ?? "s",
          events: base,
          hasOlderHistory: false,
          turnActive: true,
          hostSupportsChatLogV2: true
        )))
        var frame = await engine.flush()
        if let mismatch = chatThreadFrameMismatch(frame, overlays: overlays) {
          XCTFail("\(name) \(mode) snapshot: \(mismatch)")
          continue
        }
        stepsChecked += 1
        var failed = false
        var resumed = 0
        for (step, batch) in batches.enumerated() {
          await engine.ingest(.live(batch))
          frame = await engine.flush()
          if case .resumed = await engine.lastTimelinePass { resumed += 1 }
          if let mismatch = chatThreadFrameMismatch(frame, overlays: overlays) {
            let types = batch.map(\.envelope.event.typeName).joined(separator: ",")
            XCTFail("\(name) \(mode) step \(step) [\(types)]: \(mismatch)")
            failed = true
            break
          }
          stepsChecked += 1
        }
        summary.append("\(name.prefix(8)) \(mode) steps=\(batches.count) resumed=\(resumed)\(failed ? " FAILED" : "")")
      }
    }
    print("EQUIV transcripts=\(paths.count) steps=\(stepsChecked)\n" + summary.joined(separator: "\n"))
  }

  private var directory: URL!
  private let sessionId = "chat-1"

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("ChatThreadEngineTests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: directory)
  }

  // MARK: - Fixtures

  private var key: ChatThreadKey {
    ChatThreadKey(machineKey: "machine:mac-1", sessionId: sessionId, scope: .project("p1"))
  }

  private func makeStore() -> ChatLogStore {
    ChatLogStore(directoryURL: directory)
  }

  private func makeEngine(
    store: ChatLogStore? = nil,
    signals: SignalBox? = nil,
    key: ChatThreadKey? = nil
  ) -> ChatThreadEngine {
    let box = signals
    return ChatThreadEngine(key: key ?? self.key, store: store) { signal in
      box?.append(signal)
    }
  }

  private static let timestampFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  private func timestamp(_ offset: Int) -> String {
    Self.timestampFormatter.string(from: Date(timeIntervalSince1970: 1_790_000_000 + Double(offset)))
  }

  /// A wire envelope dictionary, decoded exactly the way SyncService does.
  private func event(
    _ sequence: Int?,
    _ body: [String: Any],
    at offset: Int? = nil,
    sequenceStart: Int? = nil
  ) -> ChatThreadLiveEvent {
    var dict: [String: Any] = [
      "sessionId": sessionId,
      "timestamp": timestamp(offset ?? sequence ?? 0),
      "event": body,
    ]
    if let sequence { dict["sequence"] = sequence }
    if let sequenceStart { dict["sequenceStart"] = sequenceStart }
    guard let decoded = chatThreadDecodeLiveEvent(dict) else {
      XCTFail("fixture failed to decode: \(body)")
      fatalError()
    }
    return decoded
  }

  private func user(_ sequence: Int?, _ text: String, turn: String? = nil, steerId: String? = nil, delivery: String? = nil, processed: Bool? = nil, at offset: Int? = nil) -> ChatThreadLiveEvent {
    var body: [String: Any] = ["type": "user_message", "text": text]
    if let turn { body["turnId"] = turn }
    if let steerId { body["steerId"] = steerId }
    if let delivery { body["deliveryState"] = delivery }
    if let processed { body["processed"] = processed }
    return event(sequence, body, at: offset)
  }

  private func text(_ sequence: Int?, _ text: String, item: String = "msg-1", turn: String = "turn-1", sequenceStart: Int? = nil, at offset: Int? = nil) -> ChatThreadLiveEvent {
    event(sequence, ["type": "text", "text": text, "itemId": item, "turnId": turn], at: offset, sequenceStart: sequenceStart)
  }

  private func status(_ sequence: Int?, _ turnStatus: String, turn: String = "turn-1") -> ChatThreadLiveEvent {
    event(sequence, ["type": "status", "turnStatus": turnStatus, "turnId": turn])
  }

  private func approval(_ sequence: Int, item: String, turn: String = "turn-1") -> ChatThreadLiveEvent {
    event(sequence, [
      "type": "approval_request",
      "itemId": item,
      "kind": "command",
      "description": "Run the migration",
      "turnId": turn,
    ])
  }

  private func snapshot(
    _ events: [ChatThreadLiveEvent],
    v2: Bool = true,
    generation: Int? = 1,
    resumed: Bool = false,
    resumeKind: String? = nil,
    gap: Bool = false,
    pinned: [ChatThreadLiveEvent] = [],
    pinnedAuthoritative: Bool = false,
    hasOlder: Bool? = false,
    tailStartOffset: Int? = nil
  ) -> ChatThreadIngest {
    .snapshot(ChatThreadSnapshotInput(
      sessionId: sessionId,
      events: events,
      pinnedEvents: pinned,
      pinnedEventsAuthoritative: pinnedAuthoritative,
      resumed: resumed,
      resumeKind: resumeKind,
      gap: gap,
      historyGeneration: v2 ? generation : nil,
      hasOlderHistory: hasOlder,
      tailStartOffset: tailStartOffset,
      cursorKind: tailStartOffset == nil ? nil : "byte",
      turnActive: nil,
      truncated: false,
      sessionFound: true,
      capturedAt: timestamp(0),
      hostSupportsChatLogV2: v2
    ))
  }

  private func messages(_ frame: ChatThreadFrame?) -> [WorkChatMessage] {
    (frame?.snapshot.timeline ?? []).compactMap { entry in
      if case .message(let message) = entry.payload { return message }
      return nil
    }
  }

  private func texts(_ frame: ChatThreadFrame?) -> [String] {
    messages(frame).map { "\($0.role):\($0.markdown)" }
  }

  private func storedSequences(_ store: ChatLogStore) async -> [Int] {
    await store.loadTail(key.logKey, maxEvents: 10_000, maxBytes: 100_000_000).events.map(\.sequence)
  }

  private func liveOverlays(status: String = "active") -> ChatThreadOverlays {
    var overlays = ChatThreadOverlays()
    overlays.sessionStatus = status
    overlays.summary.isLive = true
    overlays.summary.provider = "claude"
    return overlays
  }

  // MARK: - 1. Generation bump

  func testGenerationBumpDropsCacheAndResetsToNewHistory() async {
    let store = makeStore()
    let engine = makeEngine(store: store)
    await engine.ingest(snapshot([user(1, "old question"), text(2, "old answer")], generation: 1))
    _ = await engine.flush()

    // Splice repair on the host: generation 2, rewritten history.
    await engine.ingest(snapshot([user(1, "new question"), text(2, "new answer")], generation: 2))
    let frame = await engine.flush()

    XCTAssertEqual(texts(frame), ["user:new question", "assistant:new answer"])
    XCTAssertTrue(frame?.didResetHistory == true, "the rows this frame adds are not new messages")
    XCTAssertEqual(frame?.resumePoint, ChatThreadResumePoint(sinceSequence: 2, generation: 2))

    await engine.flushPersistence()
    let stored = await store.loadTail(key.logKey, maxEvents: 100, maxBytes: 1_000_000)
    XCTAssertEqual(stored.meta?.generation, 2)
    XCTAssertEqual(stored.events.map(\.sequence), [1, 2])
    let payloadText = String(decoding: stored.events[0].payload, as: UTF8.self)
    XCTAssertTrue(payloadText.contains("new question"))
  }

  // MARK: - 2. Brain restart, durable resume

  func testDurableResumeAfterBrainRestartKeepsCacheAndAppends() async {
    let store = makeStore()
    let engine = makeEngine(store: store)
    await engine.ingest(snapshot([user(1, "hi", turn: "t1"), text(2, "hello", turn: "t1"), text(3, " there", turn: "t1")], generation: 7))
    _ = await engine.flush()

    // The brain restarted: the transport watermark is gone, the durable one is not.
    let resume = await engine.resumePoint
    XCTAssertEqual(resume, ChatThreadResumePoint(sinceSequence: 3, generation: 7))
    let fields = chatThreadSubscribeResumeFields(
      hostSupportsChatLogV2: true,
      includeResume: true,
      resumePoint: resume,
      legacySinceSeq: nil
    )
    XCTAssertEqual(fields["sinceSequence"] as? Int, 3)
    XCTAssertEqual(fields["generation"] as? Int, 7)
    XCTAssertEqual(fields["chatLogV2"] as? Bool, true)
    XCTAssertNil(fields["sinceSeq"])

    // Ack resumed by sequence; missed events follow on the live stream.
    await engine.ingest(snapshot([], generation: 7, resumed: true, resumeKind: "sequence"))
    await engine.ingest(.live([user(4, "next", turn: "t2"), text(5, "sure", item: "msg-2", turn: "t2")]))
    let frame = await engine.flush()

    XCTAssertEqual(texts(frame), ["user:hi", "assistant:hello there", "user:next", "assistant:sure"])
    await engine.flushPersistence()
    let sequences = await storedSequences(store)
    XCTAssertEqual(sequences, [1, 2, 3, 4, 5])
  }

  // MARK: - 3. Gap larger than the resume cap

  func testGapSnapshotDropsCachedRowsBelowIt() async {
    let store = makeStore()
    await store.append(key.logKey, events: [user(1, "ancient"), text(2, "ancient answer")].map(stored), generation: 1)
    await store.flush()

    let engine = makeEngine(store: store)
    await engine.loadCache()
    let disk = await engine.flush()
    XCTAssertEqual(disk?.cacheOrigin, .disk)
    XCTAssertEqual(texts(disk), ["user:ancient", "assistant:ancient answer"])

    await engine.ingest(snapshot([user(50, "recent"), text(51, "recent answer", item: "msg-9")], generation: 1, gap: true))
    let frame = await engine.flush()

    XCTAssertEqual(texts(frame), ["user:recent", "assistant:recent answer"])
    await engine.flushPersistence()
    let sequences = await storedSequences(store)
    XCTAssertEqual(sequences, [50, 51])
  }

  func testEmptySnapshotKeepsCachedRowsUnlessHistoryWasReset() async {
    let store = makeStore()
    await store.append(key.logKey, events: [user(1, "kept"), text(2, "kept answer")].map(stored), generation: 1)
    await store.flush()
    let engine = makeEngine(store: store)
    await engine.loadCache()
    _ = await engine.flush()

    // A host that could not fit its tail (one event over the size cap) sends
    // an empty gap snapshot of the same history: the thread must not blank.
    await engine.ingest(snapshot([], generation: 1, gap: true))
    _ = await engine.flush()
    let kept = await engine.currentFrame
    XCTAssertEqual(texts(kept), ["user:kept", "assistant:kept answer"])
    await engine.flushPersistence()
    let storedAfterEmpty = await storedSequences(store)
    XCTAssertEqual(storedAfterEmpty, [1, 2])

    // A new history generation (the chat was cleared) still empties it.
    await engine.ingest(snapshot([], generation: 2))
    _ = await engine.flush()
    let cleared = await engine.currentFrame
    XCTAssertEqual(texts(cleared), [])
  }

  func testHoleBetweenCacheAndSnapshotIsTreatedAsGap() async {
    let engine = makeEngine()
    await engine.ingest(.cached(meta: nil, events: [user(1, "cached"), text(2, "cached answer")].map(stored)))
    // No gap flag, but sequences 3...49 are missing: never show 1–2 above 50.
    await engine.ingest(snapshot([user(50, "recent")], generation: nil))
    let frame = await engine.flush()
    XCTAssertEqual(texts(frame), ["user:recent"])
  }

  // MARK: - 5. Unsequenced live events

  func testUnsequencedLiveEventsFoldButAreNeverCached() async {
    let store = makeStore()
    let engine = makeEngine(store: store)
    await engine.ingest(snapshot([user(1, "go")], generation: 1))
    await engine.ingest(.live([
      event(nil, ["type": "api_retry", "attempt": 1], at: 2),
      event(nil, ["type": "session_meta_updated", "title": "Renamed"], at: 3),
    ]))
    let frame = await engine.flush()

    XCTAssertEqual(frame?.transcript.filter { $0.sequence == nil }.count, 2, "folded live")
    await engine.flushPersistence()
    let sequences = await storedSequences(store)
    XCTAssertEqual(sequences, [1], "unsequenced rows are never stored")
  }

  /// The phone's copy goes at once, but the rows on screen stay until the
  /// replacement is here: a blank thread in between is a flash and a lost place.
  func testHistoryInvalidatedDropsTheCopyAndSwapsTheRowsWithTheReplacement() async {
    let store = makeStore()
    let signals = SignalBox()
    let engine = makeEngine(store: store, signals: signals)
    await engine.ingest(snapshot([user(1, "go"), text(2, "ok")], generation: 1))
    _ = await engine.flush()

    await engine.ingest(.live([event(nil, ["type": "session_meta_updated", "historyInvalidated": true], at: 3)]))
    let frame = await engine.flush()

    XCTAssertTrue(signals.needsSnapshotCount >= 1)
    XCTAssertEqual(texts(frame), ["user:go", "assistant:ok"])
    XCTAssertNotEqual(frame?.didResetHistory, true)
    let resumePoint = await engine.resumePoint
    XCTAssertNil(resumePoint, "nothing resumes from the kept rows")
    await engine.flushPersistence()
    let sequences = await storedSequences(store)
    XCTAssertEqual(sequences, [])

    await engine.ingest(snapshot([user(1, "go again"), text(2, "rewritten")], generation: 2))
    let replaced = await engine.flush()
    XCTAssertEqual(texts(replaced), ["user:go again", "assistant:rewritten"])
    XCTAssertEqual(replaced?.didResetHistory, true)
  }

  // MARK: - 6. Steers, resolutions, retractions

  func testUserMessageResolutionAttachesToItsMessage() async {
    let engine = makeEngine()
    await engine.ingest(snapshot([
      user(1, "unprocessed ask", turn: "t1", steerId: "s2", delivery: "delivered", processed: false),
      event(2, [
        "type": "user_message_resolution",
        "steerId": "s2",
        "action": "dismiss",
        "state": "dismissed",
        "resolvedAt": timestamp(2),
      ]),
    ]))
    let frame = await engine.flush()
    let message = messages(frame).first { $0.markdown == "unprocessed ask" }
    XCTAssertEqual(message?.unprocessedResolution?.action, "dismiss")
  }

  func testTranscriptRetractionRemovesTheAssistantMessage() async {
    let engine = makeEngine()
    await engine.ingest(snapshot([user(1, "q"), text(2, "draft answer", item: "msg-a")]))
    _ = await engine.flush()
    await engine.ingest(.live([event(3, ["type": "transcript_retraction", "messageIds": ["msg-a"]])]))
    let frame = await engine.flush()
    XCTAssertEqual(texts(frame), ["user:q"])
  }

  // MARK: - 7. Pinned approval older than the window

  func testPinnedApprovalOutsideTheWindowIsStillPending() async {
    let engine = makeEngine()
    await engine.ingest(snapshot(
      [user(100, "later", turn: "turn-1"), text(101, "still waiting", turn: "turn-1")],
      pinned: [approval(5, item: "approval-1")],
      hasOlder: true
    ))
    let frame = await engine.flush()
    XCTAssertEqual(frame?.pendingInputs.map(\.itemId), ["approval-1"])
    // Older paging must start from the contiguous tail window floor (100),
    // never from the pinned approval's much older sequence (5), or rows 6..99
    // would be skipped.
    let olderRequest = await engine.beginOlderHostRequest()
    XCTAssertEqual(olderRequest, .request(.beforeSequence(100)))
    // Once paging reaches the pinned approval, it stays open once without duplicating.
    await engine.ingest(.olderPage(ChatThreadOlderPageInput(
      sessionId: sessionId,
      events: [approval(5, item: "approval-1"), text(99, "earlier", item: "msg-0", turn: "turn-1")],
      hasMore: false,
      startOffset: 0,
      historyGeneration: 1,
      sessionFound: true,
      unavailable: false,
      failureMessage: nil
    )))
    let pagedFrame = await engine.flush()
    XCTAssertEqual(pagedFrame?.pendingInputs.map(\.itemId), ["approval-1"])
  }

  func testSequenceResumeFromCachedLogRestoresPinnedApprovalWithoutHole() async {
    let store = makeStore()
    // First visit receives a truncated snapshot with an older pinned card.
    // The pinned card stays in memory so ChatLogStore holds only [100, 101].
    let first = makeEngine(store: store)
    await first.ingest(snapshot(
      [user(100, "later", turn: "turn-1"), text(101, "still waiting", turn: "turn-1")],
      generation: 1,
      pinned: [approval(5, item: "approval-1")],
      hasOlder: true
    ))
    _ = await first.flush()
    await first.flushPersistence()
    let persisted = await storedSequences(store)
    XCTAssertEqual(persisted, [100, 101])

    // App relaunches / thread reopens from disk and resumes by sequence.
    // The resumed ack carries pinnedEvents for pre-window open cards.
    let reopened = makeEngine(store: store)
    await reopened.loadCache()
    let cachedFrame = await reopened.flush()
    XCTAssertEqual(cachedFrame?.cacheOrigin, .disk)

    await reopened.ingest(snapshot(
      [],
      generation: 1,
      resumed: true,
      resumeKind: "sequence",
      pinned: [approval(5, item: "approval-1")],
      hasOlder: nil
    ))
    let resumedFrame = await reopened.flush()
    XCTAssertEqual(resumedFrame?.pendingInputs.map(\.itemId), ["approval-1"])
    let olderRequest = await reopened.beginOlderHostRequest()
    XCTAssertEqual(olderRequest, .request(.beforeSequence(100)))
    await reopened.flushPersistence()
    let persistedAfter = await storedSequences(store)
    XCTAssertEqual(persistedAfter, [100, 101])
  }

  func testOldReceiptlessQuestionSweptWhenLaterTurnStartsUnlessHostClaimsIt() async {
    let engine = makeEngine()
    let oldQuestion = event(1, [
      "type": "approval_request",
      "itemId": "old-q-1",
      "kind": "tool_call",
      "requestKind": "structured_question",
      "description": "Which route?",
      "turnId": "turn-1",
      "detail": [
        "request": [
          "requestId": "old-q-1",
          "itemId": "old-q-1",
          "source": "claude",
          "kind": "question",
          "blocking": true,
          "turnId": "turn-1",
          "questions": [
            ["id": "q1", "question": "Which route?"],
          ],
        ],
      ],
    ])
    await engine.ingest(snapshot([
      oldQuestion,
      event(2, ["type": "done", "status": "completed", "turnId": "turn-1"]),
      event(3, ["type": "status", "turnStatus": "started", "turnId": "claude-idle-1", "openPendingInputItemIds": ["old-q-1"]]),
      text(4, "Background idle work", turn: "claude-idle-1"),
    ]))
    let keptFrame = await engine.flush()
    XCTAssertEqual(keptFrame?.pendingInputs.map(\.itemId), ["old-q-1"])

    await engine.ingest(snapshot([
      oldQuestion,
      event(2, ["type": "done", "status": "completed", "turnId": "turn-1"]),
      status(3, "started", turn: "turn-2"),
      text(4, "Moving on in turn 2", turn: "turn-2"),
    ]))
    let frame = await engine.flush()
    XCTAssertEqual(frame?.pendingInputs.map(\.itemId), [])
    XCTAssertEqual(frame?.snapshot.pendingInputQueue.resolved(hostPendingInputItemId: "old-q-1").map(\.itemId), ["old-q-1"])
  }

  func testQuestionAnsweredByMessageStaysOpenAfterStoppedOrFailedTurn() async {
    for (metadata, status, open) in [
      (["responseMode": "message"], "interrupted", ["async-1"]),
      (["responseMode": "message"], "failed", ["async-1"]),
      // Codex steering waits on its turn, so it ends with it.
      ([:], "interrupted", []),
    ] as [([String: Any], String, [String])] {
      let engine = makeEngine()
      let question = event(1, [
        "type": "approval_request",
        "itemId": "async-1",
        "kind": "tool_call",
        "requestKind": "structured_question",
        "description": "Which route?",
        "turnId": "turn-1",
        "detail": [
          "request": [
            "requestId": "async-1",
            "itemId": "async-1",
            "source": "codex",
            "kind": "structured_question",
            "blocking": false,
            "turnId": "turn-1",
            "providerMetadata": metadata,
            "questions": [
              ["id": "0", "question": "Which route?"],
            ],
          ],
        ],
      ])
      await engine.ingest(snapshot([question, event(2, ["type": "done", "status": status, "turnId": "turn-1"])]))
      let frame = await engine.flush()
      XCTAssertEqual(frame?.pendingInputs.map(\.itemId), open)
      XCTAssertEqual(frame?.snapshot.pendingInputQueue.resolved(hostPendingInputItemId: nil).map(\.itemId), open)
    }
  }

  func testMirroredSubagentCardSurvivesParentTurnStartAndAuthoritativeResumeReplacesStalePinned() async {
    let engine = makeEngine()
    let mirroredCard = event(1, [
      "type": "approval_request",
      "itemId": "mirrored-child-1",
      "kind": "tool_call",
      "requestKind": "structured_question",
      "description": "Pick an option",
      "detail": [
        "request": [
          "requestId": "mirrored-child-1",
          "itemId": "mirrored-child-1",
          "source": "claude",
          "kind": "question",
          "blocking": true,
          "subagent": [
            "key": "child-session-1",
            "name": "Worker",
            "background": true,
          ],
          "questions": [
            ["id": "q1", "question": "Pick an option"],
          ],
        ],
      ],
    ])
    await engine.ingest(snapshot([
      mirroredCard,
      status(2, "started", turn: "scout-turn-2"),
      text(3, "Scout started a new turn", turn: "scout-turn-2"),
    ]))
    let frame = await engine.flush()
    XCTAssertEqual(frame?.pendingInputs.map(\.itemId), ["mirrored-child-1"])

    // Authoritative empty pinnedEvents on sequence resume clears BOTH a stale
    // pre-window pinned card AND a stale unsequenced mirrored child card that
    // arrived via snapshot events and was answered while offline.
    let childBody: [String: Any] = [
      "type": "approval_request",
      "itemId": "unsequenced-mirrored-offline",
      "kind": "tool_call",
      "requestKind": "structured_question",
      "description": "Child question",
    ]
    await engine.ingest(snapshot(
      [user(100, "later", turn: "turn-3"), event(nil, childBody, at: 101)],
      generation: 1,
      pinned: [approval(5, item: "answered-offline")],
      hasOlder: true
    ))
    let withPinned = await engine.flush()
    XCTAssertEqual(
      Set(withPinned?.pendingInputs.map(\.itemId) ?? []),
      Set(["answered-offline", "unsequenced-mirrored-offline"])
    )

    let id = "unsequenced-mirrored-offline"
    let occurrence = withPinned?.snapshot.pendingInputQueue.occurrenceByItemId[id]
    XCTAssertNotNil(occurrence)
    await engine.ingest(snapshot(
      [], resumed: true, resumeKind: "sequence",
      pinned: [approval(5, item: "answered-offline"), event(nil, childBody, at: 105)],
      pinnedAuthoritative: true, hasOlder: nil
    ))
    let reconnected = await engine.flush()
    XCTAssertEqual(reconnected?.snapshot.pendingInputQueue.occurrenceByItemId[id], occurrence)

    await engine.ingest(snapshot(
      [],
      generation: 1,
      resumed: true,
      resumeKind: "sequence",
      pinned: [],
      pinnedAuthoritative: true,
      hasOlder: nil
    ))
    let afterResume = await engine.flush()
    XCTAssertEqual(afterResume?.pendingInputs.map(\.itemId), [])
  }

  func testBatchedReissueIsVisibleAndOldCompletionCannotClearItsDraft() async throws {
    let id = UUID().uuidString
    let ask: [String: Any] = [
      "type": "approval_request", "itemId": id, "kind": "tool_call",
      "requestKind": "structured_question", "description": "Pick",
      "detail": ["request": ["kind": "structured_question", "questions": [["id": "q", "question": "Pick"]]]],
    ]
    for boundary in [
      event(2, ["type": "pending_input_resolved", "itemId": id, "resolution": "accepted"]),
      toolResult(2, item: id),
      status(2, "started", turn: "turn-2"),
      event(nil, ["type": "done", "turnId": "turn-1", "status": "failed"], at: 2),
    ] {
      let engine = makeEngine()
      let sequenced = boundary.envelope.sequence != nil
      await engine.ingest(snapshot([event(sequenced ? 1 : nil, ask, at: 1)]))
      let original = await engine.flush()
      XCTAssertEqual(original?.pendingInputs.map(\.itemId), [id])
      let first = try XCTUnwrap(original?.snapshot.pendingInputQueue.occurrenceByItemId[id])
      var overlays = liveOverlays()
      overlays.answeredOccurrenceByItemId[id] = first
      _ = await engine.setOverlays(overlays)
      let hidden = await engine.flush()
      XCTAssertEqual(hidden?.pendingInputs, [])
      await engine.ingest(.live([boundary, event(sequenced ? 3 : nil, ask, at: 3)]))
      let reopened = await engine.flush()
      XCTAssertEqual(reopened?.pendingInputs.map(\.itemId), [id])
      let second = try XCTUnwrap(reopened?.snapshot.pendingInputQueue.occurrenceByItemId[id])
      XCTAssertNotEqual(second, first)

      let draft = WorkQuestionDraftStore.Snapshot(freeform: ["q": "No"])
      defer {
        WorkQuestionDraftStore.clear(id, occurrence: first)
        WorkQuestionDraftStore.clear(id, occurrence: second)
      }
      WorkQuestionDraftStore.save(draft, for: id, occurrence: first)
      XCTAssertEqual(WorkQuestionDraftStore.load(id, occurrence: first), draft)
      XCTAssertNil(WorkQuestionDraftStore.load(id, occurrence: second))
      WorkQuestionDraftStore.save(draft, for: id, occurrence: second)
      WorkQuestionDraftStore.clear(id, occurrence: first)
      XCTAssertEqual(WorkQuestionDraftStore.load(id, occurrence: second), draft)
    }
  }

  // MARK: - 8. Resolution for an approval not in the window

  func testResolutionForUnknownApprovalIsHarmless() async {
    let engine = makeEngine()
    await engine.ingest(snapshot([
      user(1, "q"),
      event(2, ["type": "pending_input_resolved", "itemId": "ghost", "resolution": "accepted"]),
      text(3, "done"),
    ]))
    let frame = await engine.flush()
    XCTAssertEqual(frame?.pendingInputs.count, 0)
    XCTAssertEqual(texts(frame), ["user:q", "assistant:done"])
  }

  // MARK: - 10. Subagent child whose parent arrived in an earlier delta

  func testSubagentChildFromLaterDeltaIsFiltered() async {
    let engine = makeEngine()
    await engine.ingest(snapshot([user(1, "spawn one")]))
    await engine.ingest(.live([
      event(2, ["type": "tool_call", "tool": "Task", "args": [:], "itemId": "tool-parent", "turnId": "turn-1"]),
      event(3, ["type": "subagent_started", "taskId": "task-1", "parentToolUseId": "tool-parent", "description": "look around", "turnId": "turn-1"]),
    ]))
    _ = await engine.flush()

    await engine.ingest(.live([
      event(4, ["type": "tool_call", "tool": "Read", "args": [:], "itemId": "child-1", "parentItemId": "tool-parent", "turnId": "turn-1"]),
      event(5, ["type": "tool_result", "tool": "Read", "result": "x", "itemId": "child-1", "turnId": "turn-1"]),
    ]))
    let frame = await engine.flush()

    let childRows = frame?.transcript.filter { envelope in
      switch envelope.event {
      case .toolCall(_, _, let itemId, _, _), .toolResult(_, _, let itemId, _, _, _, _, _):
        return itemId == "child-1"
      default:
        return false
      }
    } ?? []
    XCTAssertTrue(childRows.isEmpty)
  }

  func testSubagentChildBeforeItsParentIsFilteredRetroactively() async {
    let engine = makeEngine()
    await engine.ingest(snapshot([user(1, "spawn")]))
    await engine.ingest(.live([
      event(2, ["type": "tool_call", "tool": "Read", "args": [:], "itemId": "child-2", "parentItemId": "tool-p2", "turnId": "turn-1"]),
    ]))
    _ = await engine.flush()
    await engine.ingest(.live([
      event(3, ["type": "subagent_started", "taskId": "task-2", "parentToolUseId": "tool-p2", "description": "d", "turnId": "turn-1"]),
    ]))
    let frame = await engine.flush()
    let full = makeWorkChatTranscript(from: [user(1, "spawn"), event(2, ["type": "tool_call", "tool": "Read", "args": [:], "itemId": "child-2", "parentItemId": "tool-p2", "turnId": "turn-1"]), event(3, ["type": "subagent_started", "taskId": "task-2", "parentToolUseId": "tool-p2", "description": "d", "turnId": "turn-1"])].map(\.envelope))
    XCTAssertEqual(frame?.transcript.count, full.count, "incremental filter matches the whole-window builder")
  }

  // MARK: - 12. Duplicate delivery

  func testDuplicateDeliveryAddsNoRows() async {
    let store = makeStore()
    let engine = makeEngine(store: store)
    let events = [user(1, "q"), text(2, "answer")]
    await engine.ingest(snapshot(events))
    let first = await engine.flush()
    await engine.ingest(.live(events))
    await engine.ingest(.live([text(2, "answer")]))
    let frame = await engine.flush()
    XCTAssertEqual(texts(frame), texts(first))
    XCTAssertEqual(texts(frame), ["user:q", "assistant:answer"])
    await engine.flushPersistence()
    let sequences = await storedSequences(store)
    XCTAssertEqual(sequences, [1, 2])
  }

  // MARK: - 13. Out-of-order arrival

  func testOutOfOrderArrivalIsOrderedBySequence() async {
    let engine = makeEngine()
    await engine.ingest(snapshot([user(1, "first", turn: "t1"), text(2, "a1", item: "m1", turn: "t1")]))
    _ = await engine.flush()
    await engine.ingest(.live([text(4, "a2", item: "m2", turn: "t2")]))
    await engine.ingest(.live([user(3, "second", turn: "t2")]))
    let frame = await engine.flush()
    XCTAssertEqual(texts(frame), ["user:first", "assistant:a1", "user:second", "assistant:a2"])
    XCTAssertEqual(frame?.resumePoint?.sinceSequence, 4)
  }

  // MARK: - 20. One thread per chat

  func testAChatIsOneThreadWhereverItIsOpened() async throws {
    let registry = ChatThreadRegistry(store: nil)
    let work = ChatThreadKey(machineKey: "m", sessionId: sessionId, scope: .project("p1"))
    let hub = ChatThreadKey(machineKey: "m", sessionId: sessionId, scope: .crossProject(projectId: "p1", rootPath: "/p1"))
    XCTAssertEqual(work.logKey, hub.logKey)
    XCTAssertNotEqual(work, ChatThreadKey(machineKey: "other", sessionId: sessionId, scope: .project("p1")))
    let model = registry.model(for: work)
    XCTAssertTrue(model === registry.model(for: hub))

    registry.routeLive(user(1, "arrived through the hub"), key: hub)
    let deadline = Date().addingTimeInterval(3)
    var frame: ChatThreadFrame?
    while Date() < deadline {
      try await Task.sleep(nanoseconds: 20_000_000)
      frame = await model.engine.flush()
      if !texts(frame).isEmpty { break }
    }
    XCTAssertEqual(texts(frame), ["user:arrived through the hub"])
  }

  // MARK: - 22. Host without chatLogV2

  func testOldHostSnapshotMidTurnFetchesBoundaryPageBeforeShowing() async {
    let signals = SignalBox()
    let engine = makeEngine(signals: signals)
    await engine.ingest(snapshot(
      [text(10, "…middle of an answer"), text(11, " and the end")],
      v2: false,
      hasOlder: true,
      tailStartOffset: 5_000
    ))
    _ = await engine.flush()
    XCTAssertEqual(signals.boundaryPageCount, 1)
    XCTAssertEqual(signals.frameCount, 0, "no host frame until the boundary page lands")

    let request = await engine.beginOlderHostRequest()
    XCTAssertEqual(request, .request(.beforeOffset(5_000)))

    await engine.ingest(.olderPage(ChatThreadOlderPageInput(
      sessionId: sessionId,
      events: [user(9, "the question")],
      hasMore: false,
      startOffset: 0
    )))
    let frame = await engine.flush()
    XCTAssertGreaterThan(signals.frameCount, 0)
    XCTAssertEqual(texts(frame).first, "user:the question")

    let fields = chatThreadSubscribeResumeFields(
      hostSupportsChatLogV2: false,
      includeResume: true,
      resumePoint: ChatThreadResumePoint(sinceSequence: 11, generation: nil),
      legacySinceSeq: 42
    )
    XCTAssertEqual(fields["sinceSeq"] as? Int, 42)
    XCTAssertNil(fields["sinceSequence"])
    XCTAssertNil(fields["chatLogV2"])
  }

  func testBeginOlderHostRequestReportsExplicitDeferralReasons() async {
    let store = makeStore()
    // Seed a v2 disk-cached session with `hasOlder = true` and no byte cursor.
    let first = makeEngine(store: store)
    await first.ingest(snapshot([user(100, "tail", turn: "t1")], generation: 1, hasOlder: true))
    _ = await first.flush()
    await first.flushPersistence()

    // Reopening from disk before the host snapshot arrives defers with `.awaitingHostSnapshot`,
    // even if a live event lands first and flips `cacheOrigin` to `.mixed`.
    let reopened = makeEngine(store: store)
    await reopened.loadCache()
    _ = await reopened.flush()
    await reopened.ingest(.live([text(101, "live delta", turn: "t1")]))
    let mixedPreSnapshot = await reopened.flush()
    XCTAssertEqual(mixedPreSnapshot?.cacheOrigin, .mixed)
    XCTAssertEqual(mixedPreSnapshot?.hostSnapshotReceived, false)
    let awaiting = await reopened.beginOlderHostRequest()
    XCTAssertEqual(awaiting, .deferred(.awaitingHostSnapshot))

    // Once the live host snapshot lands, `hostSnapshotReceived` becomes true,
    // the first call reserves the page, and a concurrent second call reports `.alreadyLoading`.
    await reopened.ingest(snapshot([], generation: 1, resumed: true, resumeKind: "sequence", hasOlder: true))
    let postSnapshot = await reopened.flush()
    XCTAssertEqual(postSnapshot?.hostSnapshotReceived, true)
    let started = await reopened.beginOlderHostRequest()
    XCTAssertEqual(started, .request(.beforeSequence(100)))
    let concurrent = await reopened.beginOlderHostRequest()
    XCTAssertEqual(concurrent, .deferred(.alreadyLoading))

    // A live host snapshot reporting `hasOlder = true` with no sequence or byte
    // cursor reports `.noCursor`.
    let noCursorEngine = makeEngine()
    await noCursorEngine.ingest(snapshot([], v2: false, hasOlder: true, tailStartOffset: nil))
    _ = await noCursorEngine.flush()
    let missingCursor = await noCursorEngine.beginOlderHostRequest()
    XCTAssertEqual(missingCursor, .deferred(.noCursor))
  }

  // MARK: - Disk paging before host paging

  func testOlderHistoryPagesFromDiskBeforeTheHost() async {
    let store = makeStore()
    let rows = (1...20).map { user($0, "row \($0)", turn: "t\($0)") }
    await store.append(key.logKey, events: rows.map(stored), generation: 1)
    await store.flush()

    let engine = makeEngine(store: store)
    await engine.loadCache(firstSliceEvents: 5, fullEvents: 5)
    let first = await engine.flush()
    XCTAssertEqual(messages(first).count, 5)
    XCTAssertTrue(first?.hasOlderHistory == true)

    let added = await engine.loadOlderFromDisk(maxEvents: 10)
    XCTAssertEqual(added, 10)
    let frame = await engine.flush()
    XCTAssertEqual(messages(frame).count, 15)
  }

  /// A chat left up in its history opens on that row, although the row is past
  /// the first slice read from disk and past the newest page.
  func testAChatLeftInItsHistoryOpensWithThatRow() async throws {
    let store = makeStore()
    let rows = (1...120).map { (row: Int) in user(row, "row \(row)", turn: "t\(row)") }
    await store.append(key.logKey, events: rows.map(stored), generation: 1)
    await store.flush()
    let earlier = makeEngine(store: store)
    await earlier.loadCache()
    let shown = await earlier.flush()
    let left = try XCTUnwrap(shown?.snapshot.timeline.first { entry in
      if case .message(let message) = entry.payload { return message.markdown == "row 10" }
      return false
    })
    XCTAssertFalse(shown?.presentation.renderEntries.contains { $0.id == left.id } ?? true)

    let engine = makeEngine(store: store)
    await engine.loadCache(
      firstSliceEvents: 20,
      readerPlace: ChatReaderPlace(rowId: left.id, timestamp: left.timestamp, offsetFromTop: 120)
    )
    let first = await engine.flush()
    XCTAssertTrue(first?.presentation.renderEntries.contains { $0.id == left.id } ?? false)
  }

  // MARK: - Resumable timeline fold: fallbacks and cross-checkpoint references
  //
  // Every test asserts two things: the frame equals a from-scratch
  // `buildWorkChatTimelineSnapshot` + presentation over its own transcript,
  // and the fold took the path it should (resumed, one component refolded,
  // full, or delegated).

  private func toolCall(_ sequence: Int, item: String, tool: String = "Read", turn: String = "turn-1") -> ChatThreadLiveEvent {
    event(sequence, ["type": "tool_call", "tool": tool, "args": ["file_path": "/tmp/\(item)"], "itemId": item, "turnId": turn])
  }

  private func toolResult(_ sequence: Int, item: String, tool: String = "Read", turn: String = "turn-1") -> ChatThreadLiveEvent {
    event(sequence, ["type": "tool_result", "tool": tool, "result": "ok \(item)", "itemId": item, "turnId": turn, "status": "completed"])
  }

  /// Snapshot, fold once (the checkpoint lands), apply `live`, fold again.
  private func foldAfter(
    _ base: [ChatThreadLiveEvent],
    live: [[ChatThreadLiveEvent]],
    overlays: ChatThreadOverlays? = nil,
    file: StaticString = #filePath,
    line: UInt = #line
  ) async -> (engine: ChatThreadEngine, frame: ChatThreadFrame?, overlays: ChatThreadOverlays) {
    let overlays = overlays ?? liveOverlays()
    let engine = makeEngine()
    _ = await engine.setOverlays(overlays)
    await engine.ingest(snapshot(base))
    var frame = await engine.flush()
    XCTAssertNil(chatThreadFrameMismatch(frame, overlays: overlays), "base fold", file: file, line: line)
    for batch in live {
      await engine.ingest(.live(batch))
      frame = await engine.flush()
      if let mismatch = chatThreadFrameMismatch(frame, overlays: overlays) {
        XCTFail("frame differs from a full rebuild: \(mismatch)", file: file, line: line)
      }
    }
    return (engine, frame, overlays)
  }

  private func assertResumed(
    _ engine: ChatThreadEngine,
    refolded: [String] = [],
    file: StaticString = #filePath,
    line: UInt = #line
  ) async {
    let pass = await engine.lastTimelinePass
    guard case .resumed(_, let components) = pass else {
      return XCTFail("expected a resumed fold, got \(pass)", file: file, line: line)
    }
    XCTAssertEqual(components, refolded, file: file, line: line)
  }

  private func assertFullFold(_ engine: ChatThreadEngine, file: StaticString = #filePath, line: UInt = #line) async {
    let pass = await engine.lastTimelinePass
    guard case .full = pass else {
      return XCTFail("expected a full fold, got \(pass)", file: file, line: line)
    }
  }

  func testToolResultForACallBeforeTheCheckpointStaysExact() async {
    // The checkpoint moves past t1's call when msg-b arrives; the result
    // lands after it and still completes the earlier card.
    let result = await foldAfter(
      [user(1, "go"), text(2, "First.", item: "msg-a"), toolCall(3, item: "t1")],
      live: [[text(4, "Second.", item: "msg-b")], [toolResult(5, item: "t1")]]
    )
    await assertResumed(result.engine)
    XCTAssertEqual(result.frame?.snapshot.toolCards.first?.status, .completed)
  }

  func testLateDeltaForAnOlderMessageRefoldsFromZero() async {
    let result = await foldAfter(
      [user(1, "q"), text(2, "Hi", item: "msg-a"), toolCall(3, item: "t1"), toolResult(4, item: "t1"), text(5, "Next", item: "msg-b")],
      live: [[text(6, " there", item: "msg-a")]]
    )
    await assertFullFold(result.engine)
    XCTAssertEqual(texts(result.frame), ["user:q", "assistant:Hi there", "assistant:Next"])
  }

  func testOutOfOrderEnvelopeRefoldsFromZero() async {
    // Sequence 3 arriving after sequence 6: sequence-first ordering re-sorts
    // the transcript and forces a full fold from zero.
    let result = await foldAfter(
      [user(1, "q", at: 100), text(2, "a", item: "msg-a", at: 101), toolCall(5, item: "t1"), toolResult(6, item: "t1")],
      live: [[toolCall(3, item: "t0")]]
    )
    await assertFullFold(result.engine)
  }

  func testSecondSnapshotRefoldsFromZero() async {
    let engine = makeEngine()
    let overlays = liveOverlays()
    _ = await engine.setOverlays(overlays)
    await engine.ingest(snapshot([user(1, "q"), text(2, "a", item: "msg-a")]))
    _ = await engine.flush()
    await engine.ingest(snapshot([user(1, "q"), text(2, "a", item: "msg-a"), toolCall(3, item: "t1")]))
    let frame = await engine.flush()
    XCTAssertNil(chatThreadFrameMismatch(frame, overlays: overlays))
    await assertFullFold(engine)
  }

  func testSteerGraduationRefoldsFromZero() async {
    let result = await foldAfter(
      [user(1, "q", turn: "t1"), text(2, "a", item: "msg-a", turn: "t1"), user(3, "also this", steerId: "s1", delivery: "queued")],
      live: [[user(4, "also this", turn: "t2", steerId: "s1", delivery: "delivered")]]
    )
    await assertFullFold(result.engine)
    XCTAssertEqual(result.frame?.pendingSteers.map(\.id), [])
  }

  func testApprovalOpeningAndResolvingRefoldsOnlyToolCards() async {
    // A provider approval shares its tool call's item id: while it is open
    // the call is suppressed from the tool cards, and comes back once resolved.
    let base = [user(1, "run it"), text(2, "Running.", item: "msg-a"), toolCall(3, item: "cmd-1", tool: "Bash")]
    let opened = await foldAfter(base, live: [[approval(4, item: "cmd-1")]])
    await assertResumed(opened.engine, refolded: ["tools"])
    XCTAssertEqual(opened.frame?.snapshot.toolCards.map(\.id), [])

    await opened.engine.ingest(.live([event(5, ["type": "pending_input_resolved", "itemId": "cmd-1", "resolution": "accepted"])]))
    let resolved = await opened.engine.flush()
    XCTAssertNil(chatThreadFrameMismatch(resolved, overlays: opened.overlays))
    await assertResumed(opened.engine, refolded: ["tools"])
    XCTAssertEqual(resolved?.snapshot.toolCards.map(\.id), ["cmd-1"])
  }

  func testLeadWakesKeepWarningsAndShortAnswersAcrossLiveAndIdleFrames() async {
    let engine = makeEngine()
    var overlays = liveOverlays()
    overlays.summary.isLead = true
    _ = await engine.setOverlays(overlays)
    let watch = ["card": ["variant": "pr_watch_wake", "cardId": "watch"]]
    let schedule = ["kind": "cron", "scheduleId": "check"]
    await engine.ingest(snapshot([
      event(1, ["type": "user_message", "turnId": "release", "text": "Merged", "metadata": ["prWatchWake": watch]]),
      text(2, "Starting release", item: "step", turn: "release"),
      event(3, ["type": "text", "turnId": "release", "text": "Launched", "metadata": ["leadUserUpdate": true]]),
      event(4, ["type": "turn_diagnostics", "turnId": "release", "moderationChecks": 1]),
      event(5, ["type": "done", "turnId": "release", "status": "completed"]),
      event(6, ["type": "user_message", "turnId": "check", "text": "Check issues", "metadata": ["scheduledWake": schedule]]),
      status(7, "started", turn: "check"),
      text(8, "Running checks", item: "checking", turn: "check"),
      event(9, ["type": "turn_diagnostics", "turnId": "check", "moderationChecks": 1,
                "optionalIntegrationFailures": [["integration": "optional"]]]),
      event(10, ["type": "system_notice", "turnId": "check", "noticeKind": "warning", "message": "Publication delayed"]),
    ]))
    func visible(_ frame: ChatThreadFrame?) -> [String] {
      (frame?.presentation.visibleEntries ?? []).map { entry in
        switch entry.payload {
        case .message(let message): return message.markdown
        case .eventCard(let card): return card.noticeKind ?? card.kind
        default: return entry.id
        }
      }
    }
    let live = await engine.flush()
    XCTAssertEqual(visible(live), ["Launched", "warning"])
    await engine.ingest(.live([text(11, "Done", item: "result", turn: "check")]))
    let pending = await engine.flush()
    XCTAssertEqual(visible(pending), ["Launched", "warning"])
    // A host can sleep without sending a final done event.
    overlays.summary.isLive = false
    _ = await engine.setOverlays(overlays)
    let idle = await engine.flush()
    XCTAssertEqual(visible(idle), ["Launched", "warning", "Done"])
    overlays.summary.isLive = true
    _ = await engine.setOverlays(overlays)
    await engine.ingest(.live([event(12, ["type": "done", "turnId": "check", "status": "completed"])]))
    let finished = await engine.flush()
    XCTAssertEqual(visible(finished), visible(idle))
    overlays.summary.isLead = false // Show every step
    _ = await engine.setOverlays(overlays)
    let expanded = await engine.flush()
    XCTAssertTrue(texts(expanded).contains("user:Check issues"))
    XCTAssertTrue(visible(expanded).contains("ade-card-watch"))
  }

  func testUsageLimitTurnChangeRefoldsOnlyTurnEnds() async {
    let result = await foldAfter(
      [user(1, "q", turn: "turn-1"), text(2, "a", item: "msg-a"), event(3, ["type": "done", "turnId": "turn-1", "status": "failed"])],
      live: []
    )
    var overlays = result.overlays
    overlays.summary.usageLimitTurnId = "turn-1"
    _ = await result.engine.setOverlays(overlays)
    let frame = await result.engine.flush()
    XCTAssertNil(chatThreadFrameMismatch(frame, overlays: overlays))
    await assertResumed(result.engine, refolded: ["turnEnds"])
  }

  func testDoneForAnEarlierTurnAppliesModelMetadataWithoutRefold() async {
    let result = await foldAfter(
      [user(1, "q", turn: "turn-1"), text(2, "a", item: "msg-a"), toolCall(3, item: "t1")],
      live: [[toolResult(4, item: "t1")], [event(5, ["type": "done", "turnId": "turn-1", "status": "completed", "model": "claude-opus-4"])]]
    )
    await assertResumed(result.engine)
    XCTAssertNotNil(messages(result.frame).first { $0.role == "assistant" }?.turnProvider)
  }

  func testRetractionOfAMessageBeforeTheCheckpointStaysExact() async {
    let result = await foldAfter(
      [user(1, "q"), text(2, "draft", item: "msg-a"), toolCall(3, item: "t1"), text(4, "final", item: "msg-b")],
      live: [[toolResult(5, item: "t1")], [event(6, ["type": "transcript_retraction", "messageIds": ["msg-a"]])]]
    )
    await assertResumed(result.engine)
    XCTAssertEqual(texts(result.frame), ["user:q", "assistant:final"])
  }

  func testResolutionForAnEarlierSteerStaysExact() async {
    let result = await foldAfter(
      [user(1, "ask", turn: "t1", steerId: "s2", delivery: "delivered", processed: false), text(2, "ok", item: "msg-a", turn: "t1")],
      live: [[toolCall(3, item: "t1", turn: "t1")], [event(4, [
        "type": "user_message_resolution", "steerId": "s2", "action": "dismiss", "state": "dismissed", "resolvedAt": timestamp(4),
      ])]]
    )
    await assertResumed(result.engine)
    XCTAssertEqual(messages(result.frame).first?.unprocessedResolution?.action, "dismiss")
  }

  func testSubagentResultForAnEarlierSubagentStaysExact() async {
    let result = await foldAfter(
      [user(1, "spawn"), text(2, "Spawning.", item: "msg-a"),
       event(3, ["type": "subagent_started", "taskId": "task-1", "agentType": "general-purpose", "description": "look", "turnId": "turn-1"])],
      live: [[toolCall(4, item: "t1")], [event(5, ["type": "subagent_result", "taskId": "task-1", "status": "completed", "summary": "found it", "turnId": "turn-1"])]]
    )
    await assertResumed(result.engine)
    XCTAssertEqual(result.frame?.snapshot.subagentSnapshots.first?.status, .succeeded)
  }

  func testUnkeyedFragmentsMergeAcrossTheCheckpoint() async {
    // Text without an item id merges into the previous assistant message only
    // while the previous envelope was assistant text; that flag is fold state.
    let result = await foldAfter(
      [user(1, "q"), event(2, ["type": "text", "text": "Hello", "turnId": "turn-1"])],
      live: [[event(3, ["type": "text", "text": " world", "turnId": "turn-1"])], [toolCall(4, item: "t1")],
             [event(5, ["type": "text", "text": "After tool", "turnId": "turn-1"])]]
    )
    await assertResumed(result.engine)
    XCTAssertEqual(texts(result.frame), ["user:q", "assistant:Hello world", "assistant:After tool"])
  }

  func testRefusedSteerHidesItsEarlierBubbleExactly() async {
    // A Cursor/OpenCode steer shows as `accepted` while the live turn decides
    // and comes back `queued` when it refuses; the newest row hides the
    // earlier bubble. The accepted row is below the checkpoint, so the message
    // fold cannot adopt the new hidden set and refolds.
    let result = await foldAfter(
      [user(1, "q", turn: "t1"), text(2, "a", item: "msg-a", turn: "t1"),
       user(3, "also this", steerId: "s1", delivery: "accepted"), text(4, "b", item: "msg-b", turn: "t1")],
      live: [[user(5, "also this", steerId: "s1", delivery: "queued")]]
    )
    await assertResumed(result.engine, refolded: ["messages"])
    XCTAssertFalse(texts(result.frame).contains("user:also this"))
    XCTAssertEqual(result.frame?.pendingSteers.map(\.id), ["s1"])
  }

  func testUnsortedTranscriptDelegatesToTheFullBuilder() {
    func envelope(_ sequence: Int, _ at: String, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkChatEnvelope(sessionId: sessionId, timestamp: at, sequence: sequence, event: event)
    }
    let transcript = [
      envelope(2, timestamp(5), .assistantText(text: "later", turnId: "turn-1", itemId: "b")),
      envelope(1, timestamp(1), .assistantText(text: "earlier", turnId: "turn-1", itemId: "a")),
    ]
    var fold = ChatThreadTimelineFold()
    let snapshot = fold.snapshot(transcript: transcript, artifacts: [], localEchoMessages: [], usageLimitTurnId: nil)
    let full = buildWorkChatTimelineSnapshot(transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [])
    XCTAssertNil(chatThreadSnapshotMismatch(snapshot, full))
    guard case .delegated = fold.lastPass else { return XCTFail("expected delegation, got \(fold.lastPass)") }
  }

  func testShrunkTranscriptRefoldsFromZero() {
    func envelope(_ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkChatEnvelope(sessionId: sessionId, timestamp: timestamp(sequence), sequence: sequence, event: event)
    }
    // No assistant text, so the checkpoint lands at the end (index 3).
    let long = [
      envelope(1, .userMessage(text: "q", attachments: nil, turnId: "turn-1", steerId: nil, deliveryState: nil, processed: nil)),
      envelope(2, .status(turnStatus: "started", message: nil, turnId: "turn-1")),
      envelope(3, .toolCall(tool: "Read", argsText: "{}", itemId: "c", parentItemId: nil, turnId: "turn-1")),
    ]
    var fold = ChatThreadTimelineFold()
    _ = fold.snapshot(transcript: long, artifacts: [], localEchoMessages: [], usageLimitTurnId: nil)
    let short = Array(long.prefix(1))
    let snapshot = fold.snapshot(transcript: short, artifacts: [], localEchoMessages: [], usageLimitTurnId: nil)
    let full = buildWorkChatTimelineSnapshot(transcript: short, fallbackEntries: [], artifacts: [], localEchoMessages: [])
    XCTAssertNil(chatThreadSnapshotMismatch(snapshot, full))
    guard case .full = fold.lastPass else { return XCTFail("expected a full fold, got \(fold.lastPass)") }
  }

  // MARK: - Helpers

  private func stored(_ event: ChatThreadLiveEvent) -> ChatLogStoredEvent {
    ChatLogStoredEvent(sequence: event.envelope.sequence ?? 0, timestamp: event.envelope.timestamp, payload: event.raw)
  }
}

// MARK: - View integration (unit V: I5–I9, edge cases 19, 21, 23, 24)

extension ChatThreadEngineTests {

  /// Edge case 19: forgetting a machine drops its warm engines and its disk
  /// cache; another machine's cache survives.
  func testPurgeMachineDropsItsEnginesAndCache() async {
    let store = makeStore()
    let other = ChatThreadKey(machineKey: "machine:mac-2", sessionId: sessionId, scope: .project("p1"))
    await store.append(key.logKey, events: [user(1, "mine")].map(stored), generation: 1)
    await store.append(other.logKey, events: [user(1, "theirs")].map(stored), generation: 1)
    await store.flush()

    let registry = ChatThreadRegistry(store: store)
    _ = registry.model(for: key)
    _ = registry.model(for: other)
    registry.purgeMachine(key.machineKey)
    XCTAssertFalse(registry.hasEngine(for: key))
    XCTAssertTrue(registry.hasEngine(for: other))

    var remaining = await store.loadTail(key.logKey, maxEvents: 10, maxBytes: 1_000_000).events.count
    for _ in 0..<100 where remaining > 0 {
      try? await Task.sleep(nanoseconds: 10_000_000)
      remaining = await store.loadTail(key.logKey, maxEvents: 10, maxBytes: 1_000_000).events.count
    }
    XCTAssertEqual(remaining, 0)
    let survived = await store.loadTail(other.logKey, maxEvents: 10, maxBytes: 1_000_000).events.count
    XCTAssertEqual(survived, 1)
  }

  /// A legacy `.needsBoundaryPage` fetch is tracked in `olderLoads` so a
  /// concurrent `loadOlder` joins it instead of leaking a held boundary frame
  /// or returning a spurious failure.
  func testRegistryTracksBoundaryPageLoadWithoutLeakingHeldFrame() async {
    let registry = ChatThreadRegistry(store: nil)
    var fetchEntered: CheckedContinuation<Void, Never>?
    var fetchFinish: CheckedContinuation<ChatThreadOlderPageInput, Error>?
    let transport = StubChatThreadOlderTransport { _, _ in
      try await withCheckedThrowingContinuation { cont in
        fetchFinish = cont
        fetchEntered?.resume()
        fetchEntered = nil
      }
    }
    registry.transport = transport

    let model = registry.model(for: key)
    registry.routeSnapshot(
      ChatThreadSnapshotInput(
        sessionId: sessionId,
        events: [text(10, "mid-turn reply", turn: "t1")],
        pinnedEvents: [],
        pinnedEventsAuthoritative: false,
        resumed: false,
        resumeKind: nil,
        gap: false,
        historyGeneration: nil,
        hasOlderHistory: true,
        tailStartOffset: 5_000,
        cursorKind: "byte",
        turnActive: nil,
        truncated: true,
        sessionFound: true,
        capturedAt: timestamp(0),
        hostSupportsChatLogV2: false
      ),
      key: key
    )

    // Wait until `.needsBoundaryPage` triggers the transport fetch.
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
      if fetchFinish != nil {
        cont.resume()
      } else {
        fetchEntered = cont
      }
    }
    // While the boundary page is still in flight, the held frame must not leak
    // onto `model.frame` and a concurrent `loadOlder` must join the same fetch.
    // The empty frame that ends the read of the saved copy may be there already.
    let held = await model.engine.flush()
    XCTAssertEqual(held?.ingestDiagnostics.awaitingBoundaryPage, true)
    model.applyPendingFrame()
    XCTAssertEqual(texts(model.frame), [])
    let joinedLoad = Task { await registry.loadOlder(key) }
    fetchFinish?.resume(returning: ChatThreadOlderPageInput(
      sessionId: sessionId,
      events: [user(9, "the question", turn: "t1")],
      hasMore: false,
      startOffset: 0
    ))
    fetchFinish = nil
    let result = await joinedLoad.value
    XCTAssertTrue(result.succeeded)
    XCTAssertNil(result.deferralReason)
    XCTAssertEqual(transport.fetchCount, 1)
    XCTAssertEqual(texts(model.frame).first, "user:the question")
  }
}

private final class StubChatThreadOlderTransport: ChatThreadTransport {
  private let fetch: (ChatThreadKey, ChatThreadOlderRequest) async throws -> ChatThreadOlderPageInput
  private(set) var fetchCount = 0

  init(fetch: @escaping (ChatThreadKey, ChatThreadOlderRequest) async throws -> ChatThreadOlderPageInput) {
    self.fetch = fetch
  }

  func chatThreadRequestSnapshot(_ key: ChatThreadKey, reason: String) {}

  func chatThreadFetchOlderPage(
    _ key: ChatThreadKey,
    request: ChatThreadOlderRequest
  ) async throws -> ChatThreadOlderPageInput {
    fetchCount += 1
    return try await fetch(key, request)
  }
}

/// Thread-safe collector for engine signals.
final class SignalBox: @unchecked Sendable {
  private let lock = NSLock()
  private var signals: [ChatThreadEngineSignal] = []

  func append(_ signal: ChatThreadEngineSignal) {
    lock.lock(); defer { lock.unlock() }
    signals.append(signal)
  }

  private func count(_ matches: (ChatThreadEngineSignal) -> Bool) -> Int {
    lock.lock(); defer { lock.unlock() }
    return signals.filter(matches).count
  }

  var frameCount: Int { count { if case .frame = $0 { return true } else { return false } } }
  var needsSnapshotCount: Int { count { if case .needsSnapshot = $0 { return true } else { return false } } }
  var boundaryPageCount: Int { count { if case .needsBoundaryPage = $0 { return true } else { return false } } }
}

/// Real transcripts for the local-only equivalence gates: three named long
/// chats plus the ten most recently modified in the host's transcript folder.
/// Empty (tests skip) on machines without that folder.
func chatThreadEquivalenceTranscriptPaths() -> [String] {
  let directory = "/Users/admin/Projects/ADE/.ade/transcripts/chat"
  let fileManager = FileManager.default
  guard fileManager.fileExists(atPath: directory) else { return [] }
  let named = [
    "67757bac-b9de-4df6-8f8b-cdccac23f92d.jsonl",
    "13ddd345-f88c-4f69-bc9b-2a865d4712d7.jsonl",
    "d5964fd9-00a3-4477-af89-d476c9ea588b.jsonl",
  ].map { "\(directory)/\($0)" }.filter { fileManager.fileExists(atPath: $0) }
  let url = URL(fileURLWithPath: directory)
  let recent = ((try? fileManager.contentsOfDirectory(
    at: url,
    includingPropertiesForKeys: [.contentModificationDateKey],
    options: [.skipsHiddenFiles]
  )) ?? [])
    .filter { $0.pathExtension == "jsonl" }
    .map { ($0.path, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) }
    .sorted { $0.1 > $1.1 }
    .prefix(10)
    .map(\.0)
  var seen = Set<String>()
  return (named + recent).filter { seen.insert($0).inserted }
}

/// Deterministic generator for the equivalence gates (SplitMix64).
struct ChatThreadSeededGenerator: RandomNumberGenerator {
  private var state: UInt64
  init(seed: UInt64) { state = seed }
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }
}

/// The first way `frame` differs from a from-scratch fold over its own
/// transcript, or nil. Compares every snapshot field (the snapshot's `==` is
/// signature-only), the whole timeline, the presentation's rows, the tool
/// activity index, pending inputs/steers and the streaming flags.
func chatThreadFrameMismatch(_ frame: ChatThreadFrame?, overlays: ChatThreadOverlays) -> String? {
  guard let frame else { return "no frame" }
  let summary = overlays.summary
  let full = frame.transcript.isEmpty && overlays.localEchoMessages.isEmpty && overlays.artifacts.isEmpty
    ? WorkChatTimelineSnapshot.empty
    : buildWorkChatTimelineSnapshot(
        transcript: frame.transcript,
        fallbackEntries: [],
        artifacts: overlays.artifacts,
        localEchoMessages: overlays.localEchoMessages,
        usageLimitTurnId: summary.usageLimitTurnId
      )
  if let mismatch = chatThreadSnapshotMismatch(frame.snapshot, full) { return mismatch }
  return chatThreadFramePresentationMismatch(frame, full: full, overlays: overlays)
}

/// The first field where two snapshots differ (every field; the snapshot's
/// own `==` compares only the signature), or nil.
func chatThreadSnapshotMismatch(_ got: WorkChatTimelineSnapshot, _ full: WorkChatTimelineSnapshot) -> String? {
  if got.timeline.map(\.id) != full.timeline.map(\.id) {
    let firstDiff = zip(got.timeline, full.timeline).enumerated().first { $0.element.0.id != $0.element.1.id }?.offset ?? min(got.timeline.count, full.timeline.count)
    return "timeline ids differ at \(firstDiff) (got \(got.timeline.count), want \(full.timeline.count)): "
      + "\(got.timeline.dropFirst(firstDiff).prefix(3).map(\.id)) vs \(full.timeline.dropFirst(firstDiff).prefix(3).map(\.id))"
  }
  if let index = zip(got.timeline, full.timeline).enumerated().first(where: { $0.element.0 != $0.element.1 })?.offset {
    return "timeline entry \(got.timeline[index].id) differs:\n got \(got.timeline[index])\n want \(full.timeline[index])"
  }
  if got.signature != full.signature { return "signature" }
  if got.pendingInputs != full.pendingInputs { return "pendingInputs" }
  if got.pendingInputQueue != full.pendingInputQueue { return "pendingInputQueue" }
  if got.pendingSteers != full.pendingSteers { return "pendingSteers" }
  if got.toolCards != full.toolCards { return "toolCards" }
  if got.eventCards != full.eventCards { return "eventCards" }
  if got.commandCards != full.commandCards { return "commandCards" }
  if got.fileChangeCards != full.fileChangeCards { return "fileChangeCards" }
  if got.subagentSnapshots != full.subagentSnapshots { return "subagentSnapshots" }
  if got.scheduledWorkSnapshots != full.scheduledWorkSnapshots { return "scheduledWorkSnapshots" }
  if got.sourceRefs != full.sourceRefs { return "sourceRefs" }
  if got.omittedSourceRefCount != full.omittedSourceRefCount { return "omittedSourceRefCount" }
  if got.taskList != full.taskList { return "taskList" }
  if got.transcriptIndicatesActiveTurn != full.transcriptIndicatesActiveTurn { return "transcriptIndicatesActiveTurn" }
  if got.transcriptLatestTurnEnded != full.transcriptLatestTurnEnded { return "transcriptLatestTurnEnded" }
  if got.transcriptHasInterruptibleActivity != full.transcriptHasInterruptibleActivity { return "transcriptHasInterruptibleActivity" }
  if got.latestTranscriptTimestamp != full.latestTranscriptTimestamp { return "latestTranscriptTimestamp" }
  if got.latestMessageAssistantId != full.latestMessageAssistantId { return "latestMessageAssistantId" }
  if got.latestMessageAssistantItemId != full.latestMessageAssistantItemId { return "latestMessageAssistantItemId" }
  if got.latestTurnEndTurnId != full.latestTurnEndTurnId { return "latestTurnEndTurnId" }
  if got.liveTurnEntryIds != full.liveTurnEntryIds { return "liveTurnEntryIds" }
  return nil
}

private func chatThreadFramePresentationMismatch(
  _ frame: ChatThreadFrame,
  full: WorkChatTimelineSnapshot,
  overlays: ChatThreadOverlays
) -> String? {
  let summary = overlays.summary
  let toolActivity = workTurnToolActivityIndex(from: full.timeline)
  if frame.turnToolActivity != toolActivity { return "turnToolActivity" }
  let isStreaming = workChatIsStreaming(
    sessionStatus: overlays.sessionStatus ?? "",
    isLive: summary.isLive,
    transcriptIndicatesActiveTurn: full.transcriptIndicatesActiveTurn,
    liveTurnActiveHint: frame.hostTurnActiveHint ?? overlays.turnActiveHint,
    transcriptLatestTurnEnded: full.transcriptLatestTurnEnded,
    rowEndedAfterLatestTranscript: chatThreadRowEndedAfterLatestTranscript(
      sessionStatus: overlays.sessionStatus ?? "",
      rowEndedAtCandidates: summary.rowEndedAtCandidates,
      latestTranscriptAt: full.latestTranscriptTimestamp
    )
  )
  if frame.isStreamingTurn != isStreaming { return "isStreamingTurn" }
  let streamingId = isStreaming && full.transcriptHasInterruptibleActivity ? full.latestMessageAssistantId : nil
  if frame.streamingAssistantMessageId != streamingId { return "streamingAssistantMessageId" }
  if frame.transcriptIndicatesActiveTurn != full.transcriptIndicatesActiveTurn { return "frame.transcriptIndicatesActiveTurn" }
  let canonical = full.pendingInputQueue.resolved(hostPendingInputItemId: summary.pendingInputItemId)
  if frame.canonicalPendingInputs != canonical { return "canonicalPendingInputs" }
  let pending = canonical.filter { item in
    guard let hidden = overlays.answeredOccurrenceByItemId[item.itemId] else { return true }
    return full.pendingInputQueue.occurrenceByItemId[item.itemId] != hidden
  }
  if frame.pendingInputs != pending { return "frame.pendingInputs" }
  let steers = mergeWorkPendingSteers(optimistic: overlays.optimisticPendingSteers, canonical: full.pendingSteers)
  if frame.pendingSteers != steers { return "frame.pendingSteers" }

  let presented = workPresentedTimelineEntries(full.timeline, provider: summary.effectiveProvider, toolActivity: toolActivity, isStreaming: isStreaming)
  let presentation = makeWorkTimelinePresentation(
    timeline: presented,
    visibleCount: frame.visibleTimelineCount,
    assistantPreviewCache: WorkAssistantPreviewCache(),
    streamingAssistantMessageId: streamingId,
    expandedTurnIds: overlays.expandedTurnIds,
    toolActivity: toolActivity
  )
  let gotPresentation = frame.presentation
  if gotPresentation.visibleEntries != presentation.visibleEntries { return "presentation.visibleEntries" }
  if gotPresentation.renderEntries.map(\.id) != presentation.renderEntries.map(\.id) { return "presentation.renderEntries ids" }
  if let index = zip(gotPresentation.renderEntries, presentation.renderEntries).enumerated().first(where: { $0.element.0 != $0.element.1 })?.offset {
    return "presentation.renderEntries[\(index)] \(gotPresentation.renderEntries[index].id)"
  }
  if gotPresentation.timelineCount != presentation.timelineCount
    || gotPresentation.timelineFirstId != presentation.timelineFirstId
    || gotPresentation.timelineLastId != presentation.timelineLastId
    || gotPresentation.hiddenCount != presentation.hiddenCount
    || gotPresentation.signature != presentation.signature {
    return "presentation window/signature"
  }
  for entry in presentation.renderEntries where frame.rowRevisions[entry.id] != workChatTranscriptRowRevision(entry) {
    return "rowRevision \(entry.id)"
  }
  return nil
}

/// Reasoning fragments fold with desktop's `mergeReasoningFragment` rule, and
/// the engine's pre-merged reasoning rows produce the builder's cards.
