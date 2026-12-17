import ADENotchHelperCore
import AppKit
import ApplicationServices

extension CopilotEyes {
    static func isDaexApp(_ app: NSRunningApplication) -> Bool {
        app.processIdentifier == getpid()
            || CopilotWindowMatcher.isDaex(app.bundleIdentifier)
            || CopilotWindowMatcher.isDaex(app.localizedName)
            || CopilotWindowMatcher.isDaex(app.executableURL?.lastPathComponent)
    }

    static func protected(_ app: NSRunningApplication) -> Bool {
        app.processIdentifier == getpid() || forbidden(app.bundleIdentifier) || forbidden(app.localizedName)
            || forbidden(app.executableURL?.lastPathComponent)
    }

    static func forbidden(_ name: String?) -> Bool {
        CopilotWindowMatcher.isForbidden(name)
    }
}

enum CopilotWindows {
    /// Resolve exact app names, never documents, URLs or command lines.
    /// Returns `(code, fields)` where `code == nil` means success.
    static func run(_ action: String, name: String, placement: String?, gate: CopilotGate, epoch: UInt64) -> (code: String?, fields: [String: Any]) {
        let workspace = NSWorkspace.shared
        let wanted = CopilotWindowMatcher.normalize(name)
        guard !wanted.isEmpty else { return ("app_missing", [:]) }
        guard !CopilotEyes.forbidden(wanted) else { return ("app_refused", [:]) }

        let regularApps = workspace.runningApplications.filter { $0.activationPolicy == .regular }
        let runningCandidates: [(app: NSRunningApplication, candidate: CopilotAppCandidate)] = regularApps.map { app in
            var aliases: [String] = []
            if let bundleName = app.bundleURL?.deletingPathExtension().lastPathComponent { aliases.append(bundleName) }
            if let bundle = app.bundleURL.flatMap(Bundle.init(url:)) {
                if let display = bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String { aliases.append(display) }
                if let cfName = bundle.object(forInfoDictionaryKey: "CFBundleName") as? String { aliases.append(cfName) }
            }
            if let path = app.bundleURL?.path {
                aliases.append(FileManager.default.displayName(atPath: path))
            }
            let displayName = app.localizedName ?? app.bundleURL?.deletingPathExtension().lastPathComponent ?? ""
            return (app, CopilotAppCandidate(name: displayName, bundleId: app.bundleIdentifier, pid: app.processIdentifier, aliases: aliases))
        }

        switch CopilotWindowMatcher.match(wanted: name, candidates: runningCandidates.map(\.candidate)) {
        case let .ambiguous(matches):
            return ("app_ambiguous", ["candidates": matches.map(\.payload)])
        case let .unique(matched):
            guard let app = runningCandidates.first(where: { $0.candidate == matched })?.app else {
                return ("app_missing", [:])
            }
            guard !CopilotEyes.protected(app) else { return ("app_refused", [:]) }
            if action == "tile", let placement {
                if let err = tile(app, placement, gate, epoch) { return (err, [:]) }
                return (nil, appFields(app))
            }
            if let err = bringToFront(app, workspace: workspace, gate: gate, epoch: epoch) {
                return (err, [:])
            }
            return (nil, appFields(app))
        case .missing:
            break
        }

        guard action == "open" else { return ("app_missing", [:]) }

        let installed = discoverInstalledApps(wanted: name, workspace: workspace)
        switch CopilotWindowMatcher.match(wanted: name, candidates: installed.map(\.candidate)) {
        case let .ambiguous(matches):
            return ("app_ambiguous", ["candidates": matches.map(\.payload)])
        case .missing:
            return ("app_missing", [:])
        case let .unique(matched):
            guard let chosen = installed.first(where: { $0.candidate == matched }) else {
                return ("app_missing", [:])
            }
            let url = chosen.url
            guard let bundle = Bundle(url: url),
                  let identifier = bundle.bundleIdentifier, let executable = bundle.executableURL,
                  bundle.object(forInfoDictionaryKey: "CFBundlePackageType") as? String == "APPL" else {
                return ("app_missing", [:])
            }
            let identities = [identifier, executable.lastPathComponent, url.lastPathComponent,
                              bundle.object(forInfoDictionaryKey: "CFBundleName") as? String,
                              bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String]
            guard !identities.contains(where: CopilotEyes.forbidden) else { return ("app_refused", [:]) }
            let finished = DispatchSemaphore(value: 0)
            let result = LaunchResult()
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            guard gate.post(epoch: epoch, {
                workspace.openApplication(at: url, configuration: config) { app, error in
                    if error == nil { result.app = app }
                    finished.signal()
                }
            }) else { return ("human_hold_active", [:]) }
            guard finished.wait(timeout: .now() + 10) == .success, let launched = result.app,
                  !CopilotEyes.protected(launched) else { return ("window_failed", [:]) }
            if let err = bringToFront(launched, workspace: workspace, gate: gate, epoch: epoch) {
                return (err, [:])
            }
            return (nil, appFields(launched))
        }
    }

