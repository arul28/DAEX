import AppKit
import XCTest
@testable import ADEDesktopDriver
import ADEDesktopDriverCore

/// One app with a window of each of two lanes. This process is the app, and its
/// real windows are never shown: the tests give the window server's entries.
final class LaneKeyboardTests: XCTestCase {
    private let laneA = "lane-a", laneB = "lane-b"
    private var entries: [[String: Any]] = []
    private var desktop: [[String: Any]] = []
    private var isInFront = true
    private let ofA = LaneKeyboardTests.window(), ofB = LaneKeyboardTests.window()
    private lazy var runtime: DriverRuntime = {
        let runtime = DriverRuntime()
        runtime.windows = WindowControl(ownership: OwnershipRegistry(), log: { _ in }, emit: { _ in }) { [unowned self] in
            entries + ($0.contains(.excludeDesktopElements) ? [] : desktop)
        }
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
        // In Finder a person can type on the desktop of their own screen. Nobody
        // sits at a Cloud Mac.
        desktop = [entry(Self.window(), at: CGPoint(x: -2000, y: 0), layer: -2_147_483_603)]
        XCTAssertFalse(canMoveKeyboard(laneB))
        place(laneB, isPrimary: true)
        XCTAssertTrue(canMoveKeyboard(laneB))
    }

    /// No lane holds a sheet, so a lane that shares the display saw the sheet of
    /// another lane as its own, parked it, and took the keyboard from it.
    func testASheetIsOfTheLaneThatHoldsItsWindow() throws {
        let sheet = Self.window(), replace = Self.window()
        entries.insert(entry(sheet, at: CGPoint(x: 0, y: 130)), at: 0)
        entries.insert(entry(replace, at: CGPoint(x: 0, y: 160)), at: 0)
        // "Replace?" hangs from the Save sheet of the window.
        let replaceElement = Self.sheetElement(of: replace), sheetElement = Self.sheetElement(of: sheet)
        sheetElement.setAccessibilityChildren([replaceElement])
        ofA.setAccessibilityChildren([sheetElement])
        [laneA, laneB].forEach { place($0, isPrimary: true) }

        XCTAssertEqual(runtime.windows.listWindows(laneId: laneB).map(\.id), [id(ofB)])
        XCTAssertEqual(Set(runtime.windows.listWindows(laneId: laneA).map(\.id)), [id(ofA), id(sheet), id(replace)])
        for window in [sheet, replace] {
            XCTAssertEqual(runtime.windows.window(withId: id(window))?.sheetOf, id(ofA), "the watcher parks a window that is no sheet")
            NSApplication.shared.setAccessibilityFocusedWindow(window)
            XCTAssertEqual(accessibilityKeyWindow, id(window))
            assertRefusesEveryCommand(of: laneB)
            XCTAssertTrue(canMoveKeyboard(laneA))
        }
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
        runtime.canMoveKeyboard(of: getpid(), from: accessibilityKeyWindow, laneId: lane)
    }

    private func place(_ lane: String, isPrimary: Bool = false) {
        runtime.windows.setPlacement(
            laneId: lane, placement: DisplayPlacement(origin: .zero, width: 1000, height: 800, scale: 1),
            displayId: CGMainDisplayID(), isPrimaryDisplay: isPrimary
        )
    }

    private func id(_ window: NSWindow) -> CGWindowID { CGWindowID(window.windowNumber) }

    private func entry(_ window: NSWindow, at origin: CGPoint, layer: Int = 0) -> [String: Any] {
        [
            kCGWindowOwnerPID as String: getpid(), kCGWindowNumber as String: id(window), kCGWindowLayer as String: layer,
            kCGWindowBounds as String: CGRect(origin: origin, size: CGSize(width: 300, height: 200)).dictionaryRepresentation,
            kCGWindowIsOnscreen as String: true, kCGWindowName as String: "Demo",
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
