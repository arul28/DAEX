import ADENotchHelperCore
import AppKit
import Carbon.HIToolbox
import CoreGraphics

/// Posts the co-pilot's input. Every event carries the session's tag, so the
/// brake can tell it from a hand, and every gesture goes through the gate.
///
/// Runs on one background queue, so a long text never delays a stop.
final class CopilotInput: @unchecked Sendable {
    private let gate: CopilotGate
    private let queue = DispatchQueue(label: "com.ade.copilot.input", qos: .userInteractive)
    private let source: CGEventSource?
    private let tag: Int64
    /// `--dry-run`: the whole path, and no event.
    private let dryRun: Bool
    /// Called on the main queue as a click goes out.
    var onClick: ((CGPoint) -> Void)?
    private var posted = 0
    private var lastPostUs: UInt64 = 0

    init(gate: CopilotGate, tag: Int64, dryRun: Bool) {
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
    func perform(_ act: CopilotAct, epoch: UInt64, done: @escaping (String?, [String: Any]) -> Void) {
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

    /// Verifies frontmost PID, window identity, and (optionally) focused editable responder before posting keyboard CGEvents.
    private func verifyFocus(expectedPid: Int32?, expectedWindowId: UInt32?, requireEditable: Bool) -> String? {
        guard !dryRun else { return nil }
        guard let front = NSWorkspace.shared.frontmostApplication else { return "focus_mismatch" }
        guard !CopilotEyes.protected(front) else { return "app_refused" }
        if let expectedPid, front.processIdentifier != expectedPid {
            return "focus_mismatch"
        }
        if let expectedWindowId, let activeWin = CopilotEyes.frontmostWindowId(pid: front.processIdentifier), activeWin != expectedWindowId {
            return "focus_mismatch"
        }
        if requireEditable && !CopilotEyes.isFocusedEditable(pid: front.processIdentifier) {
            return "focus_not_editable"
        }
        return nil
    }

    private func run(_ act: CopilotAct, epoch: UInt64) -> (String?, [String: Any]) {
        switch act {
        case let .window(action, app, placement):
            if dryRun { return (gesture(epoch, {}) ? nil : "human_hold_active", [:]) }
            return CopilotWindows.run(action, name: app, placement: placement, gate: gate, epoch: epoch)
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
        case let .click(point, right, count, modifiers):
            guard CopilotDisplays.contains(point) || dryRun else { return ("off_screen", [:]) }
            let flags = Self.flags(modifiers)
            let ok = gesture(epoch) {
                mouse(.mouseMoved, at: point, flags: flags)
                for click in 1...count {
                    mouse(right ? .rightMouseDown : .leftMouseDown, at: point, right: right, click: click, flags: flags)
                    mouse(right ? .rightMouseUp : .leftMouseUp, at: point, right: right, click: click, flags: flags)
                }
            }
            if ok, let onClick { DispatchQueue.main.async { onClick(point) } }
            return (ok ? nil : held, [:])
        case let .press(key, modifiers, expectedPid, expectedWindowId):
            guard let code = CopilotKeys.code(key) else { return ("unknown_key", [:]) }
            if secureInput() { return ("secure_field", [:]) }
            if let mismatch = verifyFocus(expectedPid: expectedPid, expectedWindowId: expectedWindowId, requireEditable: false) {
                return (mismatch, [:])
            }
            return (gesture(epoch) {
                self.key(code, flags: Self.flags(modifiers))
            } ? nil : held, [:])
        case let .type(text, expectedPid, expectedWindowId, requireEditable):
            if secureInput() { return ("secure_field", [:]) }
            if let mismatch = verifyFocus(expectedPid: expectedPid, expectedWindowId: expectedWindowId, requireEditable: requireEditable) {
                return (mismatch, [:])
            }
            for character in text {
                // A password field or another window can take focus in the middle of typing.
                if secureInput() { return ("secure_field", [:]) }
                if let mismatch = verifyFocus(expectedPid: expectedPid, expectedWindowId: nil, requireEditable: false) {
                    return (mismatch, [:])
                }
                let ok = gesture(epoch) {
                    switch character {
                    case "\n", "\r", "\r\n": key(UInt16(kVK_Return), flags: [])
                    case "\t": key(UInt16(kVK_Tab), flags: [])
                    default: key(0, flags: [], unicode: Array(String(character).utf16))
                    }
                }
                guard ok else { return (held, [:]) }
                // Some apps drop characters that arrive in one burst. Tab and Return can move
                // the keyboard, and the next check must see where it went.
                let moves = character == "\t" || character.isNewline
                usleep(dryRun ? 200 : moves ? 60_000 : 4_000)
            }
            return (nil, [:])
        case let .scroll(point, dx, dy):
            guard CopilotDisplays.contains(point) || dryRun else { return ("off_screen", [:]) }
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
        case let .drag(points, modifiers):
            guard points.count >= 2 else { return ("input_blocked", [:]) }
            guard dryRun || points.allSatisfy(CopilotDisplays.contains) else { return ("off_screen", [:]) }
            let flags = Self.flags(modifiers)
            let start = points[0]
            guard gesture(epoch, {
                mouse(.mouseMoved, at: start, flags: flags)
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
            usleep(dryRun ? 200 : 16_000)
            for next in points.dropFirst() {
                let dist = hypot(next.x - current.x, next.y - current.y)
                let steps = max(1, min(24, Int(ceil(dist / 16))))
                for step in 1...steps {
                    let t = CGFloat(step) / CGFloat(steps)
                    let at = CGPoint(x: current.x + (next.x - current.x) * t, y: current.y + (next.y - current.y) * t)
                    guard gesture(epoch, {
                        mouse(.leftMouseDragged, at: at, flags: flags)
                    }) else { return (held, [:]) }
                    current = at
                    usleep(dryRun ? 100 : 8_000)
                }
                current = next
            }
            guard gesture(epoch, {
                mouse(.leftMouseUp, at: current, click: 1, flags: flags)
                buttonDown = false
            }) else { return (held, [:]) }
            return (nil, [:])
        }
    }

    // The field binding lives in this process. A point alone cannot
    // authorize typing into a different control after the window moves.
    private var boundField: AXUIElement?

    private func background(_ point: CGPoint?, pid: pid_t, label: String, text: String?, epoch: UInt64) -> String? {
        let unsupported = "focus_required"
        guard AXIsProcessTrusted(), !secureInput(), let app = NSRunningApplication(processIdentifier: pid),
              !CopilotEyes.protected(app) else { return unsupported }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.1)
        var hit: AXUIElement?
        if let point {
            guard CopilotDisplays.contains(point) else { return "off_screen" }
            AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit)
        } else {
            hit = CopilotEyes.child(root, kAXFocusedUIElementAttribute)
        }
        var actual: pid_t = 0
        guard let raw = hit else { return "target_changed" }
        let element = CopilotEyes.control(raw)
        AXUIElementSetMessagingTimeout(element, 0.1)
        guard AXUIElementGetPid(element, &actual) == .success, actual == pid,
              CopilotEyes.string(element, kAXSubroleAttribute) != kAXSecureTextFieldSubrole else { return "target_changed" }
        let role = CopilotEyes.string(element, kAXRoleAttribute)
        if role == kAXTextFieldRole || role == kAXTextAreaRole || role == kAXComboBoxRole {
            guard CopilotEyes.label(element) == label else { return "target_changed" }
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
                  CopilotEyes.string(node, kAXRoleAttribute) != kAXWindowRole else { break }
            var actions: CFArray?
            if AXUIElementCopyActionNames(node, &actions) == .success, (actions as? [String])?.contains(kAXPressAction) == true {
                guard !label.isEmpty, CopilotEyes.label(node) == label else { return "target_changed" }
                guard gate.begin(epoch: epoch) else { return "human_hold_active" }
                return AXUIElementPerformAction(node, kAXPressAction as CFString) == .success ? nil : unsupported
            }
            candidate = CopilotEyes.child(node, kAXParentAttribute)
        }
        return unsupported
    }

    /// A password field is focused: macOS hides the keyboard from the brake
    /// then, and passwords are the person's to type.
    private func secureInput() -> Bool { !dryRun && IsSecureEventInputEnabled() }

    private func mouse(_ type: CGEventType, at point: CGPoint, right: Bool = false, click: Int = 0, flags: CGEventFlags) {
        let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: right ? .right : .left)
        event?.flags = flags
        if click > 0 { event?.setIntegerValueField(.mouseEventClickState, value: Int64(click)) }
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

    private func post(_ event: CGEvent?) {
        guard let event, !dryRun else { return }
        event.setIntegerValueField(.eventSourceUserData, value: tag)
        event.post(tap: .cghidEventTap)
    }

    private static func flags(_ modifiers: Set<CopilotModifier>) -> CGEventFlags {
        var flags: CGEventFlags = []
        if modifiers.contains(.cmd) { flags.insert(.maskCommand) }
        if modifiers.contains(.shift) { flags.insert(.maskShift) }
        if modifiers.contains(.option) { flags.insert(.maskAlternate) }
        if modifiers.contains(.control) { flags.insert(.maskControl) }
        return flags
    }
}

/// The displays a person looks at. A lane's private screen is a DAEX virtual
/// display: it belongs to that lane's agent, never to the co-pilot.
enum CopilotDisplays {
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
