import Combine
import SwiftUI
import XCTest
@testable import ADE

/// Parity coverage for the desktop pending-input turn-boundary fix
/// (`resolvePendingInputs` in `pendingInput.ts`, `resolvedInputStates` in
/// `AgentChatMessageList.tsx`).
///
/// Pending-input lifecycle contracts shared with Desktop
///
///  1. A gate swept at a turn boundary WITHOUT a `pending_input_resolved`
///     receipt is not gone — it is unproven. The transcript alone must not show
///     it, and the session summary's `pendingInputItemId` must be able to bring
///     it back. Without the rescue, a blocking approval whose asker outlived its
///     turn disappears from the strip while the host still counts it: the
///     composer unlocks, the send is refused, and there is no card left to
///     answer.
///  2. A duplicate receipt for the same occurrence is a late click settled by the host's
///     `settleUnclaimedPendingInput` (which downgrades an accept to
///     `cancelled`), not a re-answer. First one wins, and it paints one ribbon,
///     not two contradicting ones.
///  3. Re-emitting a swept request starts a new occurrence. A host claim
///     without a new request keeps the existing occurrence.
final class WorkPendingInputRescueTests: XCTestCase {
  private let permissionDetail = """
  {"request":{"itemId":"perm-1","kind":"permissions","tool":"functions.GitHub","description":"Allow GitHub MCP"}}
  """

  private func approvalRequest(
    itemId: String,
    detail: String? = nil,
    turnId: String,
    sequence: Int
  ) -> WorkChatEnvelope {
    WorkChatEnvelope(
      sessionId: "chat-1",
      timestamp: "2026-08-25T00:00:\(String(format: "%02d", sequence)).000Z",
      sequence: sequence,
      event: .approvalRequest(
        description: "Allow",
        detail: detail,
        itemId: itemId,
        turnId: turnId
      )
    )
  }

  private func done(status: String, turnId: String, sequence: Int) -> WorkChatEnvelope {
    WorkChatEnvelope(
      sessionId: "chat-1",
      timestamp: "2026-08-25T00:00:\(String(format: "%02d", sequence)).000Z",
      sequence: sequence,
      event: .done(
        status: status,
        summary: "",
        usage: nil,
        turnId: turnId,
        model: nil,
        modelId: nil,
        terminalReason: nil
      )
    )
  }

  private func resolved(
    itemId: String,
    resolution: String,
    turnId: String,
    sequence: Int
  ) -> WorkChatEnvelope {
    WorkChatEnvelope(
      sessionId: "chat-1",
      timestamp: "2026-08-25T00:00:0\(sequence).000Z",
      sequence: sequence,
      event: .pendingInputResolved(itemId: itemId, resolution: resolution, turnId: turnId)
    )
  }

  @MainActor
  private func bulkPlan(_ events: [WorkChatEnvelope], answered: [String: String] = [:]) -> WorkBulkAcceptPlan {
    let queue = deriveWorkPendingInputQueue(from: events)
    return WorkBulkAcceptPlan(
      sessionId: "chat-1", canonicalHead: queue.liveItems.first, visible: queue.liveItems,
      occurrences: queue.occurrenceByItemId, answered: answered
    )
  }

