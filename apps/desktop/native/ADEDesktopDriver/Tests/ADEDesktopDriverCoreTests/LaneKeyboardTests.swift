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
        runtime.windows.dispose()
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

    /// A watch names one lane. When it ended, the sheet of a lane that still held a
    /// window of the app was nobody's: another lane saw it as its own.
    func testASheetIsOfItsWindowWhenNoLaneWatchesTheApp() {
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        let sheet = Self.window(), users = Self.window(), usersSheet = Self.window(), palette = Self.window()
        ofA.setAccessibilityChildren([Self.sheetElement(of: sheet)])
        // The user dragged a window onto the display. No lane holds it.
        users.setAccessibilityChildren([Self.sheetElement(of: usersSheet)])
        NSApplication.shared.setAccessibilityWindows([ofA, ofB, users, palette])
        entries = [
            entry(sheet, at: CGPoint(x: 0, y: 130)), entry(usersSheet, at: CGPoint(x: 0, y: 530)),
            entry(palette, at: CGPoint(x: 700, y: 500), layer: 3), entry(users, at: CGPoint(x: 0, y: 500)),
        ] + entries
        runtime.windows.newWindows.unwatch(pid: getpid())

        XCTAssertFalse(runtime.windows.listWindows(laneId: laneB).map(\.id).contains(id(sheet)))
        XCTAssertTrue(runtime.windows.listWindows(laneId: laneA).map(\.id).contains(id(palette)))
        NSApplication.shared.setAccessibilityFocusedWindow(sheet)
        assertRefusesEveryCommand(of: laneB)
        for (sheet, window) in [(sheet, ofA), (usersSheet, users)] {
            let byId = runtime.windows.window(withId: id(sheet))
            XCTAssertEqual(byId?.sheetOf, id(window))
            XCTAssertNotNil(byId.flatMap { runtime.windows.axWindow(for: $0) }, "observe cannot read it")
            // A release moves the windows of an app when nobody watches it any more.
            XCTAssertEqual(runtime.windows.listWindows(pid: getpid()).first { $0.id == id(sheet) }?.sheetOf, id(window))
        }
        // The claim picker lists every app of the Mac, and asks none for its sheets.
        XCTAssertNil(runtime.windows.listWindows().first { $0.id == id(sheet) }?.sheetOf)
    }

    /// The app of two lanes was watched for the last one only. When that lane let go of
    /// it, nobody parked the next windows of the other lane.
    func testTheWatchOfAnAppGoesToALaneThatStillHoldsAWindow() {
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        let users = Self.window(), pid = getpid()
        entries.append(entry(users, at: CGPoint(x: 0, y: 500)))
        let tracker = runtime.windows.newWindows
        func newWindows() -> [UInt32] {
            let all = entries.compactMap { $0[kCGWindowNumber as String] as? CGWindowID }
            return tracker.candidates(
                pid: pid, current: all, unowned: Set(all.filter { runtime.windows.ownership.owner(ofWindow: Int($0)) == nil })
            )
        }
        for release in [{ [self] in runtime.windows.clearPlacement(laneId: laneB) },
                        { [self] in _ = runtime.windows.release(windowId: id(ofB)) }] {
            tracker.unwatch(pid: pid)
            tracker.watch(pid: pid, laneId: laneA, launched: false, existing: [id(ofA), id(ofB), id(users)])
            runtime.windows.startWatching(pid: pid, laneId: laneB, launched: false)
            XCTAssertEqual(tracker.laneId(forPid: pid), laneB)
            XCTAssertEqual(newWindows(), [], "a claim of one window took the others of the user")
            // One that opened just before is not of the other lane either.
            let latest = Self.window()
            entries.append(entry(latest, at: CGPoint(x: 400, y: 500)))
            release()
            XCTAssertEqual(tracker.laneId(forPid: pid), laneA)
            XCTAssertEqual(newWindows(), [], "the user keeps the windows that were there")
            entries.removeLast()
        }
        runtime.windows.release(windowId: id(ofA))
        XCTAssertFalse(tracker.isWatching(pid: pid), "no lane holds a window of it")
    }

    /// No lane holds a popover, and the window list does not say whose it is.
    func testAPopoverIsOfTheLaneThatHoldsItsWindow() throws {
        let popover = Self.window(), nested = Self.window(), ownPopover = Self.window()
        let at = CGPoint(x: 450, y: 150)
        entries.insert(entry(popover, at: CGPoint(x: 400, y: 130), layer: 101), at: 0)
        entries.insert(entry(nested, at: CGPoint(x: 410, y: 140), layer: 101), at: 0)
        nested.setAccessibilityTopLevelUIElement(popover)
        popover.setAccessibilityTopLevelUIElement(ofA)
        // A wrong tree that leads back to its start must not stop the driver.
        ofA.setAccessibilityTopLevelUIElement(nested)
        ownPopover.setAccessibilityTopLevelUIElement(ofB)
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        for window in [popover, nested] {
            NSApplication.shared.setAccessibilityFocusedWindow(window)
            assertRefusesEveryCommand(of: laneB)
            XCTAssertTrue(canMoveKeyboard(laneA))
        }

        // Nobody types there, so a click of the other lane went into the popover above
        // its window, or a field below was "covered".
        isInFront = false
        var found: [(frame: CGRect, element: AXUIElement)] = [], asked = 0
        runtime.accessibility = AccessibilityDriver(handles: HandleRegistry(), log: { _ in }) { _, point in
            asked += 1
            return found.first { $0.frame.contains(point) }?.element
        }
        func show(_ windows: [(window: NSWindow, x: Double)]) throws {
            entries.removeAll { ($0[kCGWindowLayer as String] as? Int) == 101 }
            entries.insert(contentsOf: windows.map { entry($0.window, at: CGPoint(x: $0.x, y: 130), layer: 101) }, at: 0)
            found = try windows.map { (CGRect(x: $0.x, y: 130, width: 300, height: 200), try axElement(of: $0.window)) }
        }
        func hit(_ lane: String) -> CGWindowID? { runtime.pointerHit(laneId: lane, at: at)?.windowId }
        try show([(nested, 410), (popover, 400)])
        XCTAssertEqual(hit(laneB), id(ofB))
        XCTAssertEqual(runtime.pointerHit(laneId: laneB, at: at)?.passed, [id(nested), id(popover)])
        XCTAssertEqual(hit(laneA), id(nested))
        // Its own popover, also when the app finds the one of the other lane in front.
        try show([(popover, 400), (ownPopover, 440)])
        XCTAssertEqual(hit(laneB), id(ownPopover))
        // Below that one, nothing tells whose it is.
        try show([(popover, 440), (ownPopover, 440)])
        XCTAssertNil(hit(laneB))
        // An entry of a menu can name only the window below.
        found = [(display.bounds, try axElement(of: ofB))]
        entries.removeAll { $0[kCGWindowNumber as String] as? CGWindowID == id(popover) }
        XCTAssertEqual(hit(laneB), id(ownPopover))
        XCTAssertNil(hit(laneA))

        // An app that hangs is not asked again, and the click goes to no window.
        asked = 0
        runtime.windows.stalls.noteStall(pid: getpid())
        XCTAssertNil(hit(laneB))
        XCTAssertEqual(asked, 0)
        // The app of one lane alone is never asked.
        runtime.windows.ownership.unpark(windowId: ofA.windowNumber)
        XCTAssertEqual(hit(laneB), id(ownPopover))
        XCTAssertEqual(asked, 0)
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

    private func axElement(of window: NSWindow) throws -> AXUIElement {
        NSApplication.shared.setAccessibilityFocusedWindow(window)
        return try XCTUnwrap(AccessibilityDriver(handles: HandleRegistry(), log: { _ in }).focusedWindow(pid: getpid()))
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
