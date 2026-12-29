import CoreGraphics
import Foundation
import XCTest
@testable import ADE

/// Pure non-UI contract tests for DAEX Leads on iOS:
/// - `SvgPathParser` (`open-bot-avatar` v1 SVG `d` command & elliptical arc coverage + fallback)
/// - `SessionLeadConfig`, `TerminalSessionSummary`, `RemoteRosterChat`, `AgentChatEventEnvelope` wire decoding & equality
/// - `WorkSpawnNesting` cross-lane Lead child hiding, `remote:` parent unwrapping, grandchild flattening,
///   `peer` hand-over, a settled Lead that keeps its crew, and `workChatChildRoster` `managed` routing.
final class LeadAvatarAndNestingTests: XCTestCase {

  // MARK: - SvgPathParser

  func testSvgPathParserHandlesAllPathCommandsRelativeAndAbsolute() {
    let d = """
      M 10 10 L 30 10 l 10 10 H 60 h 10 V 30 v 10 \
      C 75 45 80 55 70 65 c -5 5 -10 10 -20 5 \
      S 35 80 30 70 s -10 -5 -12 -15 \
      Q 10 45 15 35 q 5 -5 10 -10 \
      T 20 15 t -10 -5 Z
      """
    let parsed = SvgPathParser.parseStrictCGPath(d)
    XCTAssertNotNil(parsed)
    let bounds = parsed!.boundingBoxOfPath
    XCTAssertGreaterThan(bounds.width, 40)
    XCTAssertGreaterThan(bounds.height, 40)
    XCTAssertTrue(bounds.minX.isFinite && bounds.maxY.isFinite)
  }

  func testSvgPathParserConvertsEllipticalArcsAndCompactFlags() {
    // Absolute rotated elliptical arc + relative arc with concatenated flags (`01` without space)
    let d = "M 20 50 A 30 20 30 0 1 80 50 a20,15 -15 01-60,0 z"
    let parsed = SvgPathParser.parseStrictCGPath(d)
    XCTAssertNotNil(parsed)
    let bounds = parsed!.boundingBoxOfPath
    XCTAssertGreaterThan(bounds.width, 55)
    XCTAssertGreaterThan(bounds.height, 25)

    // Degenerate zero-radius arc falls back to a straight line segment rather than failing
    let degenerate = SvgPathParser.parseStrictCGPath("M 10 10 A 0 15 0 0 1 80 80 L 10 80 Z")
    XCTAssertNotNil(degenerate)
    XCTAssertEqual(degenerate!.boundingBoxOfPath.width, 70, accuracy: 0.5)
    XCTAssertEqual(degenerate!.boundingBoxOfPath.height, 70, accuracy: 0.5)
  }

  func testLeadCatalogParsesAndFallbacksMatchDesktop() {
    // Desktop hashes over exactly these, in this order (`LEAD_AVATAR_FALLBACK_IDS`).
    XCTAssertEqual(
      leadAvatarPresets.map(\.id),
      ["cloud", "pebble", "clover", "shield", "droplet", "rocket", "sprout", "spark"]
    )
    // Values from desktop `fallbackLeadAvatarPreset`.
    for (seed, id) in ["lead": "spark", "abc": "shield", "Ship the thing": "cloud", "x1": "clover"] {
      XCTAssertEqual(fallbackLeadAvatarPreset(seed: seed).id, id)
    }
    XCTAssertEqual(Set(leadAvatarCatalog.map(\.id)).count, leadAvatarCatalog.count)
    for preset in leadAvatarCatalog.map(\.spec) {
      let cgPath = SvgPathParser.parseStrictCGPath(preset.body.path)
      XCTAssertNotNil(cgPath, "Preset \(preset.id) must parse strictly")
      let box = cgPath!.boundingBoxOfPath
      XCTAssertGreaterThan(box.width, 40, "Preset \(preset.id) width")
      XCTAssertGreaterThan(box.height, 40, "Preset \(preset.id) height")
      XCTAssertGreaterThanOrEqual(box.minX, 0)
      XCTAssertGreaterThanOrEqual(box.minY, 0)
      XCTAssertLessThanOrEqual(box.maxX, 100)
      XCTAssertLessThanOrEqual(box.maxY, 100)
    }
  }

  func testSvgPathParserFallsBackSafelyOnMalformedInputAndCaches() {
    let fallbackBounds = SvgPathParser.fallbackPebblePath.boundingBoxOfPath
    for malformed in ["", "   ", "L 10 10", "M 10", "M 10 10 X 20 20", "not-a-path", "M 10 10 A 5 5 0 2 1 20 20"] {
      XCTAssertNil(SvgPathParser.parseStrictCGPath(malformed), "Expected strict parse nil for \(malformed.debugDescription)")
      let safe = SvgPathParser.parseCGPath(malformed)
      XCTAssertEqual(safe.boundingBoxOfPath, fallbackBounds)
    }

    let cloudPath = leadAvatarPresets[0].body.path
    let first = SvgPathParser.parseCGPath(cloudPath)
    let second = SvgPathParser.parseCGPath(cloudPath)
    XCTAssertEqual(first.boundingBoxOfPath, second.boundingBoxOfPath)
  }

  // MARK: - SessionLeadConfig & Wire Decoding / Equality

  func testSessionLeadConfigDecodesWireContractAndLenientFallbacks() throws {
    let wireJSON = """
    {
      "v": 1,
      "promotedAt": "2026-12-24T09:00:00Z",
      "avatar": {
        "definition": {
          "version": 1,
          "id": "cloud",
          "name": "Cloud",
          "body": { "path": "M24 72 C14 72 9 64 9 55 Z" },
          "eyes": { "x": 50, "y": 48, "spacing": 16, "scale": 1 }
        },
        "color": "#ff6a1a",
        "eyeColor": "#151515",
        "material": "glass",
        "prompt": "stormy cloud",
        "generating": false
      },
      "quietBackgroundWakes": true,
      "childReportMode": "immediate"
    }
    """
    let decoded = try JSONDecoder().decode(SessionLeadConfig.self, from: Data(wireJSON.utf8))
    XCTAssertEqual(decoded.v, 1)
    XCTAssertEqual(decoded.promotedAt, "2026-12-24T09:00:00Z")
    XCTAssertEqual(decoded.avatar.definition?.id, "cloud")
    XCTAssertEqual(decoded.avatar.color, "#ff6a1a")
    XCTAssertEqual(decoded.avatar.eyeColor, "#151515")
    XCTAssertEqual(decoded.avatar.material, .glass)
    XCTAssertEqual(decoded.avatar.prompt, "stormy cloud")
    XCTAssertNil(decoded.avatar.generating)
    XCTAssertTrue(decoded.quietBackgroundWakes)
    XCTAssertEqual(decoded.childReportMode, .immediate)

    // Lenient decoding: unknown material/report mode, absent quietBackgroundWakes, bad definition & color
    let lenientJSON = """
    {
      "promotedAt": "2026-12-24T09:00:00Z",
      "avatar": {
        "definition": { "version": 99, "id": "", "name": "", "body": { "path": "" }, "eyes": { "x": 0, "y": 0, "spacing": 0, "scale": 0 } },
        "color": "not-a-hex",
        "material": "holographic",
        "generating": true
      },
      "childReportMode": "future_mode",
      "unknownFutureField": 42
    }
    """
    let lenient = try JSONDecoder().decode(SessionLeadConfig.self, from: Data(lenientJSON.utf8))
    XCTAssertEqual(lenient.v, 1)
    XCTAssertNil(lenient.avatar.definition)
    XCTAssertEqual(lenient.avatar.color, defaultLeadAvatarColor)
    XCTAssertNil(lenient.avatar.autoUpgradedAt)
    XCTAssertNil(lenient.avatar.manuallyCustomized)
    XCTAssertEqual(lenient.avatar.material, .fluffy)
    XCTAssertEqual(lenient.avatar.generating, true)
    XCTAssertTrue(lenient.quietBackgroundWakes)
    XCTAssertEqual(lenient.childReportMode, .onMilestone)
  }

