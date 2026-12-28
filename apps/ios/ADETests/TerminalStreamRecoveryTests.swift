import XCTest
@testable import ADE

final class TerminalStreamRecoveryTests: XCTestCase {
  func testClaudeLoginURLWaitsForTheEndOfWrappedOAuthOutput() {
    let start = "https://claude.ai/oauth/authorize?client_id=test&state=first"
    XCTAssertNil(claudeLoginURL(in: start + "\r\n"))
    XCTAssertNil(claudeLoginURL(in: start + "\r\nsecond\n"))
    XCTAssertEqual(claudeLoginURL(in: start + "\r\nsecond\nPaste code here: ")?.absoluteString, start + "second")
    XCTAssertEqual(claudeLoginURL(in: start + "\n\n")?.absoluteString, start)
    XCTAssertEqual(claudeLoginURL(in: start + "\nPaste code here: ")?.absoluteString, start)
  }

  @MainActor
  private final class Session {
    let stream = TerminalStreamClient(hooks: TerminalStreamClientHooks(
      isLive: { true }, generation: { 1 }, sendEnvelope: { _, _, _ in }, resubscribe: { _, _ in }
    ))
    let controller = TerminalSessionController()
    let id = "cli"

    init(afterLayout: Bool = true) {
      if afterLayout { controller.finishFirstLayoutForTesting() }
      stream.desired.insert(id)
      _ = stream.handlers.attach(sessionId: id, handler: controller.handleStreamEventForTesting)
    }

    func snapshot(live: Bool?, delta: Bool = false) {
      accept(TerminalSnapshot(
        sessionId: id, transcript: delta ? "" : "log", capturedAt: "now",
        endOffset: delta ? stream.endOffsets[id] : 3, delta: delta, live: live
      ))
    }

    func accept(_ snapshot: TerminalSnapshot) {
      let token = UUID()
      stream.requestTokens[id] = token
      XCTAssertTrue(stream.acceptSnapshot(snapshot, sessionId: id, requestToken: token))
    }

    func output(_ ptyId: String, offset: Int) {
      stream.handleData(["sessionId": id, "ptyId": ptyId, "data": ">", "offset": offset])
    }

    func exit(_ ptyId: String) {
      stream.handleExit(["sessionId": id, "ptyId": ptyId, "exitCode": 0])
    }
  }

  @MainActor
  func testFirstLayoutPaintsHistoryWithoutClearingANewerSubscriptionFailure() {
    let session = Session(afterLayout: false)
    session.snapshot(live: nil)
    XCTAssertTrue(session.controller.isSubscribed)
    XCTAssertFalse(session.controller.hasPainted)
    session.stream.handlers[session.id]?(.subscribeFailure(message: "Disconnected"))
    session.controller.finishFirstLayoutForTesting()
    XCTAssertTrue(session.controller.hasPainted)
    XCTAssertFalse(session.controller.isSubscribed)
    XCTAssertEqual(session.controller.subscribeError, "Disconnected")
  }

  @MainActor
  func testLiveResubscribeReplacesTheWriterEvenWhenItsExitWasLost() throws {
    let session = Session()
    session.snapshot(live: true)
    session.output("old", offset: 4)
    let wire = #"{"sessionId":"cli","capturedAt":"now","transcript":"","delta":true,"live":true,"ptyId":"new"}"#
    session.accept(try JSONDecoder().decode(TerminalSnapshot.self, from: Data(wire.utf8)))
    session.exit("old")
    XCTAssertFalse(session.controller.hasExited)
    session.exit("new")
    XCTAssertTrue(session.controller.hasExited, "The replacement can exit before producing output")
    session.output("old", offset: 5)
    XCTAssertTrue(session.controller.hasExited)
  }

  @MainActor
  func testLegacyLiveSnapshotPreservesTheKnownWriterAcrossAnOutputTakeover() throws {
    let wire = #"{"sessionId":"cli","capturedAt":"now","transcript":"log","live":true}"#
    let snapshot = try JSONDecoder().decode(TerminalSnapshot.self, from: Data(wire.utf8))
    let session = Session()
    session.snapshot(live: true)
    session.output("old", offset: 4)
    session.accept(snapshot)
    session.exit("unrelated")
    XCTAssertFalse(session.controller.hasExited, "Missing PTY identity must not clear the known writer")

    session.output("new", offset: 5)
    session.accept(snapshot)
    session.exit("old")
    XCTAssertFalse(session.controller.hasExited, "The retired writer cannot hide the composer")
    session.exit("new")
    XCTAssertTrue(session.controller.hasExited)
    session.output("old", offset: 6)
    XCTAssertTrue(session.controller.hasExited, "The old writer must stay retired")
  }

  @MainActor
  func testLiveSnapshotRestoresAnExitedSessionEvenWithoutNewBytes() {
    let session = Session()
    session.snapshot(live: false)
    XCTAssertTrue(session.controller.hasExited)
    session.snapshot(live: true)
    XCTAssertFalse(session.controller.hasExited)
    session.exit("old")
    XCTAssertTrue(session.controller.hasExited)
    session.snapshot(live: true, delta: true)
    XCTAssertFalse(session.controller.hasExited)
    XCTAssertTrue(session.controller.isSubscribed)
    session.exit("old")
    XCTAssertFalse(session.controller.hasExited)
  }

  @MainActor
  func testOnlyOrderedReplacementOutputRevivesAnExitedSession() {
    let session = Session()
    session.snapshot(live: true)
    session.exit("old")
    session.output("old", offset: 4)
    session.output("new", offset: 4)
    XCTAssertTrue(session.controller.hasExited, "Late output and overlapping bytes cannot revive the old PTY")
    session.output("new", offset: 5)
    XCTAssertFalse(session.controller.hasExited)
    session.exit("old")
    XCTAssertFalse(session.controller.hasExited, "A stale exit must not hide the replacement")
    session.exit("new")
    XCTAssertTrue(session.controller.hasExited)
  }

  @MainActor
  func testEndedSnapshotRetiresTheLastWriterAndHistoryCannotReviveIt() {
    let session = Session()
    session.snapshot(live: true)
    session.output("old", offset: 4)
    session.snapshot(live: false, delta: true)
    XCTAssertTrue(session.controller.hasExited)
    session.output("old", offset: 5)
    session.snapshot(live: nil, delta: true)
    XCTAssertTrue(session.controller.hasExited)
    session.output("new", offset: 6)
    XCTAssertFalse(session.controller.hasExited)
  }
}
