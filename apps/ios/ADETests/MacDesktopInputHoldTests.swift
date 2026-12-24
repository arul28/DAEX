import XCTest
@testable import ADE

/// A held press is the one phone input that stays down between calls. These
/// pin the two promises that keep it safe: an older host still gets the drag
/// (sent whole), and nothing the phone did can leave the host's button down.
final class MacDesktopInputHoldTests: XCTestCase {
  private let a = MacDesktopPoint(x: 100, y: 100)
  private let b = MacDesktopPoint(x: 400, y: 260)

  func testPhysicalShareSendsOneCompleteDragWithoutProbingHeldInput() {
    var relay = MacDesktopPressRelay(physicalShare: true)
    XCTAssertEqual(relay.begin(at: a).events, [])
    XCTAssertFalse(relay.hostMayHoldButton)
    relay.moved(to: b)
    XCTAssertEqual(relay.end(at: b).events, [.drag(from: a, to: b)])
    relay.reset()
    XCTAssertEqual(relay.begin(at: b).events, [])
    XCTAssertEqual(relay.cancel().events, [])
  }

  func testPhysicalDragHonorsNegotiationAndNeverReplaysARefusedPress() {
    var relay = MacDesktopPressRelay(physicalShare: true)
    relay.liveDrag = true
    XCTAssertEqual(relay.begin(at: a).events, [.buttonDown(a, button: "left", modifiers: [])])
    relay.downWentOut()
    relay.moved(to: b)
    XCTAssertTrue(relay.hostMayHoldButton)
    XCTAssertEqual(relay.end(at: b).events, [.buttonUp(b, button: "left")])
    XCTAssertTrue(relay.downAnswered(refused: true, unsupported: false).events.isEmpty)
    XCTAssertFalse(relay.hostMayHoldButton)
    XCTAssertTrue(relay.begin(at: a, modifiers: ["cmd"]).events.isEmpty)
    XCTAssertFalse(relay.hostMayHoldButton)
    _ = relay.cancel()
    _ = relay.begin(at: a)
    relay.liveDrag = false
    XCTAssertEqual(relay.cancel().events, [.buttonUp(a, button: "left")])
    XCTAssertTrue(relay.begin(at: b).events.isEmpty)
  }

  func testAHostThatHoldsGetsDownMovesAndUpAndTheReleaseKnowsTheButtonIsDown() {
    var relay = MacDesktopPressRelay()
    XCTAssertEqual(relay.begin(at: a).events, [.buttonDown(a, button: "left", modifiers: [])])
    XCTAssertTrue(relay.hostMayHoldButton)
    relay.downWentOut()
    XCTAssertEqual(relay.downAnswered(refused: false, unsupported: false), .init())
    XCTAssertEqual(relay.support, .held)
    relay.moved(to: b)
    XCTAssertEqual(relay.end(at: b).events, [.buttonUp(b, button: "left")])
    XCTAssertFalse(relay.hostMayHoldButton)
  }

  func testAnOlderHostRefusingMidPressGetsOneWholeDragAndLaterPressesSkipTheDown() {
    var relay = MacDesktopPressRelay()
    _ = relay.begin(at: a)
    relay.downWentOut()
    XCTAssertEqual(relay.downAnswered(refused: true, unsupported: true).events, [])
    XCTAssertFalse(relay.hostMayHoldButton, "nothing is down on a host that refused")
    XCTAssertEqual(relay.end(at: b).events, [.drag(from: a, to: b)], "no up for a refused down")
    XCTAssertEqual(relay.support, .atomic)

    XCTAssertEqual(relay.begin(at: a).events, [], "known old host: no down at all")
    XCTAssertEqual(relay.end(at: a).events, [.press(a, button: "left", count: 1)])
  }

  func testARefusalAfterTheFingerLiftedStillSendsTheDragWhole() {
    var relay = MacDesktopPressRelay()
    _ = relay.begin(at: a)
    relay.downWentOut()
    XCTAssertEqual(relay.end(at: b).events, [.buttonUp(b, button: "left")])
    XCTAssertEqual(relay.downAnswered(refused: true, unsupported: true).events, [.drag(from: a, to: b)])
  }

