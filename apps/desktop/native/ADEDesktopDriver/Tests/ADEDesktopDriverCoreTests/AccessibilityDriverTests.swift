import ApplicationServices
import XCTest
@testable import ADEDesktopDriver

/// The left-click fallback policy and the element name a refusal prints.
///
/// A live Safari check found a left click on web text falling through to
/// `AXShowMenu` and opening the context menu. These pin the policy: only a
/// control whose press *is* a menu may show one, and a refusal names the
/// element by the first non-empty of its title, label and value.
final class AccessibilityDriverTests: XCTestCase {
    private func observedElement(
        role: String = kAXButtonRole,
        title: String? = nil,
        label: String? = nil,
        value: String? = nil,
        actions: [String] = []
    ) -> ObservedElement {
        ObservedElement(
            index: 1,
            handle: "obs-1:e:1",
            role: role,
            subrole: nil,
            title: title,
            label: label,
            value: value,
            identifier: nil,
            help: nil,
            enabled: true,
            focused: false,
            actions: actions,
            frame: .zero,
            windowId: nil,
            pid: 0,
            parentIndex: nil
        )
    }

    func testTextTargetPrefersPressableThenExactOverWalkOrder() {
        // Walk order as a save sheet observes: the window, then its buttons.
        let window = observedElement(role: kAXWindowRole, title: "Save Probe")
        let ellipsis = observedElement(title: "Save…", actions: ["AXPress"])
        let save = observedElement(title: "Save", actions: ["AXPress"])
        let records = [window, ellipsis, save]
        XCTAssertEqual(ObservedElement.bestTextMatch(in: records, text: "save"), 2)
        XCTAssertEqual(ObservedElement.bestTextMatch(in: records, text: " Save "), 2)
        // No exact name: the first partial match.
        XCTAssertEqual(ObservedElement.bestTextMatch(in: records, text: "Probe"), 0)
        XCTAssertNil(ObservedElement.bestTextMatch(in: records, text: "Replace"))
        // An element that can be pressed beats a label, even one named exactly.
        let label = observedElement(role: kAXStaticTextRole, value: "Open")
        let button = observedElement(title: "Open…", actions: ["AXPress"])
        XCTAssertEqual(ObservedElement.bestTextMatch(in: [label, button], text: "open"), 1)
        // With no action anywhere, the exact name wins over an earlier partial one.
        let heading = observedElement(role: kAXStaticTextRole, value: "Open recent files")
        XCTAssertEqual(ObservedElement.bestTextMatch(in: [heading, label], text: "open"), 1)
    }

    /// Text with no target went to the scroll area of a clicked page, which
    /// took the caret away, or to the other window of the same app.
    func testKeysGoToTheInnermostFocusOfTheKeyWindow() {
        func element(
            _ index: Int, _ role: String, in parent: Int?, window: CGWindowID, focused: Bool, pid: pid_t = 0
        ) -> ObservedElement {
            var element = observedElement(role: role)
            (element.index, element.parentIndex, element.windowId, element.focused) = (index, parent, window, focused)
            element.pid = pid
            return element
        }
        let records = [
            element(0, kAXWindowRole, in: nil, window: 1, focused: false),
            element(1, kAXTextAreaRole, in: 0, window: 1, focused: true),
            element(2, kAXWindowRole, in: nil, window: 2, focused: false),
            element(3, kAXScrollAreaRole, in: 2, window: 2, focused: true),
            element(4, "AXWebArea", in: 3, window: 2, focused: true),
            element(5, kAXGroupRole, in: 4, window: 2, focused: false),
            element(6, kAXTextFieldRole, in: 5, window: 2, focused: true),
        ]
        XCTAssertEqual(ObservedElement.keyboardFocus(in: records) { _ in 2 }, 6)
        XCTAssertEqual(ObservedElement.keyboardFocus(in: records) { _ in 1 }, 1)
        // A key window that the lane does not see changes nothing.
        XCTAssertEqual(ObservedElement.keyboardFocus(in: records) { _ in 9 }, 1)
        XCTAssertNil(ObservedElement.keyboardFocus(in: records, pid: 7) { _ in 2 })

        // The app in front of the walk keeps the text, and so does its sheet:
        // a secret must not go to another app or to the window behind.
        let otherApp = [element(0, kAXTextFieldRole, in: nil, window: 5, focused: true, pid: 3)]
            + records.map { element($0.index + 1, $0.role, in: $0.parentIndex.map { $0 + 1 }, window: $0.windowId!, focused: $0.focused) }
        XCTAssertEqual(ObservedElement.keyboardFocus(in: otherApp) { $0 == 0 ? 2 : nil }, 0)
        let sheet = [
            element(0, kAXSheetRole, in: nil, window: 3, focused: false),
            element(1, kAXTextFieldRole, in: 0, window: 3, focused: true),
            element(2, kAXTextAreaRole, in: nil, window: 1, focused: true),
        ]
        XCTAssertEqual(ObservedElement.keyboardFocus(in: sheet) { _ in 1 }, 1)
    }

