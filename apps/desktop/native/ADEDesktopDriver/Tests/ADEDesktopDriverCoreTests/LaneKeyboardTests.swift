import AppKit
import XCTest
@testable import ADEDesktopDriver
import ADEDesktopDriverCore

/// One app with a window of each of two lanes. This process is the app, and its
/// real windows are never shown: the tests give the window server's entries.
final class LaneKeyboardTests: XCTestCase {
    private let laneA = "lane-a", laneB = "lane-b"
    private let display = (id: CGDirectDisplayID(1), bounds: CGRect(x: 0, y: 0, width: 1000, height: 800))
    private let users = (id: CGDirectDisplayID(2), bounds: CGRect(x: -3000, y: 0, width: 3000, height: 800))
    private var entries: [[String: Any]] = []
    private var desktop: [[String: Any]] = []
    private var isInFront = true
    private let ofA = LaneKeyboardTests.window(), ofB = LaneKeyboardTests.window()
    private lazy var runtime: DriverRuntime = {
        let runtime = DriverRuntime()
        runtime.windows = WindowControl(
            ownership: OwnershipRegistry(), log: { _ in }, emit: { _ in },
            windowInfo: { [unowned self] in entries + ($0.contains(.excludeDesktopElements) ? [] : desktop) },
            activeDisplays: { [unowned self] in [display, users] }
        )
        runtime.frontmostPid = { [unowned self] in isInFront ? getpid() : 1 }
        return runtime
    }()

