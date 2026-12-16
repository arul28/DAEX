import ADENotchHelperCore
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// What the co-pilot may know about the person's screen: a picture without
/// DAEX's own drawings, and the control under one point.
enum CopilotEyes {
    /// A PNG of one display, without any window of this process.
    static func look(displayId: UInt32?, maxSide: Int, path: String) async -> Result<[String: Any], CopilotEyesError> {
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
        let configuration = SCStreamConfiguration()
        let scale = min(1, Double(maxSide) / Double(max(display.width, display.height)))
        configuration.width = max(1, Int((Double(display.width) * scale).rounded()))
        configuration.height = max(1, Int((Double(display.height) * scale).rounded()))
        configuration.showsCursor = false
        let filter = SCContentFilter(display: display, excludingWindows: own)
        guard let image = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration),
              write(image, to: path)
        else { return .failure(.code("capture_failed")) }
        let bounds = CGDisplayBounds(wanted)
        return .success([
            "displayId": wanted, "imageWidth": image.width, "imageHeight": image.height,
            "x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height,
        ])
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
        var element: AXUIElement?
        if let point {
            AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element)
        } else if let app = NSWorkspace.shared.frontmostApplication {
            fields["owner"] = app.bundleIdentifier ?? app.localizedName ?? ""
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.3)
            element = child(root, kAXFocusedUIElementAttribute)
            if let window = child(root, kAXFocusedWindowAttribute), let button = child(window, kAXDefaultButtonAttribute) {
                fields["defaultButton"] = name(button)
            }
        }
        if let point, fields["owner"] == nil { fields["owner"] = owner(at: point) ?? "" }
        guard let element else { return fields }
        var pid: pid_t = 0
        AXUIElementGetPid(element, &pid)
        if point != nil, let app = NSRunningApplication(processIdentifier: pid), pid != getpid() {
            fields["owner"] = app.bundleIdentifier ?? app.localizedName ?? ""
        }
        fields["role"] = string(element, kAXRoleAttribute) ?? ""
        fields["subrole"] = string(element, kAXSubroleAttribute) ?? ""
        // A web button often gives its name to a child or a parent.
        var node: AXUIElement? = element
        var label = ""
        for _ in 0..<4 where label.isEmpty {
            guard let current = node, string(current, kAXRoleAttribute) != kAXWindowRole else { break }
            label = name(current)
            node = child(current, kAXParentAttribute)
        }
        fields["label"] = String(label.prefix(200))
        return fields
    }

    /// The app that owns the topmost window at a point. The window list needs
    /// no accessibility grant.
    private static func owner(at point: CGPoint) -> String? {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for entry in list {
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  (entry[kCGWindowLayer as String] as? Int) == 0,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.contains(point)
            else { continue }
            let app = NSRunningApplication(processIdentifier: pid)
            return app?.bundleIdentifier ?? app?.localizedName
        }
        return nil
    }

    private static func name(_ element: AXUIElement) -> String {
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

    private static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let text = value as? String else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func child(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }
}

enum CopilotEyesError: Error {
    case code(String)
}
