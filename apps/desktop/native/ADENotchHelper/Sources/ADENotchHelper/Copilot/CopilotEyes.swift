import ADENotchHelperCore
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ImageIO
import QuartzCore
import ScreenCaptureKit
import UniformTypeIdentifiers

/// What the co-pilot may know about the person's screen: a picture without
/// DAEX's own drawings, and the control under one point.
enum CopilotEyes {
    /// A PNG of one display, without any window of this process. When `ocrPath` is
    /// provided and the display exceeds `maxSide`, captures once at native resolution
    /// (capped at 8192) for OCR and downscales that same frame to `maxSide` for `path`.
    static func look(displayId: UInt32?, maxSide: Int, path: String, ocrPath: String? = nil) async -> Result<[String: Any], CopilotEyesError> {
        guard CGPreflightScreenCaptureAccess() else {
            CGRequestScreenCaptureAccess()
            return .failure(.code("screen_recording_required"))
        }
        let allowed = CopilotDisplays.all()
        // The type is written out: the release runner's older Swift infers `UInt32??` here.
        let wanted: UInt32? = displayId ?? allowed.first { CGDisplayIsMain($0) != 0 } ?? allowed.first
        guard let wanted, allowed.contains(wanted),
              let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let display = content.displays.first(where: { $0.displayID == wanted })
        else { return .failure(.code("no_display")) }
        let own = content.windows.filter { $0.owningApplication?.processID == getpid() }
        let maxDisplaySide = max(display.width, display.height)
        let scale = min(1, Double(maxSide) / Double(maxDisplaySide))
        let outWidth = max(1, Int((Double(display.width) * scale).rounded()))
        let outHeight = max(1, Int((Double(display.height) * scale).rounded()))
        // Always use the same native-capture + CGContext downscale path when the
        // display exceeds maxSide so verification frames (ocrPath == nil) produce
        // identical PNG bytes to OCR-bearing looks on an unchanged screen.
        let needsDownscale = outWidth < display.width || outHeight < display.height
        let configuration = SCStreamConfiguration()
        if needsDownscale {
            let ocrScale = min(1, 8_192.0 / Double(maxDisplaySide))
            configuration.width = max(1, Int((Double(display.width) * ocrScale).rounded()))
            configuration.height = max(1, Int((Double(display.height) * ocrScale).rounded()))
        } else {
            configuration.width = outWidth
            configuration.height = outHeight
        }
        configuration.showsCursor = false
        let filter = SCContentFilter(display: display, excludingWindows: own)
        guard let captured = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        else { return .failure(.code("capture_failed")) }
        let bounds = CGDisplayBounds(wanted)
        var payload: [String: Any] = [
            "displayId": wanted,
            "x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height,
        ]
        if needsDownscale, let scaled = resize(captured, width: outWidth, height: outHeight) {
            guard write(scaled, to: path) else { return .failure(.code("capture_failed")) }
            payload["imageWidth"] = scaled.width
            payload["imageHeight"] = scaled.height
            if let ocrPath, write(captured, to: ocrPath) {
                payload["ocrImageWidth"] = captured.width
                payload["ocrImageHeight"] = captured.height
            }
            return .success(payload)
        }
        guard write(captured, to: path) else { return .failure(.code("capture_failed")) }
        payload["imageWidth"] = captured.width
        payload["imageHeight"] = captured.height
        return .success(payload)
    }

    private static func resize(_ image: CGImage, width: Int, height: Int) -> CGImage? {
        let colorSpace = image.colorSpace ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return ctx.makeImage()
    }

    static func write(_ image: CGImage, to path: String) -> Bool {
        guard let out = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(out, image, nil)
        return CGImageDestinationFinalize(out) && chmod(path, 0o600) == 0
    }