    func testMenuTypeRolesKeepAXShowMenu() {
        for role in ["AXMenuBarItem", "AXMenuButton", "AXPopUpButton"] {
            XCTAssertTrue(
                AccessibilityDriver.clickPreferredActions(forRole: role).contains("AXShowMenu"),
                "\(role) is a menu, so AXShowMenu stays in its preferred list"
            )
        }
    }

    func testNonMenuRolesNeitherPreferNorFallBackToAXShowMenu() {
        XCTAssertTrue(AccessibilityDriver.clickNeverActions.contains("AXShowMenu"))
        for role in ["AXButton", "AXStaticText", "AXImage", "AXWebArea"] {
            XCTAssertFalse(
                AccessibilityDriver.clickPreferredActions(forRole: role).contains("AXShowMenu"),
                "\(role) should not prefer AXShowMenu"
            )
        }
    }

    func testTheLastResortFallbackKeepsOnlyRealPressActions() {
        let actions = ["AXShowMenu", "AXCancel", "AXIncrement", "AXScrollToVisible", "AXPress", "AXOpen"]
        let fallback = actions.filter { !AccessibilityDriver.clickNeverActions.contains($0) }
        XCTAssertEqual(fallback, ["AXPress", "AXOpen"])
    }

    func testDisplayNameUsesTheFirstNonEmptyOfTitleLabelValue() {
        XCTAssertEqual(
            AccessibilityDriver.displayName(of: observedElement(title: "Save", label: "Save button", value: "x")),
            "Save"
        )
        XCTAssertEqual(
            AccessibilityDriver.displayName(of: observedElement(title: "", label: "Read more", value: "Read more value")),
            "Read more"
        )
        XCTAssertEqual(
            AccessibilityDriver.displayName(of: observedElement(title: "  ", label: nil, value: "Read more value")),
            "Read more value"
        )
        XCTAssertEqual(AccessibilityDriver.displayName(of: observedElement()), "untitled")
    }

    func testDisplayNameTruncatesAVeryLongName() {
        let name = AccessibilityDriver.displayName(of: observedElement(title: String(repeating: "a", count: 80)))
        XCTAssertEqual(name.count, 60)
        XCTAssertTrue(name.hasSuffix("…"))
    }

    func testSelectableItemRolesCoverOpenSavePanelRowsAndCells() {
        XCTAssertTrue(AccessibilityDriver.isSelectableItem(role: kAXRowRole, subrole: nil))
        XCTAssertTrue(AccessibilityDriver.isSelectableItem(role: "AXOutlineRow", subrole: nil))
        XCTAssertTrue(AccessibilityDriver.isSelectableItem(role: kAXCellRole, subrole: nil))
        XCTAssertTrue(AccessibilityDriver.isSelectableItem(role: kAXGroupRole, subrole: "AXOutlineRow"))
        XCTAssertFalse(AccessibilityDriver.isSelectableItem(role: kAXButtonRole, subrole: nil))
        XCTAssertFalse(AccessibilityDriver.isSelectableItem(role: kAXTextFieldRole, subrole: nil))
    }

    func testKeyTargetPrioritizesOutOfProcessOpenSavePanelOverHostModalWindow() {
        let hostMain = DesktopWindow(
            id: 10,
            pid: 100,
            appName: "Demo",
            bundleId: "com.example.demo",
            title: "Main",
            frame: CGRect(x: 0, y: 0, width: 800, height: 600),
            laneId: "lane-1",
            origin: "ade_launched",
            onDisplayId: 1,
            minimized: false,
            singleInstance: false,
            layer: 0
        )
        let panelService = DesktopWindow(
            id: 20,
            pid: 200,
            appName: "com.apple.appkit.xpc.openAndSavePanelService",
            bundleId: "com.apple.appkit.xpc.openAndSavePanelService",
            title: "Open",
            frame: CGRect(x: 100, y: 100, width: 600, height: 400),
            laneId: nil,
            origin: "on_display",
            onDisplayId: 1,
            minimized: false,
            singleInstance: false,
            layer: 0
        )
        let hostSheet = DesktopWindow(
            id: 30,
            pid: 100,
            appName: "Demo",
            bundleId: "com.example.demo",
            title: "Open",
            frame: CGRect(x: 100, y: 100, width: 600, height: 400),
            laneId: "lane-1",
            origin: "ade_launched",
            onDisplayId: 1,
            minimized: false,
            singleInstance: false,
            layer: 8,
            sheetOf: 10
        )
        XCTAssertEqual(DriverRuntime.keyTarget(in: [hostMain, panelService, hostSheet])?.pid, 200)
    }
}
