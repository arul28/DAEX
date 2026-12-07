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
}
