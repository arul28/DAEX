import XCTest
@testable import ADE

// Canary-first "Update all" from the phone: a release that breaks a computer
// must break one, never the whole fleet. The rules match the desktop's
// `canaryFleetUpdate.ts`.
@MainActor
final class MachineCanaryFleetUpdateTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: 1_800_000_000)

  private func row(_ id: String, _ name: String, chats: Int = 0, terminals: Int = 0, checked: Bool = true) -> MachineUpdateConfirmation.Row {
    let impact = MachineUpdateImpact(
      checked: checked,
      chats: (0..<chats).map { MachineUpdateImpact.Chat(id: "\(id)-\($0)", title: "Chat", projectName: "", resumable: true, awaitingUser: false) },
      cliSessions: 0,
      terminals: terminals,
      continueAfterRestart: true,
      cliSessionsReopen: false
    )
    let target = MachineUpdateTarget(id: id, name: name, symbol: "desktopcomputer", version: "1.2.170-beta.1", targetVersion: "1.2.171-beta.1")
    return MachineUpdateConfirmation.Row(target: target, impact: impact)
  }

  private func sentAttempt(ok: Bool = true) -> MachineUpdateAttempt {
    ok
      ? MachineUpdateAttempt(ok: true, message: "Updating", pendingVersion: "1.2.171-beta.1", downloading: false, startedAt: now)
      : .failed("The update didn’t start.", now: now)
  }

  private struct PhaseStep: Equatable {
    let phase: MachineCanaryPhase
    let canary: String
    let waiting: [String]
  }

  private final class Recorder {
    var sent: [String] = []
    var phases: [PhaseStep] = []
  }

  private func run(
    _ rows: [MachineUpdateConfirmation.Row],
    canaryOK: Bool = true,
    verdict: MachineCanaryVerdict = .healthy,
    cancelled: Bool = false
  ) async -> (MachineCanaryFleetResult, Recorder) {
    let recorder = Recorder()
    let result = await runMachineCanaryFleetUpdate(rows, deps: MachineCanaryFleetDeps(
      update: { target in
        recorder.sent.append(target.id)
        return self.sentAttempt(ok: recorder.sent.count > 1 || canaryOK)
      },
      waitForHealthy: { _, _ in verdict },
      isCancelled: { cancelled },
      onPhase: { phase, canary, waiting in
        recorder.phases.append(PhaseStep(phase: phase, canary: canary.id, waiting: waiting.map(\.id)))
      }
    ))
    return (result, recorder)
  }

  func testPicksTheLeastBusyMachineFirstAndIsStableForTheSameList() {
    let busy = row("k1", "Alpha", chats: 1)
    let idle = row("k2", "Mac Studio")
    let unknown = row("k3", "Aardvark", checked: false)
    let idleTwin = row("k0", "mac studio")
    XCTAssertEqual(selectMachineCanary([busy, idle, unknown])?.id, "k2")
    XCTAssertEqual(selectMachineCanary([unknown, busy])?.id, "k1", "known-busy beats unknown")
    XCTAssertEqual(selectMachineCanary([idle, idleTwin])?.id, "k0", "same name: the id decides")
    XCTAssertEqual(selectMachineCanary([idleTwin, idle])?.id, "k0")
    XCTAssertNil(selectMachineCanary([]))
  }

  func testOneMachineIsSentAtOnceWithNoCanary() async {
    let (result, recorder) = await run([row("k1", "Alpha")])
    XCTAssertEqual(result.outcome, .single)
    XCTAssertEqual(recorder.sent, ["k1"])
    XCTAssertTrue(recorder.phases.isEmpty)
  }

  func testTheRestIsSentOnlyAfterTheCanaryIsBackHealthy() async {
    let (result, recorder) = await run([row("k1", "Busy", chats: 2), row("k2", "Idle"), row("k3", "Other", terminals: 1)])
    XCTAssertEqual(result.outcome, .completed)
    XCTAssertEqual(recorder.sent.first, "k2")
    XCTAssertEqual(Set(recorder.sent), ["k1", "k2", "k3"])
    XCTAssertEqual(recorder.phases.map(\.phase), [.updating, .verifying, .done(released: true)])
    XCTAssertTrue(recorder.phases.allSatisfy { $0.canary == "k2" && $0.waiting == ["k1", "k3"] })
    XCTAssertTrue(result.untouched.isEmpty)
  }

  func testAFailedTimedOutOrCancelledCanaryLeavesEveryOtherMachineUntouched() async {
    let rows = [row("k1", "Alpha"), row("k2", "Beta", chats: 1), row("k3", "Gamma", chats: 1)]
    let cases: [(String, Bool, MachineCanaryVerdict, Bool, MachineCanaryFleetResult.Outcome, String?)] = [
      ("the update call failed", false, .healthy, false, .canaryFailed, "The update didn’t start."),
      ("it came back broken or rolled back", true, .failed("Still on 1.2.170-beta.1"), false, .canaryFailed, "Still on 1.2.170-beta.1"),
      ("it never came back", true, .timeout("Alpha wasn’t back in time."), false, .canaryTimeout, "Alpha wasn’t back in time."),
      ("the rest was cancelled", true, .healthy, true, .cancelled, nil),
    ]
    for (name, canaryOK, verdict, cancelled, outcome, reason) in cases {
      let (result, recorder) = await run(rows, canaryOK: canaryOK, verdict: verdict, cancelled: cancelled)
      XCTAssertEqual(result.outcome, outcome, name)
      XCTAssertEqual(recorder.sent, ["k1"], "\(name): only the canary was sent")
      XCTAssertEqual(result.untouched.map(\.id), ["k2", "k3"], name)
      XCTAssertEqual(result.reason, reason, name)
      XCTAssertEqual(result.stoppedByCanary, outcome == .canaryFailed || outcome == .canaryTimeout, name)
      XCTAssertEqual(recorder.phases.last, PhaseStep(phase: .done(released: false), canary: "k1", waiting: ["k2", "k3"]), name)
    }
  }

  func testJudgesTheCanaryAgainstItsOwnTargetAndTimesOutBeforeItsWaitEnds() {
    let attempt = sentAttempt()
    let later = now.addingTimeInterval(30)
    XCTAssertEqual(judgeMachineCanary(attempt: attempt, targetVersion: "1.2.171-beta.1", view: nil, now: later), .pending)
    XCTAssertEqual(judgeMachineCanary(attempt: attempt, targetVersion: "1.2.171-beta.1", view: MachineCanaryView(live: false, version: "1.2.170-beta.1"), now: later), .pending)
    XCTAssertEqual(judgeMachineCanary(attempt: attempt, targetVersion: "1.2.171-beta.1", view: MachineCanaryView(live: true, version: "1.2.171-beta.1"), now: later), .healthy)
    // Its brain restarted after the send and stayed up on the old version: the install failed.
    let restarted = HostUpdateFacts(brainStartedAt: now.addingTimeInterval(5), block: nil)
    let stuck = MachineCanaryView(live: true, version: "1.2.170-beta.1", facts: restarted)
    XCTAssertEqual(judgeMachineCanary(attempt: attempt, targetVersion: "1.2.171-beta.1", view: stuck, now: later), .pending)
    guard case .failed = judgeMachineCanary(attempt: attempt, targetVersion: "1.2.171-beta.1", view: stuck, now: now.addingTimeInterval(5 + machineUpdateOldBrainSettle)) else {
      return XCTFail("a brain back on the old version past the settle window is a failed canary")
    }
    // The wait ends just before the attempt itself would read as failed.
    XCTAssertEqual(machineCanaryTimeout(attempt, now: now), attempt.grace - machineCanaryGraceMargin)
    XCTAssertEqual(machineCanaryTimeout(attempt, now: now.addingTimeInterval(attempt.grace)), 0)
    // Try again on an install still landing: never an instant second timeout; it waits out the window.
    let lateRetry = now.addingTimeInterval(attempt.grace - machineCanaryGraceMargin)
    XCTAssertEqual(machineCanaryTimeout(attempt, now: lateRetry, resumed: true), machineCanaryGraceMargin + 1)
  }
}
