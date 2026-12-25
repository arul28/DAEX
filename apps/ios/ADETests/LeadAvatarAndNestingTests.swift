import CoreGraphics
import Foundation
import XCTest
@testable import ADE

/// Pure non-UI contract tests for DAEX Leads on iOS:
/// - `SvgPathParser` (`open-bot-avatar` v1 SVG `d` command & elliptical arc coverage + fallback)
/// - `SessionLeadConfig`, `TerminalSessionSummary`, `RemoteRosterChat`, `AgentChatEventEnvelope` wire decoding & equality
/// - `WorkSpawnNesting` cross-lane Lead child hiding, `remote:` parent unwrapping, grandchild flattening,
///   `peer` pop-out, quiet-parent pull-up, and `workChatChildRoster` `managed` routing.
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
    let crossLaneRegularChild = makeSession(
      id: "child-reg-cross",
      laneId: "lane-feature-c",
      spawnKind: .subagent,
      parentId: "reg-1"
    )

    let all = [leadParent, regularParent, crossLaneLeadChild, remoteRefLeadChild, crossLaneRegularChild]
    let index = workIndexNestedSubagents(
      sessions: all,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(all.map(\.id))
    )

    XCTAssertTrue(index.nestedChildIds.contains("child-cross"))
    XCTAssertEqual(index.nestedChildToRootParentId["child-cross"], "lead-1")
    XCTAssertTrue(index.nestedChildIds.contains("child-remote-ref"))
    XCTAssertEqual(index.nestedChildToRootParentId["child-remote-ref"], "lead-1")

    // Non-Lead must NOT tuck cross-lane children
    XCTAssertFalse(index.nestedChildIds.contains("child-reg-cross"))
  }

  func testLeadGrandchildFlatteningAndPeerPopOut() {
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

    let all = [lead, child, grandchild, peer]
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
  }

  func testQuietLeadPullsUpActiveChildrenWhileKeepingDoneChildrenFiled() {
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

    // Quiet Lead pulls up active and needs-you children so they stay visible at top level
    XCTAssertFalse(index.nestedChildIds.contains("child-running"))
    XCTAssertFalse(index.nestedChildIds.contains("child-needs-you"))
    // Done child stays filed under the settled Lead
    XCTAssertTrue(index.nestedChildIds.contains("child-done"))
    XCTAssertEqual(index.nestedChildToRootParentId["child-done"], "lead-settled")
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
      focusedMachineKey: nil,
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

    draft.pick(colorHex: "#8b5cf6")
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
    repicked.pick(colorHex: "#38bdf8")
    repicked.adoptGenerated(made, for: draft)
    XCTAssertEqual(repicked.config().avatar.color, "#38bdf8", "A pick made while it drew stays")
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

  // MARK: - Lead thread

  func testLeadThreadHidesCrewTrafficAndQuietTurnsOnly() {
    let transcript = parseWorkChatTranscript(leadThreadJSONL)
    func texts(isLead: Bool) -> [String] {
      buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: isLead
      ).timeline.map { entry in
        switch entry.payload {
        case .message(let message): return message.markdown
        case .turnEndMarker(let marker): return "end:\(marker.turnId)"
        case .subagent, .subagentGrid: return "crew"
        case .toolCard, .toolGroup: return "tool"
        case .eventCard(let card): return card.spawnCompletionChildId == nil ? card.kind : "crew"
        default: return "other"
        }
      }
    }

    XCTAssertEqual(texts(isLead: true), [
      "Ship the release", "tool", "On it", "end:t1", "The release is out",
    ])
    let plain = texts(isLead: false)
    XCTAssertTrue(plain.contains("crew"), "\(plain)")
    XCTAssertTrue(plain.contains("Noted, nothing for the person"), "\(plain)")

    // The thread engine's incremental fold draws the same thread, one event at a time.
    var fold = ChatThreadTimelineFold()
    for count in 1...transcript.count {
      let prefix = Array(transcript.prefix(count))
      let full = buildWorkChatTimelineSnapshot(
        transcript: prefix, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true
      )
      let resumed = fold.snapshot(
        transcript: prefix, artifacts: [], localEchoMessages: [], usageLimitTurnId: nil, isLead: true
      )
      XCTAssertEqual(resumed.timeline, full.timeline)
      XCTAssertEqual(resumed.signature, full.signature)
    }
  }

  func testCompletedLeadUserUpdateIsNotTaggedStreamingDuringSubsequentQuietWake() {
    let subsequentWake = """
      {"sessionId":"lead-1","timestamp":"2026-12-24T10:01:00.000Z","sequence":14,"event":{"type":"status","turnStatus":"started","turnId":"t3"}}
      {"sessionId":"lead-1","timestamp":"2026-12-24T10:01:01.000Z","sequence":15,"event":{"type":"tool_call","tool":"Bash","args":{"command":"git status"},"itemId":"i3","turnId":"t3"}}
      """
    let transcript = parseWorkChatTranscript(leadThreadJSONL + "\n" + subsequentWake)
    let full = buildWorkChatTimelineSnapshot(
      transcript: transcript,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: [],
      isLead: true
    )
    var fold = ChatThreadTimelineFold()
    let resumed = fold.snapshot(
      transcript: transcript,
      artifacts: [],
      localEchoMessages: [],
      usageLimitTurnId: nil,
      isLead: true
    )

    XCTAssertTrue(full.transcriptIndicatesActiveTurn)
    XCTAssertNil(full.latestMessageAssistantId, "Completed leadUserUpdate from quiet turn t2 must not be tagged streaming during quiet wake t3")
    XCTAssertNil(full.latestMessageAssistantItemId)
    XCTAssertEqual(resumed.latestMessageAssistantId, full.latestMessageAssistantId)
    XCTAssertEqual(resumed.liveTurnEntryIds, full.liveTurnEntryIds)

    let updateEntry = full.timeline.first { entry in
      if case .message(let message) = entry.payload {
        return message.markdown == "The release is out"
      }
      return false
    }
    XCTAssertNotNil(updateEntry)
    if let updateEntry {
      XCTAssertFalse(full.liveTurnEntryIds.contains(updateEntry.id))
    }
  }

  // MARK: - Delete Safety, Crew Precedence & Start Config Contracts

  func testLeadDeletePlanTracksDeletedComputerSavedCopiesForPermanentWarning() {
    let leadConfig = createDefaultLeadConfig(seed: "lead-del", promotedAt: "2026-12-24T09:00:00Z")
    let lead = makeSession(id: "lead-del", laneId: "lane-main", lead: leadConfig)
    let liveThread = makeSession(id: "t-live", laneId: "lane-a", spawnKind: .subagent, parentId: "lead-del")
    let goneThread = makeSession(id: "t-gone", laneId: "lane-b", spawnKind: .subagent, parentId: "lead-del")

    let safePlan = WorkLeadDeletePlan(
      lead: lead,
      threads: [liveThread],
      threadCount: 1,
      cloudCount: 1,
      leadComputerGone: false,
      deletedThreadIds: []
    )
    XCTAssertEqual(safePlan.deletedThreadCount, 0)
    XCTAssertFalse(safePlan.warnsPermanentSavedCopyLoss)

    let mixedPlan = WorkLeadDeletePlan(
      lead: lead,
      threads: [liveThread, goneThread],
      threadCount: 2,
      cloudCount: 2,
      leadComputerGone: false,
      deletedThreadIds: ["t-gone"]
    )
    XCTAssertEqual(mixedPlan.deletedThreadCount, 1)
    XCTAssertTrue(mixedPlan.warnsPermanentSavedCopyLoss)

    let goneLeadPlan = WorkLeadDeletePlan(
      lead: lead,
      threads: [liveThread],
      threadCount: 1,
      cloudCount: 1,
      leadComputerGone: true,
      deletedThreadIds: []
    )
    XCTAssertTrue(goneLeadPlan.warnsPermanentSavedCopyLoss)
  }

  func testLeadCrewStatusPrecedenceMatchesDesktopAndPersistsOutsideByLane() {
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

    // 1. Running crew outranks an older failed child (`running > failed`) and preserves runningCount.
    let runningOverFailed = [lead, failedChild, runningA, runningB]
    let runIndex = workIndexNestedSubagents(
      sessions: runningOverFailed,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(runningOverFailed.map(\.id))
    )
    let runMark = workNestedSubagentMarks(from: runIndex, sessions: runningOverFailed, chatSummaries: [:], now: now)["lead-crew"]
    XCTAssertEqual(runMark?.status, .running)
    XCTAssertEqual(runMark?.runningCount, 2)
    XCTAssertEqual(leadAvatarAppearance(session: lead, summary: nil, crew: runMark, now: now).state, .working)
    XCTAssertEqual(workLeadUrgency(session: lead, summary: nil, crew: runMark, now: now), .none)

    // 2. Needs-you outranks both running and failed (`needsYou > running > failed`) while keeping runningCount accurate.
    let allCrew = [lead, failedChild, runningA, needsYouChild]
    let needsIndex = workIndexNestedSubagents(
      sessions: allCrew,
      chatSummaries: [:],
      now: now,
      visibleParentIds: Set(allCrew.map(\.id))
    )
    let needsMark = workNestedSubagentMarks(from: needsIndex, sessions: allCrew, chatSummaries: [:], now: now)["lead-crew"]
    XCTAssertEqual(needsMark?.status, .needsYou)
    XCTAssertEqual(needsMark?.runningCount, 1)
    XCTAssertEqual(leadAvatarAppearance(session: lead, summary: nil, crew: needsMark, now: now).state, .blocked)
    XCTAssertEqual(workLeadUrgency(session: lead, summary: nil, crew: needsMark, now: now), .needsYou)

    // 3. Failed surfaces when no crew needs you or is actively running.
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
    XCTAssertEqual(leadAvatarAppearance(session: lead, summary: nil, crew: failMark, now: now).state, .blocked)
    XCTAssertEqual(workLeadUrgency(session: lead, summary: nil, crew: failMark, now: now), .failed)

    // 4. `.byStatus` and `.byTime` preserve Lead crew marks while keeping flat rows un-nested.
    for org in [WorkSessionOrganization.byStatus, .byTime] {
      let presentation = buildWorkRootSessionPresentation(
        sessions: runningOverFailed,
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
      XCTAssertEqual(presentation.subagentMarkByParentId["lead-crew"]?.status, .running)
      XCTAssertEqual(presentation.subagentMarkByParentId["lead-crew"]?.runningCount, 2)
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

    draft.pick(colorHex: "#3ecf8e")
    let secondSaved = draft.config()
    XCTAssertEqual(secondSaved.avatar.definition?.id, "rocket")
    XCTAssertEqual(secondSaved.avatar.color, "#3ecf8e")
  }

  private var leadThreadJSONL: String {
    let events = [
      #"{"type":"user_message","text":"Ship the release","turnId":"t1"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"ls"},"itemId":"i1","turnId":"t1"}"#,
      #"{"type":"tool_result","tool":"Bash","result":"ok","itemId":"i1","turnId":"t1","status":"completed"}"#,
      #"{"type":"subagent_started","taskId":"chat:c1","agentId":"c1","agentType":"subagent","description":"Build","turnId":"t1"}"#,
      #"{"type":"text","text":"On it","turnId":"t1"}"#,
      #"{"type":"done","turnId":"t1","status":"completed"}"#,
      #"{"type":"user_message","text":"raw child report","turnId":"t2","metadata":{"leadRelay":true,"spawnCompletion":{"childSessionId":"c1","childTitle":"Build","status":"completed"}}}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"cat log"},"itemId":"i2","turnId":"t2"}"#,
      #"{"type":"tool_result","tool":"Bash","result":"ok","itemId":"i2","turnId":"t2","status":"completed"}"#,
      #"{"type":"text","text":"Checking the build log","turnId":"t2"}"#,
      #"{"type":"text","text":"Noted, nothing for the person","turnId":"t2","metadata":{"leadInternal":true}}"#,
      #"{"type":"text","text":"The release is out","turnId":"t2","metadata":{"leadUserUpdate":true}}"#,
      #"{"type":"done","turnId":"t2","status":"completed","quiet":true}"#,
    ]
    return events.enumerated().map { index, event in
      let second = String(format: "%02d", index)
      return #"{"sessionId":"lead-1","timestamp":"2026-12-24T10:00:\#(second).000Z","sequence":\#(index + 1),"event":\#(event)}"#
    }.joined(separator: "\n")
  }

  // MARK: - Helper

  private func makeSession(
    id: String,
    laneId: String,
    title: String = "Chat",
    status: String = "running",
    runtimeState: String = "running",
    settledAt: String? = nil,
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
      pinned: false,
      manuallyNamed: false,
      goal: nil,
      toolType: "claude-chat",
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
      chatSessionId: nil,
      pendingInputItemId: pendingInputItemId,
      orchestrationParentSessionId: parentId,
      spawnKind: spawnKind,
      lead: lead
    )
  }
}
