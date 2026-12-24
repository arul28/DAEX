import XCTest
@testable import ADE

/// What a voice call must get right away from the screen: what it costs, when it
/// ends by itself, what reaches the chat, and whom a Recents row calls.
final class VoiceCallTests: XCTestCase {
  // MARK: Billing

  /// Google sends steps and running totals of the same tokens. Adding both up bills twice.
  func testUsageNeverCountsAStepTwice() {
    func usage(_ audio: Int) -> GeminiVoiceUsage {
      GeminiVoiceUsage(raw: ["input_tokens_by_modality": [["modality": "AUDIO", "tokens": audio]]])
    }
    var meter = GeminiVoiceUsageMeter()
    meter.add(usage(100), cumulative: false)
    meter.add(usage(150), cumulative: true)
    XCTAssertEqual(meter.usage.inputAudio, 150)
    meter.add(usage(80), cumulative: false)
    XCTAssertEqual(meter.usage.inputAudio, 180, "steps after the last total still count")
    meter.finish(usage(170))
    XCTAssertEqual(meter.usage.inputAudio, 170, "Google's last total is the bill")
  }

  func testUsageReadsEveryPricedCount() {
    let usage = GeminiVoiceUsage(raw: [
      "input_tokens_by_modality": [
        ["modality": "audio", "tokens": 10], ["modality": "image", "tokens": 20], ["modality": "text", "tokens": 30],
      ],
      "output_tokens_by_modality": [["modality": "audio", "tokens": 40], ["modality": "text", "tokens": 5]],
      "total_cached_tokens": 7, "total_thought_tokens": 6,
      "grounding_tool_count": [["type": "google_search", "count": 2], ["type": "google_maps", "count": 9]],
    ])
    var expected = GeminiVoiceUsage()
    expected.inputAudio = 10
    expected.inputVideo = 20
    expected.inputText = 30
    expected.cachedInput = 7
    expected.outputAudio = 40
    expected.outputText = 11
    expected.searches = 2
    XCTAssertEqual(usage, expected)
  }

  // MARK: Google's messages

  func testFrameWithSeveralEvents() throws {
    let frame = Data("""
    {"events":[
      {"event_type":"output.transcript.start","transcript_id":"t1","source":"user"},
      {"event_type":"output.transcript.delta","transcript_id":"t1","text":"hi","transcription_type":"interim"},
      {"event_type":"function_call","call_id":"c1","name":"search","arguments":{"query":"PR 12"}},
      {"event_type":"something.new"},
      {"event_type":"interaction.requires_reconnection"}
    ]}
    """.utf8)
    let events = GeminiVoiceWire.events(in: frame)
    XCTAssertEqual(events.count, 4)
    XCTAssertEqual(events[0], .transcriptStart(id: "t1", role: .user))
    XCTAssertEqual(events[1], .transcriptDelta(id: "t1", text: "hi", interim: true))
    guard case .toolCall(let call) = events[2] else { return XCTFail("no tool call") }
    XCTAssertEqual(call.name, "search")
    XCTAssertEqual(call.arguments["query"] as? String, "PR 12")
    XCTAssertEqual(events[3], .reconnect)
  }

  /// A server-opened `"events"` data channel must still be tracked and preferred
  /// even when the client-created channel is already open (Gemini Live WebRTC),
  /// and closing one open channel must fall back to the other without dropping.
  func testVoicePeerChannelsKeepServerOpenedChannelAndFallBack() {
    final class FakeChannel {
      var state: VoicePeerChannels<FakeChannel>.State
      init(_ state: VoicePeerChannels<FakeChannel>.State) { self.state = state }
    }
    let offerChannel = FakeChannel(.connecting)
    let serverChannel = FakeChannel(.open)
    var book = VoicePeerChannels<FakeChannel>()
    XCTAssertFalse(book.attach(offerChannel, state: \.state))
    offerChannel.state = .open
    XCTAssertEqual(book.changed(offerChannel, state: \.state), .opened)
    XCTAssertTrue(book.activeOpen(state: \.state) === offerChannel)

    // Google opens its own `"events"` channel after the offer channel is already open.
    XCTAssertTrue(book.attach(serverChannel, state: \.state))
    XCTAssertTrue(book.contains(offerChannel))
    XCTAssertTrue(book.contains(serverChannel))
    XCTAssertTrue(book.activeOpen(state: \.state) === serverChannel)

    // Closing the server channel falls back to the still-open offer channel.
    serverChannel.state = .closed
    XCTAssertEqual(book.changed(serverChannel, state: \.state), .unchanged)
    XCTAssertTrue(book.activeOpen(state: \.state) === offerChannel)

    // Closing the last open channel signals `.down`, even if another channel is stuck connecting.
    let stuckChannel = FakeChannel(.connecting)
    XCTAssertFalse(book.attach(stuckChannel, state: \.state))
    offerChannel.state = .closed
    XCTAssertEqual(book.changed(offerChannel, state: \.state), .down)
    XCTAssertNil(book.activeOpen(state: \.state))
  }

  /// Google waits for an answer to every call, so one too long to send must not be dropped.
  func testLookupTooLongToSendStillAnswers() throws {
    let data = try XCTUnwrap(GeminiVoiceWire.functionResult(
      callId: "c1", name: "read", isError: false, result: String(repeating: "x", count: 5_000), maxBytes: 1_000
    ))
    XCTAssertLessThanOrEqual(data.count, 1_000)
    let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(sent["call_id"] as? String, "c1")
    XCTAssertEqual(sent["is_error"] as? Bool, true)
  }

