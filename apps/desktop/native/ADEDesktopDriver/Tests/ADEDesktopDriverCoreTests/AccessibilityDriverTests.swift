import AppKit
import XCTest
@testable import ADEDesktopDriver
import ADEDesktopDriverCore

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

    // MARK: Fields of a WebKit page

    override func tearDown() {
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
            try web.driver.click(web.element, record: web.record, makeKeyWindow: makeKeyWindow)
            XCTAssertEqual(web.field.focusWrites, 1, "the field needs one focus to get the caret")
            try web.driver.click(web.element, record: web.record, makeKeyWindow: makeKeyWindow)
            XCTAssertEqual(web.field.focusWrites, 1)
            XCTAssertEqual(web.field.presses, 2, "a page can open a list on the click, not on the focus")
        }

        // A page shows its focus a moment after its window is key.
        let web = try WebKitWindow()
        web.pageTakesFocus = false
        try web.driver.click(web.element, record: web.record) { web.page.readsUntilFocused = 5 }
        XCTAssertEqual(web.field.focusWrites, 1)

        // Without the keyboard, the click is left to the pointer. WebKit answers
        // a press with success here, and the address bar keeps the keyboard, so
        // Return is not for the field either.
        let deaf = try WebKitWindow()
        deaf.pageTakesFocus = false
        deaf.front = deaf.windowElement
        assertKeyboardRefused { try deaf.driver.click(deaf.element, record: deaf.record) {} }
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
        try first.driver.click(first.element, record: first.record) {}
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
        try behind.driver.click(behind.element, record: behind.record)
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
            try plain.driver.click(plain.element, record: plain.record)
            plain.front = plain.windowElement
            try plain.driver.click(plain.element, record: plain.record) {}
            XCTAssertEqual(plain.field.presses, 2)
            let input = WebKitWindow.Node()
            input.setAccessibilityRole(.textField)
            plain.field.setAccessibilityChildren([input])
            assertKeyboardRefused { try plain.driver.click(plain.element, record: plain.record) {} }
            plain.field.setAccessibilityChildren([])
            plain.field.setAccessibilityEnabled(false)
            assertKeyboardRefused { try plain.driver.click(plain.element, record: plain.record) {} }
            XCTAssertEqual(plain.field.presses, 2)
        }

        // The page moves the focus on, to a date picker: the click is done. The
        // lane can have seen the page alone with the focus.
        for isObserved in [false, true] {
            let picker = try WebKitWindow()
            picker.page.focused = isObserved
            XCTAssertEqual(picker.observe(), isObserved ? NSAccessibility.Role(rawValue: "AXWebArea") : nil)
            picker.field.onFocus = { [unowned picker] in (picker.field.focused, picker.page.focused) = (false, true) }
            XCTAssertNoThrow(try picker.driver.click(picker.element, record: picker.record) {})
            XCTAssertEqual(picker.field.focusWrites, 1)
            XCTAssertEqual(picker.field.presses, 0, "a press would close the picker")
        }

        // The field moves it to its own input: the page has heard no click yet.
        let box = try WebKitWindow(), input = WebKitWindow.Node()
        box.field.setAccessibilityChildren([input])
        box.field.onFocus = { [unowned box] in (box.field.focused, input.focused, box.page.focused) = (false, true, true) }
        try box.driver.click(box.element, record: box.record) {}
        XCTAssertEqual(box.field.presses, 1)

        // Any other text field gets its caret from the click, which does not submit it.
        let native = try WebKitWindow(isWebKit: false)
        native.field.focused = true
        try native.driver.click(native.element, record: native.record) {}
        XCTAssertEqual(native.field.focusWrites, 1)
        native.field.takesFocus = false
        assertLeftToThePointer(native)
        XCTAssertEqual(native.field.confirms, 0)
    }

    /// The blur reaches a page below a dialog, but the keyboard does not.
    func testAPageFieldBelowADialogIsLeftAlone() throws {
        let web = try WebKitWindow()
        web.field.focused = true
        web.pageTakesFocus = false
        web.showSheet()
        assertKeyboardRefused { try web.driver.click(web.element, record: web.record) {} }
        assertKeyboardRefused { try web.driver.click(web.element, record: web.record) }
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
        _ web: WebKitWindow, line: UInt = #line, makeKeyWindow: @escaping () -> Void = {}
    ) {
        XCTAssertThrowsError(try web.driver.click(web.element, record: web.record, makeKeyWindow: makeKeyWindow), line: line) {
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

/// A window with one page and one field, as WebKit shows them to
/// Accessibility. This process is the app, so the driver's own calls run
/// against it, and like an app in the background it names no focused element.
private final class WebKitWindow {
    final class Node: NSAccessibilityElement {
        var focused = false
        var focusWrites = 0
        var takesFocus = true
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
            return focused
        }

        override func setAccessibilityFocused(_ focused: Bool) {
            focusWrites += 1
            guard takesFocus else { return }
            self.focused = focused
            onFocus()
        }

        // AppKit asks both whether the focus is settable.
        override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
            selector == #selector(setAccessibilityFocused(_:)) ? takesFocus : selector != #selector(setAccessibilitySelectedText(_:))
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
            attribute == .focused ? takesFocus : super.accessibilityIsAttributeSettable(attribute)
        }
    }

    lazy var driver = AccessibilityDriver(handles: HandleRegistry(), log: { _ in }, hitTest: { [unowned self] _, _, _ in front })
    let window = Node(), page = Node(), field = Node()
    /// What a pointer click at the centre of the field hits.
    lazy var front = element
    /// False while something else in the window keeps the keyboard.
    var pageTakesFocus = true
    let windowElement: AXUIElement, element: AXUIElement
    let record: ObservedElement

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
            frame: .zero, windowId: nil, pid: getpid(), parentIndex: nil
        )
        field.onFocus = { [unowned self] in if pageTakesFocus { page.focused = true } }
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
