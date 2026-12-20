import ADENotchHelperCore
import AppKit
import ApplicationServices
import Carbon.HIToolbox

extension ScreenControlEyes {
    static func protected(_ app: NSRunningApplication) -> Bool {
        app.processIdentifier == getpid() || forbidden(app.bundleIdentifier) || forbidden(app.localizedName)
            || forbidden(app.executableURL?.lastPathComponent)
    }

    static func forbidden(_ name: String?) -> Bool {
        ScreenControlWindowMatcher.isForbidden(name)
    }

    /// One window by its Quartz window number, on screen or not (minimized, another Space).
    static func cgWindow(_ windowId: UInt32) -> (pid: pid_t, rect: CGRect, title: String, layer: Int, onScreen: Bool)? {
        guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]] else { return nil }
        for entry in list {
            guard (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowId,
                  let pid = entry[kCGWindowOwnerPID as String] as? pid_t,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary) else { continue }
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let layer = entry[kCGWindowLayer as String] as? Int ?? 0
            let onScreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
            return (pid, rect, title, layer, onScreen)
        }
        return nil
    }

    /// The app's on-screen, regular (layer-0, at least 80x80) windows, front to back.
    static func visibleWindowIds(pid: pid_t) -> [(id: UInt32, rect: CGRect)] {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var out: [(id: UInt32, rect: CGRect)] = []
        for entry in list {
            guard let entryPid = entry[kCGWindowOwnerPID as String] as? pid_t, entryPid == pid,
                  (entry[kCGWindowLayer as String] as? Int) == 0,
                  let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary),
                  rect.width >= 80, rect.height >= 80 else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.05 else { continue }
            out.append((wid, rect))
        }
        return out
    }
}

/// App windows: open, focus, tile, minimize, leave full screen, new window, close and quit. Every op names an
/// exact app (never a document, URL or command line), may name an exact window by its Quartz `windowId`, and
/// reports success only after it saw the result on screen.
enum ScreenControlWindows {
    /// Posts one tagged key chord to `expectedPid` through the gate, after checking it has the keyboard.
    /// Nil on success, else the refusal's code.
    typealias Chord = (_ key: UInt16, _ flags: CGEventFlags, _ expectedPid: pid_t) -> String?

    private static let titlesForNewWindow = ["New Window", "New Browser Window", "New Finder Window", "New Document", "New Note", "New"]