    private static func appFields(_ app: NSRunningApplication) -> [String: Any] {
        var fields: [String: Any] = [
            "pid": app.processIdentifier,
            "owner": app.bundleIdentifier ?? app.localizedName ?? "",
            "app": app.localizedName ?? app.bundleURL?.deletingPathExtension().lastPathComponent ?? "",
        ]
        if let windowId = CopilotEyes.frontmostWindowId(pid: app.processIdentifier) {
            fields["windowId"] = windowId
        }
        return fields
    }

    /// Unminimizes minimized macOS windows, unhides hidden apps, and brings the app forward reliably even from an accessory helper.
    private static func bringToFront(_ app: NSRunningApplication, workspace: NSWorkspace, gate: CopilotGate, epoch: UInt64) -> String? {
        if AXIsProcessTrusted() {
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.25)
            var raw: CFTypeRef?
            if AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &raw) == .success,
               let windows = raw as? [AXUIElement], !windows.isEmpty {
                var hasVisibleWindow = false
                var minimizedWindows: [AXUIElement] = []
                for window in windows.prefix(16) {
                    var minVal: CFTypeRef?
                    let isMin = AXUIElementCopyAttributeValue(window, kAXMinimizedAttribute as CFString, &minVal) == .success
                        && (minVal as? Bool == true)
                    if isMin {
                        minimizedWindows.append(window)
                    } else {
                        hasVisibleWindow = true
                    }
                }
                if !hasVisibleWindow, let firstMinimized = minimizedWindows.first {
                    guard gate.begin(epoch: epoch) else { return "human_hold_active" }
                    AXUIElementSetAttributeValue(firstMinimized, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                    AXUIElementPerformAction(firstMinimized, kAXRaiseAction as CFString)
                } else if let target = CopilotEyes.child(root, kAXFocusedWindowAttribute) ?? CopilotEyes.child(root, kAXMainWindowAttribute) ?? windows.first {
                    AXUIElementPerformAction(target, kAXRaiseAction as CFString)
                }
            }
        }
        var activated = false
        guard gate.post(epoch: epoch, {
            if app.isHidden { app.unhide() }
            activated = app.activate()
        }) else { return "human_hold_active" }
        // From an accessory helper, `openApplication` with `activates = true` also reopens a closed main window and reliably raises the app.
        if (!activated || !app.isActive), let bundleURL = app.bundleURL {
            let finished = DispatchSemaphore(value: 0)
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            let ok = gate.post(epoch: epoch, {
                workspace.openApplication(at: bundleURL, configuration: config) { _, _ in
                    finished.signal()
                }
            })
            guard ok else { return "human_hold_active" }
            _ = finished.wait(timeout: .now() + 3)
            activated = true
        }
        return activated ? nil : "window_failed"
    }

    private struct InstalledApp {
        let url: URL
        let candidate: CopilotAppCandidate
    }

    /// Discovers installed apps via LaunchServices (bundle ID) and standard application directories, matching bundle/localized display names.
    private static func discoverInstalledApps(wanted: String, workspace: NSWorkspace) -> [InstalledApp] {
        let fm = FileManager.default
        var seenPaths = Set<String>()
        var results: [InstalledApp] = []

        func inspectBundle(at rawURL: URL) {
            let url = rawURL.resolvingSymlinksInPath()
            guard url.pathExtension.lowercased() == "app" else { return }
            let canonical = url.standardizedFileURL.path
            guard seenPaths.insert(canonical).inserted else { return }
            guard let bundle = Bundle(url: url),
                  let bundleId = bundle.bundleIdentifier,
                  bundle.object(forInfoDictionaryKey: "CFBundlePackageType") as? String == "APPL" else { return }
            let fileBase = url.deletingPathExtension().lastPathComponent
            let displayName = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let cfName = (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let localized = fm.displayName(atPath: url.path)
            let primaryName = (displayName?.isEmpty == false ? displayName! : nil)
                ?? (cfName?.isEmpty == false ? cfName! : nil)
                ?? fileBase
            var aliases: [String] = [fileBase, localized]
            if let displayName, !displayName.isEmpty { aliases.append(displayName) }
            if let cfName, !cfName.isEmpty { aliases.append(cfName) }
            results.append(InstalledApp(
                url: url,
                candidate: CopilotAppCandidate(name: primaryName, bundleId: bundleId, pid: nil, aliases: aliases)
            ))
        }

        // LaunchServices bundle identifier lookup (e.g. "com.apple.Safari").
        let trimmed = wanted.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("."), let lsURL = workspace.urlForApplication(withBundleIdentifier: trimmed) {
            inspectBundle(at: lsURL)
        }

        let roots = [
            "/Applications",
            "/Applications/Utilities",
            "/System/Applications",
            "/System/Applications/Utilities",
            "/System/Library/CoreServices/Applications",
            NSHomeDirectory() + "/Applications",
            NSHomeDirectory() + "/Applications/Chrome Apps.localized",
        ]
        for root in roots {
            let rootURL = URL(fileURLWithPath: root)
            guard let items = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) else {
                continue
            }
            for item in items {
                if item.pathExtension.lowercased() == "app" {
                    inspectBundle(at: item)
                } else if (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
                    // Check 1-level subdirectories (e.g. /Applications/Setapp, vendor folders)
                    if let nested = try? fm.contentsOfDirectory(at: item, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                        for child in nested where child.pathExtension.lowercased() == "app" {
                            inspectBundle(at: child)
                        }
                    }
                }
            }
        }
        return results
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
