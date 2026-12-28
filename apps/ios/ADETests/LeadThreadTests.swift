import Foundation
import XCTest
@testable import ADE

final class LeadThreadTests: XCTestCase {
  func testLeadThreadKeepsConversationAcrossReplayAndLiveWakes() {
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
    overlays.localEchoMessages = []
    _ = await engine.setOverlays(overlays)
    let result = try XCTUnwrap(chatThreadDecodeLiveEvent(envelope(13, [
      "type": "text", "text": "Done", "itemId": "result", "turnId": "check",
    ])))
    await engine.ingest(.live([result]))
    let pending = await engine.flush()
    XCTAssertEqual(visible(pending), expected)
    // A host can sleep without sending a final done event.
    overlays.summary.isLive = false
    _ = await engine.setOverlays(overlays)
    let idle = await engine.flush()
    XCTAssertEqual(visible(idle), expected + ["Done"])
    overlays.summary.isLive = true
    _ = await engine.setOverlays(overlays)
    let done = try XCTUnwrap(chatThreadDecodeLiveEvent(envelope(14, [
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
}
