import ADENotchHelperCore
import AppKit
import Carbon.HIToolbox
import CoreGraphics

/// Posts the screen control's input. Every event carries the session's tag, so the
/// brake can tell it from a hand, and every gesture goes through the gate.
///
/// Runs on one background queue, so a long text never delays a stop.
final class ScreenControlInput: @unchecked Sendable {
    private let gate: ScreenControlGate
    private let queue = DispatchQueue(label: "com.ade.screen-control.input", qos: .userInteractive)
    private let source: CGEventSource?
    private let tag: Int64
    /// `--dry-run`: the whole path, and no event.
    private let dryRun: Bool
    /// Called on the main queue as a click goes out.
    var onClick: ((CGPoint) -> Void)?
    private var posted = 0
    private var lastPostUs: UInt64 = 0

    init(gate: ScreenControlGate, tag: Int64, dryRun: Bool) {
        self.gate = gate
        self.tag = tag
        self.dryRun = dryRun
        source = CGEventSource(stateID: .hidSystemState)
        // Without this, macOS drops the person's own input for 250 ms after
        // each post, and the brake would be blind for that long.
        source?.localEventsSuppressionInterval = 0
        source?.userData = tag
    }

    /// `done` gets nil for success, else the refusal's code; then how many
    /// gestures went out, and when the last one asked the gate.
    func perform(_ act: ScreenControlAct, epoch: UInt64, done: @escaping (String?, [String: Any]) -> Void) {
        queue.async { [self] in
            posted = 0
            lastPostUs = 0
            let (code, extra) = run(act, epoch: epoch)
            var fields = extra
            fields["posted"] = posted
            fields["lastPostUs"] = lastPostUs
            done(code, fields)
        }
    }

    /// One gesture. The time is read before the gate is asked, so a gesture
    /// that went out can never carry a time after the stop.
    private func gesture(_ epoch: UInt64, _ body: () -> Void) -> Bool {
        let asked = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1_000
        guard gate.post(epoch: epoch, body) else { return false }
        posted += 1
        lastPostUs = asked
        return true
    }

    /// Verifies frontmost PID, unified focused window identity (fail-closed when `expectedWindowId != nil`),
    /// and (optionally) focused editable responder before posting keyboard CGEvents.
    private func verifyFocus(expectedPid: Int32?, expectedWindowId: UInt32?, requireEditable: Bool) -> String? {
        guard !dryRun else { return nil }
        let front = NSWorkspace.shared.frontmostApplication
        let activeWin = front.flatMap { expectedWindowId != nil ? ScreenControlEyes.focusedWindowId(for: $0) : nil }
        return ScreenControlFocusGuard.verifyKeyboard(
            frontPid: front?.processIdentifier,
            frontProtected: front.map(ScreenControlEyes.protected) ?? false,
            activeWindowId: activeWin,
            expectedPid: expectedPid,
            expectedWindowId: expectedWindowId,
            requireEditable: requireEditable,
            isEditable: { front.map { ScreenControlEyes.isFocusedEditable(pid: $0.processIdentifier) } ?? false }
        )
    }

    /// True when `point` (in global Quartz coordinates) lies inside the top macOS menu bar strip
    /// of the display containing `point`.
    private static func isMenuBarPoint(_ point: CGPoint) -> Bool {
        guard let displayId = ScreenControlDisplays.all().first(where: { CGDisplayBounds($0).contains(point) }) else {
            return false
        }
        let displayBounds = CGDisplayBounds(displayId)
        let computeHeight: () -> CGFloat = {
            if let screen = NSScreen.screens.first(where: {
                ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == displayId
            }) {
                return max(24, screen.frame.maxY - screen.visibleFrame.maxY)
            }
            return 28
        }
        let menuBarHeight = Thread.isMainThread ? computeHeight() : DispatchQueue.main.sync(execute: computeHeight)
        return point.y >= displayBounds.minY && point.y < displayBounds.minY + menuBarHeight
    }

