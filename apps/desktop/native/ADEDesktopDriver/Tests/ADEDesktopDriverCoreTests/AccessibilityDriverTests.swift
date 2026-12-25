import AppKit
import XCTest
@testable import ADEDesktopDriver
import ADEDesktopDriverCore

/// The left-click fallback policy and the keyboard focus of a text field.
///
/// A live Safari check found a left click on web text falling through to
/// `AXShowMenu` and opening the context menu. These pin the policy: only a
/// control whose press *is* a menu may show one.
final class AccessibilityDriverTests: XCTestCase {
    private func observedElement(
        role: String = kAXButtonRole,
        title: String? = nil,
        value: String? = nil,
        actions: [String] = []
    ) -> ObservedElement {
        ObservedElement(
            index: 1,
            handle: "obs-1:e:1",
            role: role,
            subrole: nil,
            title: title,
            label: nil,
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

    // MARK: Fields of a WebKit page

    override func tearDown() {
        NSApplication.shared.setAccessibilityApplicationFocusedUIElement(nil)
        NSApplication.shared.setAccessibilityFocusedWindow(nil)
        NSApplication.shared.setAccessibilityWindows(nil)
        super.tearDown()
    }

    /// A password went into the address bar: a field stays its document's
    /// focused element while the address bar or a sheet has the keyboard, and
    /// an app in the background names no focused element.
    func testTextGoesToAPageFieldOnlyWhenItsPageHasTheKeyboard() throws {
        let web = try WebKitWindow()
        web.field.focused = true
        web.pageTakesFocus = false
        assertKeyboardRefused { try web.driver.type(web.element, record: web.record, text: "secret", clear: false) }

        web.pageTakesFocus = true
        try web.driver.type(web.element, record: web.record, text: "secret", clear: false)
        XCTAssertTrue(web.page.focused)

        // Return and Delete follow the text, also when the user leaves the app
        // and the page shows no focus, but not below a sheet.
        web.page.focused = false
        XCTAssertTrue(web.driver.hasEditingFocus(pid: getpid()))
        web.showSheet()
        XCTAssertFalse(web.driver.hasEditingFocus(pid: getpid()))
        web.window.setAccessibilityChildren([web.page])
        NSApplication.shared.setAccessibilityFocusedWindow(WebKitWindow.Node())
        XCTAssertFalse(web.driver.hasEditingFocus(pid: getpid()), "an alert in its own window has the keyboard")
    }

    /// WebKit takes the focus from a field that has it before it gives it back,
    /// and an inline field that saves on blur closed.
    func testAClickNeverFocusesAPageFieldThatHasTheFocus() throws {
        for makeKeyWindow in [{}, nil] as [(() -> Void)?] {
            let web = try WebKitWindow()
            try web.click(makeKeyWindow)
            XCTAssertEqual(web.field.focusWrites, 1, "the field needs one focus to get the caret")
            try web.click(makeKeyWindow)
            XCTAssertEqual(web.field.focusWrites, 1)
            XCTAssertEqual(web.field.presses, 2, "a page can open a list on the click, not on the focus")
        }

        // A page shows its focus a moment after its window is key.
        let web = try WebKitWindow()
        web.pageTakesFocus = false
        try web.click { web.page.readsUntilFocused = 5 }
        XCTAssertEqual(web.field.focusWrites, 1)

        // Without the keyboard, the click is left to the pointer. WebKit answers
        // a press with success here, and the address bar keeps the keyboard, so
        // Return is not for the field either.
        let deaf = try WebKitWindow()
        deaf.pageTakesFocus = false
        deaf.front = deaf.windowElement
        assertKeyboardRefused { try deaf.click {} }
        deaf.front = deaf.element
        assertLeftToThePointer(deaf)
        XCTAssertTrue(deaf.field.focused)
        XCTAssertFalse(deaf.driver.hasEditingFocus(pid: getpid()))
        XCTAssertEqual(deaf.observe(), .textField)
        XCTAssertFalse(deaf.driver.hasEditingFocus(pid: getpid()), "the page showed no focus with the field")
        // The pointer click that follows gives the page the keyboard.
        deaf.page.focused = true
        XCTAssertTrue(deaf.driver.hasEditingFocus(pid: getpid()))

        // The app names a button of another window: the field that a click gave
        // the keyboard keeps its page's focus, and gets no key.
        let first = try WebKitWindow()
        try first.click {}
        let second = try WebKitWindow(role: .button)
        second.page.focused = true
        NSApplication.shared.setAccessibilityApplicationFocusedUIElement(second.field)
        XCTAssertFalse(first.driver.hasEditingFocus(pid: getpid()))
        NSApplication.shared.setAccessibilityApplicationFocusedUIElement(nil)

        // The user works in another window of the app, so the page shows no
        // focus, and text is refused.
        let behind = try WebKitWindow()
        behind.field.focused = true
        NSApplication.shared.setAccessibilityFocusedWindow(WebKitWindow.Node())
        try behind.click(nil)
        // That window becomes key with the address bar in it: the click did not
        // prove that the field has the keyboard.
        NSApplication.shared.setAccessibilityFocusedWindow(behind.window)
        XCTAssertFalse(behind.driver.hasEditingFocus(pid: getpid()))
        behind.page.focused = true
        XCTAssertTrue(behind.driver.hasEditingFocus(pid: getpid()))
        behind.page.focused = false
        NSApplication.shared.setAccessibilityFocusedWindow(WebKitWindow.Node())
        assertKeyboardRefused { try behind.driver.type(behind.element, record: behind.record, text: "secret", clear: true) }
        XCTAssertEqual(behind.field.focusWrites, 0)

        // A field that takes no focus, in the key window or in another one,
        // where a pointer click would only make that window key.
        for isKey in [true, false] {
            let plain = try WebKitWindow()
            plain.field.takesFocus = false
            plain.field.setAccessibilityEnabled(true)
            var madeKey = 0
            if !isKey { NSApplication.shared.setAccessibilityFocusedWindow(WebKitWindow.Node()) }
            assertLeftToThePointer(plain) {
                madeKey += 1
                NSApplication.shared.setAccessibilityFocusedWindow(plain.window)
            }
            XCTAssertEqual(madeKey, isKey ? 0 : 1)

            // When something covers the field, a click there pressed its
            // "Delete all". The page still hears a press, also when the user
            // works in the app, but not on a disabled field or a box.
            try plain.click(nil)
            plain.front = plain.windowElement
            try plain.click {}
            XCTAssertEqual(plain.field.presses, 2)
            let input = WebKitWindow.Node()
            input.setAccessibilityRole(.textField)
            plain.field.setAccessibilityChildren([input])
            assertKeyboardRefused { try plain.click {} }
            plain.field.setAccessibilityChildren([])
            plain.field.setAccessibilityEnabled(false)
            assertKeyboardRefused { try plain.click {} }
            XCTAssertEqual(plain.field.presses, 2)
        }

        // The page moves the focus on, to a date picker: the click is done. The
        // lane can have seen the page alone with the focus.
        for isObserved in [false, true] {
            let picker = try WebKitWindow()
            picker.page.focused = isObserved
            XCTAssertEqual(picker.observe(), isObserved ? NSAccessibility.Role(rawValue: "AXWebArea") : nil)
            picker.field.onFocus = { [unowned picker] in (picker.field.focused, picker.page.focused) = (false, true) }
            XCTAssertNoThrow(try picker.click {})
            XCTAssertEqual(picker.field.focusWrites, 1)
            XCTAssertEqual(picker.field.presses, 0, "a press would close the picker")
        }

        // The field moves it to its own input: the page has heard no click yet.
        let box = try WebKitWindow(), input = WebKitWindow.Node()
        box.field.setAccessibilityChildren([input])
        box.field.onFocus = { [unowned box] in (box.field.focused, input.focused, box.page.focused) = (false, true, true) }
        try box.click {}
        XCTAssertEqual(box.field.presses, 1)

    }

    // MARK: Fields that WebKit does not draw

    /// A click on a field of a window that was not key said that it worked, and
    /// the text went into the key window. AppKit answers such a focus with
    /// success, and the field shows it only when its window is key.
    func testANativeFieldIsClickedOnlyWhenItGetsTheKeyboard() throws {
        let app = NSApplication.shared
        func appKitWindow() throws -> WebKitWindow {
            let native = try WebKitWindow(isWebKit: false)
            native.page.setAccessibilityRole(.group)
            return native
        }
        let native = try appKitWindow()
        native.field.showsFocus = { [unowned native] in app.accessibilityFocusedWindow() as? WebKitWindow.Node === native.window }
        app.setAccessibilityFocusedWindow(WebKitWindow.Node())
        // The user works in the other window, and it keeps the keyboard.
        assertLeftToThePointer(native, makeKeyWindow: nil)
        XCTAssertEqual(native.field.focusWrites, 0)
        try native.click { app.setAccessibilityFocusedWindow(native.window) }
        XCTAssertTrue(native.field.isAccessibilityFocused())
        // The field has the keyboard now. Its `AXConfirm` is its Return key.
        try native.click {}
        XCTAssertEqual([native.field.focusWrites, native.field.confirms], [1, 0])
        native.field.focused = false
        native.showSheet()
        assertKeyboardRefused { try native.click {} }
        XCTAssertEqual(native.field.focusWrites, 1)

        // A field in the Save panel of a sandboxed app names no window. The app
        // names the panel, but the field takes a focus only once that is key.
        let panel = try appKitWindow()
        panel.field.setAccessibilityWindow(nil)
        panel.field.setAccessibilityTopLevelUIElement(nil)
        var isKey = false
        panel.field.showsFocus = { isKey }
        try panel.click { isKey = true }
        XCTAssertTrue(panel.field.isAccessibilityFocused())
        // The panel can ask "Replace?" in a sheet of its own.
        panel.showSheet()
        assertKeyboardRefused { try panel.click {} }
        // A field of that sheet is not below it, whatever window it names.
        let sheet = panel.window.accessibilityChildren()?.last
        panel.field.setAccessibilityParent(sheet)
        panel.field.setAccessibilityWindow(panel.window)
        app.setAccessibilityFocusedWindow(sheet)
        XCTAssertNoThrow(try panel.click {})

        // A field that lists a press answers it with success, also when it is
        // disabled or gives the focus back. The press comes after the keyboard.
        let pressed = try appKitWindow()
        pressed.record.actions = ["AXPress"]
        for isEnabled in [true, false] {
            pressed.field.setAccessibilityEnabled(isEnabled)
            try pressed.click {}
            XCTAssertEqual([pressed.field.focusWrites, pressed.field.presses], [1, 1])
        }
        for takesFocus in [true, false] {
            let refused = try appKitWindow()
            refused.record.actions = ["AXPress"]
            refused.field.setAccessibilityEnabled(true)
            refused.field.takesFocus = takesFocus
            refused.field.showsFocus = { false }
            assertLeftToThePointer(refused)
        }

        // In Chromium a field stays its page's focus while the address bar has
        // the keyboard, and only the app's own answer tells that.
        let bar = try appKitWindow(), other = try WebKitWindow(role: .button)
        for named in [bar.field, nil] {
            let chromium = try WebKitWindow(isWebKit: false)
            chromium.field.focused = true
            app.setAccessibilityApplicationFocusedUIElement(named)
            assertLeftToThePointer(chromium)
        }
        // In a window that is not key, the focus of the page counts only while
        // the user works in the window that is.
        let behind = try WebKitWindow(isWebKit: false)
        behind.field.focused = true
        app.setAccessibilityFocusedWindow(bar.window)
        assertLeftToThePointer(behind)
        XCTAssertNoThrow(try behind.click(nil))
        // It can move the focus on to a date picker. A dialog of the page that
        // covers the field takes the focus back too.
        for isCovered in [false, true] {
            let chromium = try WebKitWindow(isWebKit: false)
            app.setAccessibilityApplicationFocusedUIElement(bar.field)
            chromium.field.onFocus = { app.setAccessibilityApplicationFocusedUIElement(other.field) }
            if isCovered {
                chromium.front = chromium.windowElement
                assertKeyboardRefused { try chromium.click {} }
            } else {
                XCTAssertNoThrow(try chromium.click {}, "a second click would close the picker")
            }
        }
    }

    /// The keys of an app go to its key window. A field of another window took the focus of
    /// its own, and the text went to the window of the user.
    func testANativeFieldGetsKeysOnlyInTheKeyWindow() throws {
        let app = NSApplication.shared
        // A field with no value to set, which the app names as focused, as Chromium does.
        let keys = try WebKitWindow(isWebKit: false)
        keys.field.takesValue = false
        app.setAccessibilityApplicationFocusedUIElement(keys.field)
        app.setAccessibilityFocusedWindow(WebKitWindow.Node())
        var asked = 0
        for wasAsked in [false, true] {
            assertKeyboardRefused {
                try keys.driver.type(keys.element, record: keys.record, text: "secret", clear: false, makeKeyWindow: {
                    asked += 1
                    return wasAsked
                })
            }
        }
        XCTAssertEqual([asked, keys.field.focusWrites], [2, 0])

        // The value of a field needs no keyboard. AppKit tells the app about it only when the
        // field has the focus of its window, and a key that follows must not replace it.
        final class Listener: NSObject, NSTextFieldDelegate {
            var heard: [String] = []
            func controlTextDidChange(_ note: Notification) { heard.append((note.object as! NSTextField).stringValue) }
        }
        let field = NSTextField(string: "my "), listener = Listener()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 99, height: 40), styleMask: .titled, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = field
        field.delegate = listener
        app.setAccessibilityApplicationFocusedUIElement(field.cell)
        var value: CFTypeRef?
        AXUIElementCopyAttributeValue(AXUIElementCreateApplication(getpid()), kAXFocusedUIElementAttribute as CFString, &value)
        let element = try XCTUnwrap(value) as! AXUIElement
        app.setAccessibilityApplicationFocusedUIElement(nil)
        try keys.driver.type(element, record: keys.record, text: "secret", clear: false)
        XCTAssertEqual(listener.heard, ["my secret"])
        XCTAssertEqual(field.currentEditor()?.selectedRange, NSRange(location: 9, length: 0))
    }

    /// The check before a pointer click made its own list of windows. So the
    /// click pressed a panel that another app had just opened, the window of
    /// another lane counted as a cover, and a popover covered its own field.
    func testThePointerIsUsedOnlyWhenItsClickGoesToTheWindowOfTheField() throws {
        // Real windows that are never shown: only they have a window number.
        let windows = (0..<2).map { _ in
            NSWindow(contentRect: NSRect(x: 0, y: 0, width: 9, height: 9), styleMask: .borderless, backing: .buffered, defer: false)
        }
        windows.forEach { $0.isReleasedWhenClosed = false }
        let below = windows[0], popover = windows[1]
        let native = try WebKitWindow(isWebKit: false)
        native.field.takesFocus = false
        // AppKit shows a field in a popover this way: only its own window
        // number names the popover.
        native.field.setAccessibilityParent(popover.contentView)
        native.field.setAccessibilityWindow(below)
        native.field.setAccessibilityTopLevelUIElement(below)
        NSApplication.shared.setAccessibilityFocusedWindow(below)
        native.record.actions = ["AXPress"]
        native.field.setAccessibilityEnabled(true)
        native.onScreen = Set(windows.map { CGWindowID($0.windowNumber) })
        native.pointerWindow = CGWindowID(popover.windowNumber)
        assertLeftToThePointer(native)
        for other in [CGWindowID(below.windowNumber), nil] {
            native.pointerWindow = other
            assertKeyboardRefused { try native.click {} }
        }
        // A file name in an Open panel names a window of the service behind the
        // panel, which is never on screen, and each click on it was refused. The
        // app finds only its panel at that point; the service finds the name.
        native.onScreen = [CGWindowID(below.windowNumber)]
        native.pointerWindow = CGWindowID(below.windowNumber)
        native.drawnBy = 7
        assertLeftToThePointer(native)
        // Its events go to that window, and never to one behind an ordinary window.
        let service = CGWindowID(popover.windowNumber), front = CGWindowID(below.windowNumber), behind = CGWindowID(9)
        native.drawnBy = getpid()
        func hidden(in panel: CGWindowID, onScreen: [CGWindowID]) -> CGWindowID? {
            let frame = CGRect(x: 0, y: 0, width: 9, height: 9)
            return native.driver.hiddenWindowId(
                in: WindowHitCandidate(pid: getpid(), frame: frame, windowId: panel), at: .zero,
                rows: onScreen.map { WindowHitTest.WindowServerRow(pid: getpid(), windowId: $0, layer: 0, frame: frame) }
            )
        }
        XCTAssertEqual(hidden(in: front, onScreen: [front]), service)
        XCTAssertNil(hidden(in: front, onScreen: [service, front]))
        // Two panels of an app at one place: the app finds what is in the front one, and
        // a click on the panel behind went to the accessory view of the other lane.
        XCTAssertEqual(hidden(in: front, onScreen: [front, behind]), service)
        XCTAssertNil(hidden(in: behind, onScreen: [front, behind]))
        // A window that lets clicks through can be in front of the panel itself.
        XCTAssertEqual(hidden(in: front, onScreen: [behind, front]), service)
        // The app finds the popover of another lane in front of the field. The click
        // goes past that, to the window of the field.
        native.record.windowId = front
        native.onScreen = [service, front]
        native.front = native.windowElement
        native.window.setAccessibilityParent(popover.contentView)
        assertKeyboardRefused { try native.click {} }
        native.isBehindItsApp = true
        assertLeftToThePointer(native)
        // What covers the field in its own window takes that click.
        native.window.setAccessibilityParent(below.contentView)
        assertKeyboardRefused { try native.click {} }
        native.window.setAccessibilityParent(popover.contentView)
        native.pointerWindow = behind
        assertKeyboardRefused { try native.click {} }
        XCTAssertEqual(native.field.presses, 0)

        // The window server looks through a window with no opacity.
        func entry(_ id: UInt32, alpha: Double?) -> [String: Any] {
            var entry: [String: Any] = [
                kCGWindowOwnerPID as String: Int32(7), kCGWindowNumber as String: id, kCGWindowLayer as String: 3,
                kCGWindowBounds as String: CGRect(x: 0, y: 0, width: 9, height: 9).dictionaryRepresentation,
            ]
            entry[kCGWindowAlpha as String] = alpha
            return entry
        }
        let rows = DriverRuntime.rows(of: [entry(1, alpha: 0), entry(2, alpha: 0.5), entry(3, alpha: nil)])
        XCTAssertEqual(rows.map(\.windowId), [2, 3])
    }

    /// The blur reaches a page below a dialog, but the keyboard does not.
    func testAPageFieldBelowADialogIsLeftAlone() throws {
        let web = try WebKitWindow()
        web.field.focused = true
        web.pageTakesFocus = false
        web.showSheet()
        assertKeyboardRefused { try web.click {} }
        assertKeyboardRefused { try web.click(nil) }
        assertKeyboardRefused { try web.driver.type(web.element, record: web.record, text: "secret", clear: true) }
        XCTAssertEqual(web.field.focusWrites, 0)

        // A field in the dialog itself is not below it.
        web.pageTakesFocus = true
        let sheet = web.window.accessibilityChildren()?.last
        web.field.setAccessibilityTopLevelUIElement(sheet)
        NSApplication.shared.setAccessibilityFocusedWindow(sheet)
        try web.driver.type(web.element, record: web.record, text: "secret", clear: false)
        XCTAssertTrue(web.page.focused)
    }

    /// An alert opened over a page that the lane had observed: Return went to
    /// the text area behind it, and not to the button of the alert.
    func testAnObservedFieldBehindAnAlertGetsNoKeys() throws {
        let app = NSApplication.shared
        let web = try WebKitWindow(role: .textArea)
        (web.field.focused, web.page.focused) = (true, true)
        XCTAssertEqual(web.observe(), .textArea)
        // The user can leave the app, and then the page shows no focus.
        web.page.focused = false
        XCTAssertTrue(web.driver.hasEditingFocus(pid: getpid()))

        let alert = WebKitWindow.Node(), save = WebKitWindow.Node()
        alert.setAccessibilityRole(.window)
        save.setAccessibilityRole(.button)
        save.setAccessibilityTitle("Save")
        save.setAccessibilityEnabled(true)
        alert.setAccessibilityDefaultButton(save)
        app.setAccessibilityFocusedWindow(alert)
        XCTAssertFalse(web.driver.hasEditingFocus(pid: getpid()))
        XCTAssertFalse(web.driver.hasKeyResponder(pid: getpid(), key: "delete"))
        let key = try XCTUnwrap(web.driver.focusedWindow(pid: getpid()))
        XCTAssertEqual(web.driver.pressDialogButton(in: key, pid: getpid(), key: "return"), "Save")
        XCTAssertEqual(save.presses, 1)

        // A field in a sheet names the window below as its own. It has the keys
        // only while the sheet is the key window.
        let sheet = WebKitWindow.Node()
        sheet.setAccessibilityRole(.sheet)
        web.field.setAccessibilityTopLevelUIElement(sheet)
        app.setAccessibilityFocusedWindow(sheet)
        XCTAssertTrue(web.driver.hasEditingFocus(pid: getpid()))
        app.setAccessibilityFocusedWindow(web.window)
        XCTAssertFalse(web.driver.hasEditingFocus(pid: getpid()))
    }

    private func assertLeftToThePointer(
        _ web: WebKitWindow, line: UInt = #line, makeKeyWindow: (() -> Void)? = {}
    ) {
        XCTAssertThrowsError(try web.click(makeKeyWindow), line: line) {
            XCTAssertEqual(($0 as? DriverError)?.code, DriverErrorCode.invalidArgument, line: line)
        }
        XCTAssertEqual(web.field.presses, 0, line: line)
    }

    private func assertKeyboardRefused(line: UInt = #line, _ action: () throws -> Void) {
        XCTAssertThrowsError(try action(), line: line) {
            XCTAssertEqual(($0 as? DriverError)?.code, DriverErrorCode.focusRequired, line: line)
        }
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

/// A window with one page and one field, as WebKit shows them to
/// Accessibility. This process is the app, so the driver's own calls run
/// against it, and like an app in the background it names no focused element.
private final class WebKitWindow {
    final class Node: NSAccessibilityElement {
        var focused = false
        /// False hides the focus, as AppKit does in a window that is not key.
        var showsFocus: () -> Bool = { true }
        var focusWrites = 0
        var takesFocus = true
        var takesValue = true
        var presses = 0
        var confirms = 0
        /// Counts down on each read, then the element has the focus.
        var readsUntilFocused = 0
        var onFocus: () -> Void = {}
        var isWebKitPage = false

        override func isAccessibilityFocused() -> Bool {
            if readsUntilFocused > 0 {
                readsUntilFocused -= 1
                focused = readsUntilFocused == 0
            }
            return focused && showsFocus()
        }

        override func setAccessibilityFocused(_ focused: Bool) {
            focusWrites += 1
            guard takesFocus else { return }
            self.focused = focused
            onFocus()
        }

        // AppKit asks both whether the focus is settable.
        override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
            switch selector {
            case #selector(setAccessibilityFocused(_:)): return takesFocus
            case #selector(setAccessibilityValue(_:)): return takesValue
            default: return selector != #selector(setAccessibilitySelectedText(_:))
            }
        }

        override func accessibilityPerformPress() -> Bool {
            presses += 1
            return true
        }

        override func accessibilityPerformConfirm() -> Bool {
            confirms += 1
            return true
        }

        @available(macOS, deprecated: 10.10)
        override func accessibilityAttributeNames() -> [NSAccessibility.Attribute] {
            super.accessibilityAttributeNames()
                + (isWebKitPage ? [NSAccessibility.Attribute(rawValue: "AXPreventKeyboardDOMEventDispatch")] : [])
        }

        @available(macOS, deprecated: 10.10)
        override func accessibilityIsAttributeSettable(_ attribute: NSAccessibility.Attribute) -> Bool {
            switch attribute {
            case .focused: return takesFocus
            case .value: return takesValue
            default: return super.accessibilityIsAttributeSettable(attribute)
            }
        }
    }

    lazy var driver = AccessibilityDriver(handles: HandleRegistry(), log: { _ in }, hitTest: { [unowned self] pid, _ in
        pid == drawnBy ? front : windowElement
    })
    let window = Node(), page = Node(), field = Node()
    /// What a pointer click at the centre of the field hits.
    lazy var front = element
    /// The process that draws the field.
    var drawnBy = getpid()
    /// The window that the caller's pointer click goes to.
    var pointerWindow: CGWindowID? = 1
    var onScreen: Set<CGWindowID> = []
    /// Whether the pointer click goes past another window of the app.
    var isBehindItsApp = false
    /// False while something else in the window keeps the keyboard.
    var pageTakesFocus = true
    let windowElement: AXUIElement, element: AXUIElement
    var record: ObservedElement

    init(isWebKit: Bool = true, role: NSAccessibility.Role = .textField) throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        // Without this the app answers no Accessibility call.
        app.finishLaunching()
        window.setAccessibilityRole(.window)
        page.setAccessibilityRole(NSAccessibility.Role(rawValue: "AXWebArea"))
        page.isWebKitPage = isWebKit
        field.setAccessibilityRole(role)
        for (parent, child) in [(window, page), (page, field)] {
            parent.setAccessibilityChildren([child])
            child.setAccessibilityParent(parent)
            child.setAccessibilityWindow(window)
            child.setAccessibilityTopLevelUIElement(window)
        }
        app.setAccessibilityFocusedWindow(window)

        func first(_ attribute: String, of element: AXUIElement) throws -> AXUIElement {
            var value: CFTypeRef?
            XCTAssertEqual(AXUIElementCopyAttributeValue(element, attribute as CFString, &value), .success)
            return try XCTUnwrap((value as? [AXUIElement])?.first ?? value.map { $0 as! AXUIElement })
        }
        windowElement = try first(kAXFocusedWindowAttribute, of: AXUIElementCreateApplication(getpid()))
        element = try first(kAXChildrenAttribute, of: first(kAXChildrenAttribute, of: windowElement))
        record = ObservedElement(
            index: 0, handle: "obs-1:e:0", role: role.rawValue, subrole: nil, title: nil, label: nil, value: nil,
            identifier: nil, help: nil, enabled: true, focused: false,
            // Every field of a page lists a press, also a disabled one. A native one does not.
            actions: isWebKit ? ["AXPress", "AXShowMenu", "AXScrollToVisible"] : ["AXShowMenu", "AXConfirm"],
            frame: .zero, windowId: 1, pid: getpid(), parentIndex: nil
        )
        field.onFocus = { [unowned self] in if pageTakesFocus { page.focused = true } }
    }

    func click(_ makeKeyWindow: (() -> Void)?) throws {
        try driver.click(element, record: record, makeKeyWindow: makeKeyWindow) { [unowned self] _ in
            pointerWindow.map { PointerHit(windowId: $0, onScreen: onScreen, drawnBy: drawnBy, isBehindItsApp: isBehindItsApp) }
        }
    }

    /// Looks at the window as a lane does, and answers the role of the innermost focus.
    func observe() -> NSAccessibility.Role? {
        window.setAccessibilityTitle("Page")
        NSApplication.shared.setAccessibilityWindows([window])
        let listed = DesktopWindow(
            id: 1, pid: getpid(), appName: "Demo", title: "Page", frame: .zero, origin: "ade_launched",
            minimized: false, singleInstance: false
        )
        let windows = WindowControl(ownership: OwnershipRegistry(), log: { _ in }, emit: { _ in })
        let seen = driver.observe(laneId: "lane", windows: [listed], limit: 9, windowControl: windows, timeBudget: 5)
        return seen.elements.last { $0.focused }.map { NSAccessibility.Role(rawValue: $0.role) }
    }

    func showSheet() {
        let sheet = Node()
        sheet.setAccessibilityRole(.sheet)
        sheet.setAccessibilityParent(window)
        window.setAccessibilityChildren([page, sheet])
    }
}