    /// The control under `point`, or the one with the keyboard. `trusted` is
    /// false when macOS does not let DAEX read controls.
    static func inspect(_ point: CGPoint?) -> [String: Any] {
        var fields: [String: Any] = ["trusted": AXIsProcessTrusted(), "secureInput": IsSecureEventInputEnabled()]
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.3)
        var candidate: AXUIElement?
        if let point {
            AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &candidate)
            if let hitWindow = windowInfo(at: point) {
                fields["owner"] = hitWindow.owner
                fields["windowId"] = hitWindow.windowId
            }
        } else if let app = NSWorkspace.shared.frontmostApplication {
            fields["owner"] = app.bundleIdentifier ?? app.localizedName ?? ""
            fields["pid"] = app.processIdentifier
            if let windowId = frontmostWindowId(pid: app.processIdentifier) {
                fields["windowId"] = windowId
            }
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.3)
            candidate = child(root, kAXFocusedUIElementAttribute)
            if let window = child(root, kAXFocusedWindowAttribute), let button = child(window, kAXDefaultButtonAttribute) {
                fields["defaultButton"] = name(button)
            }
        }
        if let point, fields["owner"] == nil { fields["owner"] = owner(at: point) ?? "" }
        guard let hit = candidate else { return fields }
        let element = control(hit)
        var pid: pid_t = 0
        AXUIElementGetPid(element, &pid)
        fields["pid"] = pid
        if fields["windowId"] == nil, let windowId = frontmostWindowId(pid: pid) {
            fields["windowId"] = windowId
        }
        var enabled: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &enabled) == .success {
            fields["enabled"] = enabled as? Bool ?? true
        }
        if point != nil, let app = NSRunningApplication(processIdentifier: pid), pid != getpid() {
            fields["owner"] = app.bundleIdentifier ?? app.localizedName ?? ""
        }
        fields["role"] = string(element, kAXRoleAttribute) ?? ""
        fields["subrole"] = string(element, kAXSubroleAttribute) ?? ""
        fields["label"] = label(element)
        fields["editable"] = isEditable(element)
        return fields
    }

    // A point often hits an icon or text inside a button. Use the same
    // actionable ancestor for inspection and background dispatch.
    static func control(_ hit: AXUIElement) -> AXUIElement {
        var candidate: AXUIElement? = hit
        for _ in 0..<4 {
            guard let node = candidate, let role = string(node, kAXRoleAttribute), role != kAXWindowRole else { break }
            if [kAXButtonRole, "AXLink", kAXMenuItemRole, kAXTextFieldRole, kAXTextAreaRole, kAXCheckBoxRole,
                kAXRadioButtonRole, kAXPopUpButtonRole, kAXComboBoxRole].contains(role) { return node }
            candidate = child(node, kAXParentAttribute)
        }
        return hit
    }

    static func label(_ element: AXUIElement) -> String {
        var node: AXUIElement? = element
        for _ in 0..<4 {
            guard let current = node, string(current, kAXRoleAttribute) != kAXWindowRole else { break }
            let title = name(current)
            if !title.isEmpty { return String(title.prefix(200)) }
            node = child(current, kAXParentAttribute)
        }
        return ""
    }

    /// The app and window ID that own the topmost window at a point.
    private static func windowInfo(at point: CGPoint) -> (owner: String, windowId: UInt32)? {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for entry in list {
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  (entry[kCGWindowLayer as String] as? Int) == 0,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.contains(point)
            else { continue }
            let app = NSRunningApplication(processIdentifier: pid)
            let owner = app?.bundleIdentifier ?? app?.localizedName ?? ""
            let windowId = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0
            return (owner, windowId)
        }
        return nil
    }

    /// Topmost normal window ID owned by `pid`, if any.
    static func frontmostWindowId(pid: pid_t) -> UInt32? {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for entry in list {
            guard let entryPid = entry[kCGWindowOwnerPID as String] as? pid_t, entryPid == pid,
                  (entry[kCGWindowLayer as String] as? Int) == 0,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary),
                  bounds.width > 1, bounds.height > 1,
                  let num = entry[kCGWindowNumber as String] as? NSNumber else { continue }
            return num.uint32Value
        }
        return nil
    }

    /// True when `element` is an editable text control (including contenteditable / editable AXWebArea).
    static func isEditable(_ element: AXUIElement) -> Bool {
        if string(element, kAXSubroleAttribute) == kAXSecureTextFieldSubrole { return false }
        let role = string(element, kAXRoleAttribute) ?? ""
        if role == kAXTextFieldRole || role == kAXTextAreaRole || role == kAXComboBoxRole {
            return true
        }
        var editableVal: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, "AXEditable" as CFString, &editableVal) == .success,
           let flag = editableVal as? Bool, flag {
            return true
        }
        var selectedWritable = DarwinBoolean(false)
        if AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &selectedWritable) == .success,
           selectedWritable.boolValue {
            return true
        }
        return false
    }

    /// Checks whether the currently focused responder in `pid` is an editable non-secure text control.
    static func isFocusedEditable(pid: pid_t) -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.15)
        guard let focused = child(root, kAXFocusedUIElementAttribute) else { return false }
        let target = control(focused)
        if string(target, kAXSubroleAttribute) == kAXSecureTextFieldSubrole { return false }
        return isEditable(target) || isEditable(focused)
    }

    /// The app that owns the topmost window at a point. The window list needs
    /// no accessibility grant.
    private static func owner(at point: CGPoint) -> String? {
        windowInfo(at: point)?.owner
    }

    static func name(_ element: AXUIElement) -> String {
        let secure = string(element, kAXSubroleAttribute) == kAXSecureTextFieldSubrole
        let role = string(element, kAXRoleAttribute)
        for attribute in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute] {
            if let text = string(element, attribute) { return text }
        }
        // The value of a field is what the person typed there: never read it.
        if !secure, role == kAXStaticTextRole, let text = string(element, kAXValueAttribute) { return text }
        var children: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success,
              let nodes = children as? [AXUIElement] else { return "" }
        for node in nodes.prefix(8) where string(node, kAXRoleAttribute) == kAXStaticTextRole {
            if let text = string(node, kAXValueAttribute) ?? string(node, kAXTitleAttribute) { return text }
        }
        return ""
    }

    static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let text = value as? String else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    static func child(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }
}