    /// Verifies that the topmost interactive window (including active-app/NSMenu layer>0 popups) at `point`
    /// matches `expectedWindowId` / `expectedPid` before pre-activating or posting pointer events.
    private func verifyPointerTarget(at point: CGPoint, expectedPid: Int32?, expectedWindowId: UInt32?) -> (String, [String: Any])? {
        guard !dryRun, expectedPid != nil || expectedWindowId != nil else { return nil }
        let hit = ScreenControlEyes.windowInfo(at: point)
        let front = NSWorkspace.shared.frontmostApplication
        return ScreenControlFocusGuard.verifyPointerHit(
            hitOwner: hit?.owner,
            hitPid: hit?.pid,
            hitWindowId: hit?.windowId,
            expectedPid: expectedPid,
            expectedWindowId: expectedWindowId,
            hitLayer: hit?.layer,
            frontmostPid: front?.processIdentifier,
            frontProtected: front.map(ScreenControlEyes.protected) ?? false,
            isMenuBarPoint: Self.isMenuBarPoint(point)
        )
    }

    private func run(_ act: ScreenControlAct, epoch: UInt64) -> (String?, [String: Any]) {
        switch act {
        case let .window(action, app, placement, windowId):
            if let app, ScreenControlEyes.forbidden(app) { return ("app_refused", [:]) }
            if dryRun { return (gesture(epoch, {}) ? nil : "human_hold_active", [:]) }
            return ScreenControlWindows.run(action, name: app, placement: placement, windowId: windowId, gate: gate, epoch: epoch) { [self] code, flags, pid in
                // A shortcut (Cmd+N, Cmd+W) carries the session tag like every other key, and goes only to the app it is for.
                guard CGPreflightPostEventAccess() else { return "accessibility_required" }
                if secureInput() { return "secure_field" }
                if let mismatch = verifyFocus(expectedPid: pid, expectedWindowId: nil, requireEditable: false) { return mismatch }
                return gesture(epoch) { self.key(code, flags: flags) } ? nil : "human_hold_active"
            }
        case let .background(point, pid, label, text):
            if dryRun { return (gesture(epoch, {}) ? nil : "human_hold_active", [:]) }
            return (background(point, pid: pid, label: label, text: text, epoch: epoch), [:])
        default: break
        }
        if !dryRun, !CGPreflightPostEventAccess() {
            CGRequestPostEventAccess()
            return ("accessibility_required", [:])
        }
        let held = "human_hold_active"
        switch act {
        case .window, .background: return ("input_blocked", [:])
        case let .click(point, right, count, modifiers, expectedPid, expectedWindowId):
            guard ScreenControlDisplays.contains(point) || dryRun else { return ("off_screen", [:]) }
            if let mismatch = verifyPointerTarget(at: point, expectedPid: expectedPid, expectedWindowId: expectedWindowId) {
                return mismatch
            }
            let isMenuOrPopup = !dryRun && ((ScreenControlEyes.windowInfo(at: point)?.layer ?? 0) > 0 || Self.isMenuBarPoint(point))
            // On macOS, clicking an unfocused Safari/WebView/AppKit window often ONLY activates the window and swallows
            // the button's onclick handler. Activate the inactive regular app first (skipping layer>0 popovers/menus!)
            // so the very first click registers reliably!
            if !dryRun, let targetPid = ScreenControlEyes.inactiveRegularWindowPid(at: point),
               let targetApp = NSRunningApplication(processIdentifier: targetPid) {
                let activated = gesture(epoch) {
                    if targetApp.isHidden { targetApp.unhide() }
                    _ = targetApp.activate()
                }
                guard activated else { return (held, [:]) }
                usleep(85_000)
            }
            let flags = Self.flags(modifiers)
            // Move first, then pause briefly (~22ms) before mouseDown and (~18ms) before mouseUp so macOS
            // AppKit NSMenu / Menu Bar dropdowns, native <select> popups, and hover-gated controls process
            // cursor hover and highlight the item before receiving click release.
            guard gesture(epoch, {
                mouse(.mouseMoved, at: point, flags: flags)
            }) else { return (held, [:]) }
            if !dryRun { usleep(22_000) }
            for click in 1...count {
                var pressed = false
                defer {
                    if pressed {
                        mouse(right ? .rightMouseUp : .leftMouseUp, at: point, right: right, click: click, flags: flags)
                    }
                }
                guard gesture(epoch, {
                    mouse(right ? .rightMouseDown : .leftMouseDown, at: point, right: right, click: click, flags: flags)
                }) else { return (held, [:]) }
                pressed = true
                if !dryRun { usleep(18_000) }
                guard gesture(epoch, {
                    mouse(right ? .rightMouseUp : .leftMouseUp, at: point, right: right, click: click, flags: flags)
                }) else { return (held, [:]) }
                pressed = false
                if !dryRun && click < count { usleep(25_000) }
            }
            if isMenuOrPopup {
                // macOS AppKit NSMenu / Menu Bar / NSSavePanel popups animate blink + dismissal asynchronously
                // after mouseUp; settle briefly so the immediate post-batch screenshot never sees a ghost menu.
                usleep(180_000)
            }
            if let onClick { DispatchQueue.main.async { onClick(point) } }
            return (nil, [:])
        case let .hover(point):
            guard ScreenControlDisplays.contains(point) || dryRun else { return ("off_screen", [:]) }
            // Hover is strictly passive pointer movement — never pre-activate or steal focus.
            guard gesture(epoch, {
                mouse(.mouseMoved, at: point, flags: [])
            }) else { return (held, [:]) }
            if !dryRun { usleep(60_000) }
            return (nil, [:])
        case let .press(key, modifiers, expectedPid, expectedWindowId):
            if let mediaKey = ScreenControlKeys.systemMediaCode(key) {
                return (gesture(epoch) {
                    self.systemMediaKey(mediaKey)
                } ? nil : held, [:])
            }
            guard let resolved = ScreenControlKeys.resolve(key) else { return ("unknown_key", [:]) }
            if secureInput() { return ("secure_field", [:]) }
            if let mismatch = verifyFocus(expectedPid: expectedPid, expectedWindowId: expectedWindowId, requireEditable: false) {
                return (mismatch, [:])
            }
            let combinedModifiers = modifiers.union(resolved.impliedModifiers)
            let flags = Self.flags(combinedModifiers)
            guard gesture(epoch, {
                self.key(resolved.code, flags: flags)
            }) else { return (held, [:]) }
            if !dryRun {
                let isTransition = !combinedModifiers.isEmpty
                    || resolved.code == UInt16(kVK_Tab)
                    || resolved.code == UInt16(kVK_Return)
                    || resolved.code == UInt16(kVK_Escape)
                usleep(isTransition ? 45_000 : 25_000)
            }
            return (nil, [:])
        case let .type(text, expectedPid, expectedWindowId, requireEditable):
            var checkEditable = requireEditable
            for character in text {
                // A password field or another window can take focus in the middle of typing.
                if secureInput() { return ("secure_field", [:]) }
                if let mismatch = verifyFocus(expectedPid: expectedPid, expectedWindowId: expectedWindowId, requireEditable: checkEditable) {
                    return (mismatch, [:])
                }
                checkEditable = false
                let ok = gesture(epoch) {
                    switch character {
                    case "\n", "\r", "\r\n": key(UInt16(kVK_Return), flags: [])
                    case "\t": key(UInt16(kVK_Tab), flags: [])
                    default:
                        let utf16 = Array(String(character).utf16)
                        if let ansi = Self.ansiKey(for: character) {
                            key(ansi.code, flags: ansi.flags, unicode: utf16)
                        } else {
                            key(0, flags: [], unicode: utf16)
                        }
                    }
                }
                guard ok else { return (held, [:]) }
                // Some apps drop characters that arrive in one burst. Tab and Return can move
                // the keyboard, and the next check must see where it went.
                let moves = character == "\t" || character.isNewline
                usleep(dryRun ? 200 : moves ? 85_000 : 10_000)
            }
            // Drain macOS HID/WebKit IPC keystroke queue before returning so a subsequent click or Tab
            // in the same batch NEVER steals trailing characters into the next input field!
            usleep(dryRun ? 200 : 100_000)
            return (nil, [:])
        case let .scroll(point, dx, dy, expectedPid, expectedWindowId):
            guard ScreenControlDisplays.contains(point) || dryRun else { return ("off_screen", [:]) }
            if let mismatch = verifyPointerTarget(at: point, expectedPid: expectedPid, expectedWindowId: expectedWindowId) {
                return mismatch
            }
            // Activate the exact visible window physically under the scroll point if it is unfocused
            // (never reopens closed/0-window apps and ensures scroll wheel reaches split/chat panes!).
            if !dryRun, let targetPid = ScreenControlEyes.inactiveRegularWindowPid(at: point),
               let targetApp = NSRunningApplication(processIdentifier: targetPid) {
                let activated = gesture(epoch) {
                    if targetApp.isHidden { targetApp.unhide() }
                    _ = targetApp.activate()
                }
                guard activated else { return (held, [:]) }
                usleep(60_000)
            }
            var left = (x: -dx, y: -dy)
            repeat {
                let step = (x: max(-5, min(5, left.x)), y: max(-5, min(5, left.y)))
                let ok = gesture(epoch) {
                    mouse(.mouseMoved, at: point, flags: [])
                    post(CGEvent(
                        scrollWheelEvent2Source: source, units: .line, wheelCount: 2,
                        wheel1: Int32(step.y), wheel2: Int32(step.x), wheel3: 0
                    ))
                }
                guard ok else { return (held, [:]) }
                left = (left.x - step.x, left.y - step.y)
                usleep(dryRun ? 200 : 12_000)
            } while left.x != 0 || left.y != 0
            return (nil, [:])
        case let .drag(points, modifiers, expectedPid, expectedWindowId):
            guard points.count >= 2 else { return ("input_blocked", [:]) }
            guard dryRun || points.allSatisfy(ScreenControlDisplays.contains) else { return ("off_screen", [:]) }
            let flags = Self.flags(modifiers)
            let start = points[0]
            if let mismatch = verifyPointerTarget(at: start, expectedPid: expectedPid, expectedWindowId: expectedWindowId) {
                return mismatch
            }
            // Activate an unfocused regular window before dragging (same as .click) so sliders & drag-drop work on try #1!
            if !dryRun, let targetPid = ScreenControlEyes.inactiveRegularWindowPid(at: start),
               let targetApp = NSRunningApplication(processIdentifier: targetPid) {
                let activated = gesture(epoch) {
                    if targetApp.isHidden { targetApp.unhide() }
                    _ = targetApp.activate()
                }
                guard activated else { return (held, [:]) }
                usleep(85_000)
            }
            // Move to start and settle briefly so hover-gated drag handles, splitters, and sliders arm before mouseDown.
            guard gesture(epoch, {
                mouse(.mouseMoved, at: start, flags: flags)
            }) else { return (held, [:]) }
            if !dryRun { usleep(22_000) }
            guard gesture(epoch, {
                mouse(.leftMouseDown, at: start, click: 1, flags: flags)
            }) else { return (held, [:]) }
            var current = start
            var buttonDown = true
            // If the human brake trips mid-drag, always release the left button
            // we pressed (tagged so the brake ignores the cleanup) so the user's
            // physical mouse button is never stranded held down.
            defer {
                if buttonDown {
                    mouse(.leftMouseUp, at: current, click: 1, flags: flags)
                }
            }
            // Hold briefly after mouseDown so AppKit NSDraggingSession / Finder / HTML5 dragstart can arm cleanly.
            usleep(dryRun ? 200 : 35_000)
            for next in points.dropFirst() {
                let segStart = current
                let dist = hypot(next.x - segStart.x, next.y - segStart.y)
                let steps = dist < 1 ? 1 : max(4, min(32, Int(ceil(dist / 16))))
                for step in 1...steps {
                    let t = CGFloat(step) / CGFloat(steps)
                    let at = CGPoint(x: segStart.x + (next.x - segStart.x) * t, y: segStart.y + (next.y - segStart.y) * t)
                    let dx = Int64((at.x - current.x).rounded())
                    let dy = Int64((at.y - current.y).rounded())
                    guard gesture(epoch, {
                        mouse(.leftMouseDragged, at: at, click: 1, flags: flags, deltaX: dx, deltaY: dy)
                    }) else { return (held, [:]) }
                    current = at
                    usleep(dryRun ? 100 : 10_000)
                }
                current = next
            }
            // Settle at destination before mouseUp so HTML5 dragover / drop targets & AppKit sliders commit cleanly.
            usleep(dryRun ? 200 : 50_000)
            guard gesture(epoch, {
                mouse(.leftMouseUp, at: current, click: 1, flags: flags)
                buttonDown = false
            }) else { return (held, [:]) }
            if !dryRun { usleep(20_000) }
            return (nil, [:])
        }
    }