    override func setUpWithError() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        // Without this the app answers no Accessibility call.
        NSApplication.shared.finishLaunching()
        entries = [entry(ofA, at: CGPoint(x: 0, y: 100)), entry(ofB, at: CGPoint(x: 400, y: 100))]
        NSApplication.shared.setAccessibilityWindows([ofA, ofB])
        NSApplication.shared.setAccessibilityFocusedWindow(ofA)
        for (lane, window) in [(laneA, ofA), (laneB, ofB)] {
            place(lane)
            _ = try runtime.windows.ownership.park(
                laneId: lane, windowId: window.windowNumber, bundleId: nil, singleInstance: false
            )
        }
        _ = runtime.windows.newWindows.watch(pid: getpid(), laneId: laneA, launched: false, existing: [])
    }

    override func tearDown() {
        NSApplication.shared.setAccessibilityFocusedWindow(nil)
        NSApplication.shared.setAccessibilityWindows(nil)
        super.tearDown()
    }

    /// Only a left click on a text field asked who has the keyboard. Each other
    /// click, scroll or drag of a lane took it from the window of another lane.
    func testNoBackgroundCommandTakesTheKeyboardOfAnotherLane() {
        assertRefusesEveryCommand(of: laneB)
        // The app names no key window, so the one of the other lane can be it.
        NSApplication.shared.setAccessibilityFocusedWindow(nil)
        assertRefusesEveryCommand(of: laneB)
        // On a DAEX Cloud Mac both lanes have the main display.
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        assertRefusesEveryCommand(of: laneB)
        NSApplication.shared.setAccessibilityFocusedWindow(ofA)
        assertRefusesEveryCommand(of: laneB)
    }

    func testALaneClicksWithoutALeaseWhenNobodyLosesTheKeyboard() {
        XCTAssertTrue(canMoveKeyboard(laneA), "its own window has the keyboard")
        isInFront = false
        XCTAssertTrue(canMoveKeyboard(laneB), "nobody types in an app that is behind")
        isInFront = true

        // A lane alone in its app, which can name no key window.
        entries.removeFirst()
        NSApplication.shared.setAccessibilityFocusedWindow(nil)
        XCTAssertTrue(canMoveKeyboard(laneB))
        // The lane cannot list these, but they are on its display: a helper window
        // with no size, and a palette over the outer edge.
        let helper = Self.window(), palette = Self.window()
        entries += [
            entry(helper, at: .zero, size: .zero),
            entry(palette, at: CGPoint(x: 10, y: 700), size: CGSize(width: 200, height: 300), layer: 3),
        ]
        XCTAssertTrue(canMoveKeyboard(laneB))
        // A person types in a panel of the menu bar, but not in an icon there.
        let elsewhere = users.bounds.origin
        entries.append(entry(Self.window(), at: elsewhere, size: CGSize(width: 40, height: 30), layer: 25))
        XCTAssertTrue(canMoveKeyboard(laneB))
        entries.append(entry(Self.window(), at: elsewhere, layer: 25))
        XCTAssertFalse(canMoveKeyboard(laneB))
        // Or in a window that hangs over from their display to that of the lane.
        entries[entries.count - 1] = entry(Self.window(), at: CGPoint(x: -200, y: 0))
        XCTAssertFalse(canMoveKeyboard(laneB))
        entries.removeLast()
        // In Finder a person can type on the desktop of their own screen. Nobody
        // sits at a Cloud Mac.
        desktop = [entry(Self.window(), at: CGPoint(x: -2000, y: 0), layer: -2_147_483_603)]
        XCTAssertFalse(canMoveKeyboard(laneB))
        place(laneB, isPrimary: true)
        XCTAssertTrue(canMoveKeyboard(laneB))
    }

    /// No lane holds a sheet, so a lane that shares the display saw the sheet of
    /// another lane as its own, parked it, and took the keyboard from it.
    func testASheetIsOfTheLaneThatHoldsItsWindow() {
        let sheet = Self.window(), replace = Self.window()
        entries.insert(entry(sheet, at: CGPoint(x: 0, y: 130)), at: 0)
        entries.insert(entry(replace, at: CGPoint(x: 0, y: 160)), at: 0)
        // "Replace?" hangs from the Save sheet of the window.
        let replaceElement = Self.sheetElement(of: replace), sheetElement = Self.sheetElement(of: sheet)
        sheetElement.setAccessibilityChildren([replaceElement])
        // A wrong tree, with a sheet in itself, must not stop the driver.
        replaceElement.setAccessibilityChildren([sheetElement])
        ofA.setAccessibilityChildren([sheetElement])

        // Lanes can share a display that is not the main one too.
        for isPrimary in [true, false] {
            [laneA, laneB].forEach { place($0, isPrimary: isPrimary) }
            XCTAssertEqual(runtime.windows.listWindows(laneId: laneB).map(\.id), [id(ofB)])
            XCTAssertEqual(Set(runtime.windows.listWindows(laneId: laneA).map(\.id)), [id(ofA), id(sheet), id(replace)])
            for window in [sheet, replace] {
                let listed = runtime.windows.window(withId: id(window))
                XCTAssertEqual(listed?.sheetOf, id(ofA), "the watcher parks a window that is no sheet")
                XCTAssertNotNil(listed.flatMap { runtime.windows.axWindow(for: $0) }, "observe cannot read it")
                NSApplication.shared.setAccessibilityFocusedWindow(window)
                XCTAssertEqual(accessibilityKeyWindow, id(window))
                assertRefusesEveryCommand(of: laneB)
                XCTAssertTrue(canMoveKeyboard(laneA))
            }
        }

        // The app hides the panel, and shows it again as a sheet of the other window.
        ofA.setAccessibilityChildren([])
        entries[0] = entry(replace, at: CGPoint(x: 0, y: 160), isOnScreen: false)
        entries[1] = entry(sheet, at: CGPoint(x: 0, y: 130), isOnScreen: false)
        XCTAssertEqual(runtime.windows.listWindows(laneId: laneA).map(\.id), [id(ofA)])
        ofB.setAccessibilityChildren([sheetElement])
        entries[0] = entry(replace, at: CGPoint(x: 400, y: 160))
        entries[1] = entry(sheet, at: CGPoint(x: 400, y: 130))
        XCTAssertEqual(Set(runtime.windows.listWindows(laneId: laneB).map(\.id)), [id(ofB), id(sheet), id(replace)])
        XCTAssertFalse(canMoveKeyboard(laneA))
    }

    /// No lane holds a popover, and the window list does not say whose it is.
    func testAPopoverIsOfTheLaneThatHoldsItsWindow() {
        let popover = Self.window()
        entries.insert(entry(popover, at: CGPoint(x: 0, y: 130), layer: 101), at: 0)
        popover.setAccessibilityTopLevelUIElement(ofA)
        NSApplication.shared.setAccessibilityFocusedWindow(popover)
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        assertRefusesEveryCommand(of: laneB)
        XCTAssertTrue(canMoveKeyboard(laneA))
    }

    // MARK: -

    private func assertRefusesEveryCommand(of lane: String, line: UInt = #line) {
        func point(_ x: Double) -> JSONValue { .object(["x": .double(x), "y": .double(150)]) }
        let at = point(450)
        let commands: [(mode: String, command: String, payload: [String: JSONValue])] = [
            ("accessibility", "click", ["at": at, "count": .int(2)]),
            ("accessibility", "click", ["at": at, "button": .string("right")]),
            ("background", "click", ["at": at]),
            ("background", "scroll", ["at": at]),
            ("background", "drag", ["from": at, "to": point(460)]),
        ]
        for (mode, command, payload) in commands {
            let request = DriverRequest(id: "1", op: "input", fields: [
                "laneId": .string(lane), "mode": .string(mode), "command": .string(command), "payload": .object(payload),
            ])
            XCTAssertThrowsError(try runtime.input(request), "\(mode) \(command) \(payload)", line: line) {
                XCTAssertEqual(($0 as? DriverError)?.code, DriverErrorCode.inputLeaseRequired, line: line)
            }
        }
    }

    private var accessibilityKeyWindow: CGWindowID? { runtime.accessibility.keyWindowId(pid: getpid()) }

    private func canMoveKeyboard(_ lane: String) -> Bool {
        runtime.canMoveKeyboard(of: getpid(), from: runtime.accessibility.keyWindowIds(pid: getpid()), laneId: lane)
    }

    private func place(_ lane: String, isPrimary: Bool = false) {
        runtime.windows.setPlacement(
            laneId: lane, placement: DisplayPlacement(origin: .zero, width: 1000, height: 800, scale: 1),
            displayId: display.id, isPrimaryDisplay: isPrimary
        )
    }

    private func id(_ window: NSWindow) -> CGWindowID { CGWindowID(window.windowNumber) }

    private func entry(
        _ window: NSWindow, at origin: CGPoint, size: CGSize = CGSize(width: 300, height: 200), layer: Int = 0,
        isOnScreen: Bool = true
    ) -> [String: Any] {
        [
            kCGWindowOwnerPID as String: getpid(), kCGWindowNumber as String: id(window), kCGWindowLayer as String: layer,
            kCGWindowBounds as String: CGRect(origin: origin, size: size).dictionaryRepresentation,
            kCGWindowIsOnscreen as String: isOnScreen, kCGWindowName as String: "Demo",
        ]
    }

    private static func window() -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 9, height: 9), styleMask: .borderless, backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        return window
    }

    /// What Accessibility shows of a sheet: a child of the window that it hangs from.
    private static func sheetElement(of window: NSWindow) -> NSAccessibilityElement {
        let element = NSAccessibilityElement()
        element.setAccessibilityRole(.sheet)
        element.setAccessibilityParent(window.contentView)
        return element
    }
}
