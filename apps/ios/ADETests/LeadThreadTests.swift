import Foundation
import XCTest
@testable import ADE

final class LeadThreadTests: XCTestCase {
  func testLeadThreadKeepsConversationAcrossReplayAndLiveWakes() {
    let transcript = parseWorkChatTranscript(leadThreadJSONL)
    func texts(isLead: Bool) -> [String] {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: isLead
      )
      let rows = isLead
        ? WorkLeadConversation(snapshot: snapshot, isStreaming: false).rows(in: snapshot.timeline)
        : snapshot.timeline
      return rows.map { entry in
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
      "Ship the release", "On it", "end:t1", "The release is out",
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
      XCTAssertEqual(resumed.leadTurns, full.leadTurns)
      let activity = workTurnToolActivityIndex(from: resumed.timeline)
      if count == 8 { XCTAssertNotNil(activity.active) }
      if count == transcript.count {
        XCTAssertNil(activity.active)
        XCTAssertEqual(activity.completedByTurnId["t2"]?.members.count, 1)
      }
      XCTAssertEqual(resumed.signature, full.signature)
    }
  }

  func testCompletedLeadUserUpdateIsNotTaggedStreamingDuringSubsequentQuietWake() {
    let subsequentWake = """
      {"sessionId":"lead-1","timestamp":"2026-12-24T10:01:00.000Z","sequence":15,"event":{"type":"status","turnStatus":"started","turnId":"t3"}}
      {"sessionId":"lead-1","timestamp":"2026-12-24T10:01:01.000Z","sequence":16,"event":{"type":"tool_call","tool":"Bash","args":{"command":"git status"},"itemId":"i3","turnId":"t3"}}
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
      // Even when `endedTurnIds` is empty, `leadUserUpdate` is never tagged live.
      let liveWithoutEndedTurns = workEntryIdsAfterLatestTurnEnd(in: full.timeline, endedTurnIds: [])
      XCTAssertFalse(liveWithoutEndedTurns.contains(updateEntry.id))
    }
  }

  func testChildWakeUsesTheLeadTurnWithoutLosingStepsOrAnAction() throws {
    let events = [
      #"{"type":"tool_call","tool":"Bash","args":{"command":"pwd"},"itemId":"old","turnId":"cut-off"}"#,
      #"{"type":"user_message","text":"Ready","turnId":"wake","metadata":{"spawnCompletion":{"spawnKind":"subagent","childSessionId":"child","childTurnId":"other","childTitle":"Build","status":"completed"}}}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"ls"},"itemId":"step","turnId":"wake"}"#,
      #"{"type":"text","text":"Checking","turnId":"wake","itemId":"interim"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"pwd"},"itemId":"late","turnId":"cut-off"}"#,
      #"{"type":"ade_card","variant":"cross_machine_batch_move_approval","cardId":"move","turnId":"wake","state":"live"}"#,
      #"{"type":"user_message","turnId":"wake","text":"Check issues","steerId":"scheduled","deliveryState":"queued","metadata":{"queuedWake":true}}"#,
      #"{"type":"generated_media","mediaKind":"video","tool":"render_video","paths":["clip.mp4"],"itemId":"video","turnId":"wake","status":"completed"}"#,
      #"{"type":"ade_card","variant":"cloud_disk_limit","cardId":"limit","turnId":"wake","state":"terminal"}"#,
      #"{"type":"ade_card","variant":"cross_machine_move_approval","cardId":"move-one","turnId":"wake","state":"live"}"#,
      #"{"type":"text","text":"Published","turnId":"wake","itemId":"result"}"#,
      #"{"type":"done","status":"completed","turnId":"wake"}"#,
      #"{"type":"text","text":"Checking again","turnId":"followup","itemId":"progress"}"#,
      #"{"type":"text","text":"Internal note","turnId":"followup","itemId":"internal","metadata":{"leadInternal":true}}"#,
      #"{"type":"done","status":"completed","turnId":"followup"}"#,
    ]
    for transcript in try transcriptsFromWire(events) {
      func rows(_ count: Int) -> [String] {
        let snapshot = buildWorkChatTimelineSnapshot(
          transcript: Array(transcript.prefix(count)), fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true
        )
        let activity = workTurnToolActivityIndex(from: snapshot.timeline, leadTurns: snapshot.leadTurns)
        let lead = WorkLeadConversation(snapshot: snapshot, isStreaming: true)
        let steps = count < events.count ? activity.active : activity.completedByTurnId["wake"]
        XCTAssertEqual(steps?.members.map(\.id), ["tool:step"])
        return lead.rows(in: snapshot.timeline, toolActivity: activity).map { entry in
          switch entry.payload {
          case .message(let message): return message.markdown
          case .adeCard(let card): return card.variant
          case .toolCard(let card): return card.toolName
          default: return entry.id
          }
        }
      }
      XCTAssertEqual(rows(4), [])
      XCTAssertEqual(rows(5), [], "A late tool from the interrupted check cannot displace the live check")
      XCTAssertEqual(rows(events.count), [
        "cross_machine_batch_move_approval", "render_video", "cloud_disk_limit", "cross_machine_move_approval", "Published",
      ])
    }
  }

  func testRestartNoticeQuietsTurnEndInLeadAndOrdinaryThreads() throws {
    let notice = "\(Brand.name) restarted while this response was running. The agent picks up where it stopped."
    let events = [
      #"{"type":"user_message","text":"Fix the release","turnId":"t1"}"#,
      #"{"type":"text","text":"Starting release","turnId":"t1","itemId":"step"}"#,
      #"{"type":"system_notice","noticeKind":"info","message":"\#(notice)","turnId":"t1"}"#,
      #"{"type":"done","turnId":"t1","status":"interrupted"}"#,
    ]
    for transcript in try transcriptsFromWire(events) {
      let ordinary = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: false
      )
      let folded = workApplyingTurnFolds(ordinary.timeline)
      let ordinaryMarker = try XCTUnwrap(folded.compactMap { entry -> WorkTurnEndMarker? in
        if case .turnEndMarker(let marker) = entry.payload { return marker }
        return nil
      }.first)
      XCTAssertTrue(ordinaryMarker.restartNotice)
      XCTAssertTrue(folded.contains { entry in
        if case .eventCard(let card) = entry.payload { return workIsRestartInterruptedNotice(card.title) }
        return false
      })

      let leadSnapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true
      )
      let rows = WorkLeadConversation(snapshot: leadSnapshot, isStreaming: false).rows(in: leadSnapshot.timeline)
      let leadMarker = try XCTUnwrap(rows.compactMap { entry -> WorkTurnEndMarker? in
        if case .turnEndMarker(let marker) = entry.payload { return marker }
        return nil
      }.first)
      XCTAssertTrue(leadMarker.restartNotice)
      XCTAssertTrue(rows.contains { entry in
        if case .eventCard(let card) = entry.payload { return workIsRestartInterruptedNotice(card.title) }
        return false
      })
    }
  }

  func testPendingInputAnswerKeepsBackgroundTurnClassification() throws {
    let events = [
      #"{"type":"user_message","text":"Check issues","turnId":"wake","metadata":{"scheduledWake":{"kind":"cron","scheduleId":"check"}}}"#,
      #"{"type":"user_message","text":"Yes","turnId":"wake","metadata":{"pendingInputAnswer":{"itemId":"q1"}}}"#,
      #"{"type":"text","text":"Done checking","turnId":"wake","itemId":"answer"}"#,
      #"{"type":"done","turnId":"wake","status":"completed"}"#,
    ]
    for transcript in try transcriptsFromWire(events) {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true
      )
      XCTAssertTrue(snapshot.leadTurns?.background.contains("wake") == true)
      let rows = WorkLeadConversation(snapshot: snapshot, isStreaming: false).rows(in: snapshot.timeline)
      let texts = rows.compactMap { entry -> String? in
        if case .message(let message) = entry.payload { return message.markdown }
        return nil
      }
      XCTAssertEqual(texts, ["Done checking"])
      XCTAssertFalse(rows.contains { entry in
        if case .turnEndMarker = entry.payload { return true }
        return false
      })
    }
  }

  func testPartialTailLateActivityCannotDisplaceOrReviveALiveWake() throws {
    let events = [
      #"{"type":"user_message","text":"Check issues","turnId":"wake","metadata":{"scheduledWake":{"kind":"cron","scheduleId":"check"}}}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"ls"},"itemId":"step","turnId":"wake"}"#,
      #"{"type":"text","text":"Checking","turnId":"wake","itemId":"interim"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"pwd"},"itemId":"late","turnId":"cut-off"}"#,
      #"{"type":"status","turnStatus":"active","turnId":"cut-off"}"#,
      #"{"type":"status","turnStatus":"started","turnId":"older"}"#,
    ]
    for transcript in try transcriptsFromWire(events) {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [],
        isLead: true, hasOlderHistory: true
      )
      XCTAssertEqual(snapshot.leadTurns?.liveCandidate, "wake")
      let activity = workTurnToolActivityIndex(from: snapshot.timeline, leadTurns: snapshot.leadTurns)
      XCTAssertEqual(activity.active?.members.map(\.id), ["tool:step"])
      let rows = WorkLeadConversation(snapshot: snapshot, isStreaming: true).rows(in: snapshot.timeline, toolActivity: activity)
      XCTAssertTrue(rows.isEmpty)
    }
    let finished = events + [
      #"{"type":"done","status":"completed","turnId":"wake"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{},"itemId":"late-again","turnId":"cut-off"}"#,
      #"{"type":"status","turnStatus":"started","turnId":"cut-off"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{},"itemId":"late-new","turnId":"unseen"}"#,
      #"{"type":"status","turnStatus":"running","turnId":"another"}"#,
    ]
    for transcript in try transcriptsFromWire(finished) {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true, hasOlderHistory: true
      )
      XCTAssertNil(snapshot.leadTurns?.liveCandidate)
    }
    let next = finished + [
      #"{"type":"status","turnStatus":"started","turnId":"next"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{},"itemId":"next-step","turnId":"next"}"#,
    ]
    for transcript in try transcriptsFromWire(next) {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true, hasOlderHistory: true
      )
      XCTAssertEqual(snapshot.leadTurns?.liveCandidate, "next")
      let activity = workTurnToolActivityIndex(from: snapshot.timeline, leadTurns: snapshot.leadTurns)
      XCTAssertEqual(activity.active?.members.map(\.id), ["tool:next-step"])
    }
    let toolsOnly = [
      #"{"type":"tool_call","tool":"Bash","args":{"command":"ls"},"itemId":"step","turnId":"wake"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"pwd"},"itemId":"late","turnId":"cut-off"}"#,
    ]
    for transcript in try transcriptsFromWire(toolsOnly) {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [],
        isLead: true, hasOlderHistory: true
      )
      XCTAssertEqual(snapshot.leadTurns?.liveCandidate, "wake")
      let activity = workTurnToolActivityIndex(from: snapshot.timeline, leadTurns: snapshot.leadTurns)
      XCTAssertEqual(activity.active?.members.map(\.id), ["tool:step"])
    }
    let currentStream = [
      #"{"type":"user_message","text":"Check issues","turnId":"first"}"#,
      #"{"type":"text","text":"Done","turnId":"first"}"#,
      #"{"type":"done","turnId":"first","status":"completed"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"ls"},"itemId":"next-step","turnId":"next"}"#,
    ]
    for transcript in try transcriptsFromWire(currentStream) {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true
      )
      XCTAssertEqual(snapshot.leadTurns?.liveCandidate, "next")
    }
  }

  func testLegacyLeadMessagesWithoutTurnIdsKeepOnlyGroupAnswers() throws {
    let events = [
      #"{"type":"user_message","text":"Ship the release"}"#,
      #"{"type":"text","text":"On it","itemId":"a1"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"ls"},"itemId":"i1"}"#,
      #"{"type":"text","text":"Checking the build log","itemId":"a2"}"#,
      #"{"type":"text","text":"The release is out","itemId":"a3"}"#,
      #"{"type":"done","turnId":"","status":"completed"}"#,
      #"{"type":"user_message","text":"What changed?"}"#,
      #"{"type":"text","text":"Still working","itemId":"a4"}"#,
      #"{"type":"text","text":"The build passed","phase":"partial_answer","itemId":"a5"}"#,
      #"{"type":"text","text":"The tests passed","phase":"partial_answer","itemId":"tests"}"#,
      #"{"type":"text","text":"Cleaning up","phase":"commentary","itemId":"cleanup"}"#,
      #"{"type":"done","turnId":"","status":"completed"}"#,
      #"{"type":"user_message","text":"Thanks"}"#,
      #"{"type":"text","text":"You're welcome","itemId":"a6"}"#,
    ]
    for transcript in try transcriptsFromWire(events) {
      let snapshot = buildWorkChatTimelineSnapshot(
        transcript: transcript, fallbackEntries: [], artifacts: [], localEchoMessages: [], isLead: true
      )
      let rows = WorkLeadConversation(snapshot: snapshot, isStreaming: false).rows(in: snapshot.timeline)
      let texts = rows.compactMap { entry -> String? in
        if case .message(let message) = entry.payload { return message.markdown }
        return nil
      }
      XCTAssertEqual(texts, [
        "Ship the release", "On it", "The release is out",
        "What changed?", "Still working", "The build passed", "The tests passed",
        "Thanks", "You're welcome",
      ])
      let streaming = buildWorkChatTimelineSnapshot(
        transcript: Array(transcript.prefix(5)), fallbackEntries: [], artifacts: [],
        localEchoMessages: [WorkLocalEchoMessage(text: "Any news?", timestamp: "2026-12-24T10:00:06.000Z")],
        isLead: true
      )
      let live = WorkLeadConversation(snapshot: streaming, isStreaming: true).rows(in: streaming.timeline)
      XCTAssertEqual(live.compactMap { entry -> String? in
        if case .message(let message) = entry.payload { return message.markdown }
        return nil
      }, ["Ship the release", "On it", "Any news?"])
    }
  }

  private func transcriptsFromWire(_ events: [String]) throws -> [[WorkChatEnvelope]] {
    let wire = events.enumerated().map { index, event in
      #"{"sessionId":"lead-1","timestamp":"2026-12-24T10:00:\#(String(format: "%02d", index)).000Z","sequence":\#(index + 1),"event":\#(event)}"#
    }
    let live = try wire.map { try JSONDecoder().decode(AgentChatEventEnvelope.self, from: Data($0.utf8)) }
    let replay = parseWorkChatTranscript(wire.joined(separator: "\n"))
    return [makeWorkChatTranscript(from: live), replay]
  }

  private var leadThreadJSONL: String {
    let events = [
      #"{"type":"user_message","text":"Ship the release","turnId":"t1"}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"ls"},"itemId":"i1","turnId":"t1"}"#,
      #"{"type":"tool_result","tool":"Bash","result":"ok","itemId":"i1","turnId":"t1","status":"completed"}"#,
      #"{"type":"subagent_started","taskId":"chat:c1","agentId":"c1","agentType":"subagent","description":"Build","turnId":"t1"}"#,
      #"{"type":"text","text":"On it","turnId":"t1"}"#,
      #"{"type":"done","turnId":"t1","status":"completed"}"#,
      #"{"type":"user_message","text":"raw child report","turnId":"t2","metadata":{"leadRelay":true,"spawnCompletion":{"spawnKind":"subagent","childSessionId":"c1","childTurnId":"child-7","childTitle":"Build","status":"completed"}}}"#,
      #"{"type":"tool_call","tool":"Bash","args":{"command":"cat log"},"itemId":"i2","turnId":"t2"}"#,
      #"{"type":"tool_result","tool":"Bash","result":"ok","itemId":"i2","turnId":"t2","status":"completed"}"#,
      #"{"type":"text","text":"Checking the build log","turnId":"t2"}"#,
      #"{"type":"text","text":"Noted, nothing for the person","turnId":"t2","metadata":{"leadInternal":true}}"#,
      #"{"type":"text","text":"The release is out","turnId":"t2","metadata":{"leadUserUpdate":true}}"#,
      #"{"type":"turn_diagnostics","turnId":"t2","moderationChecks":1}"#,
      #"{"type":"done","turnId":"t2","status":"completed","quiet":true}"#,
    ]
    return events.enumerated().map { index, event in
      let second = String(format: "%02d", index)
      return #"{"sessionId":"lead-1","timestamp":"2026-12-24T10:00:\#(second).000Z","sequence":\#(index + 1),"event":\#(event)}"#
    }.joined(separator: "\n")
  }

  @MainActor
  func testLeadWakesKeepWarningsAndShortAnswersAcrossLiveAndIdleFrames() async throws {
    let key = ChatThreadKey(machineKey: "host", sessionId: "lead-1", scope: .project("p"))
    let engine = ChatThreadEngine(key: key, store: nil)
    var overlays = ChatThreadOverlays()
    overlays.sessionStatus = "active"
    overlays.summary.isLive = true
    overlays.summary.provider = "claude"
    overlays.summary.isLead = true
    _ = await engine.setOverlays(overlays)
    func envelope(_ sequence: Int, _ event: [String: Any]) -> [String: Any] {
      ["sessionId": "lead-1", "timestamp": String(format: "2026-12-24T10:00:%02d.000Z", sequence),
       "sequence": sequence, "event": event]
    }
    let events = [
      envelope(1, ["type": "user_message", "turnId": "release", "text": "Merged",
                   "metadata": ["prWatchWake": ["card": ["variant": "pr_watch_wake", "cardId": "watch"]]]]),
      envelope(2, ["type": "text", "turnId": "release", "itemId": "step", "text": "Starting release"]),
      envelope(3, ["type": "text", "turnId": "release", "text": "Launched", "metadata": ["leadUserUpdate": true]]),
      envelope(4, ["type": "turn_diagnostics", "turnId": "release", "moderationChecks": 1]),
      envelope(5, ["type": "done", "turnId": "release", "status": "completed"]),
      envelope(6, ["type": "user_message", "turnId": "check", "text": "Check issues",
                   "metadata": ["scheduledWake": ["kind": "cron", "scheduleId": "check"]]]),
      envelope(7, ["type": "status", "turnStatus": "started", "turnId": "check"]),
      envelope(8, ["type": "text", "turnId": "check", "itemId": "checking", "text": "Running checks"]),
      envelope(9, ["type": "turn_diagnostics", "turnId": "check", "moderationChecks": 1,
                   "optionalIntegrationFailures": [["integration": "optional"]]]),
      envelope(10, ["type": "system_notice", "turnId": "check", "noticeKind": "warning", "message": "Publication delayed"]),
      envelope(11, ["type": "system_notice", "turnId": "check", "noticeKind": "info",
                    "status": "subagent_answer_unsent", "message": "Answer not sent"]),
      envelope(12, ["type": "system_notice", "turnId": "check", "noticeKind": "thread_error", "message": "Disconnected",
                    "detail": ["kind": "continuity_recovery", "state": "required", "autoRecovery": "failed"]]),
    ]
    let snapshot = try XCTUnwrap(chatThreadDecodeSnapshot(
      ["sessionId": "lead-1", "events": events, "historyGeneration": 1], hostSupportsChatLogV2: true))
    await engine.ingest(.snapshot(snapshot))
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
    let expected = ["Launched", "warning", "subagent_answer_unsent", "continuity_recovery"]
    XCTAssertEqual(visible(live), expected)
    overlays.localEchoMessages = [WorkLocalEchoMessage(text: "Any news?", timestamp: "2026-12-24T10:00:12.500Z")]
    _ = await engine.setOverlays(overlays)
    let echoed = await engine.flush()
    XCTAssertEqual(visible(echoed), expected + ["Any news?"])
    let result = try XCTUnwrap(chatThreadDecodeLiveEvent(envelope(13, [
      "type": "text", "text": "Done", "itemId": "result", "turnId": "check",
    ])))
    let late = try XCTUnwrap(chatThreadDecodeLiveEvent(envelope(14, [
      "type": "system_notice", "noticeKind": "warning", "turnId": "release", "message": "Release delayed",
    ])))
    await engine.ingest(.live([result, late]))
    let stillPending = await engine.flush()
    XCTAssertEqual(visible(stillPending), expected + ["Any news?", "warning"])
    overlays.localEchoMessages = []
    _ = await engine.setOverlays(overlays)
    let pending = await engine.flush()
    XCTAssertEqual(visible(pending), expected + ["warning"])
    // A host can sleep without sending a final done event.
    overlays.summary.isLive = false
    _ = await engine.setOverlays(overlays)
    let idle = await engine.flush()
    XCTAssertEqual(visible(idle), expected + ["Done", "warning"])
    overlays.summary.isLive = true
    _ = await engine.setOverlays(overlays)
    let done = try XCTUnwrap(chatThreadDecodeLiveEvent(envelope(15, [
      "type": "done", "turnId": "check", "status": "completed",
    ])))
    await engine.ingest(.live([done]))
    let finished = await engine.flush()
    XCTAssertEqual(visible(finished), visible(idle))
    overlays.summary.isLead = false // Show every step
    _ = await engine.setOverlays(overlays)
    let expanded = await engine.flush()
    XCTAssertTrue(visible(expanded).contains("Check issues"))
    XCTAssertTrue(visible(expanded).contains("ade-card-watch"))
  }

  func testLeadMovesOnFromAHelperFailureAndTheRowNamesTheModelItAskedFor() throws {
    func date(_ iso: String) -> Date { ISO8601DateFormatter().date(from: iso)! }
    let now = date("2026-12-24T12:10:00Z")
    let leadConfig = createDefaultLeadConfig(seed: "lead-busy", promotedAt: "2026-12-24T08:00:00Z")
    // The host clears the idle time for as long as a turn runs.
    var lead = try session("lead-busy", lane: "lane-main", state: "running", startedAt: "2026-12-24T08:00:00Z")
    lead.lead = leadConfig
    var failed = try session("c-quota", lane: "lane-a", state: "failed", startedAt: "2026-12-24T09:00:00Z", parent: "lead-busy")
    failed.lastTurnFailedAt = "2026-12-24T09:01:00Z"
    // Bookkeeping long after the failure is not a new failure.
    failed.lastActivityAt = "2026-12-24T12:09:00Z"

    func settledAt(turn: String, helpers: [(start: String, parent: String)] = []) throws -> Date? {
      lead.currentTurnStartedAt = turn
      let started = try helpers.enumerated().map { index, helper in
        try session("c-\(index)", lane: "lane-b", state: "running", startedAt: helper.start, parent: helper.parent)
      }
      return workLeadFailuresSettledAt(
        session: lead, summary: nil, state: CanonicalSessionState(phase: .running),
        latestOwnChildStartedAt: workLatestOwnChildStart(of: "lead-busy", in: [failed] + started, summaries: [:])
      )
    }

    let roster = workChatChildRoster(
      parentId: "lead-busy", sessions: [lead, failed], chatSummaries: [:], workspaceMachineKey: nil, now: now
    )
    let row = try XCTUnwrap(workChatInfoSubagentsWithChildChats(
      [], roster: roster, summary: { _ in nil }, rosterModel: { _ in "antigravity/claude-opus-5-5" }, now: now
    ).first { $0.taskId == "chat:c-quota" })
    XCTAssertEqual(row.status, .failed)
    XCTAssertEqual(row.model, "antigravity/claude-opus-5-5")

    // With no time for the failure, nothing proves the Lead moved on: it stays,
    // also on an older transcript row that names the chat by its bare id.
    var undated = failed
    undated.lastTurnFailedAt = nil
    undated.lastActivityAt = nil
    let undatedRoster = workChatChildRoster(
      parentId: "lead-busy", sessions: [lead, undated], chatSummaries: [:], workspaceMachineKey: nil, now: now
    )
    var bare = row
    bare.taskId = "c-quota"
    let undatedRow = try XCTUnwrap(
      workChatInfoSubagentsWithChildChats([bare], roster: undatedRoster, summary: { _ in nil }, now: now).first
    )
    XCTAssertEqual(undatedRow.taskId, "chat:c-quota")
    XCTAssertFalse(try workSubagentFailureIsSettled(undatedRow, settledAt: settledAt(turn: "2026-12-24T12:09:30Z")))

    // A later turn: history. The turn it failed in: not addressed yet.
    XCTAssertTrue(try workSubagentFailureIsSettled(row, settledAt: settledAt(turn: "2026-12-24T12:00:00Z")))
    let longTurn = "2026-12-24T08:55:00Z"
    XCTAssertFalse(try workSubagentFailureIsSettled(row, settledAt: settledAt(turn: longTurn)))
    // One long turn: history once the Lead starts another helper of its own,
    // but not for the rest of the same batch, nor a helper's own helper.
    XCTAssertTrue(try workSubagentFailureIsSettled(row, settledAt: settledAt(turn: longTurn, helpers: [("2026-12-24T09:30:00Z", "lead-busy")])))
    XCTAssertFalse(try workSubagentFailureIsSettled(row, settledAt: settledAt(turn: longTurn, helpers: [("2026-12-24T09:02:00Z", "lead-busy")])))
    XCTAssertFalse(try workSubagentFailureIsSettled(row, settledAt: settledAt(turn: longTurn, helpers: [("2026-12-24T09:30:00Z", "c-quota")])))
    // An archived helper is no longer the Lead's.
    var archived = try session("c-old", lane: "lane-b", state: "completed", startedAt: "2026-12-24T09:30:00Z", parent: "lead-busy")
    archived.archivedAt = "2026-12-24T10:00:00Z"
    XCTAssertNil(workLatestOwnChildStart(of: "lead-busy", in: [archived], summaries: [:]))
  }

  private func session(
    _ id: String, lane: String, state: String, startedAt: String, parent: String? = nil
  ) throws -> TerminalSessionSummary {
    var row = try JSONDecoder().decode(TerminalSessionSummary.self, from: JSONSerialization.data(withJSONObject: [
      "id": id, "laneId": lane, "laneName": lane, "tracked": false, "pinned": false, "toolType": "claude-chat",
      "title": id, "status": state, "runtimeState": state, "startedAt": startedAt, "transcriptPath": "",
    ]))
    row.orchestrationParentSessionId = parent
    row.spawnKind = parent == nil ? nil : .subagent
    return row
  }
}