    // The field binding lives in this process. A point alone cannot
    // authorize typing into a different control after the window moves.
    private var boundField: AXUIElement?

    private func background(_ point: CGPoint?, pid: pid_t, label: String, text: String?, epoch: UInt64) -> String? {
        let unsupported = "focus_required"
        guard AXIsProcessTrusted(), !secureInput(), let app = NSRunningApplication(processIdentifier: pid),
              !ScreenControlEyes.protected(app) else { return unsupported }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.1)
        var hit: AXUIElement?
        if let point {
            guard ScreenControlDisplays.contains(point) else { return "off_screen" }
            AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit)
        } else {
            hit = ScreenControlEyes.child(root, kAXFocusedUIElementAttribute)
        }
        var actual: pid_t = 0
        guard let raw = hit else { return "target_changed" }
        let element = ScreenControlEyes.control(raw)
        AXUIElementSetMessagingTimeout(element, 0.1)
        guard AXUIElementGetPid(element, &actual) == .success, actual == pid,
              ScreenControlEyes.string(element, kAXSubroleAttribute) != kAXSecureTextFieldSubrole else { return "target_changed" }
        let role = ScreenControlEyes.string(element, kAXRoleAttribute)
        if role == kAXTextFieldRole || role == kAXTextAreaRole || role == kAXComboBoxRole {
            guard ScreenControlEyes.label(element) == label else { return "target_changed" }
            var selectedWritable = DarwinBoolean(false)
            let selectedAttr = kAXSelectedTextAttribute as CFString
            let canSetSelected = AXUIElementIsAttributeSettable(element, selectedAttr, &selectedWritable) == .success && selectedWritable.boolValue
            var valueWritable = DarwinBoolean(false)
            let valueAttr = kAXValueAttribute as CFString
            let canSetValue = AXUIElementIsAttributeSettable(element, valueAttr, &valueWritable) == .success && valueWritable.boolValue
            guard canSetSelected || canSetValue else { return unsupported }
            guard let text else {
                return gesture(epoch) { boundField = element } ? nil : "human_hold_active"
            }
            if point != nil, boundField.map({ CFEqual($0, element) }) != true { return "target_changed" }
            guard gate.begin(epoch: epoch) else { return "human_hold_active" }
            if canSetSelected && AXUIElementSetAttributeValue(element, selectedAttr, text as CFString) == .success {
                return nil
            }
            if canSetValue && AXUIElementSetAttributeValue(element, valueAttr, text as CFString) == .success {
                return nil
            }
            return unsupported
        }
        guard text == nil else { return unsupported }
        boundField = nil
        var candidate: AXUIElement? = element
        for _ in 0..<4 {
            guard let node = candidate, AXUIElementGetPid(node, &actual) == .success, actual == pid,
                  ScreenControlEyes.string(node, kAXRoleAttribute) != kAXWindowRole else { break }
            var actions: CFArray?
            if AXUIElementCopyActionNames(node, &actions) == .success, (actions as? [String])?.contains(kAXPressAction) == true {
                guard !label.isEmpty, ScreenControlEyes.label(node) == label else { return "target_changed" }
                guard gate.begin(epoch: epoch) else { return "human_hold_active" }
                return AXUIElementPerformAction(node, kAXPressAction as CFString) == .success ? nil : unsupported
            }
            candidate = ScreenControlEyes.child(node, kAXParentAttribute)
        }
        return unsupported
    }

    /// A password field is focused: macOS hides the keyboard from the brake
    /// then, and passwords are the person's to type.
    private func secureInput() -> Bool { !dryRun && IsSecureEventInputEnabled() }

    private func mouse(
        _ type: CGEventType,
        at point: CGPoint,
        right: Bool = false,
        click: Int = 0,
        flags: CGEventFlags,
        deltaX: Int64 = 0,
        deltaY: Int64 = 0
    ) {
        let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: right ? .right : .left)
        event?.flags = flags
        if click > 0 { event?.setIntegerValueField(.mouseEventClickState, value: Int64(click)) }
        if deltaX != 0 { event?.setIntegerValueField(.mouseEventDeltaX, value: deltaX) }
        if deltaY != 0 { event?.setIntegerValueField(.mouseEventDeltaY, value: deltaY) }
        post(event)
    }

    private func key(_ code: UInt16, flags: CGEventFlags, unicode: [UniChar]? = nil) {
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            event?.flags = flags
            if let unicode { event?.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: unicode) }
            post(event)
        }
    }

    private func systemMediaKey(_ nxKey: Int) {
        for down in [true, false] {
            let flags = NSEvent.ModifierFlags(rawValue: down ? 0xa00 : 0xb00)
            let data1 = (nxKey << 16) | ((down ? 0xa : 0xb) << 8)
            let ev = NSEvent.otherEvent(
                with: .systemDefined,
                location: .zero,
                modifierFlags: flags,
                timestamp: 0,
                windowNumber: 0,
                context: nil,
                subtype: 8,
                data1: data1,
                data2: -1
            )
            post(ev?.cgEvent)
        }
    }

    private func post(_ event: CGEvent?) {
        guard let event, !dryRun else { return }
        event.setIntegerValueField(.eventSourceUserData, value: tag)
        event.post(tap: .cghidEventTap)
    }

    /// Maps standard ASCII characters to real macOS ANSI virtual keycodes + Shift flag so native AppKit apps
    /// like Calculator, Finder inline rename, Terminal, and NSSavePanel (which inspect keyCode alongside unicode)
    /// handle typed characters reliably instead of seeing keyCode 0 (`kVK_ANSI_A`).
    private static func ansiKey(for ch: Character) -> (code: UInt16, flags: CGEventFlags)? {
        guard ch.isASCII, let scalar = ch.unicodeScalars.first else { return nil }
        let s = String(scalar)
        let lower = s.lowercased()
        if let resolved = ScreenControlKeys.resolve(lower) {
            let needsShift = (s != lower) || resolved.impliedModifiers.contains(.shift)
            return (resolved.code, needsShift ? .maskShift : [])
        }
        return nil
    }

    private static func flags(_ modifiers: Set<ScreenControlModifier>) -> CGEventFlags {
        var flags: CGEventFlags = []
        if modifiers.contains(.cmd) { flags.insert(.maskCommand) }
        if modifiers.contains(.shift) { flags.insert(.maskShift) }
        if modifiers.contains(.option) { flags.insert(.maskAlternate) }
        if modifiers.contains(.control) { flags.insert(.maskControl) }
        return flags
    }
}

/// The displays a person looks at. A lane's private screen is a DAEX virtual
/// display: it belongs to that lane's agent, never to the screen control.
enum ScreenControlDisplays {
    /// `VirtualDisplayIdentity.vendorID` in ADEDesktopDriver.
    private static let daexVendor: UInt32 = 0x0000_ADE0

    static func all() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        guard CGGetActiveDisplayList(16, &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).filter { CGDisplayVendorNumber($0) != daexVendor || $0 == allowedVirtual }
    }

    /// `--display=<id>`, for trying the overlay on a lane's private screen.
    nonisolated(unsafe) static var allowedVirtual: CGDirectDisplayID?

    static func contains(_ point: CGPoint) -> Bool {
        all().contains { CGDisplayBounds($0).contains(point) }
    }

    static func payload() -> [[String: Any]] {
        all().map { id in
            let b = CGDisplayBounds(id)
            return ["displayId": id, "x": b.minX, "y": b.minY, "width": b.width, "height": b.height, "main": CGDisplayIsMain(id) != 0]
        }
    }
}
