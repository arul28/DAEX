import ADENotchHelperCore
import AppKit
import ApplicationServices

extension CopilotEyes {
    static func protected(_ app: NSRunningApplication) -> Bool {
        app.processIdentifier == getpid() || forbidden(app.bundleIdentifier) || forbidden(app.localizedName)
            || forbidden(app.executableURL?.lastPathComponent)
    }

    static func forbidden(_ name: String?) -> Bool {
        guard let name else { return false }
        let value = name.precomposedStringWithCompatibilityMapping.lowercased()
        return value.range(of: #"^(com\.(ade|daex)\.|(ade|daex)([ ._-]|$))|password|agilebits|bitwarden|keepass|dashlane|lastpass|proton[ .-]?pass|roboform|enpass|keeper|nordpass|keychain|credential|strongbox|safeincloud|securityagent|loginwindow|authkit|localauthentication|coreservicesuiagent|usernotificationcenter|screencaptureui"#, options: .regularExpression) != nil
    }
}

enum CopilotWindows {
    /// Resolve exact app names, never documents, URLs or command lines.
    static func run(_ action: String, name: String, placement: String?, gate: CopilotGate, epoch: UInt64) -> String? {
        let workspace = NSWorkspace.shared
        let wanted = name.lowercased().hasSuffix(".app") ? String(name.dropLast(4)) : name
        guard !CopilotEyes.forbidden(wanted) else { return "app_refused" }
        let running = workspace.runningApplications.filter {
            $0.activationPolicy == .regular && ($0.localizedName?.caseInsensitiveCompare(wanted) == .orderedSame
                || $0.bundleURL?.deletingPathExtension().lastPathComponent.caseInsensitiveCompare(wanted) == .orderedSame)
        }
        guard running.count <= 1 else { return "app_missing" }
        if let app = running.first {
            guard !CopilotEyes.protected(app) else { return "app_refused" }
            if action == "tile", let placement { return tile(app, placement, gate, epoch) }
            var activated = false
            guard gate.post(epoch: epoch, { activated = app.activate(options: []) }) else { return "human_hold_active" }
            return activated ? nil : "window_failed"
        }
        guard action == "open" else { return "app_missing" }
        let roots = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
                     NSHomeDirectory() + "/Applications", NSHomeDirectory() + "/Applications/Chrome Apps.localized"]
        for root in roots {
            let url = URL(fileURLWithPath: root).appendingPathComponent(wanted + ".app").resolvingSymlinksInPath()
            guard url.pathExtension.lowercased() == "app", let bundle = Bundle(url: url),
                  let identifier = bundle.bundleIdentifier, let executable = bundle.executableURL,
                  bundle.object(forInfoDictionaryKey: "CFBundlePackageType") as? String == "APPL" else { continue }
            let identities = [identifier, executable.lastPathComponent, url.lastPathComponent,
                              bundle.object(forInfoDictionaryKey: "CFBundleName") as? String,
                              bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String]
            guard !identities.contains(where: CopilotEyes.forbidden) else { return "app_refused" }
            let finished = DispatchSemaphore(value: 0)
            let result = LaunchResult()
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            guard gate.post(epoch: epoch, {
                workspace.openApplication(at: url, configuration: config) { app, error in
                    if error == nil { result.app = app }
                    finished.signal()
                }
            }) else { return "human_hold_active" }
            guard finished.wait(timeout: .now() + 10) == .success, let launched = result.app,
                  !CopilotEyes.protected(launched) else { return "window_failed" }
            var activated = false
            guard gate.post(epoch: epoch, { activated = launched.activate(options: []) }) else { return "human_hold_active" }
            return activated ? nil : "window_failed"
        }
        return "app_missing"
    }

    private final class LaunchResult: @unchecked Sendable { var app: NSRunningApplication? }

    private static func tile(_ app: NSRunningApplication, _ placement: String, _ gate: CopilotGate, _ epoch: UInt64) -> String? {
        guard AXIsProcessTrusted() else { return "accessibility_required" }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.2)
        guard let window = CopilotEyes.child(root, kAXFocusedWindowAttribute) ?? CopilotEyes.child(root, kAXMainWindowAttribute) else { return "app_missing" }
        var value: CFTypeRef?
        var origin = CGPoint.zero
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &value) == .success,
              let raw = value, CFGetTypeID(raw) == AXValueGetTypeID(),
              AXValueGetValue(raw as! AXValue, .cgPoint, &origin) else { return "window_failed" }
        let area: CGRect? = DispatchQueue.main.sync {
            let allowed = CopilotDisplays.all()
            for screen in NSScreen.screens {
                guard let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value,
                      allowed.contains(id), CGDisplayBounds(id).contains(origin) else { continue }
                let frame = screen.visibleFrame
                return CGRect(x: frame.minX, y: CGDisplayBounds(CGMainDisplayID()).height - frame.maxY, width: frame.width, height: frame.height)
            }
            return nil
        }
        guard let work = area else { return "off_screen" }
        var size = CGSize(width: placement == "full" ? work.width : floor(work.width / 2),
                          height: placement.contains("-") ? floor(work.height / 2) : work.height)
        var point = CGPoint(x: placement.hasSuffix("right") ? work.maxX - size.width : work.minX,
                            y: placement.hasPrefix("bottom") ? work.maxY - size.height : work.minY)
        guard let pos = AXValueCreate(.cgPoint, &point), let extent = AXValueCreate(.cgSize, &size) else { return "window_failed" }
        for (key, item) in [(kAXSizeAttribute, extent), (kAXPositionAttribute, pos)] {
            guard gate.begin(epoch: epoch) else { return "human_hold_active" }
            if AXUIElementSetAttributeValue(window, key as CFString, item) != .success { return "window_failed" }
        }
        return nil
    }
}