  func testTerminalSessionSummaryEquatableAndRosterCopyIncludeLead() throws {
    let leadA = createDefaultLeadConfig(seed: "lead-1", promotedAt: "2026-12-24T09:00:00Z", color: "#ff6a1a", material: .flat)
    let leadB = createDefaultLeadConfig(seed: "lead-1", promotedAt: "2026-12-24T09:00:00Z", color: "#38bdf8", material: .glass)

    var base = makeSession(id: "s-1", laneId: "lane-a", lead: nil)
    var promoted = base
    promoted.lead = leadA
    var customized = base
    customized.lead = leadB

    XCTAssertNotEqual(base, promoted)
    XCTAssertNotEqual(promoted, customized)
    base.lead = leadA
    XCTAssertEqual(base, promoted)

    let rosterJSON = """
    {
      "id": "s-roster",
      "laneId": "lane-a",
      "title": "Release Lead",
      "toolType": "claude-chat",
      "status": "running",
      "lead": {
        "v": 1,
        "promotedAt": "2026-12-24T09:00:00Z",
        "avatar": { "color": "#3ecf8e", "material": "fluffy" },
        "quietBackgroundWakes": false,
        "childReportMode": "on_milestone"
      }
    }
    """
    let rosterChat = try JSONDecoder().decode(RemoteRosterChat.self, from: Data(rosterJSON.utf8))
    let projected = rosterChat.asTerminalSessionSummary(laneName: "Main")
    XCTAssertEqual(projected.lead?.avatar.color, "#3ecf8e")
    XCTAssertEqual(projected.lead?.avatar.material, .fluffy)
    XCTAssertEqual(projected.lead?.quietBackgroundWakes, false)

    // A peer's hand-over mark reaches the row; an older host's silence stays silence.
    for (field, expected) in [(#","reportingTakenOver":false"#, false), (#","reportingTakenOver":true"#, true), ("", nil)] as [(String, Bool?)] {
      let peer = try JSONDecoder().decode(RemoteRosterChat.self, from: Data(
        #"{"id":"p","laneId":"l","title":"P","toolType":"claude-chat","status":"running","spawnKind":"peer","orchestrationParentSessionId":"s-roster"\#(field)}"#.utf8
      ))
      XCTAssertEqual(peer.asTerminalSessionSummary(laneName: "Main").reportingTakenOver, expected, field)
    }
  }

  func testAgentChatEventEnvelopeDecodesLeadMetadataFlags() throws {
    let internalJSON = """
    {
      "sessionId": "lead-1",
      "timestamp": "2026-12-24T09:10:00Z",
      "sequence": 10,
      "event": {
        "type": "text",
        "text": "Checking child status silently",
        "turnId": "t1",
        "metadata": { "leadInternal": true }
      }
    }
    """
    let updateJSON = """
    {
      "sessionId": "lead-1",
      "timestamp": "2026-12-24T09:11:00Z",
      "sequence": 11,
      "event": {
        "type": "text",
        "text": "All 3 PRs are green and ready.",
        "turnId": "t1",
        "metadata": { "leadUserUpdate": true }
      }
    }
    """
    let internalEnv = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(internalJSON.utf8))
    XCTAssertTrue(internalEnv.leadInternal)
    XCTAssertFalse(internalEnv.leadUserUpdate)

    let updateEnv = try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data(updateJSON.utf8))
    XCTAssertFalse(updateEnv.leadInternal)
    XCTAssertTrue(updateEnv.leadUserUpdate)
  }

  // MARK: - WorkSpawnNesting Parity

  func testLeadNestsCrossLaneAndRemoteParentChildrenWhileNonLeadDoesNot() {
    let now = ISO8601DateFormatter().date(from: "2026-12-24T10:00:00Z")!
    let leadConfig = createDefaultLeadConfig(seed: "lead-1", promotedAt: "2026-12-24T09:00:00Z")

    let leadParent = makeSession(id: "lead-1", laneId: "lane-main", lead: leadConfig)
    let regularParent = makeSession(id: "reg-1", laneId: "lane-main", lead: nil)

    let crossLaneLeadChild = makeSession(
      id: "child-cross",
      laneId: "lane-feature-a",
      spawnKind: .subagent,
      parentId: "lead-1"
    )
    let remoteRefLeadChild = makeSession(
      id: "child-remote-ref",
      laneId: "lane-feature-b",
      spawnKind: .subagent,
      parentId: "remote:mac-studio:lead-1"
    )
    // A peer names its pairing identity, which can differ from the account
    // device id that keys its roster rows: the one chat with that id is still
    // the same chat across the merged roster.
    let otherComputerChild = makeSession(
      id: "child-other-computer",
      laneId: "lane-feature-b",
      spawnKind: .subagent,
      parentId: "remote:other-mac:lead-1"
    )
    let crossLaneRegularChild = makeSession(
      id: "child-reg-cross",
      laneId: "lane-feature-c",
      spawnKind: .subagent,
      parentId: "reg-1"
    )

    let all = [leadParent, regularParent, crossLaneLeadChild, remoteRefLeadChild, otherComputerChild, crossLaneRegularChild]
    let index = workIndexNestedSubagents(
      sessions: all,
      chatSummaries: [:],
      parentage: WorkSessionParents(sessions: all, chatSummaries: [:], workspaceMachineKey: "machine:mac-studio"),
      now: now,
      visibleParentIds: Set(all.map(\.id))
    )

    XCTAssertTrue(index.nestedChildIds.contains("child-cross"))
    XCTAssertEqual(index.nestedChildToRootParentId["child-cross"], "lead-1")
    XCTAssertTrue(index.nestedChildIds.contains("child-remote-ref"))
    XCTAssertEqual(index.nestedChildToRootParentId["child-remote-ref"], "lead-1")
    XCTAssertTrue(index.nestedChildIds.contains("child-other-computer"))
    XCTAssertEqual(index.nestedChildToRootParentId["child-other-computer"], "lead-1")

    // A chat id two copies share is ambiguous: a foreign ref stays unplaced.
    let shared = [leadParent, remoteRefLeadChild, otherComputerChild]
    let sharedIndex = workIndexNestedSubagents(
      sessions: shared,
      chatSummaries: [:],
      parentage: WorkSessionParents(
        sessions: shared,
        chatSummaries: [:],
        workspaceMachineKey: "machine:mac-studio",
        sharedChatIds: ["lead-1"]
      ),
      now: now,
      visibleParentIds: Set(shared.map(\.id))
    )
    XCTAssertFalse(sharedIndex.nestedChildIds.contains("child-remote-ref"))
    XCTAssertFalse(sharedIndex.nestedChildIds.contains("child-other-computer"))

    // Missing remote ancestors are requested by id on the named machine.
    // A worker with no confirmed parent remains reachable in Work.
    let partial = buildWorkRootSessionPresentation(
      sessions: [remoteRefLeadChild], optimisticSessions: [:], chatSummaries: [:], archivedSessionIds: [],
      selectedStatus: .all, selectedLaneId: "all", searchText: "", organization: .byLane, orderedLanes: []
    )
    XCTAssertEqual(partial.missingForeignParents, ["machine:mac-studio": ["lead-1"]])
    XCTAssertTrue(partial.topLevelDisplaySessionIds.contains(remoteRefLeadChild.id))

    // Non-Lead must NOT tuck cross-lane children
    XCTAssertFalse(index.nestedChildIds.contains("child-reg-cross"))
  }

  func testLeadCrewStaysAtAnyDepthUntilAPersonTakesAPeerOver() {
    let now = ISO8601DateFormatter().date(from: "2026-12-24T10:00:00Z")!
    let leadConfig = createDefaultLeadConfig(seed: "lead-1", promotedAt: "2026-12-24T09:00:00Z")

    let lead = makeSession(id: "lead-1", laneId: "lane-main", lead: leadConfig)
    let child = makeSession(
      id: "child-1",
      laneId: "lane-feature",
      spawnKind: .subagent,
      parentId: "lead-1"
    )
    let grandchild = makeSession(
      id: "grandchild-1",
      laneId: "lane-feature",
      spawnKind: .subagent,
      parentId: "child-1"
    )
    let peer = makeSession(
      id: "peer-1",
      laneId: "lane-other",
      spawnKind: .peer,
      parentId: "lead-1"
    )

    // A host that says nothing about a hand-over is an older one.
    var crewPeer = makeSession(id: "peer-2", laneId: "lane-other", spawnKind: .peer, parentId: "child-1")
    crewPeer.reportingTakenOver = false
    var takenPeer = makeSession(id: "peer-3", laneId: "lane-other", spawnKind: .peer, parentId: "lead-1")
    takenPeer.reportingTakenOver = true

    let all = [lead, child, grandchild, peer, crewPeer, takenPeer]
    let index = workIndexNestedSubagents(
      sessions: all,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(all.map(\.id))
    )

    XCTAssertTrue(index.nestedChildIds.contains("child-1"))
    XCTAssertTrue(index.nestedChildIds.contains("grandchild-1"))
    XCTAssertEqual(index.nestedChildToRootParentId["grandchild-1"], "lead-1")
    XCTAssertFalse(index.nestedChildIds.contains("peer-1"))
    XCTAssertEqual(index.nestedChildToRootParentId["peer-2"], "lead-1")
    XCTAssertFalse(index.nestedChildIds.contains("peer-3"))

    let parentage = WorkSessionParents(sessions: all, chatSummaries: [:], workspaceMachineKey: nil)
    let info = workChatChildRoster(
      parentId: child.id, sessions: all, chatSummaries: [:], workspaceMachineKey: nil, now: now
    )
    XCTAssertEqual(info.filed.map(\.id), [grandchild.id])
    for parent in [child, lead] {
      let filtered = workIndexNestedSubagents(
        sessions: [parent, grandchild], chatSummaries: [:], parentage: parentage,
        now: now, visibleParentIds: [parent.id, grandchild.id]
      )
      XCTAssertEqual(filtered.nestedChildToRootParentId, [grandchild.id: parent.id])
    }
  }

  func testRosterLineageSurvivesHydrationAndSwitchingToASavedCLI() throws {
    let lead = makeSession(id: "lead", laneId: "main", lead: createDefaultLeadConfig(seed: "lead"))
    let cli = makeSession(id: "cli", laneId: "L", toolType: "claude", spawnKind: .subagent, parentId: lead.id)
    var worker = makeSession(id: "worker", laneId: "L")
    var roster = try JSONDecoder().decode(RemoteRosterProject.self, from: Data("""
      {"projectId":"p","displayName":"P","booted":true,"runningCount":1,"attentionCount":0,"lanes":[],
       "chats":[{"id":"worker","laneId":"L","toolType":"claude-chat","status":"running",
                 "spawnKind":"peer","orchestrationParentSessionId":"cli","reportingTakenOver":false}]}
      """.utf8))
    func owner(_ middle: TerminalSessionSummary) -> String? {
      let rows = overlayActiveProjectRoster(localSessions: [lead, middle, worker], localLanes: [], roster: roster).sessions
      return workIndexNestedSubagents(sessions: rows, chatSummaries: [:], now: Date(),
        visibleParentIds: Set(rows.map(\.id))).nestedChildToRootParentId["worker"]
    }
    XCTAssertEqual(owner(cli), lead.id)
    var summary = try XCTUnwrap(roster.chats[0].rosterChatSummary)
    func handover(_ cached: Bool, _ incoming: Bool) -> Bool? {
      summary.reportingTakenOver = cached
      roster.chats[0].reportingTakenOver = incoming
      return overlayActiveProjectRoster(
        localSessions: [worker], localLanes: [], roster: roster, chatSummaries: [worker.id: summary]
      ).sessions.first?.reportingTakenOver
    }
    XCTAssertEqual(handover(false, true), true)
    XCTAssertEqual(handover(true, false), true)
    let projectedPeer = roster.chats[0].asTerminalSessionSummary(laneName: "L")
    let taken = workChatChildRoster(
      parentId: lead.id, sessions: [lead, cli, projectedPeer], chatSummaries: [worker.id: summary],
      workspaceMachineKey: nil, now: Date()
    )
    XCTAssertFalse(taken.managedIds.contains(worker.id))
    var saved = cli
    saved.id = cloudSessionCopyRowId(machineKey: "machine-a", sessionId: cli.id)
    XCTAssertEqual(owner(saved), lead.id)
    var elsewhere = saved
    elsewhere.laneId = workRemoteLaneId(machineKey: "other", laneId: "L")
    XCTAssertNil(owner(elsewhere))
    worker.reportingTakenOver = true
    XCTAssertNil(owner(saved))
    worker.reportingTakenOver = nil
    worker.orchestrationParentSessionId = "different"
    XCTAssertNil(owner(saved))

    // On first load the CLI may only exist in the roster. It can link the
    // worker to its Lead but cannot be opened until its terminal arrives.
    worker.orchestrationParentSessionId = nil
    roster.chats.append(RemoteRosterChat(
      id: "cli", laneId: "L", spawnKind: .subagent, orchestrationParentSessionId: lead.id,
      title: "CLI", provider: "claude", model: nil, toolType: "claude", status: .idle
    ))
    let projection = overlayActiveProjectRoster(localSessions: [lead, worker], localLanes: [], roster: roster)
    func list(_ search: String) -> WorkRootSessionPresentation {
      buildWorkRootSessionPresentation(
        sessions: projection.sessions, parentOnlySessions: projection.parentOnlySessions,
        optimisticSessions: [:], chatSummaries: [:], archivedSessionIds: [],
        selectedStatus: .all, selectedLaneId: "all", searchText: search,
        organization: .byLane, orderedLanes: []
      )
    }
    let work = list("")
    XCTAssertEqual(work.topLevelDisplaySessionIds, [lead.id])
    let info = workChatChildRoster(
      parentId: lead.id, sessions: work.mergedSessions, parentOnlySessions: work.parentOnlySessions,
      chatSummaries: [:], workspaceMachineKey: nil, now: Date()
    )
    XCTAssertEqual(info.managed.map(\.id), [worker.id])
    XCTAssertNil(info.childrenById[cli.id])
    XCTAssertEqual(list("Chat").topLevelDisplaySessionIds, [lead.id, worker.id])
  }

  func testLeadThatAnOlderHostSettledKeepsItsWholeCrew() {
    let now = ISO8601DateFormatter().date(from: "2026-12-24T10:00:00Z")!
    let leadConfig = createDefaultLeadConfig(seed: "lead-1", promotedAt: "2026-12-24T09:00:00Z")

    let settledLead = makeSession(
      id: "lead-settled",
      laneId: "lane-main",
      status: "running",
      runtimeState: "idle",
      settledAt: "2026-12-24T09:50:00Z",
      lead: leadConfig
    )
    let activeChild = makeSession(
      id: "child-running",
      laneId: "lane-a",
      status: "running",
      runtimeState: "running",
      spawnKind: .subagent,
      parentId: "lead-settled"
    )
    let needsYouChild = makeSession(
      id: "child-needs-you",
      laneId: "lane-b",
      status: "running",
      runtimeState: "waiting-input",
      pendingInputItemId: "item-1",
      spawnKind: .subagent,
      parentId: "lead-settled"
    )
    let doneChild = makeSession(
      id: "child-done",
      laneId: "lane-c",
      status: "completed",
      runtimeState: "exited",
      settledAt: "2026-12-24T09:45:00Z",
      spawnKind: .subagent,
      parentId: "lead-settled"
    )

    let all = [settledLead, activeChild, needsYouChild, doneChild]
    let index = workIndexNestedSubagents(
      sessions: all,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(all.map(\.id))
    )

    for childId in ["child-running", "child-needs-you", "child-done"] {
      XCTAssertEqual(index.nestedChildToRootParentId[childId], "lead-settled")
    }
  }

  func testWorkChatChildRosterRoutesCrossLaneLeadChildrenIntoManagedWithoutDuplication() {
    let now = ISO8601DateFormatter().date(from: "2026-12-24T10:00:00Z")!
    let leadConfig = createDefaultLeadConfig(seed: "lead-1", promotedAt: "2026-12-24T09:00:00Z")

    let lead = makeSession(id: "lead-1", laneId: "lane-main", lead: leadConfig)
    let managedChild = makeSession(
      id: "child-managed",
      laneId: "lane-worker",
      title: "Worker lane",
      spawnKind: .subagent,
      parentId: "lead-1"
    )
    let sameLaneChild = makeSession(
      id: "child-local",
      laneId: "lane-main",
      title: "Same lane helper",
      spawnKind: .subagent,
      parentId: "lead-1"
    )

    let roster = workChatChildRoster(
      parentId: "lead-1",
      sessions: [lead, managedChild, sameLaneChild],
      chatSummaries: [:],
      workspaceMachineKey: nil,
      now: now
    )

    XCTAssertTrue(roster.managedIds.contains("child-managed"))
    XCTAssertFalse(roster.managedIds.contains("child-local"))
    XCTAssertEqual(roster.managed.map(\.id), ["child-managed"])

    let combined = workChatInfoSubagentsWithChildChats([], roster: roster, summary: { _ in nil }, now: now)
    let combinedIds = combined.map(\.taskId)
    XCTAssertEqual(combinedIds.filter { $0 == "chat:child-managed" }.count, 1)
    XCTAssertEqual(combinedIds.filter { $0 == "chat:child-local" }.count, 1)
  }

  // MARK: - Avatar edits

  func testLeadAvatarHostFieldsRoundTripAndStayAbsentForOlderHosts() throws {
    let avatar = LeadAvatarConfig(autoUpgradedAt: "2026-12-24T10:00:00.000Z", manuallyCustomized: true)
    let lead = SessionLeadConfig(promotedAt: "2026-12-24T09:00:00Z", avatar: avatar)
    XCTAssertEqual(lead.avatar.material, .fluffy)
    XCTAssertEqual(SessionLeadConfigCoding.decode(SessionLeadConfigCoding.encode(lead)), lead)

    let plain = SessionLeadConfig(promotedAt: "2026-12-24T09:00:00Z", avatar: LeadAvatarConfig(manuallyCustomized: false))
    let json = try XCTUnwrap(SessionLeadConfigCoding.encode(plain))
    XCTAssertFalse(json.contains("manuallyCustomized"))
    XCTAssertFalse(json.contains("autoUpgradedAt"))
  }

  func testLeadAvatarDraftSavesOnlyWhatThePersonTouched() {
    var stored = createDefaultLeadConfig(seed: "s1", color: "#38bdf8", quietBackgroundWakes: false, childReportMode: .immediate)
    stored.avatar.definition = nil
    var draft = LeadAvatarDraft(lead: stored, seed: "s1")
    XCTAssertFalse(draft.hasEdits)
    XCTAssertEqual(draft.generationRequest, LeadAvatarGenerationRequest(prompt: "", color: nil, material: nil))

    // The machine upgraded the avatar while the sheet was open.
    var latest = stored
    latest.avatar.definition = lookupLeadCatalogItem("bug")?.spec
    latest.avatar.autoUpgradedAt = "2026-12-24T10:00:00.000Z"

    draft.prompt = "tiny owl"
    XCTAssertTrue(draft.hasEdits)
    XCTAssertNil(draft.config(over: latest).avatar.manuallyCustomized, "Words alone do not lock the avatar")

    draft.pick(color: LeadColorPreset(id: "violet", label: "Violet", hex: "#8b5cf6"))
    let saved = draft.config(over: latest)
    XCTAssertEqual(saved.avatar.definition?.id, "bug")
    XCTAssertEqual(saved.avatar.color, "#8b5cf6")
    XCTAssertEqual(saved.avatar.prompt, "tiny owl")
    XCTAssertEqual(saved.avatar.autoUpgradedAt, "2026-12-24T10:00:00.000Z")
    XCTAssertEqual(saved.avatar.manuallyCustomized, true)
    XCTAssertFalse(saved.quietBackgroundWakes)
    XCTAssertEqual(saved.childReportMode, .immediate)
    XCTAssertNil(draft.generationRequest.color, "A color sent along is one the model may not change")
    XCTAssertNil(draft.generationRequest.material)

    var made = latest
    made.avatar.color = "#22d3a6"
    var adopted = draft
    adopted.adoptGenerated(made, for: draft)
    XCTAssertEqual(adopted.colorHex, "#22d3a6")
    var repicked = draft
    repicked.pick(color: LeadColorPreset(id: "sky", label: "Sky", hex: "#38bdf8"))
    repicked.adoptGenerated(made, for: draft)
    XCTAssertEqual(repicked.config().avatar.color, "#38bdf8", "A pick made while it drew stays")

    // Custom AI swatch preserves its custom eyeColor across palette round-trips.
    var customStored = createDefaultLeadConfig(seed: "s-custom", color: "#1a2b3c")
    customStored.avatar.eyeColor = "#fafafa"
    let customPreset = LeadColorPreset(id: "custom", label: "Custom", hex: "#1a2b3c", eyeColor: "#fafafa")
    let skyPreset = LeadColorPreset(id: "sky", label: "Sky", hex: "#38bdf8")
    var customDraft = LeadAvatarDraft(lead: customStored, seed: "s-custom")
    customDraft.pick(color: skyPreset)
    let afterSky = customDraft.config()
    XCTAssertEqual(afterSky.avatar.color, "#38bdf8")
    XCTAssertNil(afterSky.avatar.eyeColor)
    customDraft.markSaved(customDraft, saved: afterSky)
    customDraft.pick(color: customPreset)
    let restoredCustom = customDraft.config()
    XCTAssertEqual(restoredCustom.avatar.color, "#1a2b3c")
    XCTAssertEqual(restoredCustom.avatar.eyeColor, "#fafafa")
  }

  // MARK: - Avatar state

  func testLeadAvatarStatePrecedence() {
    func state(
      running: Bool = false, crew: Int = 0, needsYou: Bool = false,
      failed: Bool = false, waiting: Bool = false, done: Bool = false
    ) -> LeadAvatarAppearance {
      deriveLeadAvatarAppearance(
        isLeadRunning: running, activeCrewCount: crew, needsYou: needsYou,
        hasFailed: failed, isWaiting: waiting, isDone: done
      )
    }
    XCTAssertEqual(state(running: true, needsYou: true, done: true).state, .blocked)
    XCTAssertEqual(state(crew: 1, failed: true).state, .blocked)
    XCTAssertEqual(state(running: true, waiting: true).state, .working)
    XCTAssertEqual(state(crew: 2, waiting: true, done: true).state, .working)
    XCTAssertEqual(state(waiting: true, done: true).state, .waiting)
    // Done is a still, happy rest, never a motion state of its own.
    XCTAssertEqual(state(done: true), LeadAvatarAppearance(state: .idle, mood: .happy))
    XCTAssertEqual(state(), .resting)
  }

  // MARK: - Delete Safety, Roster Sync, Rollback & Crew Precedence Contracts

  @MainActor
  func testLeadDeletePlanResolvesUnroutedMixedCloudThreadsAndThreadScopedPermanence() throws {
    let defaultsKey = SyncService.cloudMachineFleetKeysDefaultsKey
    let previousCloudKeys = UserDefaults.standard.object(forKey: defaultsKey)
    let previousMachines = AccountService.shared.machines
    let asleepAccountMachine = try JSONDecoder().decode(
      AccountMachine.self,
      from: Data(#"{"machineKey":"mk-asleep","deviceId":"cloud-asleep-dev","name":"Asleep Cloud","online":false}"#.utf8)
    )
    UserDefaults.standard.set(["machine:cloud-asleep-dev", "machine:cloud-checkout-gone"], forKey: defaultsKey)
    AccountService.shared.seedPreviewMachines([asleepAccountMachine])

    let baseURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("lead-delete-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    let service = SyncService(database: database)
    let macProfile = HostConnectionProfile(
      hostIdentity: "mac-live",
      hostName: "Mac",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: nil,
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "mac-live",
      lastSuccessfulAddress: "127.0.0.1",
      savedAddressCandidates: [],
      discoveredLanAddresses: [],
      tailscaleAddress: nil
    )
    let goneWorkspaceProfile = HostConnectionProfile(
      hostIdentity: "cloud-checkout-gone",
      hostName: "Gone Cloud",
      port: 8787,
      authKind: "paired",
      pairedDeviceId: nil,
      lastRemoteDbVersion: 0,
      lastHostDeviceId: "cloud-checkout-gone",
      lastSuccessfulAddress: "127.0.0.1",
      savedAddressCandidates: [],
      discoveredLanAddresses: [],
      tailscaleAddress: nil
    )
    defer {
      service.disconnect(clearCredentials: false)
      service.clearReconnectProfileForTesting(macProfile)
      service.clearReconnectProfileForTesting(goneWorkspaceProfile)
      service.clearSavedProfilesForTesting()
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
      AccountService.shared.seedPreviewMachines(previousMachines)
      if let previousCloudKeys {
        UserDefaults.standard.set(previousCloudKeys, forKey: defaultsKey)
      } else {
        UserDefaults.standard.removeObject(forKey: defaultsKey)
      }
    }

    service.configureReconnectProfileForTesting(macProfile, token: "token")
    service.configureConnectedTransportForTesting()
    service.cloudAccountKeyByFleetKey["machine:cloud-asleep-dev"] = "mk-asleep"
    service.cloudAccountKeyByFleetKey["machine:cloud-checkout-gone"] = "mk-checkout-gone"

    let leadConfig = createDefaultLeadConfig(seed: "lead-del", promotedAt: "2026-12-24T09:00:00Z")
    let goneFleetKey = ADECloudMachine.savedFleetKeyPrefix + "mk-gone"
    let leadOnGoneCloud = makeSession(
      id: "lead-gone",
      laneId: workRemoteLaneId(machineKey: goneFleetKey, laneId: "lane-lead"),
      lead: leadConfig
    )
    let threadOnGoneCloud = makeSession(
      id: "t-gone",
      laneId: workRemoteLaneId(machineKey: goneFleetKey, laneId: "lane-a"),
      spawnKind: .subagent,
      parentId: leadOnGoneCloud.id
    )
    let threadOnAsleepCloud = makeSession(
      id: "t-asleep",
      laneId: workRemoteLaneId(machineKey: "machine:cloud-asleep-dev", laneId: "lane-b"),
      spawnKind: .subagent,
      parentId: "remote:gone-dev:\(leadOnGoneCloud.id)"
    )
    let threadOnLiveMac = makeSession(
      id: "t-live",
      laneId: "lane-c",
      spawnKind: .subagent,
      parentId: "remote:gone-dev:\(leadOnGoneCloud.id)"
    )
    let savedCliCopyOnGoneCloud = makeSession(
      id: cloudSessionCopyRowId(machineKey: "mk-gone", sessionId: "cli-1"),
      laneId: "lane-d",
      spawnKind: .subagent,
      parentId: leadOnGoneCloud.id
    )

    let goneLane = workRemoteLaneId(machineKey: goneFleetKey, laneId: "lane-a")
    let helperOfThread = makeSession(id: "t-helper", laneId: goneLane, spawnKind: .subagent, parentId: threadOnGoneCloud.id)
    // The person took this one over, so it and what it started are not the Lead's.
    let takenOver = makeSession(id: "t-taken", laneId: goneLane, spawnKind: .peer, parentId: leadOnGoneCloud.id)
    let helperOfTakenOver = makeSession(id: "t-taken-helper", laneId: goneLane, spawnKind: .subagent, parentId: takenOver.id)

    // Unrouted sessions must resolve against their own machine/copy, not workspaceMachineKey.
    XCTAssertEqual(service.cloudSessionRest(for: leadOnGoneCloud), .deleted)
    XCTAssertEqual(service.cloudSessionRest(for: threadOnGoneCloud), .deleted)
    XCTAssertEqual(service.cloudSessionRest(for: threadOnAsleepCloud), .asleep)
    XCTAssertNil(service.cloudSessionRest(for: threadOnLiveMac))
    XCTAssertEqual(service.cloudSessionRest(for: savedCliCopyOnGoneCloud), .deleted)

    let plan = try XCTUnwrap(service.leadDeletePlan(
      for: leadOnGoneCloud,
      at: service.place(ofRow: leadOnGoneCloud),
      sessions: [
        leadOnGoneCloud, threadOnGoneCloud, threadOnAsleepCloud, threadOnLiveMac, savedCliCopyOnGoneCloud,
        helperOfTakenOver, takenOver, helperOfThread,
      ],
      chatSummaries: [:],
      listedCount: 0
    ))
    XCTAssertTrue(plan.leadComputerGone)
    // `gone-dev` is no computer this phone knows, so it is not known to be the Lead's.
    XCTAssertEqual(plan.threads.map(\.id), [threadOnGoneCloud.id, savedCliCopyOnGoneCloud.id, helperOfThread.id])
    XCTAssertEqual(plan.deletedThreadIds, [threadOnGoneCloud.id, savedCliCopyOnGoneCloud.id, helperOfThread.id])

    // Inverse: when workspaceMachineKey is a deleted Cloud computer, an unrouted
    // thread on a live non-Cloud machine must NOT be marked `.deleted`.
    service.disconnect(clearCredentials: false)
    service.configureReconnectProfileForTesting(goneWorkspaceProfile, token: "token")
    let workspaceGoneLead = makeSession(id: "lead-checkout-gone", laneId: "lane-main", lead: leadConfig)
    let threadOnRemoteMac = makeSession(
      id: "t-remote-mac",
      laneId: workRemoteLaneId(machineKey: "machine:remote-mac", laneId: "lane-mac"),
      spawnKind: .subagent,
      parentId: "remote:cloud-checkout-gone:\(workspaceGoneLead.id)"
    )
    let threadOnAsleepCloudOfLead = makeSession(
      id: "t-asleep-of-lead",
      laneId: workRemoteLaneId(machineKey: "machine:cloud-asleep-dev", laneId: "lane-b"),
      spawnKind: .subagent,
      parentId: "remote:cloud-checkout-gone:\(workspaceGoneLead.id)"
    )
    // Its parent is a Lead with the same id on a computer that this phone does not know.
    let threadOfUnknownComputer = makeSession(
      id: "t-of-unknown",
      laneId: workRemoteLaneId(machineKey: "machine:remote-mac", laneId: "lane-mac"),
      spawnKind: .subagent,
      parentId: "remote:unknown-mac:\(workspaceGoneLead.id)"
    )
    XCTAssertEqual(service.cloudSessionRest(for: workspaceGoneLead), .deleted)
    XCTAssertNil(service.cloudSessionRest(for: threadOnRemoteMac))
    let workspaceGonePlan = try XCTUnwrap(service.leadDeletePlan(
      for: workspaceGoneLead,
      at: service.place(ofRow: workspaceGoneLead),
      sessions: [workspaceGoneLead, threadOnRemoteMac, threadOnAsleepCloudOfLead, threadOfUnknownComputer],
      chatSummaries: [:],
      listedCount: 0
    ))
    XCTAssertTrue(workspaceGonePlan.leadComputerGone)
    XCTAssertEqual(workspaceGonePlan.threads.map(\.id), [threadOnRemoteMac.id, threadOnAsleepCloudOfLead.id])
    // Only these are deleted for good: a sleeping or a live computer's threads never are.
    XCTAssertTrue(workspaceGonePlan.deletedThreadIds.isEmpty)
  }

  func testSleepingCloudSavedCopyRosterPreservesOpenLeadIdentityWhileLiveDemoteClearsIt() throws {
    let knownLead = createDefaultLeadConfig(seed: "remote-lead-1", promotedAt: "2026-12-24T09:00:00Z", color: "#3ecf8e")
    let updatedLead = createDefaultLeadConfig(seed: "remote-lead-1", promotedAt: "2026-12-24T09:00:00Z", color: "#38bdf8", material: .glass)

    func makeRosterProject(lead: SessionLeadConfig?) throws -> RemoteRosterProject {
      var chat = try JSONDecoder().decode(
        RemoteRosterChat.self,
        from: Data(#"{"id":"remote-lead-1","laneId":"lane-1","title":"Cloud Lead","toolType":"claude-chat","status":"idle"}"#.utf8)
      )
      chat.lead = lead
      return RemoteRosterProject(
        projectId: "proj-cloud",
        rootPath: "/workspace",
        displayName: "Cloud Repo",
        iconDataUrl: nil,
        lastOpenedAt: nil,
        booted: true,
        runningCount: 0,
        attentionCount: 0,
        lanes: [],
        chats: [chat]
      )
    }

    let sleepingCloudMachine = MachineFleet.Machine(
      machineKey: "machine:cloud-1",
      name: "Cloud 1",
      state: .paused,
      projects: [try makeRosterProject(lead: nil)],
      rosterRevision: 0,
      lastUpdateAt: nil,
      isPinned: false,
      isCloud: true,
      usesSavedProjects: true
    )
    let savedSnapshot = workFleetRemoteRosterLeadSnapshot(
      sessionId: "remote-lead-1",
      workspaceMachineKey: "machine:mac-1",
      machines: [sleepingCloudMachine]
    )
    XCTAssertEqual(savedSnapshot, .unlisted)
    XCTAssertEqual(
      workResolvedRemoteRosterLead(knownLead: knownLead, snapshot: savedSnapshot),
      knownLead,
      "Saved-copy Cloud roster omitting `lead` must preserve the open Lead's identity"
    )
    XCTAssertEqual(workRemoteRosterLeadSnapshot(rosterLead: nil, fromSavedCloudCopy: true), .unlisted)

    // Live roster (usesSavedProjects == false) with lead == nil IS an explicit demote.
    let liveDemotedMachine = MachineFleet.Machine(
      machineKey: "machine:cloud-1",
      name: "Cloud 1",
      state: .live,
      projects: [try makeRosterProject(lead: nil)],
      rosterRevision: 2,
      lastUpdateAt: nil,
      isPinned: false,
      isCloud: true,
      usesSavedProjects: false
    )
    let liveDemoteSnapshot = workFleetRemoteRosterLeadSnapshot(
      sessionId: "remote-lead-1",
      workspaceMachineKey: "machine:mac-1",
      machines: [liveDemotedMachine]
    )
    XCTAssertEqual(liveDemoteSnapshot, .listed(nil))
    XCTAssertNil(workResolvedRemoteRosterLead(knownLead: knownLead, snapshot: liveDemoteSnapshot))

    // Live roster update carries the new Lead config through.
    let liveUpdatedMachine = MachineFleet.Machine(
      machineKey: "machine:cloud-1",
      name: "Cloud 1",
      state: .live,
      projects: [try makeRosterProject(lead: updatedLead)],
      rosterRevision: 3,
      lastUpdateAt: nil,
      isPinned: false,
      isCloud: true,
      usesSavedProjects: false
    )
    let liveUpdateSnapshot = workFleetRemoteRosterLeadSnapshot(
      sessionId: "remote-lead-1",
      workspaceMachineKey: "machine:mac-1",
      machines: [liveUpdatedMachine]
    )
    XCTAssertEqual(liveUpdateSnapshot, .listed(updatedLead))
    XCTAssertEqual(workResolvedRemoteRosterLead(knownLead: knownLead, snapshot: liveUpdateSnapshot), updatedLead)

    // Live machine (`!usesSavedProjects`) must win even when an older saved Cloud copy appears earlier.
    let shadowUpdateSnapshot = workFleetRemoteRosterLeadSnapshot(
      sessionId: "remote-lead-1",
      workspaceMachineKey: "machine:mac-1",
      machines: [sleepingCloudMachine, liveUpdatedMachine]
    )
    XCTAssertEqual(shadowUpdateSnapshot, .listed(updatedLead))
    let shadowDemoteSnapshot = workFleetRemoteRosterLeadSnapshot(
      sessionId: "remote-lead-1",
      workspaceMachineKey: "machine:mac-1",
      machines: [sleepingCloudMachine, liveDemotedMachine]
    )
    XCTAssertEqual(shadowDemoteSnapshot, .listed(nil))
  }

  @MainActor
  func testGuardedRosterLeadRollbackPreservesNewerInFlightLeadUpdates() throws {
    let baseURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("lead-rollback-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    let service = SyncService(database: database)
    defer {
      service.disconnect(clearCredentials: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }

    let leadA = createDefaultLeadConfig(seed: "lead-rb", promotedAt: "2026-12-24T09:00:00Z", color: "#ff6a1a")
    let leadB = createDefaultLeadConfig(seed: "lead-rb", promotedAt: "2026-12-24T09:00:00Z", color: "#38bdf8")
    let leadC = createDefaultLeadConfig(seed: "lead-rb", promotedAt: "2026-12-24T09:00:00Z", color: "#8b5cf6", material: .glass)

    var chat = try JSONDecoder().decode(
      RemoteRosterChat.self,
      from: Data(#"{"id":"lead-rb","laneId":"lane-1","title":"Lead","toolType":"claude-chat","status":"idle"}"#.utf8)
    )
    chat.lead = leadA
    let project = RemoteRosterProject(
      projectId: "proj-1",
      rootPath: "/tmp/proj-1",
      displayName: "Proj 1",
      iconDataUrl: nil,
      lastOpenedAt: nil,
      booted: true,
      runningCount: 0,
      attentionCount: 0,
      lanes: [],
      chats: [chat]
    )
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: [project]))
    XCTAssertEqual(service.remoteMachineRosterChat(sessionId: "lead-rb")?.lead, leadA)

    // 1. Clean rollback when the row still holds the optimistic write.
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadB, projectId: "proj-1")
    XCTAssertEqual(service.remoteMachineRosterChat(sessionId: "lead-rb")?.lead, leadB)
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadA, projectId: "proj-1", ifStill: .some(leadB))
    XCTAssertEqual(service.remoteMachineRosterChat(sessionId: "lead-rb")?.lead, leadA)

    // 2. Newer in-flight avatar/delta must NOT be clobbered by a failed older write's rollback.
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadB, projectId: "proj-1")
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadC, projectId: "proj-1")
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadA, projectId: "proj-1", ifStill: .some(leadB))
    XCTAssertEqual(service.remoteMachineRosterChat(sessionId: "lead-rb")?.lead, leadC)

    // 3. Failed demote (`ifStill: .some(nil)`) restores `leadA` only when still nil,
    // and never clobbers a concurrent re-promotion (`leadC`).
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: nil, projectId: "proj-1")
    XCTAssertNil(service.remoteMachineRosterChat(sessionId: "lead-rb")?.lead)
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadA, projectId: "proj-1", ifStill: .some(nil))
    XCTAssertEqual(service.remoteMachineRosterChat(sessionId: "lead-rb")?.lead, leadA)

    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: nil, projectId: "proj-1")
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadC, projectId: "proj-1")
    service.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-rb", lead: leadA, projectId: "proj-1", ifStill: .some(nil))
    XCTAssertEqual(service.remoteMachineRosterChat(sessionId: "lead-rb")?.lead, leadC)
  }

  func testLeadCrewStatusPrecedenceMatchesDesktopWhileNonLeadAndShellKeepGlobalRank() {
    let now = ISO8601DateFormatter().date(from: "2026-12-24T10:00:00Z")!
    let leadConfig = createDefaultLeadConfig(seed: "lead-crew", promotedAt: "2026-12-24T09:00:00Z")

    let lead = makeSession(id: "lead-crew", laneId: "lane-main", status: "running", runtimeState: "idle", lead: leadConfig)
    let failedChild = makeSession(
      id: "c-failed",
      laneId: "lane-a",
      status: "failed",
      runtimeState: "failed",
      spawnKind: .subagent,
      parentId: "lead-crew"
    )
    let runningA = makeSession(
      id: "c-run-1",
      laneId: "lane-b",
      status: "running",
      runtimeState: "running",
      spawnKind: .subagent,
      parentId: "lead-crew"
    )
    let runningB = makeSession(
      id: "c-run-2",
      laneId: "lane-c",
      status: "running",
      runtimeState: "running",
      spawnKind: .subagent,
      parentId: "lead-crew"
    )
    let needsYouChild = makeSession(
      id: "c-needs",
      laneId: "lane-d",
      status: "running",
      runtimeState: "waiting-input",
      pendingInputItemId: "ask-1",
      spawnKind: .subagent,
      parentId: "lead-crew"
    )

    // 1. Global WorkNestedStatus ranks `failed > needsYou > running`, while Lead
    // status applies `needsYou > running > failed` using explicit crew counts.
    let runningOverFailed = [lead, failedChild, runningA, runningB]
    let runIndex = workIndexNestedSubagents(
      sessions: runningOverFailed,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(runningOverFailed.map(\.id))
    )
    let runMark = workNestedSubagentMarks(from: runIndex, sessions: runningOverFailed, chatSummaries: [:], now: now)["lead-crew"]
    XCTAssertEqual(runMark?.status, .failed)
    XCTAssertEqual(runMark?.runningCount, 2)
    XCTAssertEqual(runMark?.needsYouCount, 0)
    let runStatus = workLeadStatus(session: lead, summary: nil, crew: runMark, now: now)
    XCTAssertEqual(runStatus.appearance.state, .working)
    XCTAssertEqual(runStatus.urgency, .none)

    // 2. Needs-you outranks both running and failed for Leads while keeping counts exact.
    let allCrew = [lead, failedChild, runningA, needsYouChild]
    let needsIndex = workIndexNestedSubagents(
      sessions: allCrew,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(allCrew.map(\.id))
    )
    let needsMark = workNestedSubagentMarks(from: needsIndex, sessions: allCrew, chatSummaries: [:], now: now)["lead-crew"]
    XCTAssertEqual(needsMark?.status, .failed)
    XCTAssertEqual(needsMark?.runningCount, 1)
    XCTAssertEqual(needsMark?.needsYouCount, 1)
    let needsStatus = workLeadStatus(session: lead, summary: nil, crew: needsMark, now: now)
    XCTAssertEqual(needsStatus.appearance.state, .blocked)
    XCTAssertEqual(needsStatus.urgency, .needsYou)

    // 3. Failed surfaces for a Lead when no crew needs you or is actively running.
    let failedOnly = [lead, failedChild]
    let failIndex = workIndexNestedSubagents(
      sessions: failedOnly,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(failedOnly.map(\.id))
    )
    let failMark = workNestedSubagentMarks(from: failIndex, sessions: failedOnly, chatSummaries: [:], now: now)["lead-crew"]
    XCTAssertEqual(failMark?.status, .failed)
    XCTAssertEqual(failMark?.runningCount, 0)
    XCTAssertEqual(failMark?.needsYouCount, 0)
    let failStatus = workLeadStatus(session: lead, summary: nil, crew: failMark, now: now)
    XCTAssertEqual(failStatus.appearance.state, .blocked)
    XCTAssertEqual(failStatus.urgency, .failed)

    // 4. Non-Lead parent rows & shell drawers preserve desktop's `failed > needsYou > running` rank.
    let regularParent = makeSession(id: "reg-parent", laneId: "lane-reg", status: "running", runtimeState: "idle", lead: nil)
    let regFailed = makeSession(id: "reg-c-fail", laneId: "lane-reg", status: "failed", runtimeState: "failed", spawnKind: .subagent, parentId: "reg-parent")
    let regNeeds = makeSession(id: "reg-c-needs", laneId: "lane-reg", status: "running", runtimeState: "waiting-input", pendingInputItemId: "ask-2", spawnKind: .subagent, parentId: "reg-parent")
    let regRunning = makeSession(id: "reg-c-run", laneId: "lane-reg", status: "running", runtimeState: "running", spawnKind: .subagent, parentId: "reg-parent")
    let regAll = [regularParent, regFailed, regNeeds, regRunning]
    let regIndex = workIndexNestedSubagents(
      sessions: regAll,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(regAll.map(\.id))
    )
    let regMark = workNestedSubagentMarks(from: regIndex, sessions: regAll, chatSummaries: [:], now: now)["reg-parent"]
    XCTAssertEqual(regMark?.status, .failed, "Non-Lead parent mark must keep failed > needsYou > running")
    XCTAssertEqual(regMark?.runningCount, 1)
    XCTAssertEqual(regMark?.needsYouCount, 1)

    let failedShell = makeSession(
      id: "sh-fail",
      laneId: "lane-reg",
      toolType: "shell",
      status: "failed",
      runtimeState: "failed",
      chatSessionId: "reg-parent"
    )
    let needsShell = makeSession(
      id: "sh-needs",
      laneId: "lane-reg",
      toolType: "shell",
      status: "running",
      runtimeState: "waiting-input",
      chatSessionId: "reg-parent",
      pendingInputItemId: "ask-sh"
    )
    let runShell = makeSession(
      id: "sh-run",
      laneId: "lane-reg",
      toolType: "shell",
      status: "running",
      runtimeState: "running",
      chatSessionId: "reg-parent"
    )
    let shellFiling = workAttachedShellGroupsByParentId(
      sessions: [regularParent, failedShell, needsShell, runShell],
      nestedChildToRootParentId: [:],
      chatSummaries: [:],
      now: now
    )
    // Without a shell drawer, failed/asking/running attached shells stay rows of
    // their own instead of hiding in a filed group.
    XCTAssertTrue(shellFiling.filedShellIds.isEmpty)
    XCTAssertNil(shellFiling.groupsByParentId["reg-parent"])

    // 5. `.byStatus` and `.byTime` preserve Lead crew marks while skipping non-Lead parents and flat-listing rows.
    for org in [WorkSessionOrganization.byStatus, .byTime] {
      let presentation = buildWorkRootSessionPresentation(
        sessions: runningOverFailed + regAll,
        optimisticSessions: [:],
        chatSummaries: [:],
        archivedSessionIds: [],
        selectedStatus: .all,
        selectedLaneId: "all",
        searchText: "",
        organization: org,
        orderedLanes: [],
        now: now
      )
      let mark = presentation.subagentMarkByParentId["lead-crew"]
      XCTAssertEqual(mark?.runningCount, 2)
      XCTAssertEqual(mark?.needsYouCount, 0)
      XCTAssertEqual(workLeadStatus(session: lead, summary: nil, crew: mark, now: now).appearance.state, .working)
      XCTAssertNil(presentation.subagentMarkByParentId["reg-parent"])
      XCTAssertTrue(presentation.topLevelDisplaySessionIds.contains("c-run-1"))
      XCTAssertTrue(presentation.topLevelDisplaySessionIds.contains("c-run-2"))
    }
  }

  func testNewLeadStartConfigOmitsStarterDefinitionAndDraftPreservesSavedBaseline() throws {
    let config = newLeadStartConfig(promotedAt: "2026-12-24T09:00:00Z")
    XCTAssertNil(config.avatar.definition)
    XCTAssertEqual(config.avatar.material, .fluffy)

    let encoded = try XCTUnwrap(SessionLeadConfigCoding.encode(config))
    XCTAssertFalse(encoded.contains("\"definition\""), "Omitted definition lets host Stage 1 Jev quick-pick run")
    XCTAssertFalse(resolveLeadAvatarSpec(config, seed: "lead-new").body.path.isEmpty)

    // Sequential picks after markSaved must build on the saved baseline rather than clobbering prior shape picks.
    var draft = LeadAvatarDraft(lead: config, seed: "lead-new")
    let rocket = try XCTUnwrap(lookupLeadCatalogItem("rocket")?.spec)
    draft.pick(spec: rocket)
    let firstEdit = draft
    let firstSaved = firstEdit.config()
    XCTAssertEqual(firstSaved.avatar.definition?.id, "rocket")
    draft.markSaved(firstEdit, saved: firstSaved)

    draft.pick(color: LeadColorPreset(id: "mint", label: "Mint", hex: "#3ecf8e"))
    let secondSaved = draft.config()
    XCTAssertEqual(secondSaved.avatar.definition?.id, "rocket")
    XCTAssertEqual(secondSaved.avatar.color, "#3ecf8e")

    // Unpicked spec in markSaved must still converge to the authoritative saved spec (no split preview/saved state).
    let lightning = try XCTUnwrap(lookupLeadCatalogItem("lightning")?.spec)
    var unpickedDraft = LeadAvatarDraft(lead: firstSaved, seed: "lead-new")
    unpickedDraft.pick(color: LeadColorPreset(id: "sky", label: "Sky", hex: "#38bdf8"))
    let colorOnlyEdit = unpickedDraft
    var lightningGenerated = firstSaved
    lightningGenerated.avatar.definition = lightning
    unpickedDraft.adoptGenerated(lightningGenerated, for: colorOnlyEdit)
    XCTAssertEqual(unpickedDraft.spec.id, "lightning")
    var serverSaved = colorOnlyEdit.config()
    serverSaved.avatar.definition = rocket
    unpickedDraft.markSaved(colorOnlyEdit, saved: serverSaved)
    XCTAssertEqual(unpickedDraft.spec.id, "rocket")
  }

  func testLeadAuditUnfilteredCrewMarks() {
    let now = workParsedDate("2026-12-24T10:00:00Z")!
    let leadConfig = createDefaultLeadConfig(seed: "lead-wait", promotedAt: "2026-12-24T09:00:00Z")
    let lead = makeSession(
      id: "lead-wait", laneId: "lane-lead", title: "Release Lead",
      status: "idle", runtimeState: "idle", lead: leadConfig
    )
    let runningChild = makeSession(
      id: "crew-run", laneId: "lane-worker", title: "Worker",
      status: "running", runtimeState: "running", spawnKind: .subagent, parentId: lead.id
    )
    var archivedChild = makeSession(
      id: "crew-arch", laneId: "lane-old", title: "Old Worker",
      status: "failed", runtimeState: "failed", spawnKind: .subagent, parentId: lead.id
    )
    archivedChild.archivedAt = "2026-12-24T09:30:00Z"

    // Under Waiting filter, runningChild is filtered out of displaySessions, yet Lead crew marks
    // must still read unfilteredNesting across every organization so the Lead renders Working (not Done).
    for org in [WorkSessionOrganization.byLane, .byStatus, .byTime] {
      let pres = buildWorkRootSessionPresentation(
        sessions: [lead, runningChild, archivedChild],
        optimisticSessions: [:],
        chatSummaries: [:],
        archivedSessionIds: [archivedChild.id],
        selectedStatus: .waiting,
        selectedLaneId: "all",
        searchText: "",
        organization: org,
        orderedLanes: [],
        now: now
      )
      XCTAssertEqual(pres.displaySessions.map(\.id), [lead.id])
      let mark = pres.subagentMarkByParentId[lead.id]
      XCTAssertEqual(mark?.runningCount, 1)
      XCTAssertEqual(mark?.status, .running, "Archived failed child must not poison live Lead crew mark")
      XCTAssertEqual(workLeadStatus(session: lead, summary: nil, crew: mark, now: now).appearance.state, .working)
    }
  }

  @MainActor
  func testGenerateLeadAvatarGuardsAgainstDemotedLocalAndRosterResurrection() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-lead-w51-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let db = DatabaseService(baseURL: dir)
    let sync = SyncService(database: db)
    defer {
      sync.disconnect(clearCredentials: false)
      db.close()
      try? FileManager.default.removeItem(at: dir)
    }

    try db.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('proj-1', '/tmp/p', 'P', 'main', '2026-12-24T09:00:00.000Z', '2026-12-24T09:00:00.000Z');
    """)
    db.setActiveProjectId("proj-1")
    let lane = RemoteRosterLane(id: "lane-1", name: "Main", color: "#3b82f6", icon: nil, laneType: "primary", branchRef: "main").asLaneSummary()
    try db.replaceLaneSnapshots([lane])
    let initialLead = createDefaultLeadConfig(seed: "lead-1", promotedAt: "2026-12-24T09:00:00Z")
    var generatedLead = initialLead
    generatedLead.avatar.color = "#3ecf8e"
    try db.replaceTerminalSessions([makeSession(id: "lead-1", laneId: "lane-1", lead: initialLead)])

    // Active Lead accepts generated avatar update.
    XCTAssertTrue(try db.updateSessionLeadIfNonNil(sessionId: "lead-1", to: generatedLead))
    XCTAssertEqual(db.fetchSession(id: "lead-1")?.lead?.avatar.color, "#3ecf8e")

    // After demote (`lead_json = NULL`), late generated avatar MUST NOT resurrect the Lead.
    try db.updateSessionMeta(sessionId: "lead-1", lead: nil, clearLead: true)
    XCTAssertNil(db.fetchSession(id: "lead-1")?.lead)
    var lateGeneratedLead = generatedLead
    lateGeneratedLead.avatar.color = "#f97316"
    XCTAssertFalse(try db.updateSessionLeadIfNonNil(sessionId: "lead-1", to: lateGeneratedLead))
    XCTAssertNil(db.fetchSession(id: "lead-1")?.lead)

    // Same non-nil guard on workspace roster (`ifNonNil: true`) scoped to projectId.
    let demotedChat = RemoteRosterChat(
      id: "lead-1", laneId: "lane-1", title: "Lead", provider: "claude", model: nil,
      toolType: "claude-chat", status: .idle, lead: nil
    )
    let project = RemoteRosterProject(
      projectId: "proj-1", rootPath: "/tmp/p", displayName: "P", iconDataUrl: nil,
      lastOpenedAt: nil, booted: true, runningCount: 0, attentionCount: 0,
      lanes: [], chats: [demotedChat]
    )
    sync.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: [project]))
    XCTAssertFalse(
      sync.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-1", lead: lateGeneratedLead, projectId: "proj-1", ifNonNil: true)
    )
    XCTAssertNil(sync.remoteMachineRosterChat(sessionId: "lead-1")?.lead)
    sync.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-1", lead: initialLead, projectId: "proj-1")
    XCTAssertTrue(
      sync.applyLocalSessionLeadToWorkspaceRoster(sessionId: "lead-1", lead: lateGeneratedLead, projectId: "proj-1", ifNonNil: true)
    )
    XCTAssertEqual(sync.remoteMachineRosterChat(sessionId: "lead-1")?.lead?.avatar.color, "#f97316")
  }

  func testNestedLeadFlatteningBoundariesAndAttachedCliPullUp() {
    let leadConfig = SessionLeadConfig(promotedAt: "2026-12-24T09:00:00Z", avatar: LeadAvatarConfig(manuallyCustomized: false))
    let now = Date(timeIntervalSince1970: 1_798_106_400) // 2026-12-24T10:00:00Z
    let outer = makeSession(id: "outer", laneId: "lane-1", status: "running", runtimeState: "running")

    // 1. Active promoted subagent Lead stays top-level instead of tucking under its spawner.
    let activeLead = makeSession(
      id: "lead-active",
      laneId: "lane-1",
      status: "ready",
      runtimeState: "idle",
      spawnKind: .subagent,
      parentId: "outer",
      lead: leadConfig
    )
    let pinnedSettledLead = makeSession(
      id: "lead-pinned-settled",
      laneId: "lane-1",
      pinned: true,
      status: "ended",
      runtimeState: "ended",
      settledAt: "2026-12-24T09:30:00Z",
      spawnKind: .subagent,
      parentId: "outer",
      lead: leadConfig
    )
    let childOfActiveLead = makeSession(
      id: "child-active-lead",
      laneId: "lane-2",
      status: "running",
      runtimeState: "running",
      spawnKind: .subagent,
      parentId: "lead-active"
    )
    let activeSessions = [outer, activeLead, pinnedSettledLead, childOfActiveLead]
    let activeIndex = workIndexNestedSubagents(
      sessions: activeSessions,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(activeSessions.map(\.id))
    )
    XCTAssertFalse(activeIndex.nestedChildIds.contains("lead-active"))
    XCTAssertFalse(activeIndex.nestedChildIds.contains("lead-pinned-settled"))
    XCTAssertEqual(activeIndex.nestedChildToRootParentId["child-active-lead"], "lead-active")

    // 2. A nested Lead that an older host settled stays top-level too, and keeps
    //    its own subtree and shells.
    let settledLead = makeSession(
      id: "lead-settled",
      laneId: "lane-1",
      status: "ended",
      runtimeState: "ended",
      settledAt: "2026-12-24T09:30:00Z",
      spawnKind: .subagent,
      parentId: "outer",
      lead: leadConfig
    )
    let doneChildOfSettledLead = makeSession(
      id: "done-sub-of-lead",
      laneId: "lane-2",
      status: "ended",
      runtimeState: "ended",
      settledAt: "2026-12-24T09:20:00Z",
      spawnKind: .subagent,
      parentId: "lead-settled"
    )
    let askingCliOnSettledLead = makeSession(
      id: "cli-asking",
      laneId: "lane-2",
      toolType: "claude",
      status: "running",
      runtimeState: "waiting_input",
      chatSessionId: "lead-settled",
      pendingInputItemId: "ask-1"
    )
    let idleShellOnSettledLead = makeSession(
      id: "shell-idle",
      laneId: "lane-2",
      toolType: "shell",
      status: "idle",
      runtimeState: "idle",
      chatSessionId: "lead-settled"
    )
    let settledSessions = [outer, settledLead, doneChildOfSettledLead, askingCliOnSettledLead, idleShellOnSettledLead]
    let settledIndex = workIndexNestedSubagents(
      sessions: settledSessions,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(settledSessions.map(\.id))
    )
    XCTAssertFalse(settledIndex.nestedChildIds.contains("lead-settled"))
    XCTAssertEqual(settledIndex.nestedChildToRootParentId["done-sub-of-lead"], "lead-settled")
    let shellFiling = workAttachedShellGroupsByParentId(
      sessions: settledSessions,
      nestedChildToRootParentId: settledIndex.nestedChildToRootParentId,
      chatSummaries: [:],
      now: now
    )
    // An idle shell stays bound to `lead-settled`, never hopping to `outer`.
    // One that waits for input keeps its own row: the shelf has no shell drawer.
    XCTAssertEqual(shellFiling.groupsByParentId["lead-settled"]?.children.map(\.id), ["shell-idle"])
    XCTAssertFalse(shellFiling.filedShellIds.contains("cli-asking"))
    XCTAssertNil(shellFiling.groupsByParentId["outer"])
    // A running attached shell keeps a row of its own on iPhone (no drawer).
    XCTAssertTrue(workIsTopLevelWorkSession(
      session: makeSession(
        id: "shell-running",
        laneId: "lane-2",
        toolType: "shell",
        status: "running",
        runtimeState: "running",
        chatSessionId: "lead-settled"
      ),
      rosterById: Dictionary(uniqueKeysWithValues: (settledSessions + [makeSession(
        id: "shell-running",
        laneId: "lane-2",
        toolType: "shell",
        status: "running",
        runtimeState: "running",
        chatSessionId: "lead-settled"
      )]).map { ($0.id, $0) }),
      nesting: settledIndex,
      chatSummaries: [:],
      now: now
    ))

    // 3. A corrupted parent loop refuses to nest.
    let cycA = makeSession(id: "cyc-a", laneId: "lane-1", status: "ended", runtimeState: "ended", settledAt: "2026-12-24T09:10:00Z", spawnKind: .subagent, parentId: "cyc-b")
    let cycB = makeSession(id: "cyc-b", laneId: "lane-1", status: "ended", runtimeState: "ended", settledAt: "2026-12-24T09:10:00Z", spawnKind: .subagent, parentId: "cyc-a")
    let cycIndex = workIndexNestedSubagents(sessions: [cycA, cycB], chatSummaries: [:], now: now, visibleParentIds: ["cyc-a", "cyc-b"])
    XCTAssertTrue(cycIndex.nestedChildIds.isEmpty)

    // 4. A pinned+settled unsnoozed Lead stays active on the top Leads shelf and
    //    keeps owning its running subagent instead of ejecting it into the host lane.
    let pinnedSettledOwner = makeSession(
      id: "lead-pinned-settled-owner",
      laneId: "lane-1",
      pinned: true,
      status: "ended",
      runtimeState: "ended",
      settledAt: "2026-12-24T09:10:00Z",
      lead: leadConfig
    )
    let runningChildOfPinnedLead = makeSession(
      id: "sub-running-under-pinned-lead",
      laneId: "lane-1",
      status: "running",
      runtimeState: "running",
      spawnKind: .subagent,
      parentId: "lead-pinned-settled-owner"
    )
    let pinnedLeadIndex = workIndexNestedSubagents(
      sessions: [pinnedSettledOwner, runningChildOfPinnedLead],
      chatSummaries: [:],
      now: now,
      visibleParentIds: ["lead-pinned-settled-owner", "sub-running-under-pinned-lead"]
    )
    XCTAssertEqual(pinnedLeadIndex.nestedChildToRootParentId["sub-running-under-pinned-lead"], "lead-pinned-settled-owner")
  }

  // MARK: - Helper

  /// What goes is what the sheet shows as ticked: never a lane on a computer
  /// that is off, and a saved copy only together with the chat that started it.
  @MainActor
  func testDeleteLeadLeavesLanesThatAreOffAndCountsWhatGoes() throws {
    let baseURL = FileManager.default.temporaryDirectory.appendingPathComponent("lead-delete-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    let service = SyncService(database: database)
    defer {
      service.disconnect(clearCredentials: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }
    let lead = makeSession(id: "lead", laneId: "own", lead: createDefaultLeadConfig(seed: "lead", promotedAt: "2026-12-24T09:00:00Z"))
    let mac = SyncPlace(machineKey: "device:mac", projectId: "p", rootPath: nil)
    let gone = SyncPlace(machineKey: "machine:gone", projectId: nil, rootPath: nil)
    func row(_ id: String, _ kind: WorkLeadDeleteRow.Kind, at place: SyncPlace, own: Bool = false, off: Bool = false, crew: [TerminalSessionSummary]) -> WorkLeadDeleteRow {
      WorkLeadDeleteRow(
        id: id, kind: kind, own: own, name: id, branch: nil, computer: "Mac", place: place, laneId: id, listedLaneId: id,
        target: nil, cloud: nil, gone: kind == .chats, off: off, crew: crew
      )
    }
    let onOff = makeSession(id: "on-off", laneId: "off", spawnKind: .subagent, parentId: "lead")
    let helper = makeSession(id: "helper", laneId: "on", spawnKind: .subagent, parentId: "lead")
    let stranger = makeSession(id: "stranger", laneId: "on")
    let parent = makeSession(id: "parent", laneId: "gone-a", spawnKind: .subagent, parentId: "lead")
    let child = makeSession(id: "child", laneId: "gone-b", spawnKind: .subagent, parentId: "parent")
    let rows = [
      row("own", .lane, at: mac, own: true, crew: []),
      row("on", .lane, at: mac, crew: [helper]),
      row("off", .lane, at: mac, off: true, crew: [onOff]),
      row("gone-a", .chats, at: gone, crew: [parent]),
      row("gone-b", .chats, at: gone, crew: [child]),
    ]
    let clean = WorkLeadWorkCheck.lane(LaneDeleteRisk(branchRef: "refs/heads/x", dirty: false, unpushedCommitCount: 0, remoteBranchExists: false, ignoredFiles: nil))
    let model = WorkLeadDeleteModel(
      previewPlan: WorkLeadDeletePlan(lead: lead, place: mac, threads: [], threadPlaces: [:], threadCount: 0),
      sync: service, rows: rows, work: ["own": clean, "on": clean],
      listed: ["own": [lead], "on": [helper, stranger], "off": [onOff]],
      chatTicks: ["child": false], ticks: ["off": true]
    )
    XCTAssertFalse(model.goes(rows[2]))
    XCTAssertTrue(model.isLocked(rows[2]))
    XCTAssertEqual(model.lanesGoing.map(\.id), ["own", "on"])
    // helper, stranger, parent, and child with its parent; the Lead is not counted.
    XCTAssertEqual(model.confirmLabel, "Delete Lead")
    XCTAssertTrue(model.liveCountsLine.contains("2 lanes"))
    XCTAssertTrue(model.liveCountsLine.contains("4 chats"))
    let childChat = try XCTUnwrap(model.chats["gone-b"]?.first)
    model.toggle(try XCTUnwrap(model.chats["gone-a"]?.first), in: rows[3], false)
    XCTAssertFalse(model.goes(childChat, in: rows[4]))
    // The one tick for all lanes brings back no kept chat, and no branch that nobody saw.
    model.toggleSubagents(true)
    model.setSubagentDepth(.remoteBranch, true)
    XCTAssertFalse(model.depth(rows[1]).remoteBranch)
    XCTAssertEqual(model.chatsGoing.map(\.id).sorted(), ["helper", "stranger"])
  }

  private func makeSession(
    id: String,
    laneId: String,
    toolType: String = "claude-chat",
    title: String = "Chat",
    pinned: Bool = false,
    status: String = "running",
    runtimeState: String = "running",
    settledAt: String? = nil,
    chatSessionId: String? = nil,
    pendingInputItemId: String? = nil,
    spawnKind: AgentChatSpawnKind? = nil,
    parentId: String? = nil,
    lead: SessionLeadConfig? = nil
  ) -> TerminalSessionSummary {
    TerminalSessionSummary(
      id: id,
      laneId: laneId,
      laneName: laneId,
      ptyId: nil,
      tracked: false,
      pinned: pinned,
      manuallyNamed: false,
      goal: nil,
      toolType: toolType,
      title: title,
      status: status,
      startedAt: "2026-12-24T09:00:00Z",
      endedAt: nil,
      lastActivityAt: "2026-12-24T09:59:00Z",
      archivedAt: nil,
      settledAt: settledAt,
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
      chatSessionId: chatSessionId,
      pendingInputItemId: pendingInputItemId,
      orchestrationParentSessionId: parentId,
      spawnKind: spawnKind,
      lead: lead
    )
  }
}
