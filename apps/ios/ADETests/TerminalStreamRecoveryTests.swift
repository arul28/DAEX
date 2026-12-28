import XCTest
@testable import ADE

final class TerminalStreamRecoveryTests: XCTestCase {
  @MainActor
  private final class Session {
    let stream = TerminalStreamClient(hooks: TerminalStreamClientHooks(
      isLive: { true }, generation: { 1 }, sendEnvelope: { _, _, _ in }, resubscribe: { _, _ in }
    ))
    let controller = TerminalSessionController()
    let id = "cli"

    init() {
      stream.desired.insert(id)
      _ = stream.handlers.attach(sessionId: id, handler: controller.handleStreamEventForTesting)
    }

    func snapshot(live: Bool?, delta: Bool = false) {
      let token = UUID()
      stream.requestTokens[id] = token
      let snapshot = TerminalSnapshot(
        sessionId: id, transcript: delta ? "" : "log", capturedAt: "now",
        endOffset: delta ? stream.endOffsets[id] : 3, delta: delta, live: live
      )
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