    /// Returns `(code, fields)` where `code == nil` means success.
    static func run(
        _ action: String,
        name: String?,
        placement: String?,
        windowId: UInt32?,
        gate: ScreenControlGate,
        epoch: UInt64,
        chord: Chord
    ) -> (code: String?, fields: [String: Any]) {
        let workspace = NSWorkspace.shared
        let rawName = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        // An exact window alone: its owner must still be an ordinary app DAEX may touch.
        if rawName.isEmpty {
            guard let windowId else { return ("app_missing", [:]) }
            guard let info = ScreenControlEyes.cgWindow(windowId), info.layer == 0,
                  let app = NSRunningApplication(processIdentifier: info.pid), !app.isTerminated else { return ("window_missing", [:]) }
            guard app.activationPolicy == .regular, !ScreenControlEyes.protected(app),
                  !ScreenControlEyes.isOverlayWindowTitle(info.title) else { return ("app_refused", [:]) }
            return perform(action, app: app, placement: placement, windowId: windowId, workspace: workspace, gate: gate, epoch: epoch, chord: chord)
        }

        let wanted = ScreenControlWindowMatcher.normalize(rawName)
        guard !wanted.isEmpty else { return ("app_missing", [:]) }
        guard !ScreenControlEyes.forbidden(wanted) else { return ("app_refused", [:]) }

        let regularApps = workspace.runningApplications.filter { $0.activationPolicy == .regular }
        let runningCandidates: [(app: NSRunningApplication, candidate: ScreenControlAppCandidate)] = regularApps.map { app in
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
            return (app, ScreenControlAppCandidate(name: displayName, bundleId: app.bundleIdentifier, pid: app.processIdentifier, aliases: aliases))
        }
        let windowOwner = windowId.flatMap(ScreenControlEyes.cgWindow)
        let canLaunch = (action == "open" || action == "new_window") && windowId == nil

        func launchInstalled(_ chosen: InstalledApp) -> (code: String?, fields: [String: Any]) {
            let url = chosen.url
            guard let bundle = Bundle(url: url),
                  let identifier = bundle.bundleIdentifier, let executable = bundle.executableURL,
                  bundle.object(forInfoDictionaryKey: "CFBundlePackageType") as? String == "APPL" else {
                return ("app_missing", [:])
            }
            let identities = [identifier, executable.lastPathComponent, url.lastPathComponent,
                              bundle.object(forInfoDictionaryKey: "CFBundleName") as? String,
                              bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String]
            guard !identities.contains(where: ScreenControlEyes.forbidden) else { return ("app_refused", [:]) }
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
                  !ScreenControlEyes.protected(launched) else { return ("window_failed", [:]) }
            // A fresh launch is only done once a window is on screen and frontmost; some apps start with none and need one made.
            switch waitForVisibleWindow(pid: launched.processIdentifier, seconds: 3.0, gate: gate, epoch: epoch) {
            case .held: return ("human_hold_active", [:])
            case let .found(id, _):
                var diag = RaiseDiagnostics()
                guard activate(launched, gate: gate, epoch: epoch, axFrontmostErr: &diag.axFrontmostErr) else {
                    return ("human_hold_active", [:])
                }
                switch verifyFrontmostOrOpen(launched, workspace: workspace, gate: gate, epoch: epoch, diagnostics: &diag) {
                case nil: return ("human_hold_active", [:])
                case false?:
                    return ("window_failed", focusFailureDiagnostics(app: launched, targetWindow: nil, targetWid: id, diagnostics: diag))
                case true?: break
                }
                if let placement {
                    return tile(launched, placement, windowId: id, gate: gate, epoch: epoch)
                }
                return (nil, windowFields(launched, windowId: id))
            case .timeout:
                let made = makeWindowAndWait(launched, excluding: [], seconds: 1.4, gate: gate, epoch: epoch, chord: chord)
                if made.code == nil, let placement, let id = made.fields["windowId"] as? UInt32 {
                    return tile(launched, placement, windowId: id, gate: gate, epoch: epoch)
                }
                return made
            }
        }

        func runOnRunning(_ app: NSRunningApplication) -> (code: String?, fields: [String: Any]) {
            guard !ScreenControlEyes.protected(app) else { return ("app_refused", [:]) }
            if windowId != nil {
                guard let owner = windowOwner, owner.layer == 0 else { return ("window_missing", [:]) }
                guard owner.pid == app.processIdentifier else { return ("window_missing", ["reason": "window_of_another_app"]) }
                guard !ScreenControlEyes.isOverlayWindowTitle(owner.title) else { return ("app_refused", [:]) }
            }
            return perform(action, app: app, placement: placement, windowId: windowId, workspace: workspace, gate: gate, epoch: epoch, chord: chord)
        }

        // Resolution order:
        // 1. Known Apple bundle ID (e.g. "Safari" -> com.apple.Safari): exact running match first, else
        //    installed Cryptex/System bundle — NEVER fuzzily hijack a running lookalike (e.g. Safari Tech Preview).
        if let knownBid = ScreenControlWindowMatcher.knownAppleBundleId(for: rawName) {
            let exactRunning = runningCandidates.filter { $0.app.bundleIdentifier?.lowercased() == knownBid.lowercased() }
            if exactRunning.count == 1 {
                return runOnRunning(exactRunning[0].app)
            }
            if exactRunning.count > 1 {
                if let owner = windowOwner, let pick = exactRunning.first(where: { $0.app.processIdentifier == owner.pid }) {
                    return runOnRunning(pick.app)
                }
                return ("app_ambiguous", ["candidates": exactRunning.map(\.candidate.payload)])
            }
            guard action == "open" || action == "new_window" else {
                let suggestions = ScreenControlWindowMatcher.suggest(wanted: rawName, candidates: runningCandidates.map(\.candidate), limit: 6)
                return ("app_missing", suggestions.isEmpty ? [:] : ["suggestions": suggestions.map(\.payload)])
            }
            if windowId != nil { return ("window_missing", [:]) }
            let installed = discoverInstalledApps(wanted: rawName, workspace: workspace)
            if let chosen = installed.first(where: { $0.candidate.bundleId?.lowercased() == knownBid.lowercased() }) {
                return launchInstalled(chosen)
            }
            switch ScreenControlWindowMatcher.matchExact(wanted: rawName, candidates: installed.map(\.candidate)) {
            case let .unique(matched):
                if let chosen = installed.first(where: { $0.candidate == matched }) { return launchInstalled(chosen) }
            case let .ambiguous(matches):
                return ("app_ambiguous", ["candidates": matches.map(\.payload)])
            case .missing:
                break
            }
            let allCandidates = runningCandidates.map(\.candidate) + installed.map(\.candidate)
            let suggestions = ScreenControlWindowMatcher.suggest(wanted: rawName, candidates: allCandidates, limit: 6)
            return ("app_missing", suggestions.isEmpty ? [:] : ["suggestions": suggestions.map(\.payload)])
        }

        // 2. Exact match on running apps (name, alias, or bundleId).
        switch ScreenControlWindowMatcher.matchExact(wanted: rawName, candidates: runningCandidates.map(\.candidate)) {
        case let .ambiguous(matches):
            if let owner = windowOwner, let pick = matches.first(where: { $0.pid == owner.pid }),
               let app = runningCandidates.first(where: { $0.candidate == pick })?.app {
                return runOnRunning(app)
            }
            return ("app_ambiguous", ["candidates": matches.map(\.payload)])
        case let .unique(matched):
            guard let app = runningCandidates.first(where: { $0.candidate == matched })?.app else { return ("app_missing", [:]) }
            return runOnRunning(app)
        case .missing:
            break
        }

        // 3. For launchable actions, check exact installed .app name/bundle match BEFORE fuzzy substring
        //    matching on running apps so cold-quit apps resolve cleanly instead of hitting a running prefix lookalike.
        var cachedInstalled: [InstalledApp]?
        if canLaunch {
            let installed = discoverInstalledApps(wanted: rawName, workspace: workspace)
            cachedInstalled = installed
            switch ScreenControlWindowMatcher.matchExact(wanted: rawName, candidates: installed.map(\.candidate)) {
            case let .unique(matched):
                guard let chosen = installed.first(where: { $0.candidate == matched }) else { return ("app_missing", [:]) }
                return launchInstalled(chosen)
            case let .ambiguous(matches):
                return ("app_ambiguous", ["candidates": matches.map(\.payload)])
            case .missing:
                break
            }
        }

        // 4. Fuzzy match on running apps (e.g. "Chrome" -> running "Google Chrome").
        switch ScreenControlWindowMatcher.match(wanted: rawName, candidates: runningCandidates.map(\.candidate)) {
        case let .ambiguous(matches):
            if let owner = windowOwner, let pick = matches.first(where: { $0.pid == owner.pid }),
               let app = runningCandidates.first(where: { $0.candidate == pick })?.app {
                return runOnRunning(app)
            }
            return ("app_ambiguous", ["candidates": matches.map(\.payload)])
        case let .unique(matched):
            guard let app = runningCandidates.first(where: { $0.candidate == matched })?.app else { return ("app_missing", [:]) }
            return runOnRunning(app)
        case .missing:
            break
        }

        guard action == "open" || action == "new_window" else {
            let suggestions = ScreenControlWindowMatcher.suggest(wanted: rawName, candidates: runningCandidates.map(\.candidate), limit: 6)
            return ("app_missing", suggestions.isEmpty ? [:] : ["suggestions": suggestions.map(\.payload)])
        }
        // A window of an app that is not running cannot exist any more.
        if windowId != nil { return ("window_missing", [:]) }

        // 5. Fuzzy match on installed apps.
        let installed = cachedInstalled ?? discoverInstalledApps(wanted: rawName, workspace: workspace)
        switch ScreenControlWindowMatcher.match(wanted: rawName, candidates: installed.map(\.candidate)) {
        case let .ambiguous(matches):
            return ("app_ambiguous", ["candidates": matches.map(\.payload)])
        case .missing:
            let allCandidates = runningCandidates.map(\.candidate) + installed.map(\.candidate)
            let suggestions = ScreenControlWindowMatcher.suggest(wanted: rawName, candidates: allCandidates, limit: 6)
            return ("app_missing", suggestions.isEmpty ? [:] : ["suggestions": suggestions.map(\.payload)])
        case let .unique(matched):
            guard let chosen = installed.first(where: { $0.candidate == matched }) else {
                return ("app_missing", [:])
            }
            return launchInstalled(chosen)
        }
    }

    // MARK: Dispatch on a running app

    private static func perform(
        _ action: String,
        app: NSRunningApplication,
        placement: String?,
        windowId: UInt32?,
        workspace: NSWorkspace,
        gate: ScreenControlGate,
        epoch: UInt64,
        chord: Chord
    ) -> (code: String?, fields: [String: Any]) {
        switch action {
        case "quit":
            return quit(app, gate: gate, epoch: epoch)
        case "new_window":
            return newWindow(app, placement: placement, gate: gate, epoch: epoch, chord: chord)
        case "open", "focus":
            if let windowId {
                let res = focusWindow(app, windowId: windowId, gate: gate, epoch: epoch)
                if res.code == nil, let placement {
                    return tile(app, placement, windowId: windowId, gate: gate, epoch: epoch)
                }
                return res
            }
            let res = ensureWindow(app, workspace: workspace, createIfNone: action == "open", gate: gate, epoch: epoch, chord: chord)
            if res.code == nil, let placement, let id = res.fields["windowId"] as? UInt32 {
                return tile(app, placement, windowId: id, gate: gate, epoch: epoch)
            }
            return res
        case "tile":
            guard let placement else { return ("window_failed", [:]) }
            return tile(app, placement, windowId: windowId, gate: gate, epoch: epoch)
        case "minimize":
            return minimize(app, windowId: windowId, gate: gate, epoch: epoch)
        case "unfullscreen":
            guard AXIsProcessTrusted() else { return ("accessibility_required", [:]) }
            guard let (_, window) = resolveOrActivate(app, windowId: windowId, gate: gate, epoch: epoch) else {
                return (windowId == nil ? "app_missing" : "window_missing", [:])
            }
            if let err = exitFullScreenIfNeeded(window, gate: gate, epoch: epoch) { return (err, [:]) }
            return (nil, windowFields(app, window: window, windowId: windowId))
        case "close":
            return close(app, windowId: windowId, gate: gate, epoch: epoch, chord: chord)
        default:
            return ("invalid_command", [:])
        }
    }