enum CopilotEyesError: Error {
    case code(String)
}

extension CopilotEyes {
    /// Frontmost ordinary app on this display. Exclude covered centers,
    /// including controls underneath DAEX and dialogs from the same app.
    static func tree(_ display: UInt32?, deadline: Double) -> [String: Any] {
        guard CACurrentMediaTime() < deadline, AXIsProcessTrusted() else { return [:] }
        let ids = CopilotDisplays.all()
        let selected: UInt32? = display ?? ids.first { CGDisplayIsMain($0) != 0 } ?? ids.first
        guard let screenID = selected, ids.contains(screenID) else { return [:] }
        let screen = CGDisplayBounds(screenID)
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        // `covers` excludes any control visually occluded by an overlapping window (including DAEX's floating Scout/popout).
        // `otherCovers` tracks non-DAEX windows above the target so DAEX's own floating window never poisons `complete` when the target itself is uncovered.
        var covers: [CGRect] = []
        var otherCovers: [CGRect] = []
        var selectedWindow: (app: NSRunningApplication, rect: CGRect)?
        var complete = true
        for entry in list {
            guard CACurrentMediaTime() < deadline else { return [:] }
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  let layer = entry[kCGWindowLayer as String] as? Int, layer >= 0, layer <= 25,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary), rect.intersects(screen),
                  rect.width > 1, rect.height > 1 else { continue }
            let app = NSRunningApplication(processIdentifier: pid)
            let isOwnDaex = app.map(isDaexApp) ?? false
            // Floating DAEX windows (e.g. Scout popout) sit above layer 0: exclude controls directly underneath them without poisoning `complete`.
            if layer > 0 {
                if isOwnDaex && selectedWindow == nil { covers.append(rect) }
                continue
            }
            if let selectedWindow {
                if isOwnDaex { continue }
                if !selectedWindow.rect.contains(rect.intersection(screen)) { complete = false; break }
                continue
            }
            if isOwnDaex {
                covers.append(rect)
                continue
            }
            guard let app, app.activationPolicy == .regular, !protected(app) else {
                covers.append(rect)
                otherCovers.append(rect)
                continue
            }
            selectedWindow = (app, rect)
        }
        guard let chosen = selectedWindow else { return [:] }
        let root = AXUIElementCreateApplication(chosen.app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.008)
        guard let window = matchingWindow(root, rect: chosen.rect, deadline: deadline) else { return [:] }
        let elements = walk(window, visible: screen.intersection(chosen.rect), covers: covers, deadline: deadline, complete: &complete)
        return ["owner": chosen.app.bundleIdentifier ?? chosen.app.localizedName ?? "", "elements": elements,
                "complete": complete && otherCovers.isEmpty]
    }

    private static func matchingWindow(_ root: AXUIElement, rect: CGRect, deadline: Double) -> AXUIElement? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &raw) == .success,
              let windows = raw as? [AXUIElement] else { return nil }
        let keys = [kAXPositionAttribute, kAXSizeAttribute] as CFArray
        for window in windows.prefix(32) {
            if CACurrentMediaTime() >= deadline { break }
            AXUIElementSetMessagingTimeout(window, 0.005)
            var attrs: CFArray?
            var origin = CGPoint.zero
            var size = CGSize.zero
            guard AXUIElementCopyMultipleAttributeValues(window, keys, [], &attrs) == .success,
                  let values = attrs as? [AnyObject], values.count == 2,
                  CFGetTypeID(values[0]) == AXValueGetTypeID(), CFGetTypeID(values[1]) == AXValueGetTypeID(),
                  AXValueGetValue(values[0] as! AXValue, .cgPoint, &origin),
                  AXValueGetValue(values[1] as! AXValue, .cgSize, &size) else { continue }
            if abs(rect.minX - origin.x) <= 2, abs(rect.minY - origin.y) <= 2,
               abs(rect.width - size.width) <= 2, abs(rect.height - size.height) <= 2 { return window }
        }
        return nil
    }

    private static func walk(_ window: AXUIElement, visible: CGRect, covers: [CGRect], deadline: Double, complete: inout Bool) -> [[String: Any]] {
        let keys = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                    kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXChildrenAttribute, kAXHelpAttribute] as CFArray
        var out: [[String: Any]] = []
        var queue = [(window, 0)]
        var index = 0
        while index < queue.count && out.count < 200 && CACurrentMediaTime() < deadline {
            let (node, depth) = queue[index]
            index += 1
            AXUIElementSetMessagingTimeout(node, 0.005)
            var raw: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(node, keys, [], &raw) == .success,
                  let values = raw as? [AnyObject], values.count == 9,
                  let role = values[0] as? String else { complete = false; continue }
            if values[1] as? String == kAXSecureTextFieldSubrole { continue }
            if let children = values[7] as? [AXUIElement], !children.isEmpty {
                let remaining = depth < 22 ? 600 - queue.count : 0
                if children.count > remaining { complete = false }
                queue.append(contentsOf: children.prefix(remaining).map { ($0, depth + 1) })
            }
            guard depth > 0, role != kAXGroupRole, role != "AXWebArea", role != kAXScrollAreaRole,
                  CFGetTypeID(values[4]) == AXValueGetTypeID(), CFGetTypeID(values[5]) == AXValueGetTypeID() else { continue }
            var origin = CGPoint.zero
            var size = CGSize.zero
            guard AXValueGetValue(values[4] as! AXValue, .cgPoint, &origin),
                  AXValueGetValue(values[5] as! AXValue, .cgSize, &size), size.width > 0, size.height > 0 else { continue }
            let center = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
            guard visible.contains(center), !covers.contains(where: { $0.contains(center) }) else { continue }
            var label = [values[2], values[3], values[8]]
                .compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty } ?? ""
            // Never fetch values from editable fields.
            if label.isEmpty && role == kAXStaticTextRole { label = string(node, kAXValueAttribute) ?? "" }
            if label.isEmpty && (role == kAXButtonRole || role == "AXLink"), let children = values[7] as? [AXUIElement] {
                for child in children.prefix(3) where CACurrentMediaTime() < deadline {
                    AXUIElementSetMessagingTimeout(child, 0.003)
                    if string(child, kAXRoleAttribute) == kAXStaticTextRole, let title = string(child, kAXValueAttribute) {
                        label = title
                        break
                    }
                }
            }
            guard !label.isEmpty else { continue }
            out.append(["label": String(label.prefix(200)), "role": role, "x": center.x, "y": center.y,
                        "width": size.width, "height": size.height, "enabled": values[6] as? Bool ?? true])
        }
        if index < queue.count || CACurrentMediaTime() >= deadline { complete = false }
        return out
    }
}
