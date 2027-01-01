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
    private var elements: [NSAccessibilityElement] = []
    private let ofA = LaneKeyboardTests.window(), ofB = LaneKeyboardTests.window()
    private lazy var runtime: DriverRuntime = {
        let runtime = DriverRuntime()
        runtime.windows = WindowControl(
            ownership: OwnershipRegistry(), log: { _ in }, emit: { _ in },
            windowInfo: { [unowned self] options in
                (entries + (options.contains(.excludeDesktopElements) ? [] : desktop)).filter {
                    !options.contains(.optionOnScreenOnly) || $0[kCGWindowIsOnscreen as String] as? Bool == true
                }
            },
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
        // Its wheel went to the app, and so to the window below the pointer of the user.
        assertRefuses("scroll", of: laneB, mode: "accessibility", ["direction": .string("down")])
        // The app names no key window, so the one of the other lane can be it.
        NSApplication.shared.setAccessibilityFocusedWindow(nil)
        assertRefusesEveryCommand(of: laneB)
        // On a DAEX Cloud Mac both lanes have the main display.
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        assertRefusesEveryCommand(of: laneB)
        NSApplication.shared.setAccessibilityFocusedWindow(ofA)
        assertRefusesEveryCommand(of: laneB)
    }

    /// A real key without Command went to the window of another lane, and with no window of
    /// the lane on its display to the app of the user.
    func testARealKeyGoesOnlyToAWindowOfItsLane() {
        func assertFails(_ lane: String, _ code: String, line: UInt = #line) {
            let request = DriverRequest(id: "1", op: "input", fields: [
                "laneId": .string(lane), "mode": .string("real"), "command": .string("press"),
                "payload": .object(["key": .string("return")]),
            ])
            XCTAssertThrowsError(try runtime.input(request), line: line) {
                XCTAssertEqual(($0 as? DriverError)?.code, code, line: line)
            }
        }
        for isInFront in [true, false] {
            self.isInFront = isInFront
            assertFails(laneB, DriverErrorCode.focusRequired)
            // Its own window has the keys, and only the lease is missing.
            assertFails(laneA, DriverErrorCode.inputLeaseRequired)
        }
        // The app does not tell which window has the keys: it names none, or it hangs.
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        runtime.windows.stalls.noteStall(pid: getpid())
        assertFails(laneA, DriverErrorCode.focusRequired)
        runtime.windows.stalls.clear(pid: getpid())
        NSApplication.shared.setAccessibilityFocusedWindow(nil)
        assertFails(laneA, DriverErrorCode.focusRequired)
        entries.removeLast()
        assertFails(laneA, DriverErrorCode.inputLeaseRequired)
        entries.removeAll()
        assertFails(laneA, DriverErrorCode.noWindow)
    }

    /// A wheel for one window turned in another one that covers it.
    func testAScrollFindsItsWindowBelowAnotherOne() throws {
        place(laneB, isPrimary: true)
        let front = Self.window(), at = CGPoint(x: 450, y: 150)
        entries.insert(entry(front, at: CGPoint(x: 400, y: 100)), at: 0)
        NSApplication.shared.setAccessibilityWindows([ofA, ofB, front])
        func hit(only windowId: CGWindowID?) throws -> CGWindowID? {
            try runtime.backgroundHit(
                laneId: laneB, at: at, placement: XCTUnwrap(runtime.windows.placement(forLane: laneB)),
                rows: runtime.onScreenRows(), only: windowId
            )?.windowId
        }
        XCTAssertEqual(try hit(only: nil), id(front))
        XCTAssertEqual(try hit(only: id(ofB)), id(ofB))

        isInFront = false
        let reply = try runtime.input(DriverRequest(id: "1", op: "input", fields: [
            "laneId": .string(laneB), "mode": .string("accessibility"), "command": .string("scroll"),
            "payload": .object(["direction": .string("down")]),
        ]))
        guard case .object(let report)? = reply["background"] else { return XCTFail("no wheel: \(reply)") }
        XCTAssertEqual(report["windowId"]?.intValue, ofB.windowNumber)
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
        // The user dragged a window onto the display.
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
        func assertHangs(_ sheet: NSWindow, from window: NSWindow, line: UInt = #line) {
            let byId = runtime.windows.window(withId: id(sheet))
            XCTAssertEqual(byId?.sheetOf, id(window), line: line)
            XCTAssertNotNil(byId.flatMap { runtime.windows.axWindow(for: $0) }, "observe cannot read it", line: line)
            // A release moves the windows of an app when nobody watches it any more.
            let listed = runtime.windows.listWindows(pid: getpid()).first { $0.id == id(sheet) }
            XCTAssertEqual(listed?.sheetOf, id(window), line: line)
        }
        assertHangs(sheet, from: ofA)
        // A key that names no target stays in the window of the lane: the sheet of the
        // user is no dialog of it.
        for target in [DriverRuntime.keyTarget, DriverRuntime.visibleKeyTarget] {
            XCTAssertEqual(target(runtime.windows.listWindows(laneId: laneB))?.id, id(ofB))
            XCTAssertEqual(target(runtime.windows.listWindows(laneId: laneA))?.id, id(sheet))
        }
        // A real key goes to no window that nobody sees.
        var hidden = runtime.windows.listWindows(laneId: laneA).filter { $0.id == id(ofA) }
        hidden[0].minimized = true
        XCTAssertNil(DriverRuntime.visibleKeyTarget(in: hidden))
        entries[1][kCGWindowLayer as String] = WindowLayerPolicy.modalPanel
        XCTAssertTrue(runtime.windows.listWindows(laneId: laneB).map(\.id).contains(id(usersSheet)))
        XCTAssertEqual(DriverRuntime.keyTarget(in: runtime.windows.listWindows(laneId: laneB))?.id, id(ofB))
        entries[1][kCGWindowLayer as String] = 0
        // No lane needs to hold a window of the app.
        [ofA, ofB].forEach { runtime.windows.ownership.unpark(windowId: $0.windowNumber) }
        assertHangs(usersSheet, from: users)
        // The claim picker lists every app of the Mac, and asks none for its sheets.
        XCTAssertNil(runtime.windows.listWindows().first { $0.id == id(sheet) }?.sheetOf)
    }

    /// The alert and the palettes of an app were listed for each lane on the display, so
    /// Return in one lane pressed the button of an alert in the app of another.
    func testALaneNeitherSeesNorAnswersTheAlertOfAnAppOfAnotherLane() throws {
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        let alert = Self.window(), palette = Self.window(), delete = Button()
        delete.setAccessibilityRole(.button)
        delete.setAccessibilityEnabled(true)
        alert.setAccessibilityDefaultButton(delete)
        NSApplication.shared.setAccessibilityWindows([ofA, alert, palette])
        NSApplication.shared.setAccessibilityFocusedWindow(alert)
        let otherApp = getppid()
        entries = [
            entry(alert, at: CGPoint(x: 400, y: 100), layer: WindowLayerPolicy.modalPanel),
            entry(palette, at: CGPoint(x: 400, y: 100), layer: 3),
            entry(ofA, at: CGPoint(x: 0, y: 100)), entry(ofB, at: CGPoint(x: 400, y: 100), pid: otherApp),
        ]
        func press(_ lane: String) throws {
            _ = try runtime.input(DriverRequest(id: "1", op: "input", fields: [
                "laneId": .string(lane), "mode": .string("accessibility"), "command": .string("press"),
                "payload": .object(["key": .string("return")]),
            ]))
        }
        // Lane A holds a window of the app, or launched it and waits for the first one.
        for isHeld in [true, false] {
            // The app of lane B is a real process: ask it nothing, and send it no event.
            runtime.windows.stalls.noteStall(pid: otherApp)
            if !isHeld {
                runtime.windows.ownership.unpark(windowId: ofA.windowNumber)
                runtime.windows.newWindows.watch(pid: getpid(), laneId: laneA, launched: true, existing: [])
            }
            let listed = runtime.windows.listWindows(laneId: laneB)
            XCTAssertTrue(Set(listed.map(\.id)).isDisjoint(with: [id(alert), id(palette)]))
            XCTAssertEqual(DriverRuntime.keyTarget(in: listed)?.id, id(ofB))
            XCTAssertEqual(runtime.pointerHit(laneId: laneB, at: CGPoint(x: 450, y: 150))?.windowId, id(ofB))
            XCTAssertThrowsError(try press(laneB))
            XCTAssertEqual(delete.presses, 0)
            let own = runtime.windows.listWindows(laneId: laneA)
            XCTAssertTrue(Set(own.map(\.id)).isSuperset(of: [id(alert), id(palette)]))
            XCTAssertEqual(DriverRuntime.keyTarget(in: own)?.id, id(alert))
        }
        try press(laneA)
        XCTAssertEqual(delete.presses, 1)
    }

    /// The release of an app gave the windows of the other lanes back too.
    func testAReleaseLeavesTheWindowsOfOtherLanes() {
        let sheet = Self.window(), users = Self.window()
        ofA.setAccessibilityChildren([Self.sheetElement(of: sheet)])
        NSApplication.shared.setAccessibilityWindows([ofA, ofB, users])
        entries += [entry(sheet, at: CGPoint(x: 0, y: 130)), entry(users, at: CGPoint(x: 0, y: 500))]
        let frame = ofA.frame
        XCTAssertEqual(
            Set(runtime.windows.moveWindowsToMainScreen(pid: getpid(), laneId: laneB)), [id(ofB), id(users)]
        )
        XCTAssertEqual(ofA.frame, frame)
        XCTAssertNotEqual(ofB.frame, frame)
        XCTAssertEqual(runtime.windows.ownership.owner(ofWindow: ofA.windowNumber), laneA)
        XCTAssertNil(runtime.windows.ownership.owner(ofWindow: ofB.windowNumber))
    }

    /// The app of two lanes was watched for the last one only. When that lane let go of
    /// it, nobody parked the next windows of the other lane.
    func testTheWatchOfAnAppGoesToALaneThatStillHoldsAWindow() throws {
        let laneC = "lane-c", ofC = Self.window(), users = Self.window(), pid = getpid()
        entries += [entry(ofC, at: CGPoint(x: 700, y: 500)), entry(users, at: CGPoint(x: 0, y: 500))]
        let windows = runtime.windows, tracker = windows.newWindows
        func hold(_ window: NSWindow, by lane: String) throws {
            _ = try windows.ownership.park(laneId: lane, windowId: window.windowNumber, bundleId: nil, singleInstance: false)
        }
        try hold(ofC, by: laneC)
        func newWindows() -> [UInt32] {
            let all = entries.compactMap { $0[kCGWindowNumber as String] as? CGWindowID }
            return tracker.candidates(
                pid: pid, current: all, unowned: Set(all.filter { runtime.windows.ownership.owner(ofWindow: Int($0)) == nil })
            )
        }
        // A lane can take back an app that it launched while another lane has a window of it.
        for (isLaunched, isRelease) in [(false, false), (false, true), (true, true)] {
            [laneA, laneB, laneC].forEach { place($0, isPrimary: true) }
            try hold(ofB, by: laneB)
            tracker.unwatch(pid: pid)
            tracker.watch(pid: pid, laneId: laneA, launched: false, existing: [id(ofA), id(ofB), id(ofC), id(users)])
            windows.startWatching(pid: pid, laneId: laneB, launched: false)
            XCTAssertEqual(newWindows(), [], "a claim of one window took the others of the user")
            if isLaunched {
                windows.launchedApps.record(pid: pid, laneId: laneB, appName: "Demo", bundleId: nil, wasRunningBefore: false)
                windows.startWatching(pid: pid, laneId: laneB, launched: true)
            }
            // One that opened just before is not of the other lane either.
            entries.append(entry(Self.window(), at: CGPoint(x: 400, y: 500)))
            if isRelease {
                // Only the app that the lane launched goes back whole, without the windows of other lanes.
                let opened = isLaunched ? [id(users), try XCTUnwrap(newWindows().first)] : []
                XCTAssertEqual(windows.release(windowId: id(ofB)).map { Set($0.releasedWindowIds) }, Set([id(ofB)] + opened))
            } else {
                windows.clearPlacement(laneId: laneB)
            }
            XCTAssertEqual(tracker.laneId(forPid: pid), laneC, "the last one that took a window")
            XCTAssertEqual(newWindows(), [], "the user keeps the windows that were there")
            let next = Self.window()
            entries.append(entry(next, at: CGPoint(x: 400, y: 500)))
            XCTAssertEqual(newWindows(), [id(next)])
            entries.removeLast(2)
        }
        windows.release(windowId: id(ofC))
        XCTAssertEqual(tracker.laneId(forPid: pid), laneA)
        // A lane that waits for its first window of the app, and never gets it, has none.
        var released: WindowControl.ReleaseResult?
        DispatchQueue.main.async { [self] in released = windows.release(windowId: id(ofA)) }
        XCTAssertThrowsError(try windows.park(laneId: laneB, windowId: id(users)))
        XCTAssertNotNil(released, "the release did not run in the wait")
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
        // A held panel that the app does not tell about is still the lane's.
        entries.append(entry(ownPopover, at: CGPoint(x: 700, y: 500), layer: 3))
        _ = try runtime.windows.ownership.park(
            laneId: laneB, windowId: ownPopover.windowNumber, bundleId: nil, singleInstance: false
        )
        NSApplication.shared.setAccessibilityFocusedWindow(ownPopover)
        XCTAssertFalse(runtime.windows.listWindows(laneId: laneB).map(\.id).contains(id(ownPopover)))
        XCTAssertTrue(canMoveKeyboard(laneB))
        runtime.windows.ownership.unpark(windowId: ownPopover.windowNumber)
        entries.removeLast()
        // One that names no other window can be of any lane that shares the display.
        popover.setAccessibilityTopLevelUIElement(nil)
        entries.removeFirst(2)
        entries.insert(entry(popover, at: CGPoint(x: 0, y: 500), layer: 101), at: 0)
        NSApplication.shared.setAccessibilityFocusedWindow(popover)
        for isPrimary in [true, false] {
            [laneA, laneB].forEach { place($0, isPrimary: isPrimary) }
            assertRefusesEveryCommand(of: laneB)
            place(laneA, isPrimary: false, on: users.id)
            XCTAssertTrue(canMoveKeyboard(laneB), "no other lane has a window of the app here")
        }
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        NSApplication.shared.setAccessibilityFocusedWindow(ownPopover)
        XCTAssertTrue(canMoveKeyboard(laneB))
        // The app names no key window, and the window of the other lane is minimized.
        NSApplication.shared.setAccessibilityFocusedWindow(nil)
        let shown = entries
        entries[1][kCGWindowIsOnscreen as String] = false
        XCTAssertFalse(canMoveKeyboard(laneB))
        entries.remove(at: 0)
        desktop = [entry(Self.window(), at: .zero, layer: -2_147_483_603)]
        XCTAssertTrue(canMoveKeyboard(laneB))
        (entries, desktop) = (shown, [])
        popover.setAccessibilityTopLevelUIElement(ofA)

        // Nobody types there, so a click of the other lane went into the popover above
        // its window, or a field below was "covered".
        isInFront = false
        var found: [(frame: CGRect, element: AXUIElement)] = [], asked = 0
        runtime.accessibility = AccessibilityDriver(handles: HandleRegistry(), log: { _ in }, hitTest: { _, point in
            asked += 1
            return found.first { $0.frame.contains(point) }?.element
        })
        func show(_ windows: [(window: NSWindow, x: Double)]) throws {
            entries.removeAll { ($0[kCGWindowLayer as String] as? Int) == 101 }
            entries.insert(contentsOf: windows.map { entry($0.window, at: CGPoint(x: $0.x, y: 130), layer: 101) }, at: 0)
            found = try windows.map { (CGRect(x: $0.x, y: 130, width: 300, height: 200), try axElement(of: $0.window)) }
        }
        func hit(_ lane: String) -> CGWindowID? { runtime.pointerHit(laneId: lane, at: at)?.windowId }
        try show([(nested, 410), (popover, 400)])
        XCTAssertEqual(hit(laneB), id(ofB))
        XCTAssertEqual(runtime.pointerHit(laneId: laneB, at: at)?.isBehindItsApp, true)
        XCTAssertEqual(hit(laneA), id(nested))
        // Its own popover, also when the app finds the one of the other lane in front.
        try show([(popover, 400), (ownPopover, 440)])
        XCTAssertEqual(hit(laneB), id(ownPopover))
        // Below that one, nothing tells whose it is.
        try show([(popover, 440), (ownPopover, 440)])
        assertRefusesEveryCommand(of: laneB)
        // An entry of a menu can name only the window below.
        found = [(display.bounds, try menuEntry(of: ofB))]
        entries.removeAll { $0[kCGWindowNumber as String] as? CGWindowID == id(popover) }
        XCTAssertEqual(hit(laneB), id(ownPopover))
        XCTAssertNil(hit(laneA))
        // The menu bar is of the key window, where its commands go.
        let bar = NSAccessibilityElement(), entryOfBar = NSAccessibilityElement()
        bar.setAccessibilityRole(.menuBar)
        bar.setAccessibilityParent(NSApplication.shared)
        entryOfBar.setAccessibilityRole(.menuItem)
        entryOfBar.setAccessibilityParent(bar)
        found = [(display.bounds, try axElement(of: entryOfBar))]
        for (key, expected) in [(ofB, ownPopover), (ofA, ofB)] {
            NSApplication.shared.setAccessibilityFocusedWindow(key)
            XCTAssertEqual(hit(laneB), id(expected))
        }
        found = [(display.bounds, try menuEntry(of: ofB))]
        // What is at a corner is no answer for the point, and one that names no window
        // of a lane is none at all. The drop of a drag that ends there could get lost.
        for frame in [CGRect(x: 455, y: 130, width: 10, height: 200), .zero] {
            found[0].frame = frame
            assertRefusesEveryCommand(of: laneB)
            assertRefuses("drag", of: laneB, ["from": point(410), "to": point(450)])
        }

        // An app that hangs is not asked again.
        asked = 0
        runtime.windows.stalls.noteStall(pid: getpid())
        assertRefusesEveryCommand(of: laneB)
        // Nor is one with no window of another lane on the display.
        place(laneA, isPrimary: false, on: users.id)
        XCTAssertEqual(hit(laneB), id(ownPopover))
        XCTAssertEqual(asked, 0)
    }

    /// The round corner of a menu or the arrow of a popover shows the window below, so the
    /// app names that one there. A click of its lane went into the menu of the other lane.
    func testAPointThatShowsTheWindowBelowDoesNotTellWhoseMenuItIs() throws {
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        isInFront = false
        let menu = Self.window(), popover = Self.window(), at = CGPoint(x: 450, y: 150)
        entries.insert(entry(menu, at: CGPoint(x: 440, y: 130), layer: 101), at: 0)
        let a = try menuEntry(of: ofA), b = try menuEntry(of: ofB), below = try axElement(of: ofB)
        let hole = CGRect(x: 445, y: 145, width: 10, height: 10), corner = CGRect(x: 700, y: 300, width: 40, height: 40)
        var found: [(frame: CGRect, element: AXUIElement)] = [], asked = 0, lateFrom = Int.max, late: TimeInterval = 0
        var fails: (() -> Void)?, clock: Date?
        runtime.accessibility = AccessibilityDriver(
            handles: HandleRegistry(), log: { _ in }, now: { (clock ?? Date()).addingTimeInterval(late) }
        ) { _, point in
            asked += 1
            if let fails {
                fails()
                throw AccessibilityDriver.NoAnswer()
            }
            if asked >= lateFrom { late += TimeInterval(AXTimeouts.walkRead) }
            return found.first { $0.frame.contains(point) }?.element
        }
        func hit(_ lane: String) -> CGWindowID? { runtime.pointerHit(laneId: lane, at: at)?.windowId }
        // An entry of a menu names only the window that the menu belongs to.
        found = [(hole, below), (display.bounds, a)]
        XCTAssertEqual(hit(laneB), id(ofB))
        XCTAssertEqual(hit(laneA), id(menu))
        // The corners inside do not agree, or tell nothing.
        found = [(hole, b), (corner, a), (display.bounds, b)]
        assertRefusesEveryCommand(of: laneB)
        for tells in [[], [(corner, b)]] {
            found = [(hole, b)] + tells
            assertRefusesEveryCommand(of: laneB)
        }
        // Another popover of the app hides them all.
        found = [(display.bounds, b)]
        XCTAssertEqual(hit(laneB), id(menu))
        entries.insert(entry(popover, at: CGPoint(x: 456, y: 130), layer: 101), at: 0)
        assertRefusesEveryCommand(of: laneB)
        entries.removeFirst()
        // One that lets every click through shows the window below at its corners too. What is
        // in a WebKit page there names no window itself, but the one that it is in.
        let text = NSAccessibilityElement()
        text.setAccessibilityRole(.staticText)
        text.setAccessibilityWindow(ofB)
        let inPage = try axElement(of: text)
        XCTAssertNil(AXWindowBridge.windowId(of: inPage))
        for seen in [below, inPage] {
            found = [(display.bounds, seen)]
            assertRefusesEveryCommand(of: laneB)
        }
        // A slow app has no time left for the corners.
        for call in [1, 2] {
            (asked, late, lateFrom) = (0, 0, call)
            assertRefuses("click", of: laneB, ["at": point(450)])
            XCTAssertFalse(runtime.windows.stalls.isStalled(pid: getpid()), "slow in call \(call), not hung")
        }
        // The timer of a hung app ends a little early. A call can also fail at once.
        (late, lateFrom, clock) = (0, Int.max, Date())
        for (wait, hangs) in [(0, false), (0.995, true)] {
            fails = { late += TimeInterval(AXTimeouts.walkRead) * wait }
            assertRefuses("click", of: laneB, ["at": point(450)])
            XCTAssertEqual(runtime.windows.stalls.isStalled(pid: getpid()), hangs)
        }
    }

    /// A lane launched the app, and another one holds a window of it. The next windows of the
    /// app were free until the driver parked them, so the other lane read and clicked them.
    func testANewWindowIsOfTheLaneThatLaunchedItsApp() {
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        let windows = runtime.windows, next = Self.window(), sheet = Self.window()
        ofB.setAccessibilityChildren([Self.sheetElement(of: sheet)])
        NSApplication.shared.setAccessibilityWindows([ofA, ofB, next])
        entries.insert(entry(next, at: CGPoint(x: 0, y: 500)), at: 0)
        entries.insert(entry(sheet, at: CGPoint(x: 400, y: 130)), at: 0)
        XCTAssertTrue(windows.listWindows(laneId: laneB).map(\.id).contains(id(next)), "nobody launched the app")

        windows.launchedApps.record(pid: getpid(), laneId: laneA, appName: "Demo", bundleId: nil, wasRunningBefore: false)
        XCTAssertTrue(windows.isHeldByAnotherLane([id(next)], than: laneB), "the watch starts a moment later")
        windows.newWindows.watch(pid: getpid(), laneId: laneA, launched: true, existing: [])
        XCTAssertEqual(Set(windows.listWindows(laneId: laneB).map(\.id)), [id(ofB), id(sheet)])
        XCTAssertEqual(Set(windows.listWindows(laneId: laneA).map(\.id)), [id(ofA), id(next)])
        XCTAssertTrue(windows.listWindows().map(\.id).contains(id(next)), "the claim picker shows it")
        XCTAssertTrue(windows.isHeldByAnotherLane([id(next)], than: laneB))
        XCTAssertFalse(windows.isHeldByAnotherLane([id(next)], than: laneA))
        XCTAssertFalse(windows.isHeldByAnotherLane([id(sheet)], than: laneB), "it hangs from a window of lane B")
        NSApplication.shared.setAccessibilityFocusedWindow(next)
        assertRefusesEveryCommand(of: laneB)
        XCTAssertTrue(canMoveKeyboard(laneA))
    }

    /// The watch outlived the last window of the lane. The lane saw the alerts of the app of
    /// the user, and took their next windows.
    func testTheWatchOfAnAppEndsWithTheLastWindowOfTheLane() throws {
        let windows = runtime.windows, tracker = windows.newWindows, pid = getpid()
        for isSwept in [true, false] {
            for lane in [laneB, laneA] {
                [laneA, laneB].forEach { place($0, isPrimary: true) }
                [ofA, ofB].forEach { windows.ownership.unpark(windowId: $0.windowNumber) }
                tracker.unwatch(pid: pid)
                let first = Self.window(), second = Self.window(), other = lane == laneA ? laneB : laneA
                let all = entries
                NSApplication.shared.setAccessibilityWindows([first, second, ofB])
                entries += [entry(first, at: .zero), entry(second, at: .zero)]
                if lane == laneA { _ = try windows.park(laneId: other, windowId: id(ofB)) }
                for window in [first, second] { _ = try windows.park(laneId: lane, windowId: id(window)) }
                XCTAssertEqual(tracker.laneId(forPid: pid), lane)
                for (window, watcher) in [(first, lane), (second, lane == laneA ? other : nil)] {
                    entries.removeAll { $0[kCGWindowNumber as String] as? CGWindowID == id(window) }
                    if isSwept { windows.sweep() } else { windows.release(windowId: id(window)) }
                    XCTAssertNil(windows.ownership.owner(ofWindow: window.windowNumber))
                    XCTAssertEqual(tracker.laneId(forPid: pid), watcher)
                }
                entries = all
            }
        }
    }

    /// A palette that its app hides, or a window on another Space, is still there.
    func testAHiddenWindowComesBackToItsLane() throws {
        let windows = runtime.windows, palette = Self.window(), alert = Self.window(), next = Self.window()
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        NSApplication.shared.setAccessibilityWindows([ofA, palette])
        windows.ownership.unpark(windowId: ofB.windowNumber)
        entries = [entry(palette, at: .zero), entry(ofA, at: CGPoint(x: 0, y: 100))]
        _ = try windows.park(laneId: laneB, windowId: id(palette))
        for isListed in [false, true] {
            entries[0] = entry(palette, at: .zero, isOnScreen: isListed)
            NSApplication.shared.setAccessibilityWindows(isListed ? [ofA, palette] : [ofA])
            windows.sweep()
            XCTAssertEqual(windows.ownership.owner(ofWindow: palette.windowNumber), isListed ? laneB : nil)
            XCTAssertEqual(windows.newWindows.laneId(forPid: getpid()), isListed ? laneB : laneA)
            // The lane has no window of the app then, so an alert of it is not of the lane.
            entries.append(entry(alert, at: CGPoint(x: 0, y: 500), layer: WindowLayerPolicy.modalPanel))
            NSApplication.shared.setAccessibilityWindows([ofA, palette, alert])
            XCTAssertEqual(windows.listWindows(laneId: laneB).map(\.id).contains(id(alert)), isListed)
            entries.removeLast()
        }
        // The next window of the app is not of the lane while its own one is hidden.
        entries[0] = entry(palette, at: .zero, isOnScreen: false)
        NSApplication.shared.setAccessibilityWindows([ofA])
        windows.sweep()
        entries.append(entry(next, at: CGPoint(x: -2000, y: 100)))
        NSApplication.shared.setAccessibilityWindows([ofA, next])
        windows.sweep()
        XCTAssertNotEqual(windows.ownership.owner(ofWindow: next.windowNumber), laneB)
        entries[0] = entry(palette, at: .zero)
        NSApplication.shared.setAccessibilityWindows([ofA, next, palette])
        windows.sweep()
        XCTAssertEqual(windows.ownership.owner(ofWindow: palette.windowNumber), laneB)
        // One that the person gives back stays with them.
        entries[0] = entry(palette, at: .zero, isOnScreen: false)
        NSApplication.shared.setAccessibilityWindows([ofA])
        windows.release(windowId: id(palette))
        XCTAssertEqual(windows.newWindows.laneId(forPid: getpid()), laneA)
        // So does a hidden one, when they take another window of the app back.
        func show(_ isListed: Bool) {
            entries[0] = entry(palette, at: .zero, isOnScreen: isListed)
            NSApplication.shared.setAccessibilityWindows([ofA, next] + (isListed ? [palette] : []))
        }
        func hideAWindowOfLaneB() throws {
            show(true)
            windows.ownership.unpark(windowId: palette.windowNumber)
            _ = try windows.park(laneId: laneB, windowId: id(palette))
            show(false)
            windows.sweep()
            XCTAssertNil(windows.ownership.owner(ofWindow: palette.windowNumber))
        }
        let ofNext = entries.removeLast()
        for isEnded in [false, true] {
            entries.append(ofNext)
            try hideAWindowOfLaneB()
            windows.ownership.unpark(windowId: next.windowNumber)
            _ = try windows.park(laneId: laneB, windowId: id(next))
            if isEnded { entries.removeLast() }
            windows.release(windowId: id(next))
            show(true)
            windows.sweep()
            XCTAssertNotEqual(windows.ownership.owner(ofWindow: palette.windowNumber), laneB, "ended: \(isEnded)")
            if !isEnded { entries.removeLast() }
        }
        entries.append(ofNext)
        // So does one that another lane took and gave back.
        try hideAWindowOfLaneB()
        show(true)
        _ = try windows.park(laneId: laneA, windowId: id(palette))
        windows.release(windowId: id(palette))
        windows.sweep()
        XCTAssertNotEqual(windows.ownership.owner(ofWindow: palette.windowNumber), laneB)
        // An app can show it again as a sheet of a window of the user.
        try hideAWindowOfLaneB()
        entries[0] = entry(palette, at: CGPoint(x: -2000, y: 130))
        next.setAccessibilityChildren([Self.sheetElement(of: palette)])
        windows.sweep()
        XCTAssertNotEqual(windows.ownership.owner(ofWindow: next.windowNumber), laneB)
    }

    /// A new window has no element for a moment. A park of it then moved the window of the
    /// user with the same title or at the same place.
    func testAWindowIsNeverTakenForAnotherOne() throws {
        let unnamed = NSAccessibilityElement()
        unnamed.setAccessibilityRole(.window)
        unnamed.setAccessibilityTitle("Unnamed")
        unnamed.setAccessibilityFrame(NSRect(x: 40, y: 40, width: 300, height: 200))
        ofA.title = "Demo"
        NSApplication.shared.setAccessibilityWindows([ofA, unnamed])
        let next = Self.window()
        func finds(_ title: String?, _ frame: CGRect, sheetOf: CGWindowID? = nil) -> Bool {
            runtime.windows.axWindow(for: DesktopWindow(
                id: id(next), pid: getpid(), appName: "Demo", title: title, frame: frame, origin: "claimed",
                minimized: false, singleInstance: false, sheetOf: sheetOf
            )) != nil
        }
        XCTAssertFalse(finds("Demo", .zero), "that title is of a window that the app names")
        XCTAssertFalse(finds(nil, try XCTUnwrap(WindowControl.frame(of: axElement(of: ofA)))))
        var frame = try XCTUnwrap(WindowControl.frame(of: axElement(of: unnamed)))
        XCTAssertTrue(finds("Unnamed", .zero))
        XCTAssertTrue(finds(nil, frame))
        XCTAssertFalse(finds("Unnamed", frame, sheetOf: 1), "its window ended, and it is no window itself")
        // Filtering out an identified same-title sibling must not make an unrelated
        // unidentified window appear uniquely matched by title when its frame differs.
        ofA.title = "Shared"
        unnamed.setAccessibilityTitle("Shared")
        XCTAssertFalse(finds("Shared", .zero), "an identified sibling shares this title")
        XCTAssertTrue(finds("Shared", frame), "exact frame fallback still resolves the unidentified window")
        frame.size.height += 9
        XCTAssertFalse(finds(nil, frame))
        // Failed or timed-out title reads on either an unidentified window or an
        // identified sibling must refuse title matching so frame fallback runs instead.
        let unnamedFailed = WindowControl.resolveUniqueTitleMatch(
            targetTitle: "Doc",
            unnamed: ["u1", "u2"],
            identified: ["id1"]
        ) { id in
            switch id {
            case "u1": return .value("Doc")
            case "u2": return .unreadable(timedOut: true)
            default: return .value("Other")
            }
        }
        XCTAssertNil(unnamedFailed.match)
        XCTAssertTrue(unnamedFailed.timedOut)
        let siblingFailed = WindowControl.resolveUniqueTitleMatch(
            targetTitle: "Doc",
            unnamed: ["u1"],
            identified: ["id1"]
        ) { id in
            id == "u1" ? .value("Doc") : .unreadable(timedOut: false)
        }
        XCTAssertNil(siblingFailed.match)
        XCTAssertFalse(siblingFailed.timedOut)
        let untitledSibling = WindowControl.resolveUniqueTitleMatch(
            targetTitle: "Doc",
            unnamed: ["u1"],
            identified: ["id1"]
        ) { id in
            id == "u1" ? .value("Doc") : .noTitle
        }
        XCTAssertEqual(untitledSibling.match, "u1")
        XCTAssertFalse(untitledSibling.timedOut)
    }

    /// The system draws the Open panel of an app in a process of its own. Each lane on the
    /// display saw it, and a key for any window of a lane went to it.
    func testAnOpenPanelIsOfTheLanesOfItsApp() throws {
        final class PanelService: NSRunningApplication, @unchecked Sendable {
            override var bundleIdentifier: String? { "com.apple.appkit.xpc.openAndSavePanelService" }
        }
        let panel = Self.window(), service = getppid(), laneC = "lane-c"
        var host: pid_t? = getpid(), parent: pid_t?, otherParent: pid_t?
        runtime.windows = WindowControl(
            ownership: runtime.windows.ownership, log: { _ in }, emit: { _ in }, windowInfo: { [unowned self] _ in entries },
            activeDisplays: { [unowned self] in [display, users] },
            runningApplication: { $0 == service ? PanelService() : NSRunningApplication(processIdentifier: $0) },
            responsibleProcess: { $0 == service ? host : $0 == getpid() ? parent : $0 == 9 ? otherParent : nil }
        )
        runtime.windows.stalls.noteStall(pid: service)
        entries.insert(entry(panel, at: CGPoint(x: 100, y: 150), pid: service), at: 0)
        func sees(_ lane: String) -> Bool { runtime.windows.listWindows(laneId: lane).map(\.id).contains(id(panel)) }
        [laneA, laneC].forEach { place($0, isPrimary: true) }
        XCTAssertTrue(sees(laneA))
        XCTAssertFalse(sees(laneC))
        XCTAssertFalse(runtime.windows.listWindows(laneId: laneC, windowIds: [id(panel)]).map(\.id).contains(id(panel)))
        // A shell started the app, and is responsible for the app and for its panel.
        (host, parent) = (7, 7)
        XCTAssertTrue(sees(laneA))
        XCTAssertFalse(sees(laneC))
        // It started an app of the other lane too.
        let other = Self.window()
        entries.append(entry(other, at: CGPoint(x: 600, y: 500), pid: 9))
        _ = try runtime.windows.ownership.park(
            laneId: laneC, windowId: other.windowNumber, bundleId: nil, singleInstance: false
        )
        XCTAssertTrue(sees(laneA))
        otherParent = 7
        XCTAssertFalse(sees(laneA))
        XCTAssertFalse(sees(laneC))
        (host, parent) = (nil, nil)
        XCTAssertFalse(sees(laneA), "nothing tells whose it is")
        place(laneC, on: users.id)
        XCTAssertTrue(sees(laneA), "no other lane has a window here")

        let listed = runtime.windows.listWindows(laneId: laneA)
        for target in [DriverRuntime.keyTarget, DriverRuntime.visibleKeyTarget] {
            XCTAssertEqual(target(listed)?.id, id(panel))
        }
        for (window, target) in [(panel, id(panel)), (ofA, nil)] {
            XCTAssertEqual(runtime.openSavePanel(around: Self.record(in: id(window)), in: listed)?.id, target)
        }
    }

    /// Some apps list a sheet among their windows too, and an app that hangs lists nothing.
    func testASheetStaysASheetInThePanelLayers() {
        let sheet = Self.window(), replace = Self.window(), next = Self.window()
        let replaceElement = Self.sheetElement(of: replace), sheetElement = Self.sheetElement(of: sheet)
        sheetElement.setAccessibilityChildren([replaceElement])
        ofA.setAccessibilityChildren([sheetElement])
        // What AppKit shows of the sheet as a window has its children too.
        sheet.setAccessibilityChildren([replaceElement])
        NSApplication.shared.setAccessibilityWindows([sheet, ofA, ofB])
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        let below = entries
        for layer in [0, 3, WindowLayerPolicy.modalPanel] {
            entries = [replace, sheet].map { entry($0, at: CGPoint(x: 0, y: 130), layer: layer) } + below
            for isStalled in [false, true] {
                if isStalled { runtime.windows.stalls.noteStall(pid: getpid()) }
                for window in [sheet, replace] {
                    XCTAssertEqual(
                        runtime.windows.window(withId: id(window))?.sheetOf, id(ofA), "layer \(layer), stalled: \(isStalled)"
                    )
                }
                XCTAssertEqual(runtime.windows.listWindows(laneId: laneB).map(\.id), [id(ofB)])
            }
            // One that opens while the app hangs, and one that moved.
            entries[1] = entry(sheet, at: CGPoint(x: 0, y: 140), layer: layer)
            entries.insert(entry(next, at: CGPoint(x: 0, y: 130), layer: layer), at: 0)
            XCTAssertEqual(runtime.windows.window(withId: id(sheet))?.sheetOf, id(ofA))
            XCTAssertEqual(runtime.windows.listWindows(laneId: laneB).map(\.id), [id(ofB)])
            // One that the app shows again over the other window.
            entries[2] = entry(sheet, at: CGPoint(x: 400, y: 130), layer: layer)
            XCTAssertNil(runtime.windows.window(withId: id(sheet))?.sheetOf)
            runtime.windows.stalls.clear(pid: getpid())
        }
    }

    /// A handle outlives the hold on its window, and a press with one that was gone went to
    /// the window in front.
    func testAHandleActsOnlyOnAWindowThatIsStillOfItsLane() throws {
        let button = Button(), alert = Self.window(), delete = Button()
        for (button, window) in [(button, ofA), (delete, alert)] {
            button.setAccessibilityRole(.button)
            button.setAccessibilityEnabled(true)
            button.setAccessibilityParent(window)
        }
        button.setAccessibilityLabel("Send")
        ofA.setAccessibilityChildren([button])
        [laneA, laneB].forEach { place($0, isPrimary: true) }
        let observed = runtime.accessibility.observe(
            laneId: laneA, windows: runtime.windows.listWindows(laneId: laneA).filter { $0.id == id(ofA) }, limit: 9,
            windowControl: runtime.windows, timeBudget: 5
        )
        let handle = try XCTUnwrap(observed.elements.first { $0.label == "Send" }?.handle)
        func send(_ command: String, _ target: [String: JSONValue]) throws {
            _ = try runtime.input(DriverRequest(id: "1", op: "input", fields: [
                "laneId": .string(laneA), "mode": .string("accessibility"), "command": .string(command),
                "payload": .object(target.merging(["key": .string("return")]) { $1 }),
            ]))
        }
        func assertExpired(_ command: String, _ target: [String: JSONValue], line: UInt = #line) {
            XCTAssertThrowsError(try send(command, target), line: line) {
                XCTAssertEqual(($0 as? DriverError)?.code, DriverErrorCode.handleExpired, line: line)
            }
        }
        try send("click", ["handle": .string(handle)])
        XCTAssertEqual(button.presses, 1)

        alert.setAccessibilityDefaultButton(delete)
        NSApplication.shared.setAccessibilityWindows([ofA, alert])
        NSApplication.shared.setAccessibilityFocusedWindow(alert)
        entries.insert(entry(alert, at: .zero, layer: WindowLayerPolicy.modalPanel), at: 0)
        assertExpired("press", ["handle": .string(HandleRegistry.handle(observationId: "gone", index: 0))])
        XCTAssertEqual(delete.presses, 0)

        runtime.windows.ownership.unpark(windowId: ofA.windowNumber)
        _ = try runtime.windows.ownership.park(
            laneId: laneB, windowId: ofA.windowNumber, bundleId: nil, singleInstance: false
        )
        for target in [["handle": JSONValue.string(handle)], ["text": .string("Send")]] {
            for command in ["click", "press", "scroll"] { assertExpired(command, target) }
        }
        // An app that hangs does not tell whose a window is that no lane holds.
        delete.setAccessibilityLabel("Delete")
        alert.setAccessibilityChildren([delete])
        entries[0] = entry(alert, at: CGPoint(x: 0, y: 130))
        let unowned = runtime.accessibility.observe(
            laneId: laneA, windows: runtime.windows.listWindows(laneId: laneA).filter { $0.id == id(alert) }, limit: 9,
            windowControl: runtime.windows, timeBudget: 5
        )
        let ofAlert = try XCTUnwrap(unowned.elements.first { $0.label == "Delete" }?.handle)
        runtime.windows.stalls.noteStall(pid: getpid())
        XCTAssertThrowsError(try send("click", ["handle": .string(ofAlert)])) {
            XCTAssertEqual(($0 as? DriverError)?.code, DriverErrorCode.windowNotReady)
        }
        assertExpired("click", ["handle": .string(handle)])
        XCTAssertEqual([button.presses, delete.presses], [1, 0])
    }

    // MARK: -

    private func assertRefusesEveryCommand(of lane: String, line: UInt = #line) {
        let at = point(450)
        let commands: [(mode: String, command: String, payload: [String: JSONValue])] = [
            ("accessibility", "click", ["at": at, "count": .int(2)]),
            ("accessibility", "click", ["at": at, "button": .string("right")]),
            ("background", "click", ["at": at]),
            ("background", "scroll", ["at": at]),
            ("background", "drag", ["from": at, "to": point(460)]),
        ]
        for (mode, command, payload) in commands { assertRefuses(command, of: lane, mode: mode, payload, line: line) }
    }

    private func assertRefuses(
        _ command: String, of lane: String, mode: String = "background", _ payload: [String: JSONValue], line: UInt = #line
    ) {
        let request = DriverRequest(id: "1", op: "input", fields: [
            "laneId": .string(lane), "mode": .string(mode), "command": .string(command), "payload": .object(payload),
        ])
        XCTAssertThrowsError(try runtime.input(request), "\(mode) \(command) \(payload)", line: line) {
            XCTAssertEqual(($0 as? DriverError)?.code, DriverErrorCode.inputLeaseRequired, line: line)
        }
    }

    private func point(_ x: Double) -> JSONValue { .object(["x": .double(x), "y": .double(150)]) }

    private func axElement(of element: Any) throws -> AXUIElement {
        NSApplication.shared.setAccessibilityFocusedWindow(element)
        return try XCTUnwrap(AccessibilityDriver(handles: HandleRegistry(), log: { _ in }).focusedWindow(pid: getpid()))
    }

    /// An entry of a menu. It names the window that the menu belongs to, and not its own.
    private func menuEntry(of window: NSWindow) throws -> AXUIElement {
        let entry = NSAccessibilityElement()
        entry.setAccessibilityRole(.menuItem)
        entry.setAccessibilityParent(window.contentView)
        elements.append(entry)
        return try axElement(of: entry)
    }

    private var accessibilityKeyWindow: CGWindowID? { runtime.accessibility.keyWindowId(pid: getpid()) }

    private func canMoveKeyboard(_ lane: String) -> Bool {
        runtime.canMoveKeyboard(of: getpid(), from: runtime.keyWindowIds(of: getpid()), laneId: lane)
    }

    private func place(_ lane: String, isPrimary: Bool = false, on displayId: CGDirectDisplayID = 1) {
        runtime.windows.setPlacement(
            laneId: lane, placement: DisplayPlacement(origin: .zero, width: 1000, height: 800, scale: 1),
            displayId: displayId, isPrimaryDisplay: isPrimary
        )
    }

    private func id(_ window: NSWindow) -> CGWindowID { CGWindowID(window.windowNumber) }

    private func entry(
        _ window: NSWindow, at origin: CGPoint, size: CGSize = CGSize(width: 300, height: 200), layer: Int = 0,
        isOnScreen: Bool = true, pid: pid_t = getpid()
    ) -> [String: Any] {
        [
            kCGWindowOwnerPID as String: pid, kCGWindowNumber as String: id(window), kCGWindowLayer as String: layer,
            kCGWindowBounds as String: CGRect(origin: origin, size: size).dictionaryRepresentation,
            kCGWindowIsOnscreen as String: isOnScreen, kCGWindowName as String: "Demo",
        ]
    }

    private static func record(in windowId: CGWindowID) -> ObservedElement {
        ObservedElement(
            index: 0, handle: "obs-1:e:0", role: kAXButtonRole, subrole: nil, title: nil, label: nil, value: nil,
            identifier: nil, help: nil, enabled: true, focused: false, actions: [], frame: .zero, windowId: windowId,
            pid: getpid(), parentIndex: nil
        )
    }

    private final class Button: NSAccessibilityElement {
        var presses = 0

        override func accessibilityPerformPress() -> Bool {
            presses += 1
            return true
        }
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
