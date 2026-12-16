import XCTest
@testable import ADEDesktopDriverCore

/// A held button is the one piece of remote input that can outlive the person
/// driving it: every path that ends their control must lift it.
final class HeldPointerButtonsTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_000)

    private func hold(_ lane: String = "lane-1", holder: String = "phone", at time: Date? = nil) -> HeldPointerButton {
        HeldPointerButton(laneId: lane, holderId: holder, button: .left, modifiers: ["shift"], lastActivity: time ?? start)
    }

    func testASecondPressHandsBackTheButtonToLiftFirst() {
        let store = HeldPointerButtons()
        XCTAssertNil(store.press(hold()))
        let replaced = store.press(hold(holder: "phone"))
        XCTAssertEqual(replaced?.holderId, "phone")
        XCTAssertEqual(store.held(laneId: "lane-1")?.modifiers, ["shift"])
    }

    func testOnlyTheHolderContinuesTheDrag() {
        let store = HeldPointerButtons()
        store.press(hold())
        XCTAssertNil(store.continuing(laneId: "lane-1", holderId: "someone-else"))
        XCTAssertNil(store.continuing(laneId: "lane-1", holderId: nil))
        XCTAssertNil(store.continuing(laneId: "lane-2", holderId: "phone"))
        XCTAssertEqual(store.continuing(laneId: "lane-1", holderId: "phone", now: start.addingTimeInterval(5))?.lastActivity,
                       start.addingTimeInterval(5))
    }

    func testALeaseChangeLiftsAnotherHoldersButtonButNotTheSameHolders() {
        let store = HeldPointerButtons()
        store.press(hold())
        XCTAssertNil(store.releaseUnlessHeldBy(laneId: "lane-1", holderId: "phone"), "a renewal keeps the drag going")
        XCTAssertEqual(store.releaseUnlessHeldBy(laneId: "lane-1", holderId: "agent")?.holderId, "phone")
        XCTAssertNil(store.held(laneId: "lane-1"))

        store.press(hold())
        XCTAssertEqual(store.releaseUnlessHeldBy(laneId: "lane-1", holderId: nil)?.holderId, "phone", "a cleared lease lifts it")
        XCTAssertTrue(store.isEmpty)
    }

    func testAnIdleHoldIsLiftedAndAnActiveOneIsKept() {
        let store = HeldPointerButtons()
        store.press(hold("idle"))
        store.press(hold("active"))
        _ = store.continuing(laneId: "active", holderId: "phone", now: start.addingTimeInterval(HeldPointerButtons.idleRelease - 1))
        let lifted = store.expired(now: start.addingTimeInterval(HeldPointerButtons.idleRelease))
        XCTAssertEqual(lifted.map(\.laneId), ["idle"])
        XCTAssertNotNil(store.held(laneId: "active"))
        XCTAssertNil(store.held(laneId: "idle"))
    }
}
