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
            let code = run(act, epoch: epoch)
            done(code, ["posted": posted, "lastPostUs": lastPostUs])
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

    private func run(_ act: CopilotAct, epoch: UInt64) -> String? {
        switch act {
        case let .window(action, app, placement):
            if dryRun { return gesture(epoch, {}) ? nil : "human_hold_active" }
            return CopilotWindows.run(action, name: app, placement: placement, gate: gate, epoch: epoch)
        case let .background(point, pid, label, text):
            if dryRun { return gesture(epoch, {}) ? nil : "human_hold_active" }
            return background(point, pid: pid, label: label, text: text, epoch: epoch)
        default: break
        }
        if !dryRun, !CGPreflightPostEventAccess() {
            CGRequestPostEventAccess()
            return "accessibility_required"
        }
        let held = "human_hold_active"
        switch act {
        case .window, .background: return "input_blocked"
        case let .click(point, right, count, modifiers):
            guard CopilotDisplays.contains(point) || dryRun else { return "off_screen" }
            let flags = Self.flags(modifiers)
            let ok = gesture(epoch) {
                mouse(.mouseMoved, at: point, flags: flags)
                for click in 1...count {
                    mouse(right ? .rightMouseDown : .leftMouseDown, at: point, right: right, click: click, flags: flags)
                    mouse(right ? .rightMouseUp : .leftMouseUp, at: point, right: right, click: click, flags: flags)
                }
            }
            if ok, let onClick { DispatchQueue.main.async { onClick(point) } }
            return ok ? nil : held
        case let .press(key, modifiers):
            guard let code = CopilotKeys.code(key) else { return "unknown_key" }
            if secureInput() { return "secure_field" }
            return gesture(epoch) {
                self.key(code, flags: Self.flags(modifiers))
            } ? nil : held
        case let .type(text):
            for character in text {
                // A password field can take the focus in the middle of a text.
                if secureInput() { return "secure_field" }
                let ok = gesture(epoch) {
                    switch character {
                    case "\n", "\r", "\r\n": key(UInt16(kVK_Return), flags: [])
                    case "\t": key(UInt16(kVK_Tab), flags: [])
                    default: key(0, flags: [], unicode: Array(String(character).utf16))
                    }
                }
                guard ok else { return held }
                // Some apps drop characters that arrive in one burst. Tab and Return can move
                // the keyboard, and the next check must see where it went.
                let moves = character == "\t" || character.isNewline
                usleep(dryRun ? 200 : moves ? 60_000 : 4_000)
            }
            return nil
        case let .scroll(point, dx, dy):
            guard CopilotDisplays.contains(point) || dryRun else { return "off_screen" }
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
                guard ok else { return held }
                left = (left.x - step.x, left.y - step.y)
                usleep(dryRun ? 200 : 12_000)
            } while left.x != 0 || left.y != 0
            return nil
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
        guard let element = hit, AXUIElementGetPid(element, &actual) == .success, actual == pid,
              CopilotEyes.string(element, kAXSubroleAttribute) != kAXSecureTextFieldSubrole else { return "target_changed" }
        let role = CopilotEyes.string(element, kAXRoleAttribute)
        if role == kAXTextFieldRole || role == kAXTextAreaRole {
            guard String(CopilotEyes.name(element).prefix(200)) == label else { return "target_changed" }
            var writable = DarwinBoolean(false)
            let attr = kAXSelectedTextAttribute as CFString
            guard AXUIElementIsAttributeSettable(element, attr, &writable) == .success, writable.boolValue else { return unsupported }
            guard let text else {
                return gesture(epoch) { boundField = element } ? nil : "human_hold_active"
            }
            if point != nil, boundField.map({ CFEqual($0, element) }) != true { return "target_changed" }
            var result = AXError.failure
            guard gesture(epoch, { result = AXUIElementSetAttributeValue(element, attr, text as CFString) }) else { return "human_hold_active" }
            return result == .success ? nil : unsupported
        }
        guard text == nil else { return unsupported }
        boundField = nil
        var candidate: AXUIElement? = element
        for _ in 0..<4 {
            guard let node = candidate, AXUIElementGetPid(node, &actual) == .success, actual == pid,
                  CopilotEyes.string(node, kAXRoleAttribute) != kAXWindowRole else { break }
            var actions: CFArray?
            if AXUIElementCopyActionNames(node, &actions) == .success, (actions as? [String])?.contains(kAXPressAction) == true {
                guard !label.isEmpty, String(CopilotEyes.name(node).prefix(200)) == label else { return "target_changed" }
                var result = AXError.failure
                guard gesture(epoch, { result = AXUIElementPerformAction(node, kAXPressAction as CFString) }) else { return "human_hold_active" }
                return result == .success ? nil : unsupported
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