  func testAModifierClickHoldsItsKeysOrSaysItCannot() {
    var held = MacDesktopPressRelay()
    XCTAssertEqual(held.click(at: a, button: "left", modifiers: ["cmd"]).events, [
      .buttonDown(a, button: "left", modifiers: ["cmd"]),
      .buttonUp(a, button: "left"),
    ])

    var old = MacDesktopPressRelay()
    _ = old.click(at: a, button: "left", modifiers: ["cmd"])
    old.downWentOut()
    let refused = old.downAnswered(refused: true, unsupported: true)
    XCTAssertEqual(refused.events, [], "a ⌘-click never lands as a plain click")
    XCTAssertEqual(refused.notice, MacDesktopPressRelay.modifiersUnsupportedNotice)
  }

  func testADroppedBacklogLiftsTheButtonOnceAndAStaleAnswerChangesNothing() {
    var relay = MacDesktopPressRelay()
    _ = relay.begin(at: a)
    let dropped = relay.dropped()
    XCTAssertEqual(dropped.events, [.release(button: "left")])
    XCTAssertTrue(dropped.endedPress)
    XCTAssertFalse(relay.isPressing)
    XCTAssertEqual(relay.dropped().events, [], "one release per held press")
    // The down never left: no answer is owed, and a later press is unaffected.
    XCTAssertEqual(relay.downAnswered(refused: true, unsupported: true), .init())
    XCTAssertEqual(relay.support, .unknown)
    XCTAssertEqual(relay.begin(at: b).events, [.buttonDown(b, button: "left", modifiers: [])])
  }
}

#if canImport(UIKit)
final class MacDesktopInputHoldWireTests: XCTestCase {
  func testHeldPressesUseTheirOwnWireKindsWithPointButtonAndKeys() {
    let down = MacDesktopControlWire.call(
      laneId: "lane-1",
      controllerId: "phone",
      event: .buttonDown(MacDesktopPoint(x: 10, y: 20), button: "left", modifiers: ["shift"])
    )
    XCTAssertEqual(down["kind"] as? String, "mouseDown")
    let downArgs = down["args"] as? [String: Any]
    XCTAssertEqual(downArgs?["x"] as? Double, 10)
    XCTAssertEqual(downArgs?["y"] as? Double, 20)
    XCTAssertEqual(downArgs?["button"] as? String, "left")
    XCTAssertEqual(downArgs?["modifiers"] as? [String], ["shift"])

    let up = MacDesktopControlWire.call(laneId: "lane-1", controllerId: "phone", event: .buttonUp(MacDesktopPoint(x: 1, y: 2), button: "right"))
    XCTAssertEqual(up["kind"] as? String, "mouseUp")
    XCTAssertNil((up["args"] as? [String: Any])?["modifiers"])
  }

  func testOnlyACannotHoldRefusalTurnsHeldPressesOff() {
    func error(_ message: String, code: String = "") -> NSError {
      NSError(domain: "ADE", code: 1, userInfo: [NSLocalizedDescriptionKey: message, "ADEErrorCode": code])
    }
    XCTAssertTrue(macDesktopInputUnsupported(error("macDesktop.input does not support 'mouseDown'.")))
    XCTAssertTrue(macDesktopInputUnsupported(error("input does not support 'mouseDown'.")))
    XCTAssertTrue(macDesktopInputUnsupported(error("x", code: "MAC_DESKTOP_UNSUPPORTED_PLATFORM")))
    XCTAssertFalse(macDesktopInputUnsupported(error("This screen cannot hold keys with a mouse button.", code: "MAC_DESKTOP_UNSUPPORTED_PLATFORM")))
    XCTAssertFalse(macDesktopInputUnsupported(error("macDesktop.input point is outside the lane's display.")))
  }
}
#endif