  @MainActor
  func testBulkOnlyOffersPlainSingleUseApprovalsFromTranscript() {
    let requests = [
      ("plain", #"{"kind":"approval","source":"codex","subagent":{"key":"worker","name":"Worker"}}"#),
      ("muse", #"{"kind":"permissions","source":"muse","questions":[],"options":[{"label":"Once","value":"a"},{"label":"Save rule","value":"b"}],"providerMetadata":{"optionKinds":[{"optionId":"a","kind":"allow_once"},{"optionId":"b","kind":"allow_always"}],"agentCard":{"v":1,"headline":"Run","body":{"kind":"approve","choices":[],"allowForChat":{"label":"Save rule","scope":"command","savesRule":true}}}}}"#),
      ("droid", #"{"kind":"permissions","source":"droid","options":[{"label":"Proceed","value":"proceed_once"}]}"#),
      ("legacy", #"{"kind":"approval","source":"acp","options":[{"label":"Allow","value":"read"}],"providerMetadata":{"optionKinds":[{"optionId":"read","kind":"allow_once","kindFromWire":true}]}}"#),
      ("link", #"{"kind":"approval","providerMetadata":{"agentCard":{"v":1,"headline":"Sign in","body":{"kind":"link","url":"https://example.invalid"}}}}"#),
      ("old-link", #"{"kind":"approval","providerMetadata":{"mcpElicitation":true,"mode":"url"}}"#),
      ("special", #"{"kind":"permissions","providerMetadata":{"agentCard":{"v":1,"headline":"Choose","body":{"kind":"approve","allow":false,"choices":[{"label":"Edit","value":"proceed_edit","decision":"accept"}]}}}}"#),
      ("unchecked", #"{"source":"claude","kind":"approval","providerMetadata":{"autoModeUnchecked":true}}"#),
      ("required", #"{"source":"opencode","kind":"permissions","providerMetadata":{"metadata":{"required":true}}}"#),
      ("child_card:chat%3A1:call:2", #"{"kind":"approval"}"#),
      ("always", #"{"kind":"approval","source":"acp","options":[{"label":"Save","value":"allow_once"}],"providerMetadata":{"optionKinds":[{"optionId":"allow_once","kind":"allow_always","kindFromWire":true}]}}"#),
      ("only", #"{"kind":"permissions","source":"muse","options":[{"label":"Choose","value":"x"}],"providerMetadata":{"optionKinds":[{"optionId":"x","kind":"allow_once","explicitOnly":true}]}}"#),
      ("ambiguous", #"{"kind":"approval","source":"acp","options":[{"label":"Yes","value":"yes"}],"providerMetadata":{"optionKinds":[{"optionId":"yes","kind":"allow_once","kindFromWire":false}]}}"#),
      ("precedence", #"{"kind":"permissions","source":"droid","questions":[{"id":"empty","question":"First","options":[]},{"id":"decision","question":"Proceed?","options":[{"label":"Edit","value":"proceed_edit"}]}],"options":[{"label":"Once","value":"proceed_once"}]}"#),
      ("acp", #"{"kind":"approval","source":"acp","questions":[{"id":"decision","question":"Read?","options":[{"label":"Once","value":"read-1"}]}],"providerMetadata":{"optionKinds":[{"optionId":"read-1","kind":"allow_once","kindFromWire":true}],"agentCard":{"v":1,"headline":"Read","body":{"kind":"approve","choices":[]}}}}"#),
      ("copilot", #"""
        {"kind":"approval","source":"copilot","questions":[{"id":"copilot-permission","question":"Open site?",
          "options":[{"label":"Allow once","value":"approve-once"},{"label":"Whole site","value":"approve-parent-domain"},{"label":"Deny","value":"reject"}]}],
          "providerMetadata":{"agentCard":{"v":1,"headline":"Open site","body":{"kind":"approve","choiceQuestionId":"copilot-permission",
          "choices":[{"label":"Whole site","value":"approve-parent-domain","decision":"accept_for_session"}]}}}}
        """#),
      ("refuse", #"{"kind":"permissions","source":"cursor","options":[{"label":"Deny","value":"reject_once"}]}"#),
      ("absent", #"{"kind":"approval","source":"acp","options":[{"label":"Save","value":"save"}],"providerMetadata":{"optionKinds":[{"optionId":"other","kind":"allow_once","kindFromWire":true}]}}"#),
      ("unknown", #"{"kind":"permissions","options":[{"label":"Yes","value":"yes"}]}"#),
      ("expired", #"{"kind":"approval","providerMetadata":{"timeLimit":{"askedAtMs":1000,"waitsMs":60000}}}"#),
      ("plan", #"{"kind":"plan_approval","description":"Plan"}"#),
      ("model", #"{"kind":"model_selection"}"#),
      ("steer", #"{"kind":"question","blocking":false,"questions":[{"id":"q","question":"Where?"}]}"#),
    ]
    let events = requests.enumerated().map { index, request in
      approvalRequest(itemId: request.0, detail: #"{"request":\#(request.1)}"#, turnId: "t", sequence: index + 1)
    }
    XCTAssertEqual(bulkPlan(events).displayed.map(\.itemId), ["plain", "muse", "droid", "legacy", "acp", "copilot"])
    XCTAssertTrue(bulkPlan([events[0], events[4]]).displayed.isEmpty)
    for (id, detail) in [requests[4], requests.last!] {
      let first = approvalRequest(itemId: id, detail: #"{"request":\#(detail)}"#, turnId: "t", sequence: 0)
      XCTAssertTrue(bulkPlan([first, events[0], events[1]]).displayed.isEmpty)
    }
  }

  @MainActor
  func testBulkFreezesContentAndOccurrenceAcrossAnswers() async throws {
    let read = #"{"request":{"kind":"permissions","source":"cursor","options":[{"label":"Allow","value":"allow_once"}],"providerMetadata":{"toolInput":{"op":"read"}}}}"#
    let write = read.replacingOccurrences(of: "read", with: "write")
    let initial = ["first", "again", "edited", "hidden", "closed", "last"].enumerated().map { index, id in
      approvalRequest(itemId: id, detail: id == "edited" || id == "last" ? read : nil,
                      turnId: "t", sequence: index + 1)
    }
    let displayed = bulkPlan(initial).displayed
    XCTAssertEqual(displayed.count, 6)
    let hidden = try XCTUnwrap(displayed.first { $0.itemId == "hidden" })
    let revised = initial + [
      resolved(itemId: "again", resolution: "accepted", turnId: "t", sequence: 7),
      resolved(itemId: "closed", resolution: "timed_out", turnId: "t", sequence: 8),
      approvalRequest(itemId: "again", turnId: "t", sequence: 9),
      approvalRequest(itemId: "edited", detail: write, turnId: "t", sequence: 10),
    ]
    let arrival = approvalRequest(itemId: "new", turnId: "t", sequence: 11)
    let owner = WorkBulkAccept.Scope(sessionId: "chat-1", thread: ObjectIdentifier(self))
    let runner = WorkBulkAccept()
    runner.bind(owner)
    var current = bulkPlan(initial + [arrival])
    var sent: [String] = []
    let task = try XCTUnwrap(runner.start(displayed, in: owner, current: { current }) { target, decision in
      XCTAssertEqual(decision, .accept)
      XCTAssertEqual(target.kind, sent.isEmpty ? .approval : .permission)
      sent.append(target.itemId)
      await Task.yield()
      current = self.bulkPlan(revised + [arrival], answered: ["hidden": hidden.occurrence])
      return true
    })
    XCTAssertNil(runner.start(displayed, in: owner, current: { current }) { _, _ in XCTFail(); return true })
    await task.value
    XCTAssertEqual(sent, ["first", "last"])
    XCTAssertFalse(runner.running)
  }

  @MainActor
  func testBulkStopsOnFailureOrLossOfAnswerableSession() async throws {
    let events = (1...3).map { approvalRequest(itemId: String($0), turnId: "t", sequence: $0) }
    let plan = bulkPlan(events)
    let runner = WorkBulkAccept()
    let owner = WorkBulkAccept.Scope(sessionId: "chat-1", thread: ObjectIdentifier(self))
    runner.bind(owner)
    let changed = bulkPlan(events + [approvalRequest(itemId: "1", detail: "changed", turnId: "t", sequence: 4)])
    XCTAssertNil(runner.start(plan.displayed, in: owner, current: { changed }) { _, _ in XCTFail(); return true })
    var live = plan
    let stale = try XCTUnwrap(runner.start(plan.displayed, in: owner, current: { live }) { _, _ in
      XCTFail("A replacement head cannot inherit a tap")
      return true
    })
    live = changed
    await stale.value
    for stop in ["first", "second", "disappear", "switch"] {
      runner.bind(owner)
      var sent: [String] = []
      let task = try XCTUnwrap(runner.start(plan.displayed, in: owner, current: { plan }) { target, decision in
        XCTAssertEqual(decision, .accept)
        sent.append(target.itemId)
        await Task.yield()
        switch stop {
        case "first": return false
        case "second": return sent.count < 2
        case "disappear": runner.bind(nil)
        default: runner.bind(.init(sessionId: "chat-2", thread: owner.thread))
        }
        return true
      })
      await task.value
      XCTAssertEqual(sent, stop == "second" ? ["1", "2"] : ["1"])
    }
  }

  // MARK: - A card whose agent stopped waiting

  /// It says so until the person writes, and it is never answerable: an answer
  /// would allow a command that no agent waits for. Both derivations agree.
  func testTimedOutCardIsShownButNeverAnswerableAndLeavesWithTheNextMessage() {
    let detail = """
    {"request":{"itemId":"child:1","kind":"approval","subagent":{"key":"child","name":"Test Runner"},"providerMetadata":{"timeLimit":{"askedAtMs":1000,"waitsMs":60000}}}}
    """
    var transcript = [
      approvalRequest(itemId: "child:1", detail: detail, turnId: "t-1", sequence: 1),
      resolved(itemId: "child:1", resolution: "timed_out", turnId: "t-1", sequence: 2),
    ]
    func queues() -> [WorkPendingInputQueue] {
      var fold = ChatThreadTimelineFold()
      let folded = fold.snapshot(
        transcript: transcript,
        artifacts: [],
        localEchoMessages: [],
        usageLimitTurnId: nil
      )
      return [deriveWorkPendingInputQueue(from: transcript), folded.pendingInputQueue]
    }
    for queue in queues() {
      XCTAssertEqual(queue.timedOut.map(\.itemId), ["child:1"])
      XCTAssertEqual(queue.subagentByItemId["child:1"]?.name, "Test Runner")
      XCTAssertEqual(queue.resolved(hostPendingInputItemId: "child:1"), [])
    }

    func message(_ text: String, sequence: Int) -> WorkChatEnvelope {
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-08-25T00:00:0\(sequence).000Z",
        sequence: sequence,
        event: .userMessage(text: text, attachments: nil, turnId: "t-1", steerId: nil, deliveryState: nil, processed: nil)
      )
    }
    // Another agent's message is not the person's: the card stays.
    var fromScout = message("How far are you?", sequence: 3)
    fromScout.userMessageProvenance = WorkChatProvenance(metadata: ["sentBy": ["kind": "bot", "botId": "bot-1"]])
    // Every read of a `sentBy` message sets both.
    fromScout.userMessageIsAutomatic = true
    XCTAssertNotNil(fromScout.userMessageProvenance)
    transcript.append(fromScout)
    for queue in queues() { XCTAssertEqual(queue.timedOut.map(\.itemId), ["child:1"]) }

    let expired = transcript
    transcript.append(resolved(itemId: "child:1", resolution: "cancelled", turnId: "t-1", sequence: 4))
    for queue in queues() { XCTAssertEqual(queue.timedOut.map(\.itemId), ["child:1"]) }
    transcript.append(approvalRequest(itemId: "child:1", turnId: "t-2", sequence: 5))
    for queue in queues() {
      XCTAssertEqual(queue.liveItems.map(\.itemId), ["child:1"])
      XCTAssertNil(queue.subagentByItemId["child:1"])
      XCTAssertTrue(queue.timedOut.isEmpty)
    }
    transcript = expired
    transcript.append(WorkChatEnvelope(
      sessionId: "chat-1", timestamp: "2026-08-25T00:00:04.000Z", sequence: 4,
      event: .structuredQuestion(question: "Again?", options: [], itemId: "child:1", turnId: "t-2")
    ))
    for queue in queues() {
      XCTAssertEqual(queue.liveItems.map(\.id), ["question:child:1"])
      XCTAssertTrue(queue.timedOut.isEmpty)
    }
    transcript = expired
    let next = #"{"request":{"kind":"approval","subagent":{"key":"child","name":"Test Runner"}}}"#
    transcript.append(approvalRequest(itemId: "child:2", detail: next, turnId: "t-2", sequence: 4))
    for queue in queues() { XCTAssertTrue(queue.timedOut.isEmpty) }
    transcript = expired
    transcript.append(message("Go on", sequence: 4))
    for queue in queues() { XCTAssertEqual(queue.timedOut, []) }
  }

  /// Each append resumes the previous checkpoint. Compare all payloads and
  /// identities to the transcript reader, not just the outstanding IDs.
  func testPendingCardRefreshReceiptAndKindChange() throws {
    var fold = ChatThreadTimelineFold()
    var transcript: [WorkChatEnvelope] = []
    func append(_ event: WorkChatEnvelope) -> WorkPendingInputQueue {
      transcript.append(event)
      let queue = fold.snapshot(
        transcript: transcript, artifacts: [], localEchoMessages: [], usageLimitTurnId: nil
      ).pendingInputQueue
      XCTAssertEqual(queue, deriveWorkPendingInputQueue(from: transcript))
      return queue
    }
    func question(_ value: String, _ sequence: Int) -> WorkChatEnvelope {
      let detail = """
      {"request":{"kind":"structured_question","questions":[{"id":"pick","question":"Pick","options":[{"label":"\(value)"}]}]}}
      """
      return approvalRequest(itemId: "q", detail: detail, turnId: "t", sequence: sequence)
    }
    let first = append(question("Old", 1))
    let original = try XCTUnwrap(first.occurrenceByItemId["q"])
    let other = WorkChatEnvelope(sessionId: "chat-2", timestamp: transcript[0].timestamp, sequence: 1, event: transcript[0].event)
    XCTAssertNotEqual(deriveWorkPendingInputQueue(from: [other]).occurrenceByItemId["q"], original)
    _ = append(approvalRequest(itemId: "a", turnId: "t", sequence: 2))
    let refreshed = append(question("New", 3))
    XCTAssertEqual(refreshed.liveItems.map(\.itemId), ["q", "a"])
    XCTAssertEqual(refreshed.occurrenceByItemId["q"], original)
    guard case .question(let model) = refreshed.liveItems.first else { return XCTFail("Missing refresh") }
    XCTAssertEqual(model.primary.validSelections(["Old", "New"]), ["New"])
    let raw = WorkChatEnvelope(
      sessionId: "chat-1", timestamp: "2026-08-25T00:00:04.000Z", sequence: 4,
      event: .toolCall(tool: "ask_user", argsText: #"{"question":"Raw"}"#, itemId: "q", parentItemId: nil, turnId: "t")
    )
    XCTAssertEqual(append(raw), refreshed)
    _ = append(resolved(itemId: "q", resolution: "cancelled", turnId: "t", sequence: 5))
    let again = append(question("Again", 6))
    XCTAssertEqual(again.liveItems.map(\.itemId), ["a", "q"])
    XCTAssertNotEqual(again.occurrenceByItemId["q"], original)
    guard case .question(let updated) = again.liveItems.last else { return XCTFail("Missing re-raise") }
    XCTAssertEqual(updated.options.map(\.value), ["Again"])

    // A kind change replaces all retention rules, even without a receipt.
    _ = append(approvalRequest(itemId: "q", turnId: "t", sequence: 7))
    let completed = append(done(status: "completed", turnId: "t", sequence: 8))
    XCTAssertTrue(completed.liveItems.isEmpty)
    XCTAssertEqual(completed.resolved(hostPendingInputItemId: "q").map(\.id), ["approval:q"])
    let fallback = append(WorkChatEnvelope(
      sessionId: "chat-1", timestamp: "2026-08-25T00:00:09.000Z", sequence: 9, event: raw.event
    ))
    guard case .question(let bare) = fallback.liveItems.first else { return XCTFail("Missing bare re-ask") }
    XCTAssertEqual(bare.question, "Raw")
    XCTAssertNotEqual(fallback.occurrenceByItemId["q"], completed.occurrenceByItemId["q"])
    let upgraded = append(question("Last", 10))
    XCTAssertEqual(upgraded.occurrenceByItemId["q"], fallback.occurrenceByItemId["q"])
    guard case .question(let wrapped) = upgraded.liveItems.first else { return XCTFail("Missing host upgrade") }
    XCTAssertEqual(wrapped.options.map(\.value), ["Last"])
    XCTAssertEqual(append(done(status: "completed", turnId: "t", sequence: 11)).liveItems.map(\.id), ["question:q"])
  }

  func testOptionalTypingAndInspectionNeverRetargetBulkApproval() {
    let steer = WorkPendingInputItem.question(.init(id: "s", questions: [], blocking: false))
    let required = WorkPendingInputItem.question(.init(id: "q", questions: []))
    let a = WorkPendingInputItem.approval(.init(id: "a", description: "Read", detail: nil))
    let b = WorkPendingInputItem.permission(.init(id: "b", tool: "Edit", description: "Edit", detail: nil))
    func queue(_ items: [WorkPendingInputItem]) -> WorkPendingSections {
      WorkPendingSections(items, identity: { $0.id })
    }
    let optional = queue([steer])
    let mixed = queue([steer, a, b])
    XCTAssertEqual(WorkPendingStripState().resolved(for: mixed).expanded, .blocking)
    XCTAssertFalse(optional.bothCoexist)
    XCTAssertFalse(queue([a, b]).bothCoexist)
    XCTAssertTrue(mixed.bothCoexist)
    var state = WorkPendingStripState().resolved(for: optional)
    XCTAssertEqual(state.expanded, .optional)
    XCTAssertEqual(state.resolved(for: mixed).expanded, .blocking)
    state.focusChanged(true, id: steer.id)
    state = state.resolved(for: mixed)
    XCTAssertEqual(state.expanded, .optional)
    XCTAssertFalse(workChatComposerBlocksFreeformInput([steer]))
    XCTAssertTrue(workChatComposerBlocksFreeformInput([steer, a, b]))
    state.focusChanged(false, id: steer.id)
    XCTAssertEqual(state.resolved(for: queue([steer, a, b, required])).expanded, .optional)
    state.show(.blocking, id: a.id)
    XCTAssertFalse(state.showsAcceptAll(head: mixed.head, eligible: true))
    let headFirst = queue([a, steer, b])
    state = state.resolved(for: headFirst)
    XCTAssertTrue(state.showsAcceptAll(head: headFirst.head, eligible: true))
    XCTAssertFalse(state.showsAcceptAll(head: headFirst.head, eligible: false))
    state.show(.optional, id: steer.id)
    XCTAssertFalse(state.showsAcceptAll(head: headFirst.head, eligible: true))
    state.show(.blocking, id: b.id)
    state = state.resolved(for: queue([a, steer, required, b]))
    XCTAssertEqual(state.selected[.blocking], b.id)
    XCTAssertFalse(state.showsAcceptAll(head: a.id, eligible: true))
    state = state.resolved(for: queue([required, steer, a]))
    XCTAssertEqual(state.selected[.blocking], required.id)
    XCTAssertFalse(state.showsAcceptAll(head: required.id, eligible: false))
    state.minimize()
    XCTAssertNil(state.resolved(for: queue([required, steer, a])).expanded)
    XCTAssertEqual(state.resolved(for: mixed).expanded, .blocking)
    state = state.resolved(for: mixed)
    XCTAssertEqual(state.resolved(for: optional).expanded, .optional)
    state.show(.optional, id: steer.id)
    state.focusChanged(true, id: steer.id)
    state.minimize()
    state.focusChanged(true, id: steer.id)
    XCTAssertEqual(state.resolved(for: queue([steer, a, b, required])).expanded, .blocking)

    for height in [CGFloat(240), 320, 568] {
      for budget in [workPendingInputMaxHeight, workApplePlanMaxHeight] {
        let compact = budget(height, 44)
        XCTAssertGreaterThanOrEqual(compact, 140)
        XCTAssertLessThan(compact, budget(height, 0))
        XCTAssertLessThan(compact + 44, height)
      }
    }

    // Both section headers, locked composer and its one-line notice.
    for height in [CGFloat(343), 350, 375, 413, 568] {
      for preferred in [workPendingInputMaxHeight, workApplePlanMaxHeight] {
        let budget = workPendingCardBudget(
          usableHeight: height, preferred: preferred(height, 44), composerHeight: 48,
          bottomGap: 4, secondaryHeaderReserve: 44, noticeHeight: 30, emptyPillRow: true
        )
        let chrome: CGFloat = 40 + 44 + 48 + 4 + 10 + (budget.collapseEmptyRow ? 0 : 42)
        XCTAssertNil(budget.noticeMaxHeight)
        XCTAssertGreaterThanOrEqual(budget.cardMaxHeight, 140)
        XCTAssertLessThanOrEqual(budget.cardMaxHeight + chrome + 40, height)
      }
    }
  }

  func testBlockedQuestionAndPlanFitBelowHeaderWithWrappedNotice() throws {
    for height in [CGFloat(343), 375] {
      let usable = workChatUsableHeight(
        containerHeight: height, viewportHeight: 499, topInset: 62, safeInsets: .init()
      )
      XCTAssertEqual(usable, height - 62)
      for preferred in [workPendingInputMaxHeight, workApplePlanMaxHeight] {
        for notice in [CGFloat(74), 300] {
          for empty in [true, false] {
            let budget = workPendingCardBudget(
              usableHeight: usable, preferred: preferred(usable, 44), composerHeight: 48,
              bottomGap: 4, secondaryHeaderReserve: 44, noticeHeight: notice, emptyPillRow: empty
            )
            XCTAssertEqual(budget.collapseEmptyRow, empty)
            let scrollHeight = try XCTUnwrap(budget.noticeMaxHeight)
            XCTAssertLessThan(scrollHeight, notice)
            XCTAssertGreaterThanOrEqual(scrollHeight, 44)
            XCTAssertGreaterThanOrEqual(budget.cardMaxHeight, empty ? 80 : 38)
            // Headers, composer, bottom padding, two stack gaps and any visible pills.
            let chrome: CGFloat = 40 + 44 + 48 + 4 + 20 + (empty ? 0 : 42)
            XCTAssertLessThanOrEqual(chrome + scrollHeight + budget.cardMaxHeight, usable)
          }
        }
      }
    }
  }

  func testKeyboardAndSafeAreaCountOnceAndRoomyCardsKeepPreferredSize() {
    for container in [CGFloat(0), 343] {
      let usable = workChatUsableHeight(
        containerHeight: container, viewportHeight: 844, topInset: 106,
        safeInsets: .init(top: 100, leading: 0, bottom: 401, trailing: 0)
      )
      XCTAssertEqual(usable, 337)
      let budget = workPendingCardBudget(
        usableHeight: usable,
        preferred: workPendingInputMaxHeight(chatSurfaceHeight: usable, secondaryHeaderReserve: 44),
        composerHeight: 48, bottomGap: 4, secondaryHeaderReserve: 44, noticeHeight: 74, emptyPillRow: true
      )
      XCTAssertNil(budget.noticeMaxHeight)
      XCTAssertEqual(budget.cardMaxHeight, 107)
    }

    let portrait = workPendingInputMaxHeight(chatSurfaceHeight: 720, secondaryHeaderReserve: 44)
    let roomy = workPendingCardBudget(
      usableHeight: 720, preferred: portrait, composerHeight: 48,
      bottomGap: 4, secondaryHeaderReserve: 44, noticeHeight: 74, emptyPillRow: true
    )
    XCTAssertFalse(roomy.collapseEmptyRow)
    XCTAssertNil(roomy.noticeMaxHeight)
    XCTAssertEqual(roomy.cardMaxHeight, portrait)

    for preferred in [workPendingInputMaxHeight, workApplePlanMaxHeight] {
      let height = preferred(1000, 0)
      let budget = workPendingCardBudget(
        usableHeight: 1000, preferred: height, composerHeight: 48,
        bottomGap: 4, secondaryHeaderReserve: 0, noticeHeight: nil, emptyPillRow: true
      )
      XCTAssertFalse(budget.collapseEmptyRow)
      XCTAssertNil(budget.noticeMaxHeight)
      XCTAssertEqual(budget.cardMaxHeight, height)
    }
  }

  @MainActor
  func testReissueCannotInheritSelectedCardOrPrivateAnswers() throws {
    let first = approvalRequest(itemId: "a", turnId: "t", sequence: 1)
    let second = approvalRequest(itemId: "b", turnId: "t", sequence: 2)
    let before = deriveWorkPendingInputQueue(from: [first, second])
    let after = deriveWorkPendingInputQueue(from: [
      first, second, resolved(itemId: "b", resolution: "cancelled", turnId: "t", sequence: 3),
      approvalRequest(itemId: "b", turnId: "t", sequence: 4),
    ])
    func sections(_ queue: WorkPendingInputQueue) -> WorkPendingSections {
      WorkPendingSections(queue.liveItems) { queue.occurrenceByItemId[$0.itemId] ?? $0.id }
    }
    let old = try XCTUnwrap(before.occurrenceByItemId["b"])
    let fresh = try XCTUnwrap(after.occurrenceByItemId["b"])
    var state = WorkPendingStripState().resolved(for: sections(before))
    state.show(.blocking, id: old)
    XCTAssertEqual(state.resolved(for: sections(after)).selected[.blocking], after.occurrenceByItemId["a"])

    let drafts = WorkPendingDrafts()
    let draft = drafts.entry(for: old)
    draft.denyNote = "Reason"
    draft.feedback = "Revision"
    let publicDraft = WorkPendingDrafts.publicSnapshot(
      questions: [
        .init(questionId: "q", question: "One", options: [], allowsFreeform: true),
        .init(questionId: "s", question: "Two", options: [], allowsFreeform: true, isSecret: true),
      ],
      selections: ["s": ["private"]], text: ["q": "No", "s": "private"], page: 1, keepingSecretsIn: draft
    )
    XCTAssertEqual(publicDraft, .init(freeform: ["q": "No"], page: 1))
    drafts.retain(Array(before.occurrenceByItemId.values))
    XCTAssertEqual(drafts.entry(for: old).secretText["s"], "private")
    XCTAssertEqual(drafts.entry(for: old).secretSelections["s"], ["private"])
    XCTAssertEqual(drafts.entry(for: old).denyNote, "Reason")
    XCTAssertEqual(drafts.entry(for: old).feedback, "Revision")
    drafts.retain(Array(after.occurrenceByItemId.values))
    draft.denyNote = "Late callback"
    XCTAssertNil(drafts.entry(for: old).denyNote)
    XCTAssertTrue(drafts.entry(for: fresh).secretText.isEmpty)
    drafts.entry(for: fresh).feedback = "Updated"
    drafts.remove(fresh)
    XCTAssertNil(drafts.entry(for: fresh).feedback)
  }

  // MARK: - Turn-boundary sweep is evidence, not proof

  func testCompletedTurnSweepsApprovalWithoutReceiptButKeepsItRescuable() {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      done(status: "completed", turnId: "t-1", sequence: 2),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertEqual(queue.sweptItemIds, ["perm-1"])
    XCTAssertTrue(queue.liveItems.isEmpty, "The transcript alone cannot prove the gate is still open.")
    XCTAssertTrue(
      pendingWorkInputItemIds(from: transcript).isEmpty,
      "Transcript-only callers must keep treating a swept id as closed."
    )

    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: nil).map(\.itemId),
      [],
      "A host that has stopped claiming the gate leaves it swept."
    )
    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: "  perm-1  ").map(\.itemId),
      ["perm-1"],
      "The host still counting the gate must bring the card back."
    )
    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: "   ").map(\.itemId),
      [],
      "A blank id is not a claim."
    )
    XCTAssertEqual(
      queue.resolved(hostPendingInputItemId: "some-other-item").map(\.itemId),
      [],
      "A claim on a different item must not rescue this one."
    )
  }

  func testInterruptedTurnSweepsQuestionsAndApprovalsAlike() {
    let questionDetail = """
    {"request":{"itemId":"q-1","kind":"question","questions":[{"questionId":"a","question":"Ship it?","options":[],"allowsFreeform":true}]}}
    """
    let transcript = [
      approvalRequest(itemId: "q-1", detail: questionDetail, turnId: "t-1", sequence: 1),
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 2),
      done(status: "interrupted", turnId: "t-1", sequence: 3),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertEqual(queue.sweptItemIds, ["q-1", "perm-1"])
    XCTAssertTrue(queue.liveItems.isEmpty)
    XCTAssertEqual(queue.resolved(hostPendingInputItemId: "q-1").map(\.itemId), ["q-1"])
  }

  func testReceiptDeletesOutrightAndIsNotRescuable() {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      resolved(itemId: "perm-1", resolution: "accepted", turnId: "t-1", sequence: 2),
      done(status: "completed", turnId: "t-1", sequence: 3),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertTrue(queue.items.isEmpty, "An explicit receipt is a hard delete, not a sweep.")
    XCTAssertTrue(queue.sweptItemIds.isEmpty)
    XCTAssertTrue(queue.resolved(hostPendingInputItemId: "perm-1").isEmpty)
  }

  func testReRequestUnderTheSameIdClearsTheSweep() throws {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      done(status: "completed", turnId: "t-1", sequence: 2),
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-2", sequence: 3),
    ]

    let first = deriveWorkPendingInputQueue(from: [transcript[0]])
    let original = try XCTUnwrap(first.occurrenceByItemId["perm-1"])
    let swept = deriveWorkPendingInputQueue(from: Array(transcript.prefix(2)))
    XCTAssertEqual(swept.resolved(hostPendingInputItemId: "perm-1"), first.liveItems)
    XCTAssertEqual(swept.occurrenceByItemId["perm-1"], original)

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertNotEqual(try XCTUnwrap(queue.occurrenceByItemId["perm-1"]), original)
    XCTAssertEqual(queue, deriveWorkPendingInputQueue(from: [transcript[2]]))
    XCTAssertTrue(queue.sweptItemIds.isEmpty, "A fresh ask is not a swept one.")
    XCTAssertEqual(queue.liveItems.map(\.itemId), ["perm-1"])
  }

  func testToolResultSweepStaysSweptWithoutAHostClaim() {
    // A provider approval shares its tool call's itemId, so the tool resolving
    // moots it — but leaves no receipt. The host will not be claiming it, which
    // is exactly what keeps this stale card out of the strip.
    let transcript = [
      approvalRequest(itemId: "call_abc", detail: permissionDetail, turnId: "t-1", sequence: 1),
      WorkChatEnvelope(
        sessionId: "chat-1",
        timestamp: "2026-08-25T00:00:02.000Z",
        sequence: 2,
        event: .toolResult(
          tool: "functions.GitHub",
          resultText: "ok",
          itemId: "call_abc",
          parentItemId: nil,
          turnId: "t-1",
          status: .completed,
          sources: nil,
          sourceRefsOmittedForMobile: nil
        )
      ),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertEqual(queue.sweptItemIds, ["call_abc"])
    XCTAssertTrue(queue.resolved(hostPendingInputItemId: nil).isEmpty)
  }

  func testUnsweptGateNeedsNoHostClaim() {
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
    ]

    let queue = deriveWorkPendingInputQueue(from: transcript)
    XCTAssertTrue(queue.sweptItemIds.isEmpty)
    XCTAssertEqual(queue.resolved(hostPendingInputItemId: nil).map(\.itemId), ["perm-1"])
  }

  // MARK: - A second receipt is a late click, not a re-answer

  func testDuplicateReceiptPaintsOneRibbonWithTheFirstOutcome() {
    // Permission gates do NOT fold their resolution inline, so the standalone
    // "Input resolved" ribbon is the only place the outcome shows. The host's
    // `settleUnclaimedPendingInput` can now write a second, downgraded receipt
    // for a gate that was already answered.
    let transcript = [
      approvalRequest(itemId: "perm-1", detail: permissionDetail, turnId: "t-1", sequence: 1),
      resolved(itemId: "perm-1", resolution: "accepted", turnId: "t-1", sequence: 2),
      resolved(itemId: "perm-1", resolution: "cancelled", turnId: "t-1", sequence: 3),
    ]

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: transcript,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: []
    )
    let ribbons = snapshot.eventCards.filter { $0.kind == "pendingInputResolved" }
    XCTAssertEqual(ribbons.count, 1, "Two receipts for one gate must not read as two answers.")
    XCTAssertEqual(ribbons.first?.metadata, [pendingInputResolutionLabel(for: "accepted")])
  }

  func testDuplicateReceiptKeepsTheFirstOutcomeOnAnInlineFoldedCard() {
    // Generic approvals DO fold inline, and drop the ribbon entirely. The inline
    // outcome must be the first receipt for the same reason.
    let approvalDetail = """
    {"request":{"requestId":"3","itemId":"call_abc","source":"codex","kind":"approval","description":"Approve file changes","questions":[],"allowsFreeform":false,"blocking":true}}
    """
    let transcript = [
      approvalRequest(itemId: "call_abc", detail: approvalDetail, turnId: "t-1", sequence: 1),
      resolved(itemId: "call_abc", resolution: "accepted", turnId: "t-1", sequence: 2),
      resolved(itemId: "call_abc", resolution: "cancelled", turnId: "t-1", sequence: 3),
    ]

    let snapshot = buildWorkChatTimelineSnapshot(
      transcript: transcript,
      fallbackEntries: [],
      artifacts: [],
      localEchoMessages: []
    )
    XCTAssertFalse(
      snapshot.eventCards.contains { $0.kind == "pendingInputResolved" },
      "An inline-folded gate keeps painting zero standalone ribbons."
    )
    let approvalCard = snapshot.eventCards.first { $0.kind == "approval" }
    XCTAssertEqual(approvalCard?.resolution, "accepted")
  }
}

/// Answer-payload parity with desktop `buildAnswers`
/// (`apps/desktop/src/shared/pendingInputAnswers.ts`).
///
/// The card used to drop a note typed beside a picked option (the `continue`
/// after a selection skipped the per-question freeform) and to discard the
/// shared note on a multi-question card (`if isPaged { return nil }`). Both are
/// silent losses — the model receives a choice the user qualified, or no note
/// at all — so they are pinned here rather than only in a screenshot.
final class WorkQuestionAnswerBuilderTests: XCTestCase {
  private func question(
    id: String,
    options: [String] = [],
    multiSelect: Bool = false
  ) -> WorkPendingQuestion {
    WorkPendingQuestion(
      questionId: id,
      question: id,
      options: options.map { WorkPendingQuestionOption(label: $0, value: $0, description: nil) },
      allowsFreeform: true,
      multiSelect: multiSelect
    )
  }

  func testPickedOptionKeepsTheNoteTypedBesideIt() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [question(id: "q1", options: ["ship", "hold"])],
      selections: ["q1": ["ship"]],
      freeformByQuestion: ["q1": "  after CI  "],
      sharedFreeform: "",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .strings(["ship", "after CI"]))
  }

  func testMultiSelectKeepsEveryPickBeforeTheNote() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [question(id: "q1", options: ["a", "b", "c"], multiSelect: true)],
      selections: ["q1": ["a", "c"]],
      freeformByQuestion: ["q1": "only if green"],
      sharedFreeform: "",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .strings(["a", "c", "only if green"]))
  }

  func testSharedNoteAppendsToTheLastAnsweredQuestion() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [
        question(id: "q1", options: ["yes", "no"]),
        question(id: "q2", options: ["one", "two"]),
      ],
      selections: ["q1": ["yes"], "q2": ["two"]],
      freeformByQuestion: [:],
      sharedFreeform: "ship it",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .string("yes"))
    XCTAssertEqual(payload.answers["q2"], .strings(["two", "ship it"]))
    XCTAssertNil(payload.sharedFreeform)
  }

  func testSharedNoteFallsBackToTheFirstQuestionWhenNoneAnswered() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [
        question(id: "q1", options: ["yes", "no"]),
        question(id: "q2", options: ["one", "two"]),
      ],
      selections: [:],
      freeformByQuestion: [:],
      sharedFreeform: "see ticket",
      isPaged: true
    )
    XCTAssertEqual(payload.answers["q1"], .string("see ticket"))
    XCTAssertNil(payload.answers["q2"])
    XCTAssertNil(payload.sharedFreeform)
  }

  func testSingleQuestionSharedNoteStillRidesResponseText() {
    let payload = WorkQuestionAnswerBuilder.build(
      questions: [question(id: "q1", options: ["ship", "hold"])],
      selections: ["q1": ["ship"]],
      freeformByQuestion: [:],
      sharedFreeform: "after CI",
      isPaged: false
    )
    XCTAssertEqual(payload.answers["q1"], .string("ship"))
    XCTAssertEqual(payload.sharedFreeform, "after CI")
  }
}

final class WorkEmptyThreadBackfillAndModelPickerTests: XCTestCase {
  func testModelPickerCatalogProjectResolvesOpenForeignAndAccountScopeProjects() {
    let context = WorkChatCrossProjectContext(
      projectId: "proj-a",
      projectRootPath: "/work/a",
      displayName: "Repo A",
      machineKey: "mac-1"
    )
    // Active open project on workspace owner uses nil (open-project cache).
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isWorkspaceOwner: true,
        workspaceMachineKey: "mac-1",
        chatContext: context,
        commandScope: (nil, nil),
        isAccountProjectScope: false,
        isActiveProject: { id, root in id == "proj-a" && root == "/work/a" }
      )
    )
    // Account-project tab workspace: still passes the chat's explicit computer project.
    XCTAssertEqual(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isWorkspaceOwner: true,
        workspaceMachineKey: "mac-1",
        chatContext: context,
        commandScope: (nil, nil),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in true }
      ),
      SyncCatalogProject(id: "proj-a", rootPath: "/work/a")
    )
    // Foreign project / marked open-checkout commandScope unwraps to plain project id.
    let markedFocused = syncFleetMarkedProjectId(machineKey: "mac-1", projectId: "proj-b")
    XCTAssertEqual(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isWorkspaceOwner: true,
        workspaceMachineKey: "mac-1",
        chatContext: nil,
        commandScope: (markedFocused, "/work/b"),
        isAccountProjectScope: false,
        isActiveProject: { _, _ in false }
      ),
      SyncCatalogProject(id: "proj-b", rootPath: "/work/b")
    )
    // Marker for a different machine is never sent to the workspace owner.
    let markedOther = syncFleetMarkedProjectId(machineKey: "mac-2", projectId: "proj-b")
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isWorkspaceOwner: true,
        workspaceMachineKey: "mac-1",
        chatContext: nil,
        commandScope: (markedOther, "/work/b"),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in false }
      )
    )
    // Personal chats and remote-machine chats keep nil (handled by commandScope / catalogMachine).
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: true,
        isWorkspaceOwner: true,
        workspaceMachineKey: "mac-1",
        chatContext: context,
        commandScope: ("proj-a", "/work/a"),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in false }
      )
    )
    XCTAssertNil(
      workModelPickerCatalogProject(
        isPersonalChat: false,
        isWorkspaceOwner: false,
        workspaceMachineKey: "mac-1",
        chatContext: context,
        commandScope: ("proj-a", "/work/a"),
        isAccountProjectScope: true,
        isActiveProject: { _, _ in false }
      )
    )
  }

  @MainActor
  func testModelPickerRemotePersonalConnectionCursorSourceAndCloudRefusalSanitizer() async throws {
    // Remote `.personal` chats read connectivity from their target fleet machine, not the workspace owner.
    XCTAssertTrue(
      workModelPickerCatalogHostConnected(
        commandScope: .personal,
        catalogFromOtherLink: false,
        catalogMachine: .automatic,
        personalMachineKey: "mac-remote",
        workspaceMachineKey: "mac-local",
        workspaceConnected: false,
        fleetConnectionConnected: { $0 == "mac-remote" }
      )
    )
    XCTAssertFalse(
      workModelPickerCatalogHostConnected(
        commandScope: .personal,
        catalogFromOtherLink: false,
        catalogMachine: .automatic,
        personalMachineKey: "mac-remote",
        workspaceMachineKey: "mac-local",
        workspaceConnected: true,
        fleetConnectionConnected: { _ in false }
      )
    )
    XCTAssertTrue(
      workModelPickerCatalogHostConnected(
        commandScope: .personal,
        catalogFromOtherLink: false,
        catalogMachine: .automatic,
        personalMachineKey: "mac-local",
        workspaceMachineKey: "mac-local",
        workspaceConnected: true,
        fleetConnectionConnected: { _ in false }
      )
    )

    // Per-machine `workReadModelCatalog` forwards `cursorSource` to `personalChats.modelCatalog`.
    let host = StubProviderAccountsCatalogHost()
    _ = try await workReadModelCatalog(
      on: host,
      mode: "force",
      refreshProvider: "cursor",
      cursorSource: "auto"
    )
    XCTAssertEqual(host.lastAction, "personalChats.modelCatalog")
    XCTAssertEqual(host.lastArgs?["mode"] as? String, "force")
    XCTAssertEqual(host.lastArgs?["refreshProvider"] as? String, "cursor")
    XCTAssertEqual(host.lastArgs?["cursorSource"] as? String, "auto")

    // App Store Guideline 3.1.1: strip paid-plan/billing upsell sentences while keeping factual refusal text and GitHub remedies.
    XCTAssertEqual(
      cloudPhoneWords("Your computer limit is reached. Move to Plus for more computers."),
      "Your computer limit is reached."
    )
    XCTAssertEqual(
      cloudPhoneWords("Delete one to get back under the plan."),
      "Delete one to get back under the plan."
    )
    XCTAssertEqual(
      cloudPhoneWords("Connect GitHub or add a card to start a new computer."),
      "Connect GitHub to start a new computer."
    )
    XCTAssertEqual(
      cloudPhoneWords("Cloud iOS builds need a GitHub account at least 30 days old, a payment card, or a paid plan. Connect GitHub or add a card in Settings."),
      "Cloud builds aren’t available here right now. Try again later or build on a Mac."
    )
    XCTAssertEqual(
      cloudPhoneWords("You've reached this month's free build limit. It resets on January 1. You can build on a Mac until then. You can also switch to Pro or Max."),
      "You've reached this month's free build limit. It resets on January 1. You can build on a Mac until then."
    )
    XCTAssertEqual(
      cloudPhoneWords("You've used the smaller daily limit for this model. It resets at midnight UTC. To raise it, connect a GitHub account at least 30 days old in Settings. You can also add a card in Settings (no charge). Or switch to DeepSeek/GLM or your own provider."),
      "You've used the smaller daily limit for this model. It resets at midnight UTC. To raise it, connect a GitHub account at least 30 days old in Settings. Or switch to DeepSeek/GLM or your own provider."
    )
    XCTAssertNil(cloudPhoneWords("Move to Plus to run bigger computers."))
    XCTAssertNil(cloudPhoneWords("Add credits or pick a bigger plan in Settings › DAEX Cloud › Plans, then Retry."))
    XCTAssertNil(cloudPhoneWords("Your credits renew automatically next period, or choose a plan in Settings › DAEX Cloud."))
    XCTAssertNil(cloudPhoneWords("Add a card (no charge) to start now."))
    XCTAssertNil(cloudPhoneWords("Get Max to run more computers at once."))
    XCTAssertNil(cloudPhoneWords("Update your card in Manage to continue."))
    XCTAssertEqual(
      cloudServerFailureMessage(
        CloudServerClient.Failure.refused(
          code: "credits_exhausted",
          message: "Out of cloud credits. Add credits or pick a bigger plan in Settings › DAEX Cloud › Plans, then Retry.",
          github: nil
        )
      ),
      "Out of cloud credits."
    )
    XCTAssertEqual(
      cloudServerFailureMessage(
        CloudServerClient.Failure.refused(
          code: "plan_required",
          message: "Add a card (no charge) to start now.",
          github: nil
        )
      ),
      "\(Brand.cloudName) couldn't do that right now."
    )

    // App Store Guideline 3.1.1: in-chat `cloud_disk_limit` cards must strip paid-plan upsell copy on iPhone.
    let diskLimitSentence = "Your cloud computers are at the Free plan's disk limit. Free up space on this one, or delete a lane you don't use. Paid plans have no such limit."
    let expectedSanitized = "Your cloud computers are at the Free plan's disk limit. Free up space on this one, or delete a lane you don't use."
    let limitJson = """
    {
      "cardId": "cloud-disk-limit:1",
      "variant": "cloud_disk_limit",
      "state": "terminal",
      "title": "\(Brand.name) couldn't grow this computer's disk",
      "subtitle": "\(diskLimitSentence)",
      "rows": [{"key": "ask", "icon": "fail", "text": "Asked \(Brand.cloudName) for a 80 GB disk"}],
      "fallbackText": "\(Brand.name) couldn't grow this computer's disk: \(diskLimitSentence)"
    }
    """
    let decodedPayload = try JSONDecoder().decode(AgentChatAdeCardPayload.self, from: Data(limitJson.utf8))
    let mappedCard = makeWorkAdeCardModel(from: decodedPayload)
    XCTAssertEqual(mappedCard.subtitle, expectedSanitized)
    XCTAssertFalse(mappedCard.fallbackText.localizedCaseInsensitiveContains("paid plan"))
    XCTAssertTrue(mappedCard.fallbackText.contains(expectedSanitized))
    XCTAssertFalse(workAdeCardCollapsedSummary(mappedCard).localizedCaseInsensitiveContains("paid plan"))

    let dictPayload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(limitJson.utf8)) as? [String: Any])
    let parsedCard = workAdeCardModel(
      from: dictPayload,
      sessionId: "sess-1",
      timestamp: "2026-12-25T10:00:00Z",
      sequence: 1,
      turnId: "turn-1"
    )
    XCTAssertEqual(parsedCard.subtitle, expectedSanitized)
    XCTAssertFalse(parsedCard.fallbackText.localizedCaseInsensitiveContains("paid plan"))

    // Fully stripped failed-grow subtitle uses a neutral fallback (never revives the old "growing" subtitle on merge),
    // and the agent's own `ask` row detail (e.g. "Xcode upgrade") is preserved.
    let growingCard = workAdeCardModel(
      from: [
        "cardId": "cloud-disk-grow:1",
        "variant": "cloud_disk_grow",
        "state": "live",
        "title": "Growing this computer's disk",
        "subtitle": "64 GB → 80 GB · your work and agents are safe",
        "rows": [["key": "ask", "icon": "pass", "text": "Asked \(Brand.cloudName) for a 80 GB disk", "detail": "Need room for the Xcode upgrade"]],
        "fallbackText": "Growing disk",
      ],
      sessionId: "sess-1",
      timestamp: "2026-12-25T10:00:00Z",
      sequence: 2,
      turnId: "turn-1"
    )
    XCTAssertEqual(growingCard.rows.first?.detail, "Need room for the Xcode upgrade")
    let failedCard = workAdeCardModel(
      from: [
        "cardId": "cloud-disk-grow:1",
        "variant": "cloud_disk_grow",
        "state": "terminal",
        "title": "The disk didn't grow",
        "subtitle": "Move to Plus for more disk.",
        "rows": [["key": "ask", "icon": "fail", "text": "Asked \(Brand.cloudName) for a 80 GB disk"]],
        "fallbackText": "Move to Plus for more disk.",
      ],
      sessionId: "sess-1",
      timestamp: "2026-12-25T10:00:05Z",
      sequence: 3,
      turnId: "turn-1"
    )
    let mergedCard = growingCard.merging(failedCard)
    XCTAssertEqual(mergedCard.subtitle, "\(Brand.cloudName) couldn't do that right now.")
    XCTAssertFalse(mergedCard.fallbackText.localizedCaseInsensitiveContains("move to plus"))

    // `disk_full` chat failures also strip paid-plan upsell copy on iPhone.
    let diskFailure = workPresentedChatFailure(
      message: diskLimitSentence,
      detail: nil,
      errorInfo: .object([
        "code": .string("disk_full"),
        "presentation": .object([
          "title": .string("Not enough storage"),
          "body": .string(diskLimitSentence),
          "nextAction": .string("Free up space, then retry."),
        ]),
      ])
    )
    XCTAssertEqual(diskFailure.body, expectedSanitized)
    XCTAssertFalse(diskFailure.body.localizedCaseInsensitiveContains("paid plan"))
  }

  @MainActor
  func testSetBotChatScopePublishesOnlyOnFleetKeyChangeAndTextWakeMatchesSavedAndLiveKeys() {
    let sync = SyncService(database: DatabaseService(), keychain: KeychainService())
    var publishCount = 0
    let cancellable = sync.objectWillChange.sink { _ in publishCount += 1 }
    defer { cancellable.cancel() }

    let savedKey = sync.cloudSavedFleetKey(accountMachineKey: "acct-scout-1")
    sync.setBotChatScope(sessionId: "bot-chat-1", botId: "bot-1", homeFleetKey: savedKey)
    XCTAssertEqual(publishCount, 1)
    // Repeat write with the same fleet key must not spam `objectWillChange`.
    sync.setBotChatScope(sessionId: "bot-chat-1", botId: "bot-1", homeFleetKey: savedKey)
    XCTAssertEqual(publishCount, 1)
    // Resolving from `cloud-saved:<key>` to a live `device:<id>` must publish once.
    sync.setBotChatScope(sessionId: "bot-chat-1", botId: "bot-1", homeFleetKey: "device:scout-live-1")
    XCTAssertEqual(publishCount, 2)

    let now = Date()
    sync.scoutTextWake = ScoutTextWake(botId: "bot-1", fleetKey: savedKey, textedAt: now, since: now)
    XCTAssertTrue(sync.scoutTextWakeMatches(fleetKey: savedKey))
    XCTAssertFalse(sync.scoutTextWakeMatches(fleetKey: sync.cloudSavedFleetKey(accountMachineKey: "acct-other")))
  }
}

@MainActor
private final class StubProviderAccountsCatalogHost: ProviderAccountsHost {
  var supportsProviderAccounts = true
  var canChangeProviderAccounts = true
  var providerAccountsConnected = true
  var lastAction: String?
  var lastArgs: [String: Any]?

  func supportsProviderAccountsAction(_ action: String) -> Bool { true }

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    lastAction = action
    lastArgs = args
    return [
      "groups": [],
      "fetchedAt": "2026-12-25T10:00:00Z",
    ] as [String: Any]
  }
}

final class WorkMultiCheckoutAndManageLaneTests: XCTestCase {
  func testLanePinsNormalizesCheckoutQualifiedStorageAndContainsBothForms() {
    let qualifiedA = workRemoteLaneId(machineKey: "mac-2", laneId: "primary", checkoutProjectId: "proj-a")
    let qualifiedB = workRemoteLaneId(machineKey: "mac-2", laneId: "primary", checkoutProjectId: "proj-b")
    let base = workRemoteLaneId(machineKey: "mac-2", laneId: "primary")

    var pins = LanePins(storage: "\(qualifiedA),local-lane")
    XCTAssertEqual(pins.ids, [base, "local-lane"])
    XCTAssertTrue(pins.contains(base))
    XCTAssertTrue(pins.contains(qualifiedA))
    XCTAssertTrue(pins.contains(qualifiedB))

    pins.toggle(qualifiedB)
    XCTAssertFalse(pins.contains(base))
    XCTAssertEqual(pins.storage, "local-lane")

    pins.toggle(qualifiedA)
    XCTAssertTrue(pins.contains(base))
    XCTAssertEqual(pins.storage, "\(base),local-lane")
  }

  func testWorkMergeCopyLaneIdsQualifiesSecondCheckoutOnOpenComputerBeforeRosterAndWhenArchived() {
    let otherCheckout = WorkRemoteMachineRepo(
      machineKey: "mac-1",
      machineName: "MacBook",
      projectId: "proj-b",
      rootPath: "/work/b",
      lanes: [
        RemoteRosterLane(id: "primary", name: "main", color: nil, icon: nil, laneType: "primary", branchRef: "main"),
        RemoteRosterLane(id: "lane-arch", name: "archived", color: nil, icon: nil, laneType: "worktree", branchRef: "arch"),
        RemoteRosterLane(id: "lane-uniq", name: "unique", color: nil, icon: nil, laneType: "worktree", branchRef: "uniq"),
      ],
      chats: [
        RemoteRosterChat(id: "chat-b-primary", laneId: "primary", title: "Primary B", provider: "claude", model: nil, toolType: "claude-chat", status: .running),
        RemoteRosterChat(id: "chat-b-arch", laneId: "lane-arch", title: "Archived B", provider: "claude", model: nil, toolType: "claude-chat", status: .running),
        RemoteRosterChat(id: "chat-b-uniq", laneId: "lane-uniq", title: "Unique B", provider: "claude", model: nil, toolType: "claude-chat", status: .running),
      ]
    )
    let openPrimary = RemoteRosterLane(id: "primary", name: "main", color: nil, icon: nil, laneType: "primary", branchRef: "main").asLaneSummary()
    let openArchived = RemoteRosterLane(id: "lane-arch", name: "archived", color: nil, icon: nil, laneType: "worktree", branchRef: "arch").asLaneSummary()

    let merged = workMergeRemoteMachineRows(
      sessions: [],
      lanes: [openPrimary],
      archivedLanes: [openArchived],
      remote: [otherCheckout],
      projectLink: nil,
      workspaceMachineKey: "mac-1"
    )
    let laneIdsByChat = Dictionary(uniqueKeysWithValues: merged.sessions.map { ($0.id, $0.laneId) })
    XCTAssertEqual(laneIdsByChat["chat-b-primary"], workRemoteLaneId(machineKey: "mac-1", laneId: "primary", checkoutProjectId: "proj-b"))
    XCTAssertEqual(laneIdsByChat["chat-b-arch"], workRemoteLaneId(machineKey: "mac-1", laneId: "lane-arch", checkoutProjectId: "proj-b"))
    XCTAssertEqual(laneIdsByChat["chat-b-uniq"], workRemoteLaneId(machineKey: "mac-1", laneId: "lane-uniq"))
  }

  func testWorkResolveManageLaneSnapshotsMatchesAndQualifiesSharedCheckoutLanes() {
    let repo = WorkRemoteMachineRepo(
      machineKey: "mac-2",
      machineName: "Studio",
      projectId: "proj-b",
      rootPath: "/studio/b",
      lanes: [],
      chats: []
    )
    var primaryLane = RemoteRosterLane(id: "primary", name: "main", color: nil, icon: nil, laneType: "primary", branchRef: "main").asLaneSummary()
    primaryLane.id = workRemoteLaneId(machineKey: "mac-2", laneId: "primary")
    var uniqueLane = RemoteRosterLane(id: "lane-2", name: "feat", color: nil, icon: nil, laneType: "worktree", branchRef: "feat").asLaneSummary()
    uniqueLane.id = workRemoteLaneId(machineKey: "mac-2", laneId: "lane-2")
    let raw = [
      LaneListSnapshot(lane: primaryLane, runtime: syncRemoteLaneEmptyRuntime),
      LaneListSnapshot(lane: uniqueLane, runtime: syncRemoteLaneEmptyRuntime),
    ]
    let targetQualified = workRemoteLaneId(machineKey: "mac-2", laneId: "primary", checkoutProjectId: "proj-b")
    let copyIds = SyncCopyLaneIds(shared: ["mac-2": ["primary"]])
    let resolved = workResolveManageLaneSnapshots(raw, targetLaneId: targetQualified, repo: repo, copyIds: copyIds)
    XCTAssertEqual(resolved?.target.lane.id, targetQualified)
    XCTAssertEqual(resolved?.target.checkoutProjectId, "proj-b")
    XCTAssertEqual(resolved?.snapshots.map(\.lane.id), [targetQualified, workRemoteLaneId(machineKey: "mac-2", laneId: "lane-2")])
  }

  @MainActor
  func testCurrentLeadSnapshotAndGeneratedLeadPrecedenceRespectAuthoritativeNullAndRosterOnlyLeads() throws {
    let activeProjectIdKey = "ade.sync.activeProjectId"
    let activeProjectRootPathKey = "ade.sync.activeProjectRootPath"
    let previousActiveProjectId = UserDefaults.standard.object(forKey: activeProjectIdKey)
    let previousActiveProjectRootPath = UserDefaults.standard.object(forKey: activeProjectRootPathKey)
    UserDefaults.standard.set("proj-open", forKey: activeProjectIdKey)
    UserDefaults.standard.set("/tmp/open", forKey: activeProjectRootPathKey)
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ade-lead-precedence-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let db = DatabaseService(baseURL: dir)
    try db.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('proj-open', '/tmp/open', 'Open', 'main', '2026-12-25T09:00:00.000Z', '2026-12-25T09:00:00.000Z');
    """)
    db.setActiveProjectId("proj-open")
    let lane = RemoteRosterLane(id: "lane-1", name: "Main", color: "#3b82f6", icon: nil, laneType: "primary", branchRef: "main").asLaneSummary()
    try db.replaceLaneSnapshots([lane])
    let sync = SyncService(database: db)
    defer {
      sync.disconnect(clearCredentials: false)
      db.close()
      try? FileManager.default.removeItem(at: dir)
      if let previousActiveProjectId {
        UserDefaults.standard.set(previousActiveProjectId, forKey: activeProjectIdKey)
      } else {
        UserDefaults.standard.removeObject(forKey: activeProjectIdKey)
      }
      if let previousActiveProjectRootPath {
        UserDefaults.standard.set(previousActiveProjectRootPath, forKey: activeProjectRootPathKey)
      } else {
        UserDefaults.standard.removeObject(forKey: activeProjectRootPathKey)
      }
    }
    XCTAssertEqual(sync.activeProjectId, "proj-open")

    let rosterLead = createDefaultLeadConfig(seed: "roster-lead", promotedAt: "2026-12-25T09:00:00Z")
    let project = RemoteRosterProject(
      projectId: "proj-open",
      rootPath: "/tmp/open",
      displayName: "Open",
      iconDataUrl: nil,
      lastOpenedAt: nil,
      booted: true,
      runningCount: 0,
      attentionCount: 0,
      lanes: [],
      chats: [
        RemoteRosterChat(
          id: "roster-only-lead",
          laneId: "lane-1",
          title: "Roster Lead",
          provider: "claude",
          model: nil,
          toolType: "claude-chat",
          status: .idle,
          lead: rosterLead
        ),
        RemoteRosterChat(
          id: "demoted-local-lead",
          laneId: "lane-1",
          title: "Demoted Lead",
          provider: "claude",
          model: nil,
          toolType: "claude-chat",
          status: .idle,
          lead: rosterLead
        ),
      ]
    )
    sync.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: [project]))

    // Open-project roster-only Lead (no SQLite row yet) resolves via workspace open-project roster,
    // and ignores a copied `.ade` folder on another connected machine with the same session id.
    let copiedOtherMachine = MachineFleet.Machine(
      machineKey: "mac-other",
      name: "Other Mac",
      state: .live,
      projects: [
        RemoteRosterProject(
          projectId: "proj-copy",
          rootPath: "/tmp/copy",
          displayName: "Copy",
          iconDataUrl: nil,
          lastOpenedAt: nil,
          booted: true,
          runningCount: 0,
          attentionCount: 0,
          lanes: [],
          chats: [
            RemoteRosterChat(
              id: "roster-only-lead",
              laneId: "lane-1",
              title: "Copied Non-Lead",
              provider: "claude",
              model: nil,
              toolType: "claude-chat",
              status: .idle,
              lead: nil
            ),
          ]
        ),
      ],
      rosterRevision: 1,
      lastUpdateAt: nil,
      isPinned: false
    )
    XCTAssertEqual(sync.currentLeadSnapshot(sessionId: "roster-only-lead"), .listed(rosterLead))
    XCTAssertEqual(sync.currentLead(sessionId: "roster-only-lead"), rosterLead)
    XCTAssertEqual(sync.fleetLeadSnapshot(sessionId: "roster-only-lead", machines: [copiedOtherMachine]), .unlisted)

    // Authoritative SQLite row with `lead_json = NULL` overrides stale non-nil `rosterChat.lead`.
    let demotedRow = makeTestSession(id: "demoted-local-lead", laneId: "lane-1", lead: nil)
    try db.replaceTerminalSessions([demotedRow])
    XCTAssertEqual(sync.currentLeadSnapshot(sessionId: "demoted-local-lead"), .listed(nil))
    XCTAssertNil(sync.currentLead(sessionId: "demoted-local-lead"))
    XCTAssertFalse(try db.updateSessionLeadIfNonNil(sessionId: "demoted-local-lead", to: rosterLead))
    XCTAssertNil(db.fetchSession(id: "demoted-local-lead")?.lead)
    // Closed database throws rather than silently looking like a non-Lead CAS reject.
    db.close()
    XCTAssertThrowsError(try db.updateSessionLeadIfNonNil(sessionId: "demoted-local-lead", to: rosterLead))
  }

  func testLeadThatAnOlderHostSettledKeepsItsShellsAndChatInfoKeepsActiveSameLaneLead() {
    let leadConfig = SessionLeadConfig(promotedAt: "2026-12-25T09:00:00Z", avatar: LeadAvatarConfig(manuallyCustomized: false))
    let now = Date(timeIntervalSince1970: 1_798_192_800) // 2026-12-25T10:00:00Z
    let laneA = RemoteRosterLane(id: "lane-a", name: "Lane A", color: nil, icon: nil, laneType: "worktree", branchRef: "a").asLaneSummary()
    let laneB = RemoteRosterLane(id: "lane-b", name: "Lane B", color: nil, icon: nil, laneType: "worktree", branchRef: "b").asLaneSummary()

    let outer = makeTestSession(id: "outer", laneId: "lane-a", status: "running", runtimeState: "running")
    let settledLead = makeTestSession(
      id: "lead-settled",
      laneId: "lane-a",
      status: "ended",
      runtimeState: "ended",
      settledAt: "2026-12-25T09:30:00Z",
      spawnKind: .subagent,
      parentId: "outer",
      lead: leadConfig
    )
    let outerShell = makeTestSession(
      id: "shell-outer",
      laneId: "lane-a",
      toolType: "shell",
      status: "running",
      runtimeState: "running",
      startedAt: "2026-12-25T09:01:00Z",
      chatSessionId: "outer"
    )
    let leadShellInLaneB = makeTestSession(
      id: "shell-on-lead",
      laneId: "lane-b",
      toolType: "shell",
      status: "running",
      runtimeState: "running",
      startedAt: "2026-12-25T09:02:00Z",
      chatSessionId: "lead-settled"
    )
    let doneChildOfLeadInLaneB = makeTestSession(
      id: "done-child-of-lead",
      laneId: "lane-b",
      status: "ended",
      runtimeState: "ended",
      settledAt: "2026-12-25T09:20:00Z",
      spawnKind: .subagent,
      parentId: "lead-settled"
    )
    let settledChatInLaneB = makeTestSession(
      id: "b-settled",
      laneId: "lane-b",
      status: "ended",
      runtimeState: "ended",
      settledAt: "2026-12-25T09:10:00Z"
    )
    let presentation = buildWorkRootSessionPresentation(
      sessions: [outer, settledLead, outerShell, leadShellInLaneB, doneChildOfLeadInLaneB, settledChatInLaneB],
      optimisticSessions: [:],
      chatSummaries: [:],
      archivedSessionIds: [],
      selectedStatus: .all,
      selectedLaneId: "all",
      searchText: "",
      organization: .byLane,
      orderedLanes: [laneA, laneB],
      foldBusyLanes: true,
      now: now
    )
    // The Lead stays on the shelf with its own shell, not under its spawner.
    XCTAssertEqual(presentation.leadSessions.map(\.id), ["lead-settled"])
    XCTAssertEqual(presentation.shellDrawerByParentId["lead-settled"]?.children.map(\.id), ["shell-on-lead"])
    XCTAssertEqual(presentation.shellDrawerByParentId["outer"]?.children.map(\.id), ["shell-outer"])
    // Running shell and nested subagent owned by `lead-settled` are excluded from
    // `laneQuietReferenceSessions` so unrelated `lane-b` stays on the Settled shelf.
    let quietRefIds = Set(presentation.laneQuietReferenceSessions.map(\.id))
    XCTAssertFalse(quietRefIds.contains("shell-on-lead"))
    XCTAssertFalse(quietRefIds.contains("done-child-of-lead"))
    XCTAssertTrue(quietRefIds.contains("b-settled"))
    let laneBGroup = presentation.sessionGroups.first(where: { $0.sessions.contains(where: { $0.id == "b-settled" }) })
    XCTAssertEqual(laneBGroup?.isQuiet, true)
    XCTAssertEqual(laneBGroup?.inWorkingShelf, false)

    // Active same-lane promoted subagent Leads (direct and grandchild via non-Lead)
    // stay listed in their spawner's Chat Info, while an archived cross-lane Lead
    // (via `archivedSessionIds`) drops out of `managed`.
    let activeSameLaneLead = makeTestSession(
      id: "lead-active-same",
      laneId: "lane-a",
      status: "running",
      runtimeState: "running",
      startedAt: "2026-12-25T09:01:00Z",
      spawnKind: .subagent,
      parentId: "outer",
      lead: leadConfig
    )
    let middleSubagent = makeTestSession(
      id: "sub-middle",
      laneId: "lane-a",
      status: "running",
      runtimeState: "running",
      startedAt: "2026-12-25T09:02:00Z",
      spawnKind: .subagent,
      parentId: "outer"
    )
    let grandchildActiveLead = makeTestSession(
      id: "lead-active-grandchild",
      laneId: "lane-a",
      status: "running",
      runtimeState: "running",
      startedAt: "2026-12-25T09:03:00Z",
      spawnKind: .subagent,
      parentId: "sub-middle",
      lead: leadConfig
    )
    let crossLaneLead = makeTestSession(
      id: "lead-cross-lane",
      laneId: "lane-b",
      status: "running",
      runtimeState: "running",
      spawnKind: .subagent,
      parentId: "outer",
      lead: leadConfig
    )
    let roster = workChatChildRoster(
      parentId: "outer",
      sessions: [outer, activeSameLaneLead, middleSubagent, grandchildActiveLead, crossLaneLead],
      chatSummaries: [:],
      archivedSessionIds: [],
      workspaceMachineKey: "mac-1",
      now: now
    )
    XCTAssertEqual(roster.filed.map(\.id), ["lead-active-same", "sub-middle", "lead-active-grandchild"])
    XCTAssertEqual(roster.managed.map(\.id), ["lead-cross-lane"])
    let archivedRoster = workChatChildRoster(
      parentId: "outer",
      sessions: [outer, activeSameLaneLead, middleSubagent, grandchildActiveLead, crossLaneLead],
      chatSummaries: [:],
      archivedSessionIds: ["lead-cross-lane"],
      workspaceMachineKey: "mac-1",
      now: now
    )
    XCTAssertEqual(archivedRoster.filed.map(\.id), ["lead-active-same", "sub-middle", "lead-active-grandchild"])
    XCTAssertTrue(archivedRoster.managed.isEmpty)
  }

  private func makeTestSession(
    id: String,
    laneId: String,
    toolType: String = "claude-chat",
    status: String = "running",
    runtimeState: String = "running",
    startedAt: String = "2026-12-25T09:00:00Z",
    settledAt: String? = nil,
    chatSessionId: String? = nil,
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
      toolType: toolType,
      title: id,
      status: status,
      startedAt: startedAt,
      endedAt: nil,
      lastActivityAt: "2026-12-25T09:59:00Z",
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
      pendingInputItemId: nil,
      orchestrationParentSessionId: parentId,
      spawnKind: spawnKind,
      lead: lead
    )
  }
}