    // MARK: Fields

    /// `{ pid, owner, app, windowId, x, y, width, height, region }` for the window the op ended on.
    private static func windowFields(_ app: NSRunningApplication, window: AXUIElement? = nil, windowId: UInt32? = nil) -> [String: Any] {
        var fields: [String: Any] = [
            "pid": app.processIdentifier,
            "owner": app.bundleIdentifier ?? app.localizedName ?? "",
            "app": app.localizedName ?? app.bundleURL?.deletingPathExtension().lastPathComponent ?? "",
        ]
        let axRect = window.flatMap(ScreenControlEyes.axFrame)
        var id = windowId
        if id == nil, let axRect {
            id = ScreenControlEyes.visibleWindowIds(pid: app.processIdentifier)
                .min(by: { ScreenControlEyes.frameDistance($0.rect, axRect) < ScreenControlEyes.frameDistance($1.rect, axRect) })
                .flatMap { ScreenControlEyes.frameDistance($0.rect, axRect) <= 16 ? $0.id : nil }
        }
        if id == nil { id = ScreenControlEyes.focusedWindowId(for: app) }
        guard let id else { return fields }
        fields["windowId"] = id
        if let rect = axRect ?? ScreenControlEyes.cgWindow(id)?.rect {
            fields["x"] = rect.minX
            fields["y"] = rect.minY
            fields["width"] = rect.width
            fields["height"] = rect.height
            let center = CGPoint(x: rect.midX, y: rect.midY)
            let displays = ScreenControlDisplays.all()
            if let display = displays.first(where: { CGDisplayBounds($0).contains(center) }) ?? displays.first(where: { CGDisplayIsMain($0) != 0 }) {
                fields["region"] = ScreenControlGeometry.windowRegion(rect, display: CGDisplayBounds(display))
                fields["displayId"] = display
            }
        }
        return fields
    }

    // MARK: AX windows