  /// A line is sent until the brain confirms it, with the same number, so a retry can't double it.
  func testFinishedLinesWaitForTheBrain() {
    var transcript = GeminiVoiceTranscript()
    transcript.start(id: "a", role: .user)
    transcript.append(id: "a", text: "did it ", interim: false)
    transcript.append(id: "a", text: "guess", interim: true)
    transcript.append(id: "a", text: "pass?", interim: false)
    transcript.stop(id: "a")
    transcript.append(id: "b", text: "Yes, two", interim: false)
    XCTAssertEqual(transcript.unsent, [.init(seq: 1, role: .user, text: "did it pass?")])
    transcript.confirm(through: 1)
    XCTAssertTrue(transcript.unsent.isEmpty)
    // Hung up in the middle of an answer.
    transcript.stopAll()
    XCTAssertEqual(transcript.unsent, [.init(seq: 2, role: .assistant, text: "Yes, two")])
  }

  // MARK: Ending by itself

  func testOnlyRealSilenceEndsACall() {
    let start = Date(timeIntervalSince1970: 0)
    var clock = VoiceCallClock(startedAt: start)
    XCTAssertEqual(clock.verdict(now: start + 19), .keep)
    XCTAssertEqual(clock.verdict(now: start + 25), .quiet(5))
    // Someone talks, or an answer is on its way, for a long time.
    for second in 1...120 { clock.notIdle(at: start + Double(second)) }
    XCTAssertEqual(clock.verdict(now: start + 130), .keep)
    XCTAssertEqual(clock.verdict(now: start + 150), .hangUp(.idleTimeout))
  }

  func testNoCallRunsPastTheLimit() {
    let start = Date(timeIntervalSince1970: 0)
    // An older brain: the phone has the voice warn once, and ends the call.
    var alone = VoiceCallClock(startedAt: start)
    alone.notIdle(at: start + 600)
    var said = 0
    let say = { () -> Bool in
      said += 1
      return true
    }
    alone.warn(now: start + 539, send: say)
    XCTAssertEqual(said, 0)
    // The link was down at that moment, so it has to be said later.
    alone.warn(now: start + 540) { false }
    alone.warn(now: start + 541, send: say)
    alone.warn(now: start + 542, send: say)
    XCTAssertEqual(said, 1)
    XCTAssertEqual(alone.verdict(now: start + 570), .lastMinute(30))
    XCTAssertEqual(alone.verdict(now: start + 600), .hangUp(.ceilingTimeout))
    // A brain that ends it: the phone only steps in when it doesn't.
    var led = VoiceCallClock(startedAt: start, brainLimit: 600)
    led.notIdle(at: start + 604)
    led.warn(now: start + 560, send: say)
    XCTAssertEqual(said, 1)
    XCTAssertEqual(led.verdict(now: start + 602), .lastMinute(0))
    XCTAssertEqual(led.verdict(now: start + 605), .hangUp(.ceilingTimeout))
  }

  // MARK: The account's settings

  /// The settings are shared: a change here must not undo another device's, or a newer app's.
  func testAChangeKeepsWhatItDidNotTouch() {
    let before = VoicePreferences(stored: ["engine": "codex", "geminiVoice": "Fola", "updates": "quiet"])
    var after = before
    after.geminiVoice = "Kore"
    let merged = after.merged(
      into: ["engine": "auto", "geminiVoice": "Fola", "updates": "chatty", "fromANewerApp": 3], changedFrom: before
    )
    XCTAssertEqual(merged["geminiVoice"] as? String, "Kore")
    XCTAssertEqual(merged["engine"] as? String, "auto")
    XCTAssertEqual(merged["updates"] as? String, "chatty")
    XCTAssertEqual(merged["fromANewerApp"] as? Int, 3)
  }

  /// v1.2.148 to v1.2.151 saved `daex` for everyone. Only a marked one was picked.
  func testAnUnpickedEngineReadsAsAutomatic() {
    XCTAssertEqual(VoicePreferences(stored: ["engine": "daex"]).engine, .auto)
    XCTAssertEqual(VoicePreferences(stored: ["engine": "daex", "engineExplicit": true]).engine, .daex)
  }

  // MARK: Whom a Recents row or contact card calls

  func testAScoutsAddressSurvivesARename() {
    let ids = ["bot_abcdefghijklmnopqrstuvwxyz", "bot_abcdefghijklmnopqrst234567"]
    let address = VoiceCallAddress.address(scoutId: ids[1], name: "Zoë B.")
    XCTAssertEqual(address, "zoe-b-234567@scouts.daex.dev")
    guard case .scout(let suffix)? = VoiceCallAddress(address) else { return XCTFail("not a scout") }
    XCTAssertEqual(VoiceCallAddress.scoutId(idSuffix: suffix, in: ids), ids[1])
    XCTAssertNil(VoiceCallAddress.scoutId(idSuffix: suffix, in: ids + ["cto_aaaaaaaaaaaaaa234567"]), "never guess between two")
    XCTAssertNil(VoiceCallAddress("someone-234567@example.com"))
  }

  @MainActor
  func testAChatIsFoundFromItsAddressUntilSignOut() throws {
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "voice-call-tests"))
    defaults.removePersistentDomain(forName: "voice-call-tests")
    let id = "4F0C1B7E-9D1A-4B55-8C21-0A1B2C3D4E5F"
    CalledChats.remember(sessionId: id, title: "Fix login", in: defaults)
    guard case .chat(let suffix)? = VoiceCallAddress(VoiceCallAddress.address(sessionId: id)) else {
      return XCTFail("not a chat")
    }
    XCTAssertEqual(CalledChats.find(idSuffix: suffix, in: defaults)?.sessionId, id)
    CalledChats.forget(in: defaults)
    XCTAssertNil(CalledChats.find(idSuffix: suffix, in: defaults))
  }
}
