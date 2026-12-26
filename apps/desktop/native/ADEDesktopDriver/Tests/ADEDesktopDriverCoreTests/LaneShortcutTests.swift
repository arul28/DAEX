import Foundation
import XCTest
@testable import ADEDesktopDriverCore

/// ⌘W and ⌘Q on a lane app must act on the lane's window, never the user's.
final class LaneShortcutTests: XCTestCase {
    func testOtherKeysAndShortcutsArePostedAsKeys() {
        XCTAssertEqual(LaneShortcut.plan(key: "return", modifiers: [], appBelongsToLane: true), .keys)
        XCTAssertEqual(LaneShortcut.plan(key: "s", modifiers: ["cmd"], appBelongsToLane: false), .keys)
        XCTAssertEqual(LaneShortcut.plan(key: "return", modifiers: ["cmd"], appBelongsToLane: true), .keys)
    }

    func testCommandWClosesTheLaneWindowItself() {
        XCTAssertEqual(LaneShortcut.plan(key: "w", modifiers: ["cmd"], appBelongsToLane: false), .closeLaneWindow)
        // Out-of-process Open/Save panel windows are not lane-launched, so ⌘W
        // must route to the panel rather than being refused as a claimed user window.
        XCTAssertEqual(LaneShortcut.plan(key: "w", modifiers: ["cmd"], appBelongsToLane: false, isOpenSavePanel: true), .keys)
        XCTAssertEqual(LaneShortcut.plan(key: "q", modifiers: ["cmd"], appBelongsToLane: false, isOpenSavePanel: true), .refuseQuit)
    }

    func testCommandWOnMultiTabWindowNeverClosesWholeWindow() {
        XCTAssertEqual(
            LaneShortcut.plan(key: "w", modifiers: ["cmd"], appBelongsToLane: false, hasMultipleTabs: true),
            .closeActiveTab
        )
        XCTAssertEqual(
            LaneShortcut.plan(key: "w", modifiers: ["command"], appBelongsToLane: true, hasMultipleTabs: true),
            .closeActiveTab
        )
    }

    func testCommandShortcutRefusesInactiveOrUnfocusedTarget() {
        let inactive = LaneShortcut.commandShortcutRefusal(
            key: "l",
            modifiers: ["cmd"],
            appIsActive: false,
            windowIsFocusedInLane: true,
            hasKeyResponder: true
        )
        XCTAssertEqual(inactive?.code, DriverErrorCode.focusRequired)

        let unfocusedWindow = LaneShortcut.commandShortcutRefusal(
            key: "k",
            modifiers: ["cmd"],
            appIsActive: true,
            windowIsFocusedInLane: false,
            hasKeyResponder: true
        )
        XCTAssertEqual(unfocusedWindow?.code, DriverErrorCode.focusRequired)

        let noResponder = LaneShortcut.commandShortcutRefusal(
            key: "r",
            modifiers: ["cmd"],
            appIsActive: true,
            windowIsFocusedInLane: true,
            hasKeyResponder: false
        )
        XCTAssertEqual(noResponder?.code, DriverErrorCode.focusRequired)

        XCTAssertNil(LaneShortcut.commandShortcutRefusal(
            key: "l",
            modifiers: ["cmd"],
            appIsActive: true,
            windowIsFocusedInLane: true,
            hasKeyResponder: true
        ))
        XCTAssertNil(LaneShortcut.commandShortcutRefusal(
            key: "a",
            modifiers: [],
            appIsActive: false,
            windowIsFocusedInLane: false,
            hasKeyResponder: false
        ))
        // Out-of-process macOS Open/Save panels (openAndSavePanelService XPC)
        // never report `NSRunningApplication.isActive == true`, so Command
        // shortcuts like ⇧⌘G (Go to Folder) must be allowed to route to them.
        XCTAssertNil(LaneShortcut.commandShortcutRefusal(
            key: "g",
            modifiers: ["cmd", "shift"],
            appIsActive: false,
            windowIsFocusedInLane: false,
            hasKeyResponder: false,
            isOpenSavePanel: true
        ))
    }

    func testCommandQQuitsOnlyAnAppTheLaneLaunchedAndHoldsWhole() {
        XCTAssertEqual(LaneShortcut.plan(key: "q", modifiers: ["command"], appBelongsToLane: false), .refuseQuit)
        XCTAssertEqual(LaneShortcut.plan(key: "q", modifiers: ["cmd"], appBelongsToLane: true), .quitLaneApp)
    }

    func testModifiedQIsNeverTreatedAsQuit() {
        // ⇧⌘Q is Log Out and ⌃⌘Q is Lock Screen in the Apple menu: never a quit,
        // and never a menu search — they stay plain keys to the lane process.
        XCTAssertEqual(LaneShortcut.plan(key: "q", modifiers: ["cmd", "shift"], appBelongsToLane: true), .keys)
        XCTAssertEqual(LaneShortcut.plan(key: "q", modifiers: ["cmd", "ctrl"], appBelongsToLane: true), .keys)
    }
}