    private static func axWindows(_ root: AXUIElement) -> [AXUIElement] {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &raw) == .success,
              let windows = raw as? [AXUIElement] else { return [] }
        return Array(windows.prefix(32))
    }

    private static func isMinimized(_ window: AXUIElement) -> Bool {
        var val: CFTypeRef?
        return AXUIElementCopyAttributeValue(window, kAXMinimizedAttribute as CFString, &val) == .success && (val as? Bool == true)
    }

    private static func isUsable(_ window: AXUIElement) -> Bool {
        guard !isMinimized(window), let frame = ScreenControlEyes.axFrame(window) else { return false }
        return frame.width >= 80 && frame.height >= 80
    }

    /// The exact AX window for `windowId` (public API only): its Quartz frame and title matched against the
    /// app's `AXWindows` by closest frame (within 16 points, ties broken by exact title), so two side-by-side
    /// windows of one app never get confused. Without a `windowId`: the focused, main, or first usable window.
    static func resolveAXWindow(for app: NSRunningApplication, windowId: UInt32?) -> (root: AXUIElement, window: AXUIElement)? {
        guard AXIsProcessTrusted() else { return nil }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.35)
        let windows = axWindows(root)
        guard let windowId else {
            if let win = ScreenControlEyes.child(root, kAXFocusedWindowAttribute) ?? ScreenControlEyes.child(root, kAXMainWindowAttribute) {
                return (root, win)
            }
            if let usable = windows.first(where: isUsable) ?? windows.first { return (root, usable) }
            return nil
        }
        guard let info = ScreenControlEyes.cgWindow(windowId), info.pid == app.processIdentifier else { return nil }
        let scored: [(window: AXUIElement, distance: CGFloat, title: String)] = windows.compactMap { window in
            guard let frame = ScreenControlEyes.axFrame(window) else { return nil }
            return (window, ScreenControlEyes.frameDistance(frame, info.rect), ScreenControlEyes.string(window, kAXTitleAttribute) ?? "")
        }
        let near = scored.filter { $0.distance <= 16 }
        if !near.isEmpty {
            let titled = info.title.isEmpty ? [] : near.filter { $0.title == info.title }
            let pool = titled.isEmpty ? near : titled
            if let best = pool.min(by: { $0.distance < $1.distance }) { return (root, best.window) }
        }
        // A window that moved since the list was read: a unique exact title still names it.
        if !info.title.isEmpty {
            let titled = scored.filter { $0.title == info.title }
            if titled.count == 1 { return (root, titled[0].window) }
        }
        return nil
    }

    /// Resolves the target window, bringing a windowless-looking app forward once (AX lists nothing for a hidden app).
    private static func resolveOrActivate(_ app: NSRunningApplication, windowId: UInt32?, gate: ScreenControlGate, epoch: UInt64) -> (root: AXUIElement, window: AXUIElement)? {
        if let pair = resolveAXWindow(for: app, windowId: windowId) { return pair }
        guard activate(app, gate: gate, epoch: epoch) else { return nil }
        usleep(180_000)
        return resolveAXWindow(for: app, windowId: windowId)
    }

    // MARK: Waiting

    private enum Poll {
        case found(UInt32, CGRect)
        case timeout
        case held
    }

    /// Polls every 50 ms until a visible window of `pid` not in `excluding` is on screen. Stops at once on a takeover.
    private static func waitForVisibleWindow(pid: pid_t, excluding: Set<UInt32> = [], seconds: Double, gate: ScreenControlGate, epoch: UInt64) -> Poll {
        let deadline = Date().addingTimeInterval(seconds)
        repeat {
            if let hit = ScreenControlEyes.visibleWindowIds(pid: pid).first(where: { !excluding.contains($0.id) }) {
                return .found(hit.id, hit.rect)
            }
            guard gate.begin(epoch: epoch) else { return .held }
            usleep(50_000)
        } while Date() < deadline
        return .timeout
    }

    /// Polls `condition` every 40 ms. Nil when a person took over.
    private static func waitUntil(seconds: Double, gate: ScreenControlGate, epoch: UInt64, _ condition: () -> Bool) -> Bool? {
        let deadline = Date().addingTimeInterval(seconds)
        repeat {
            if condition() { return true }
            guard gate.begin(epoch: epoch) else { return nil }
            usleep(40_000)
        } while Date() < deadline
        return condition()
    }

    // MARK: Activation

    private struct RaiseDiagnostics {
        var axFrontmostErr: Int32 = AXError.success.rawValue
        var axRaiseErr: Int32 = AXError.success.rawValue
    }

    /// Unhides and activates the app through the gate without holding the gate lock during AX IPC.
    /// False only on a takeover.
    private static func activate(_ app: NSRunningApplication, gate: ScreenControlGate, epoch: UInt64) -> Bool {
        var ignored: Int32 = AXError.success.rawValue
        return activate(app, gate: gate, epoch: epoch, axFrontmostErr: &ignored)
    }

    private static func activate(_ app: NSRunningApplication, gate: ScreenControlGate, epoch: UInt64, axFrontmostErr: inout Int32) -> Bool {
        guard gate.post(epoch: epoch, {
            if app.isHidden { app.unhide() }
            _ = app.activate(options: .activateAllWindows)
        }) else { return false }
        if AXIsProcessTrusted() {
            // Never run blocking AX IPC inside `gate.post`'s lock; admit with `gate.begin` instead.
            guard gate.begin(epoch: epoch) else { return false }
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.25)
            axFrontmostErr = AXUIElementSetAttributeValue(root, kAXFrontmostAttribute as CFString, kCFBooleanTrue).rawValue
        }
        return true
    }

    /// Unminimizes, makes main and raises one exact window, then activates its app so that window has the keyboard.
    private static func raise(_ app: NSRunningApplication, _ window: AXUIElement, gate: ScreenControlGate, epoch: UInt64) -> Bool {
        var ignored = RaiseDiagnostics()
        return raise(app, window, gate: gate, epoch: epoch, diagnostics: &ignored)
    }

    private static func raise(
        _ app: NSRunningApplication,
        _ window: AXUIElement,
        gate: ScreenControlGate,
        epoch: UInt64,
        diagnostics: inout RaiseDiagnostics
    ) -> Bool {
        guard gate.begin(epoch: epoch) else { return false }
        if isMinimized(window) {
            _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        let firstRaiseErr = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        diagnostics.axRaiseErr = firstRaiseErr.rawValue
        guard activate(app, gate: gate, epoch: epoch, axFrontmostErr: &diagnostics.axFrontmostErr) else { return false }
        usleep(40_000)
        guard gate.begin(epoch: epoch) else { return false }
        // Activation can bring another window of the same app forward: raise the target once more after it.
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        let secondRaiseErr = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        diagnostics.axRaiseErr = secondRaiseErr.rawValue
        return true
    }

    /// True once the app is frontmost and its unified focused window matches `windowId` (or `window` when no `windowId`).
    private static func isFront(_ app: NSRunningApplication, _ window: AXUIElement, root: AXUIElement, windowId: UInt32?) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { return false }
        if let windowId {
            return ScreenControlEyes.focusedWindowId(for: app) == windowId
        }
        guard let target = ScreenControlEyes.axFrame(window) else { return false }
        for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            if let current = ScreenControlEyes.child(root, attribute), CFEqual(current, window) { return true }
            if let current = ScreenControlEyes.child(root, attribute), let frame = ScreenControlEyes.axFrame(current),
               ScreenControlEyes.frameDistance(frame, target) <= 4 { return true }
        }
        return false
    }

    /// Verifies that `app` is frontmost, falling back once to `NSWorkspace.openApplication` if cooperative activation
    /// did not bring it to front. Returns `nil` on human takeover, `true` if frontmost, `false` otherwise.
    private static func verifyFrontmostOrOpen(
        _ app: NSRunningApplication,
        workspace: NSWorkspace,
        gate: ScreenControlGate,
        epoch: UInt64,
        diagnostics: inout RaiseDiagnostics
    ) -> Bool? {
        let pid = app.processIdentifier
        switch waitUntil(seconds: 0.35, gate: gate, epoch: epoch, { workspace.frontmostApplication?.processIdentifier == pid }) {
        case nil: return nil
        case true?: return true
        case false?: break
        }
        if let bundleURL = app.bundleURL {
            let done = DispatchSemaphore(value: 0)
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            guard gate.post(epoch: epoch, {
                workspace.openApplication(at: bundleURL, configuration: cfg) { _, _ in done.signal() }
            }) else { return nil }
            _ = done.wait(timeout: .now() + 1.2)
        }
        guard activate(app, gate: gate, epoch: epoch, axFrontmostErr: &diagnostics.axFrontmostErr) else { return nil }
        return waitUntil(seconds: 0.6, gate: gate, epoch: epoch) {
            workspace.frontmostApplication?.processIdentifier == pid
        }
    }

    private static func focusFailureDiagnostics(
        app: NSRunningApplication,
        targetWindow: AXUIElement?,
        targetWid: UInt32?,
        diagnostics: RaiseDiagnostics
    ) -> [String: Any] {
        let front = NSWorkspace.shared.frontmostApplication
        let frontPid = front?.processIdentifier ?? 0
        let frontApp = front?.localizedName ?? front?.bundleIdentifier ?? ""
        let frontWid = front.flatMap(ScreenControlEyes.focusedWindowId(for:))
        let visibleWids = ScreenControlEyes.visibleWindowIds(pid: app.processIdentifier).map(\.id)
        let reason: String
        if frontPid != app.processIdentifier {
            reason = "activation_denied"
        } else if let targetWindow, ScreenControlEyes.axFrame(targetWindow) == nil {
            reason = "ax_frame_unavailable"
        } else if let targetWid, let frontWid, frontWid != targetWid {
            reason = "wrong_sibling_window"
        } else if targetWid != nil && frontWid == nil {
            reason = "ax_frame_unavailable"
        } else {
            reason = "focus_not_confirmed"
        }
        var fields: [String: Any] = [
            "frontPid": frontPid,
            "frontApp": frontApp,
            "targetPid": app.processIdentifier,
            "reason": reason,
            "visibleWids": visibleWids,
            "axFrontmostErr": diagnostics.axFrontmostErr,
            "axRaiseErr": diagnostics.axRaiseErr,
        ]
        if let frontWid { fields["frontWid"] = frontWid }
        if let targetWid { fields["targetWid"] = targetWid }
        return fields
    }

    // MARK: open / focus

    /// Focuses one exact window and verifies it is the app's front window before reporting success.
    private static func focusWindow(_ app: NSRunningApplication, windowId: UInt32, gate: ScreenControlGate, epoch: UInt64) -> (code: String?, fields: [String: Any]) {
        guard AXIsProcessTrusted() else { return ("accessibility_required", [:]) }
        var diag = RaiseDiagnostics()
        guard var pair = resolveOrActivate(app, windowId: windowId, gate: gate, epoch: epoch) else {
            // Attached modal sheets (e.g. NSSavePanel) appear in CGWindowList/look.windows at layer 0
            // without being top-level entries in kAXWindowsAttribute: activating their owning app focuses them.
            if let info = ScreenControlEyes.cgWindow(windowId), info.onScreen, info.layer == 0, info.pid == app.processIdentifier {
                guard activate(app, gate: gate, epoch: epoch, axFrontmostErr: &diag.axFrontmostErr) else {
                    return ("human_hold_active", [:])
                }
                switch verifyFrontmostOrOpen(app, workspace: NSWorkspace.shared, gate: gate, epoch: epoch, diagnostics: &diag) {
                case nil: return ("human_hold_active", [:])
                case true?: return (nil, windowFields(app, windowId: windowId))
                case false?: return ("window_failed", focusFailureDiagnostics(app: app, targetWindow: nil, targetWid: windowId, diagnostics: diag))
                }
            }
            return ("window_missing", [:])
        }
        for attempt in 0..<2 {
            if attempt == 1 {
                if let bundleURL = app.bundleURL {
                    // If cooperative/AX activation did not pull focus from another Space or Electron app,
                    // invoke NSWorkspace.openApplication to force WindowServer activation before raising.
                    let done = DispatchSemaphore(value: 0)
                    let cfg = NSWorkspace.OpenConfiguration()
                    cfg.activates = true
                    guard gate.post(epoch: epoch, {
                        NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg) { _, _ in
                            done.signal()
                        }
                    }) else { return ("human_hold_active", [:]) }
                    _ = done.wait(timeout: .now() + 0.8)
                }
                // Re-resolve a fresh AX window handle after openApplication instead of reusing a possibly stale one.
                if let fresh = resolveAXWindow(for: app, windowId: windowId) {
                    pair = fresh
                }
            }
            guard raise(app, pair.window, gate: gate, epoch: epoch, diagnostics: &diag) else { return ("human_hold_active", [:]) }
            switch waitUntil(seconds: attempt == 0 ? 0.5 : 0.8, gate: gate, epoch: epoch, { isFront(app, pair.window, root: pair.root, windowId: windowId) }) {
            case nil: return ("human_hold_active", [:])
            case true?: return (nil, windowFields(app, window: pair.window, windowId: windowId))
            case false?: continue
            }
        }
        return ("window_failed", focusFailureDiagnostics(app: app, targetWindow: pair.window, targetWid: windowId, diagnostics: diag))
    }

    /// Brings a running app forward with a real window on screen. A running app with no window at all
    /// (its last window closed: Safari, Finder, Notes) gets a macOS reopen, and for `open` a new window if
    /// the reopen made none. Success means a window is visible AND the app is frontmost.
    private static func ensureWindow(
        _ app: NSRunningApplication,
        workspace: NSWorkspace,
        createIfNone: Bool,
        gate: ScreenControlGate,
        epoch: UInt64,
        chord: Chord
    ) -> (code: String?, fields: [String: Any]) {
        let pid = app.processIdentifier
        var diag = RaiseDiagnostics()
        if AXIsProcessTrusted() {
            let root = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(root, 0.35)
            let windows = axWindows(root)
            let usable = windows.filter(isUsable)
            let minimized = windows.filter(isMinimized)
            let target: AXUIElement? = usable.isEmpty
                ? minimized.first
                : [ScreenControlEyes.child(root, kAXFocusedWindowAttribute), ScreenControlEyes.child(root, kAXMainWindowAttribute)]
                    .compactMap { $0 }.first(where: isUsable) ?? usable.first
            if let target {
                guard raise(app, target, gate: gate, epoch: epoch, diagnostics: &diag) else { return ("human_hold_active", [:]) }
                switch waitForVisibleWindow(pid: pid, seconds: minimized.first.map { CFEqual($0, target) } == true ? 0.9 : 0.5, gate: gate, epoch: epoch) {
                case .held: return ("human_hold_active", [:])
                case let .found(id, _):
                    switch verifyFrontmostOrOpen(app, workspace: workspace, gate: gate, epoch: epoch, diagnostics: &diag) {
                    case nil: return ("human_hold_active", [:])
                    case true?: return (nil, windowFields(app, window: target))
                    case false?:
                        return ("window_failed", focusFailureDiagnostics(app: app, targetWindow: target, targetWid: id, diagnostics: diag))
                    }
                case .timeout: break // e.g. a window on another Space that did not come over: reopen below
                }
            }
        } else if let firstVisible = ScreenControlEyes.visibleWindowIds(pid: pid).first {
            guard activate(app, gate: gate, epoch: epoch, axFrontmostErr: &diag.axFrontmostErr) else { return ("human_hold_active", [:]) }
            switch verifyFrontmostOrOpen(app, workspace: workspace, gate: gate, epoch: epoch, diagnostics: &diag) {
            case nil: return ("human_hold_active", [:])
            case true?: return (nil, windowFields(app, windowId: firstVisible.id))
            case false?:
                return ("window_failed", focusFailureDiagnostics(app: app, targetWindow: nil, targetWid: firstVisible.id, diagnostics: diag))
            }
        }

        // No window at all. Activation alone reports success while only the menu bar shows: always ask for a reopen,
        // which is what a click on the Dock icon does (the app makes its default window).
        guard activate(app, gate: gate, epoch: epoch, axFrontmostErr: &diag.axFrontmostErr) else { return ("human_hold_active", [:]) }
        if let bundleURL = app.bundleURL {
            let finished = DispatchSemaphore(value: 0)
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            guard gate.post(epoch: epoch, {
                workspace.openApplication(at: bundleURL, configuration: config) { _, _ in finished.signal() }
            }) else { return ("human_hold_active", [:]) }
            _ = finished.wait(timeout: .now() + 3)
        }
        switch waitForVisibleWindow(pid: pid, seconds: 0.65, gate: gate, epoch: epoch) {
        case .held: return ("human_hold_active", [:])
        case let .found(id, _):
            guard activate(app, gate: gate, epoch: epoch, axFrontmostErr: &diag.axFrontmostErr) else { return ("human_hold_active", [:]) }
            switch waitUntil(seconds: 0.5, gate: gate, epoch: epoch, { workspace.frontmostApplication?.processIdentifier == pid }) {
            case nil: return ("human_hold_active", [:])
            case true?: return (nil, windowFields(app, windowId: id))
            case false?:
                return ("window_failed", focusFailureDiagnostics(app: app, targetWindow: nil, targetWid: id, diagnostics: diag))
            }
        case .timeout: break
        }
        if createIfNone {
            return makeWindowAndWait(app, excluding: [], seconds: 1.4, gate: gate, epoch: epoch, chord: chord)
        }
        // `focus` on an app that keeps no window: it is frontmost, and the caller hears there is no window.
        guard workspace.frontmostApplication?.processIdentifier == pid else {
            return ("window_failed", focusFailureDiagnostics(app: app, targetWindow: nil, targetWid: nil, diagnostics: diag))
        }
        var fields = windowFields(app)
        fields["windowCount"] = 0
        return (nil, fields)
    }

    // MARK: new_window

    private static func newWindow(_ app: NSRunningApplication, placement: String?, gate: ScreenControlGate, epoch: UInt64, chord: Chord) -> (code: String?, fields: [String: Any]) {
        let before = Set(ScreenControlEyes.visibleWindowIds(pid: app.processIdentifier).map(\.id))
        var diag = RaiseDiagnostics()
        guard activate(app, gate: gate, epoch: epoch, axFrontmostErr: &diag.axFrontmostErr) else { return ("human_hold_active", [:]) }
        // The menu or Cmd+N must reach this app, not whichever app was in front.
        let frontReached = waitUntil(seconds: 0.6, gate: gate, epoch: epoch) {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
        }
        guard frontReached != nil else { return ("human_hold_active", [:]) }
        guard frontReached == true else {
            return ("window_failed", focusFailureDiagnostics(app: app, targetWindow: nil, targetWid: nil, diagnostics: diag))
        }
        let made = makeWindowAndWait(app, excluding: before, seconds: 1.8, gate: gate, epoch: epoch, chord: chord)
        if made.code == nil, let placement, let newId = made.fields["windowId"] as? UInt32 {
            return tile(app, placement, windowId: newId, gate: gate, epoch: epoch)
        }
        return made
    }

    /// Makes a new window (menu first, then Cmd+N) and waits for a window id not in `excluding`; raises and returns it.
    private static func makeWindowAndWait(
        _ app: NSRunningApplication,
        excluding: Set<UInt32>,
        seconds: Double,
        gate: ScreenControlGate,
        epoch: UInt64,
        chord: Chord
    ) -> (code: String?, fields: [String: Any]) {
        let pid = app.processIdentifier
        switch createNewWindow(for: app, gate: gate, epoch: epoch, chord: chord) {
        case let .refused(code): return (code, [:])
        case .noWay: return ("window_failed", ["reason": "no_new_window_command"])
        case .triggered: break
        }
        switch waitForVisibleWindow(pid: pid, excluding: excluding, seconds: seconds, gate: gate, epoch: epoch) {
        case .held: return ("human_hold_active", [:])
        case .timeout: return ("window_failed", [:])
        case let .found(id, _):
            if let (_, window) = resolveAXWindow(for: app, windowId: id) {
                _ = raise(app, window, gate: gate, epoch: epoch)
                return (nil, windowFields(app, window: window, windowId: id))
            }
            _ = activate(app, gate: gate, epoch: epoch)
            return (nil, windowFields(app, windowId: id))
        }
    }

    private enum Creation {
        case triggered
        case noWay
        case refused(String)
    }

    /// Asks the app for a new window: its own menu item first (File > New Window / New Browser Window / New Finder
    /// Window / New Document / New Note, or whichever item is bare Cmd+N, so other languages work too), then a
    /// tagged Cmd+N, posted only while the app has the keyboard.
    private static func createNewWindow(for app: NSRunningApplication, gate: ScreenControlGate, epoch: UInt64, chord: Chord) -> Creation {
        if AXIsProcessTrusted(), let item = newWindowMenuItem(app) {
            guard gate.begin(epoch: epoch) else { return .refused("human_hold_active") }
            if AXUIElementPerformAction(item, kAXPressAction as CFString) == .success { return .triggered }
        }
        guard activate(app, gate: gate, epoch: epoch) else { return .refused("human_hold_active") }
        guard let front = waitUntil(seconds: 0.5, gate: gate, epoch: epoch, { NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier }) else {
            return .refused("human_hold_active")
        }
        guard front else { return .noWay }
        switch chord(UInt16(kVK_ANSI_N), .maskCommand, app.processIdentifier) {
        case nil: return .triggered
        case "human_hold_active": return .refused("human_hold_active")
        case "accessibility_required": return .refused("accessibility_required")
        default: return .noWay
        }
    }

    /// The enabled menu item that makes a new window, walking the menu bar's top-level menus (File first).
    private static func newWindowMenuItem(_ app: NSRunningApplication) -> AXUIElement? {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.35)
        guard let bar = ScreenControlEyes.child(root, kAXMenuBarAttribute) else { return nil }
        func children(_ element: AXUIElement) -> [AXUIElement] {
            var raw: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &raw) == .success else { return [] }
            return raw as? [AXUIElement] ?? []
        }
        func enabled(_ element: AXUIElement) -> Bool {
            var val: CFTypeRef?
            return AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &val) != .success || (val as? Bool ?? true)
        }
        /// A submenu item (Terminal's Shell > New Window > profile) presses its first enabled entry.
        func pressable(_ item: AXUIElement) -> AXUIElement? {
            guard enabled(item) else { return nil }
            guard let submenu = children(item).first else { return item }
            return children(submenu).first(where: { enabled($0) && !(ScreenControlEyes.string($0, kAXTitleAttribute) ?? "").isEmpty })
        }
        // Skip the Apple menu; scan File menu first lazily so we never walk hundreds of History/Bookmarks items!
        var menus = Array(children(bar).dropFirst().prefix(10))
        if let file = menus.firstIndex(where: { ScreenControlEyes.string($0, kAXTitleAttribute) == "File" }), file != 0 {
            menus.insert(menus.remove(at: file), at: 0)
        }
        var cmdNFallback: AXUIElement?
        for menu in menus {
            let items = children(menu).first.map(children) ?? []
            for title in titlesForNewWindow {
                if let item = items.first(where: { ScreenControlEyes.string($0, kAXTitleAttribute) == title }), let target = pressable(item) {
                    return target
                }
            }
            if cmdNFallback == nil {
                for item in items {
                    var mods: CFTypeRef?
                    guard ScreenControlEyes.string(item, kAXMenuItemCmdCharAttribute)?.uppercased() == "N",
                          AXUIElementCopyAttributeValue(item, kAXMenuItemCmdModifiersAttribute as CFString, &mods) == .success,
                          (mods as? NSNumber)?.intValue == 0, let target = pressable(item) else { continue }
                    cmdNFallback = target
                    break
                }
            }
        }
        return cmdNFallback
    }

    // MARK: close / quit

    private static func close(_ app: NSRunningApplication, windowId: UInt32?, gate: ScreenControlGate, epoch: UInt64, chord: Chord) -> (code: String?, fields: [String: Any]) {
        guard AXIsProcessTrusted() else { return ("accessibility_required", [:]) }
        guard let (root, window) = resolveOrActivate(app, windowId: windowId, gate: gate, epoch: epoch) else {
            return (windowId == nil ? "app_missing" : "window_missing", [:])
        }
        let fields = windowFields(app, window: window, windowId: windowId)
        let targetId = fields["windowId"] as? UInt32
        let countBefore = axWindows(root).count
        if let button = ScreenControlEyes.child(window, kAXCloseButtonAttribute) {
            guard gate.begin(epoch: epoch) else { return ("human_hold_active", [:]) }
            AXUIElementPerformAction(button, kAXPressAction as CFString)
        } else {
            // A window without a close button (frameless): Cmd+W, only once it is that app's front window.
            guard raise(app, window, gate: gate, epoch: epoch) else { return ("human_hold_active", [:]) }
            guard waitUntil(seconds: 0.4, gate: gate, epoch: epoch, { isFront(app, window, root: root, windowId: targetId) }) == true else {
                return ("window_failed", [:])
            }
            if let code = chord(UInt16(kVK_ANSI_W), .maskCommand, app.processIdentifier) { return (code, [:]) }
        }
        let closed = waitUntil(seconds: 0.6, gate: gate, epoch: epoch) {
            if let targetId { return ScreenControlEyes.cgWindow(targetId).map { !$0.onScreen } ?? true }
            return app.isTerminated || axWindows(root).count < countBefore
        }
        guard let closed else { return ("human_hold_active", [:]) }
        guard closed else {
            // Usually a "save changes?" sheet: the window stays until the person answers it.
            return ("window_failed", ["reason": hasSheet(window) ? "save_prompt" : "still_open"])
        }
        var out = fields
        out["closed"] = true
        return (nil, out)
    }

    private static func hasSheet(_ window: AXUIElement) -> Bool {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXChildrenAttribute as CFString, &raw) == .success,
              let kids = raw as? [AXUIElement] else { return false }
        return kids.contains { ScreenControlEyes.string($0, kAXRoleAttribute) == "AXSheet" }
    }

    private static func quit(_ app: NSRunningApplication, gate: ScreenControlGate, epoch: UInt64) -> (code: String?, fields: [String: Any]) {
        guard !ScreenControlEyes.protected(app) else { return ("app_refused", [:]) }
        var fields: [String: Any] = [
            "pid": app.processIdentifier,
            "owner": app.bundleIdentifier ?? app.localizedName ?? "",
            "app": app.localizedName ?? app.bundleURL?.deletingPathExtension().lastPathComponent ?? "",
        ]
        guard gate.post(epoch: epoch, { _ = app.terminate() }) else { return ("human_hold_active", [:]) }
        // Polling is not input, and a person may keep working meanwhile; a save prompt keeps the app open.
        let deadline = Date().addingTimeInterval(2.5)
        while !app.isTerminated && Date() < deadline { usleep(50_000) }
        guard app.isTerminated else { return ("window_failed", ["reason": "still_running"]) }
        fields["quit"] = true
        return (nil, fields)
    }

    // MARK: full screen / minimize / tile

    private static func isWindowFullScreen(_ window: AXUIElement) -> Bool {
        var val: CFTypeRef?
        return AXUIElementCopyAttributeValue(window, "AXFullScreen" as CFString, &val) == .success && (val as? Bool == true)
    }

    /// Exits macOS native full-screen Space if the window is currently full-screen (handles mid-animation retries,
    /// unfocused full-screen Spaces, and apps that only honor AXFullScreenButton press).
    private static func exitFullScreenIfNeeded(_ window: AXUIElement, gate: ScreenControlGate, epoch: UInt64) -> String? {
        guard isWindowFullScreen(window) else { return nil }

        func triggerExit() -> Bool {
            guard gate.begin(epoch: epoch) else { return false }
            if AXUIElementSetAttributeValue(window, "AXFullScreen" as CFString, kCFBooleanFalse) == .success {
                return true
            }
            if let fsBtn = ScreenControlEyes.child(window, kAXFullScreenButtonAttribute) {
                return AXUIElementPerformAction(fsBtn, kAXPressAction as CFString) == .success
            }
            return false
        }

        // First attempt + periodic retries (macOS silently drops AXFullScreen=false if called mid-Space-entry animation!)
        _ = triggerExit()
        for step in 0..<45 {
            usleep(60_000)
            if !isWindowFullScreen(window) {
                // Allow macOS Space transition to settle back onto Desktop layer 0 before a subsequent AXMinimized / AXPosition call
                usleep(480_000)
                return nil
            }
            if step == 6 || step == 14 || step == 24 || step == 34 {
                if !gate.begin(epoch: epoch) { return "human_hold_active" }
                _ = triggerExit()
            }
        }
        return isWindowFullScreen(window) ? "window_failed" : nil
    }

    /// Minimizes the exact (or front) window, leaving full screen first since macOS ignores AXMinimized there,
    /// and verifies it. Only without a `windowId` may it fall back to hiding the whole app.
    private static func minimize(_ app: NSRunningApplication, windowId: UInt32?, gate: ScreenControlGate, epoch: UInt64) -> (code: String?, fields: [String: Any]) {
        guard AXIsProcessTrusted() else { return ("accessibility_required", [:]) }
        let pair = resolveOrActivate(app, windowId: windowId, gate: gate, epoch: epoch)
        if windowId != nil, pair == nil { return ("window_missing", [:]) }
        if let (_, window) = pair {
            let fields = windowFields(app, window: window, windowId: windowId)
            let targetId = fields["windowId"] as? UInt32
            if let err = exitFullScreenIfNeeded(window, gate: gate, epoch: epoch) { return (err, [:]) }
            for attempt in 0..<2 {
                guard gate.begin(epoch: epoch) else { return ("human_hold_active", [:]) }
                if AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue) == .success {
                    let done = waitUntil(seconds: 0.5, gate: gate, epoch: epoch) {
                        isMinimized(window) || (targetId.flatMap(ScreenControlEyes.cgWindow).map { !$0.onScreen } ?? false)
                    }
                    guard let done else { return ("human_hold_active", [:]) }
                    if done {
                        var out = fields
                        out["minimized"] = true
                        return (nil, out)
                    }
                }
                if attempt == 0 { usleep(200_000) }
            }
            if windowId != nil { return ("window_failed", [:]) }
        }
        // Fallback for custom/Electron windows that ignore AXMinimized: hide the app cleanly and verify!
        var hid = false
        guard gate.post(epoch: epoch, {
            hid = app.hide()
        }) else { return ("human_hold_active", [:]) }
        usleep(100_000)
        guard hid || app.isHidden else { return ("window_failed", [:]) }
        var fields = windowFields(app)
        fields["hidden"] = true
        return (nil, fields)
    }

    /// Tiles the exact (or main) window with the standard macOS window-manager dance: raise it -> exit full screen ->
    /// temporarily disable `AXEnhancedUserInterface` (which otherwise breaks Safari/Chrome/Electron AX resize) ->
    /// `Position -> Size -> Position` -> verify the readback, which is what it reports.
    private static func tile(_ app: NSRunningApplication, _ placement: String, windowId: UInt32?, gate: ScreenControlGate, epoch: UInt64) -> (code: String?, fields: [String: Any]) {
        guard AXIsProcessTrusted() else { return ("accessibility_required", [:]) }
        guard let (root, window) = resolveOrActivate(app, windowId: windowId, gate: gate, epoch: epoch) else {
            return (windowId == nil ? "app_missing" : "window_missing", [:])
        }
        let targetId = windowFields(app, window: window, windowId: windowId)["windowId"] as? UInt32
        guard raise(app, window, gate: gate, epoch: epoch) else { return ("human_hold_active", [:]) }
        if let err = exitFullScreenIfNeeded(window, gate: gate, epoch: epoch) { return (err, [:]) }
        guard let currentFrame = ScreenControlEyes.axFrame(window) else { return ("window_failed", [:]) }
        let center = CGPoint(x: currentFrame.midX, y: currentFrame.midY)
        let area: CGRect? = DispatchQueue.main.sync {
            let allowed = ScreenControlDisplays.all()
            let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
            var originWork: CGRect?
            var fallbackWork: CGRect?
            for screen in NSScreen.screens {
                guard let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value,
                      allowed.contains(id) else { continue }
                let frame = screen.visibleFrame
                let work = CGRect(x: frame.minX, y: mainHeight - frame.maxY, width: frame.width, height: frame.height)
                if fallbackWork == nil { fallbackWork = work }
                if CGDisplayBounds(id).contains(center) { return work }
                if originWork == nil, CGDisplayBounds(id).contains(currentFrame.origin) { originWork = work }
            }
            return originWork ?? fallbackWork
        }
        guard let work = area else { return ("off_screen", [:]) }

        // Temporarily disable AXEnhancedUserInterface during resize/move (Rectangle/Yabai/Aerospace fix for Safari/Chrome/Electron!).
        var prevEnhanced: CFTypeRef?
        let hadEnhanced = AXUIElementCopyAttributeValue(root, "AXEnhancedUserInterface" as CFString, &prevEnhanced) == .success
            && (prevEnhanced as? Bool == true)
        if hadEnhanced {
            _ = AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanFalse)
        }
        defer {
            if hadEnhanced {
                _ = AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
            }
        }

        let halfW = floor(work.width / 2)
        let halfH = floor(work.height / 2)
        let thirdW = floor(work.width / 3)
        let twoThirdW = floor(work.width * 2 / 3)
        let targetRect: CGRect
        switch placement {
        case "full":
            targetRect = work
        case "left":
            targetRect = CGRect(x: work.minX, y: work.minY, width: halfW, height: work.height)
        case "right":
            targetRect = CGRect(x: work.maxX - halfW, y: work.minY, width: halfW, height: work.height)
        case "top":
            targetRect = CGRect(x: work.minX, y: work.minY, width: work.width, height: halfH)
        case "bottom":
            targetRect = CGRect(x: work.minX, y: work.maxY - halfH, width: work.width, height: halfH)
        case "top-left":
            targetRect = CGRect(x: work.minX, y: work.minY, width: halfW, height: halfH)
        case "top-right":
            targetRect = CGRect(x: work.maxX - halfW, y: work.minY, width: halfW, height: halfH)
        case "bottom-left":
            targetRect = CGRect(x: work.minX, y: work.maxY - halfH, width: halfW, height: halfH)
        case "bottom-right":
            targetRect = CGRect(x: work.maxX - halfW, y: work.maxY - halfH, width: halfW, height: halfH)
        case "left-third":
            targetRect = CGRect(x: work.minX, y: work.minY, width: thirdW, height: work.height)
        case "center-third":
            targetRect = CGRect(x: work.minX + thirdW, y: work.minY, width: thirdW, height: work.height)
        case "right-third":
            targetRect = CGRect(x: work.maxX - thirdW, y: work.minY, width: thirdW, height: work.height)
        case "left-two-thirds":
            targetRect = CGRect(x: work.minX, y: work.minY, width: twoThirdW, height: work.height)
        case "right-two-thirds":
            targetRect = CGRect(x: work.maxX - twoThirdW, y: work.minY, width: twoThirdW, height: work.height)
        case "center":
            let cw = floor(work.width * 0.70)
            let ch = floor(work.height * 0.80)
            targetRect = CGRect(x: floor(work.minX + (work.width - cw) / 2), y: floor(work.minY + (work.height - ch) / 2), width: cw, height: ch)
        default:
            return ("invalid_command", [:])
        }
        var size = targetRect.size
        var point = targetRect.origin
        guard let pos = AXValueCreate(.cgPoint, &point), let extent = AXValueCreate(.cgSize, &size) else { return ("window_failed", [:]) }

        // 3-step macOS AX dance: Position -> Size -> Position (avoids screen-edge width clamping!).
        for (key, item) in [(kAXPositionAttribute, pos), (kAXSizeAttribute, extent), (kAXPositionAttribute, pos)] {
            guard gate.begin(epoch: epoch) else { return ("human_hold_active", [:]) }
            if AXUIElementSetAttributeValue(window, key as CFString, item) != .success {
                return ("window_failed", [:])
            }
        }
        usleep(60_000)

        // Verify the window actually moved/resized (never report false success!). An app's minimum size may keep
        // it wider than half: the readback, not the request, is what the caller hears.
        guard let after = ScreenControlEyes.axFrame(window) else { return ("window_failed", [:]) }
        let dx = abs(after.minX - point.x)
        let dy = abs(after.minY - point.y)
        let dw = abs(after.width - size.width)
        let dh = abs(after.height - size.height)
        let movedAtAll = abs(after.minX - currentFrame.minX) > 8
            || abs(after.minY - currentFrame.minY) > 8
            || abs(after.width - currentFrame.width) > 8
            || abs(after.height - currentFrame.height) > 8
        if (dx > 80 || dy > 80 || dw > 160 || dh > 160) && !movedAtAll {
            return ("window_failed", [:])
        }
        return (nil, windowFields(app, window: window, windowId: targetId))
    }

    private struct InstalledApp {
        let url: URL
        let candidate: ScreenControlAppCandidate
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
                candidate: ScreenControlAppCandidate(name: primaryName, bundleId: bundleId, pid: nil, aliases: aliases)
            ))
        }

        // LaunchServices bundle identifier lookup (e.g. "com.apple.Safari" or well-known Apple app names).
        let trimmed = wanted.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("."), let lsURL = workspace.urlForApplication(withBundleIdentifier: trimmed) {
            inspectBundle(at: lsURL)
        }
        if let bid = ScreenControlWindowMatcher.knownAppleBundleId(for: trimmed),
           let lsURL = workspace.urlForApplication(withBundleIdentifier: bid) {
            inspectBundle(at: lsURL)
        }

        let roots = [
            "/Applications",
            "/Applications/Utilities",
            "/System/Applications",
            "/System/Applications/Utilities",
            "/System/Cryptexes/App/System/Applications",
            "/System/Volumes/Preboot/Cryptexes/App/System/Applications",
            "/System/Library/CoreServices/Applications",
            NSHomeDirectory() + "/Applications",
            NSHomeDirectory() + "/Applications/Chrome Apps.localized",
        ]
        for root in roots {
            let rootURL = URL(fileURLWithPath: root)
            // Do NOT pass `.skipsHiddenFiles`: on macOS 15+/26, Apple marks Cryptex firmlinks like
            // `/Applications/Safari.app` with `UF_HIDDEN`, causing `.skipsHiddenFiles` to hide Safari!
            guard let items = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: [.isDirectoryKey], options: []) else {
                continue
            }
            for item in items where !item.lastPathComponent.hasPrefix(".") {
                if item.pathExtension.lowercased() == "app" {
                    inspectBundle(at: item)
                } else if (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
                    // Check 1-level subdirectories (e.g. /Applications/Setapp, vendor folders)
                    if let nested = try? fm.contentsOfDirectory(at: item, includingPropertiesForKeys: nil, options: []) {
                        for child in nested where !child.lastPathComponent.hasPrefix(".") && child.pathExtension.lowercased() == "app" {
                            inspectBundle(at: child)
                        }
                    }
                }
            }
        }
        return results
    }

    private final class LaunchResult: @unchecked Sendable { var app: NSRunningApplication? }
}
