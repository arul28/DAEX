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

  func testCodexDeviceAuthPromptParsesURLAndCodeWithoutPartialTokens() {
    let wrapped = "1. Open this link:\r\n   \u{1b}[36mhttps://auth.openai.com/codex/\r\ndevice\u{1b}[0m\r\n"
    XCTAssertNil(codexDeviceAuthPrompt(in: wrapped).url)
    XCTAssertNil(codexDeviceAuthPrompt(in: wrapped).code)
    let partialCode = wrapped + "\r\n2. Enter this code:\r\n   ABCD-12"
    XCTAssertEqual(codexDeviceAuthPrompt(in: partialCode).url?.absoluteString, "https://auth.openai.com/codex/device")
    XCTAssertNil(codexDeviceAuthPrompt(in: partialCode).code)
    let full = partialCode + "345\r\nDevice codes are a common phishing target.\r\n"
    let parsed = codexDeviceAuthPrompt(in: full)
    XCTAssertEqual(parsed.url?.absoluteString, "https://auth.openai.com/codex/device")
    XCTAssertEqual(parsed.code, "ABCD-12345")
    XCTAssertNil(codexDeviceAuthPrompt(in: "https://evil.example/codex/device\n\nWXYZ-9876\n").url)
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

  @MainActor func testCodexTerminalSignInErrorAndCliHelpers() {
    let legacyErr = NSError(domain: "ADE", code: 1, userInfo: [NSLocalizedDescriptionKey: "Choose a Claude account on this computer."])
    XCTAssertTrue(translateAuthTerminalStartError(provider: "codex", error: legacyErr, fallback: "fail").contains("older"))
    XCTAssertEqual(
      lastMeaningfulCliErrorLine(in: "\u{1B}[31mError: Device code auth is disabled for your workspace\u{1B}[0m\r\n"),
      "Error: Device code auth is disabled for your workspace"
    )
    XCTAssertTrue(isCodexDeviceSettingsHintRelevant(failureKind: "cli-exit", message: "Error: 403 Forbidden"))
    XCTAssertFalse(isCodexDeviceSettingsHintRelevant(failureKind: "cli-exit", message: "Error logging in: error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)"))
    XCTAssertFalse(isCodexDeviceSettingsHintRelevant(failureKind: "host-error", message: "The computer is asleep."))
    XCTAssertFalse(isCodexDeviceSettingsHintRelevant(failureKind: "host-error", message: "That computer runs an older DAEX"))
    XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: "codex", credentialId: nil, keyState: .absent), .cliOnly)
    XCTAssertEqual(WorkCloudChatRoute.resolve(onCloud: true, provider: "codex", credentialId: nil, keyState: .automatic), .ready)
  }
}
