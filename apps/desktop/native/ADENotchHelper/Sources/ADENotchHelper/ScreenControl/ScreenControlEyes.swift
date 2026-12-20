import ADENotchHelperCore
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ImageIO
import QuartzCore
import ScreenCaptureKit
import UniformTypeIdentifiers

/// What the screen control may know about the person's screen: a picture without
/// DAEX's own drawings, and the control under one point.
enum ScreenControlEyes {
    private static let manualAxLock = NSLock()
    private static var manualAxPids: Set<pid_t> = []

    /// Enables Chromium/Electron/WebKit accessibility trees lazily (once per PID).
    static func enableManualAccessibilityIfNeeded(pid: pid_t, root: AXUIElement) {
        manualAxLock.lock()
        let already = manualAxPids.contains(pid)
        if !already { manualAxPids.insert(pid) }
        manualAxLock.unlock()
        guard !already else { return }
        _ = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    }

    /// A PNG of either the focused/target window (`scope == "window"` or `"auto"` on ultrawide
    /// displays) or the full display, always excluding this process's overlays. When `ocrPath` is
    /// provided and the display exceeds `maxSide`, captures once at native resolution (capped at
    /// 8192) for OCR and downscales that same frame to `maxSide` for `path`.
    static func look(
        displayId: UInt32?,
        maxSide: Int,
        path: String,
        ocrPath: String? = nil,
        scope: String = "display",
        preferredPid: Int32? = nil,
        preferredWindowId: UInt32? = nil
    ) async -> Result<[String: Any], ScreenControlEyesError> {
        guard CGPreflightScreenCaptureAccess() else {
            CGRequestScreenCaptureAccess()
            return .failure(.code("screen_recording_required"))
        }
        let allowed = ScreenControlDisplays.all()
        // If an explicit windowId was requested without a displayId, pick the display containing that window.
        let windowDisplay: UInt32? = displayId == nil
            ? preferredWindowId.flatMap(cgWindow).flatMap { info in
                let center = CGPoint(x: info.rect.midX, y: info.rect.midY)
                return allowed.first { CGDisplayBounds($0).contains(center) }
                    ?? allowed.first { CGDisplayBounds($0).intersects(info.rect) }
            }
            : nil
        // The type is written out: the release runner's older Swift infers `UInt32??` here.
        let wanted: UInt32? = displayId ?? windowDisplay ?? allowed.first { CGDisplayIsMain($0) != 0 } ?? allowed.first
        guard let wanted, allowed.contains(wanted),
              let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let display = content.displays.first(where: { $0.displayID == wanted })
        else { return .failure(.code("no_display")) }
        let bounds = CGDisplayBounds(wanted)
        let aspect = bounds.height > 0 ? Double(bounds.width / bounds.height) : 1.6
        let wantWindow = scope == "window"
            || preferredWindowId != nil
            || (scope == "auto" && (preferredPid != nil || aspect >= 2.15))

        let own = content.windows.filter {
            $0.owningApplication?.processID == getpid()
                || ($0.title ?? "") == "Skydive Lab Pill"
        }

        if wantWindow {
            let resolvedWin = resolveCaptureWindow(
                content: content,
                screen: bounds,
                preferredPid: preferredPid,
                preferredWindowId: preferredWindowId
            )
            if preferredWindowId != nil, resolvedWin == nil {
                return .failure(.code("window_missing"))
            }
            if let win = resolvedWin {
                let ownerPid = win.owningApplication?.processID
                let popovers = visibleFloatingPopovers(screen: bounds, activePid: ownerPid)
                var captureRect = win.frame.intersection(bounds)
                // Expand the window crop to include any visible floating popover / menu-bar dialog / open NSMenu on this display.
                for pop in popovers {
                    captureRect = captureRect.union(pop.rect).intersection(bounds)
                }
                let minWidth: CGFloat = preferredWindowId != nil ? 80 : 160
                let minHeight: CGFloat = preferredWindowId != nil ? 60 : 120
                if captureRect.width >= minWidth, captureRect.height >= minHeight {
                    let configuration = SCStreamConfiguration()
                    let cropAspect = captureRect.height > 0 ? Double(captureRect.width / captureRect.height) : 1.6
                    // On ultrawide crops (e.g. 5120x1440), boost maxSide so vertical text stays crisp for OCR & vision.
                    let effectiveMaxSide = cropAspect >= 2.15 ? min(2_560, max(maxSide, Int((Double(maxSide) * 1.65).rounded()))) : maxSide
                    let scale = min(1, Double(effectiveMaxSide) / Double(max(captureRect.width, captureRect.height)))
                    // ScreenCaptureKit `sourceRect` is in display-local points relative to `bounds.origin`.
                    configuration.sourceRect = CGRect(
                        x: captureRect.minX - bounds.minX,
                        y: captureRect.minY - bounds.minY,
                        width: captureRect.width,
                        height: captureRect.height
                    )
                    configuration.width = max(1, Int((Double(captureRect.width) * scale).rounded()))
                    configuration.height = max(1, Int((Double(captureRect.height) * scale).rounded()))
                    configuration.showsCursor = false
                    // Display-cropped filter preserves menu-bar popovers, context menus, Spotlight, and sheets floating over the target window while still excluding DAEX overlays!
                    let filter = SCContentFilter(display: display, excludingWindows: own)
                    if let image = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration),
                       write(image, to: path) {
                        let ownerPid = win.owningApplication?.processID ?? 0
                        let running = ownerPid > 0 ? NSRunningApplication(processIdentifier: ownerPid) : nil
                        let owner = running?.bundleIdentifier ?? running?.localizedName ?? win.owningApplication?.bundleIdentifier ?? ""
                        let popoverTitles = popovers.compactMap { $0.title.isEmpty ? nil : $0.title }
                        let baseTitle = win.title ?? ""
                        let combinedTitle = popoverTitles.isEmpty ? baseTitle : (baseTitle.isEmpty ? popoverTitles.joined(separator: " | ") : "\(baseTitle) [+popup: \(popoverTitles.first!)]")
                        return .success([
                            "displayId": wanted,
                            "display": displayFields(bounds),
                            "windows": visibleWindows(screen: bounds, displayId: wanted),
                            "scope": "window",
                            "windowId": win.windowID,
                            "pid": ownerPid,
                            "owner": owner,
                            "windowTitle": combinedTitle,
                            "imageWidth": image.width,
                            "imageHeight": image.height,
                            "x": captureRect.minX,
                            "y": captureRect.minY,
                            "width": captureRect.width,
                            "height": captureRect.height,
                        ])
                    }
                    if preferredWindowId != nil {
                        return .failure(.code("capture_failed"))
                    }
                } else if preferredWindowId != nil {
                    return .failure(.code("window_missing"))
                }
            }
        }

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
        var payload: [String: Any] = [
            "displayId": wanted,
            "display": displayFields(bounds),
            "windows": visibleWindows(screen: bounds, displayId: wanted),
            "scope": "display",
            "x": bounds.minX,
            "y": bounds.minY,
            "width": bounds.width,
            "height": bounds.height,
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

    /// Finds the target `SCWindow` in front-to-back z-order, skipping DAEX overlays, protected apps,
    /// Finder's empty desktop backdrop, and tiny ghost/widget stub windows (like CleanMyMac's 256x256 helper).
    private static func resolveCaptureWindow(
        content: SCShareableContent,
        screen: CGRect,
        preferredPid: Int32?,
        preferredWindowId: UInt32?
    ) -> SCWindow? {
        let byId = Dictionary(uniqueKeysWithValues: content.windows.map { ($0.windowID, $0) })
        if let wid = preferredWindowId {
            // Explicit windowId: fail closed (never silently fall back to capturing a different app's window).
            guard let win = byId[wid],
                  win.frame.width >= 80, win.frame.height >= 60,
                  win.frame.intersects(screen),
                  let pid = win.owningApplication?.processID,
                  let app = NSRunningApplication(processIdentifier: pid),
                  !protected(app),
                  !isOverlayWindowTitle(win.title ?? "")
            else { return nil }
            return win
        }
        let cgList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var candidates: [(pid: pid_t, win: SCWindow, title: String, area: CGFloat)] = []
        for entry in cgList {
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  (entry[kCGWindowLayer as String] as? Int) == 0,
                  let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let win = byId[wid],
                  win.frame.width >= 200, win.frame.height >= 140,
                  win.frame.intersects(screen) else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.05 else { continue }
            guard let app = NSRunningApplication(processIdentifier: pid),
                  app.activationPolicy == .regular,
                  !protected(app) else { continue }
            let title = (win.title ?? (entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOverlayWindowTitle(title) {
                continue
            }
            // Skip macOS Finder's invisible full-screen desktop backdrop window.
            if app.bundleIdentifier == "com.apple.finder",
               win.frame.width >= screen.width - 4,
               win.frame.height >= screen.height - 4,
               title.isEmpty {
                continue
            }
            candidates.append((pid, win, title, win.frame.width * win.frame.height))
        }
        guard !candidates.isEmpty else { return nil }

        func pickBest(for targetPid: pid_t) -> SCWindow? {
            let ownWins = candidates.filter { $0.pid == targetPid }
            guard !ownWins.isEmpty else { return nil }
            let maxArea = ownWins.map(\.area).max() ?? 0
            // Pick the frontmost window that is at least 25% of the app's largest visible window
            // (keeps real dialogs/sheets while skipping tiny 256x256 ghost/badge helper windows!).
            if let substantial = ownWins.first(where: { $0.area >= maxArea * 0.25 && !($0.win.frame.width <= 300 && $0.win.frame.height <= 300 && $0.title.isEmpty && maxArea > $0.area * 1.5) }) {
                return substantial.win
            }
            return ownWins.max(by: { $0.area < $1.area })?.win
        }

        if let preferredPid, let matched = pickBest(for: preferredPid) {
            return matched
        }
        // Choose the frontmost regular app that has a real substantial window (skipping lone tiny untitled <=300x300 stubs when a real window sits right behind).
        if let frontSubstantial = candidates.first(where: { !($0.win.frame.width <= 300 && $0.win.frame.height <= 300 && $0.title.isEmpty) }) {
            return pickBest(for: frontSubstantial.pid) ?? frontSubstantial.win
        }
        return pickBest(for: candidates[0].pid) ?? candidates[0].win
    }

    static func displayFields(_ bounds: CGRect) -> [String: Any] {
        ["x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height]
    }

    /// True for floating voice/screen-control lab pill windows that should never be captured or targeted.
    static func isOverlayWindowTitle(_ title: String) -> Bool {
        title == "Skydive Lab Pill"
    }

    /// The desktop's window map on `screen`, front to back: every regular, visible, layer-0 window a caller may
    /// target (never own overlay helpers, protected apps, Finder's desktop backdrop or tiny untitled ghost stubs),
    /// in global Quartz points, with where it sits (`left` / `right` / `center` / `full`) and which one has the keyboard.
    static func visibleWindows(screen: CGRect, displayId: CGDirectDisplayID, limit: Int = 24) -> [[String: Any]] {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        typealias Entry = (id: UInt32, app: NSRunningApplication, rect: CGRect, title: String)
        var entries: [Entry] = []
        var apps: [pid_t: NSRunningApplication?] = [:]
        for entry in list {
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  (entry[kCGWindowLayer as String] as? Int) == 0,
                  let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary),
                  rect.width >= 80, rect.height >= 60, rect.intersects(screen) else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.05 else { continue }
            if apps[pid] == nil { apps[pid] = NSRunningApplication(processIdentifier: pid) }
            guard let app = apps[pid] ?? nil, app.activationPolicy == .regular, !protected(app) else { continue }
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOverlayWindowTitle(title) { continue }
            if app.bundleIdentifier == "com.apple.finder", title.isEmpty,
               rect.width >= screen.width - 4, rect.height >= screen.height - 4 { continue }
            entries.append((wid, app, rect, title))
        }
        // Tiny untitled stubs (<= 300x300) are noise when the same app has a larger window.
        var largest: [pid_t: CGFloat] = [:]
        for e in entries { largest[e.app.processIdentifier] = max(largest[e.app.processIdentifier] ?? 0, e.rect.width * e.rect.height) }
        entries.removeAll { e in
            e.title.isEmpty && e.rect.width <= 300 && e.rect.height <= 300
                && (largest[e.app.processIdentifier] ?? 0) > e.rect.width * e.rect.height * 1.5
        }

        // The window with the keyboard: unified AX focused/main -> Quartz windowId resolution.
        let front = NSWorkspace.shared.frontmostApplication
        let focusedId: UInt32? = front.flatMap { app in
            entries.contains(where: { $0.app.processIdentifier == app.processIdentifier }) ? focusedWindowId(for: app) : nil
        }
        var focusedFullScreen = false
        if let front, focusedId != nil, AXIsProcessTrusted() {
            let root = AXUIElementCreateApplication(front.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.12)
            if let win = child(root, kAXFocusedWindowAttribute) ?? child(root, kAXMainWindowAttribute) {
                var val: CFTypeRef?
                focusedFullScreen = AXUIElementCopyAttributeValue(win, "AXFullScreen" as CFString, &val) == .success && (val as? Bool == true)
            }
        }

        return entries.prefix(limit).map { e in
            let coversDisplay = e.rect.minX <= screen.minX + 1 && e.rect.minY <= screen.minY + 1
                && e.rect.maxX >= screen.maxX - 1 && e.rect.maxY >= screen.maxY - 1
            let focused = e.id == focusedId
            return [
                "windowId": e.id,
                "pid": e.app.processIdentifier,
                "app": e.app.localizedName ?? e.app.bundleURL?.deletingPathExtension().lastPathComponent ?? "",
                "owner": e.app.bundleIdentifier ?? e.app.localizedName ?? "",
                "title": String(e.title.prefix(200)),
                "x": e.rect.minX, "y": e.rect.minY, "width": e.rect.width, "height": e.rect.height,
                "region": ScreenControlGeometry.windowRegion(e.rect, display: screen),
                "focused": focused,
                "fullScreen": coversDisplay || (focused && focusedFullScreen),
                "displayId": displayId,
            ]
        }
    }

    /// Sum of edge differences between two frames, in points.
    static func frameDistance(_ a: CGRect, _ b: CGRect) -> CGFloat {
        abs(a.minX - b.minX) + abs(a.minY - b.minY) + abs(a.width - b.width) + abs(a.height - b.height)
    }

    /// An AX window's frame in global Quartz points.
    static func axFrame(_ window: AXUIElement) -> CGRect? {
        var pVal: CFTypeRef?
        var sVal: CFTypeRef?
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &pVal) == .success,
              AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &sVal) == .success,
              let pRaw = pVal, let sRaw = sVal,
              CFGetTypeID(pRaw) == AXValueGetTypeID(), CFGetTypeID(sRaw) == AXValueGetTypeID(),
              AXValueGetValue(pRaw as! AXValue, .cgPoint, &origin),
              AXValueGetValue(sRaw as! AXValue, .cgSize, &size) else { return nil }
        return CGRect(origin: origin, size: size)
    }

    /// Detects visible non-DAEX, non-protected floating popovers / menu-bar dialogs / open NSMenus (layer 1..105) on `screen`,
    /// such as CleanMyMac/Pearcleaner uninstall prompts, Spotlight, Raycast, NSSavePanel sheets, and open AppKit menus.
    private static func visibleFloatingPopovers(
        screen: CGRect,
        activePid: pid_t? = nil
    ) -> [(app: NSRunningApplication, pid: pid_t, rect: CGRect, layer: Int, title: String)] {
        let cgList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var out: [(app: NSRunningApplication, pid: pid_t, rect: CGRect, layer: Int, title: String)] = []
        for entry in cgList {
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  let layer = entry[kCGWindowLayer as String] as? Int, layer >= 1, layer <= 105,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary),
                  rect.intersects(screen) else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.05 else { continue }
            let winTitle = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOverlayWindowTitle(winTitle) { continue }
            guard let app = NSRunningApplication(processIdentifier: pid),
                  !protected(app) else { continue }
            let bundleId = app.bundleIdentifier ?? ""
            let lowerBundle = bundleId.lowercased()
            // Skip macOS system chrome (WindowServer, ControlCenter menu bar items, Dock, SystemUIServer, Wallpaper, SSMenuAgent).
            if ScreenControlFocusGuard.isSystemChrome(bundleId: bundleId, owner: app.localizedName) {
                continue
            }
            // Skip persistent ambient notch / menu-bar companion overlays (e.g. NotchNook 1512x250 hover canvas,
            // Alcove, BoringNotch, Bartender, Ice) hosted by inactive accessory daemons at the top edge.
            if ScreenControlFocusGuard.isAmbientFloatingOverlay(
                layer: layer,
                bounds: rect,
                screen: screen,
                isRegularApp: app.activationPolicy == .regular,
                isAppActive: app.isActive,
                isActiveOwner: activePid != nil && pid == activePid,
                bundleId: bundleId
            ) {
                continue
            }
            let isActiveMenuOrPopover = layer == 101
                || (activePid != nil && pid == activePid)
                || ScreenControlFocusGuard.activePanelHelperBundleIds.contains(lowerBundle)
            if layer != 101 && rect.width >= screen.width - 10 && rect.height >= screen.height - 10 {
                continue
            }
            if isActiveMenuOrPopover {
                guard rect.width >= 48, rect.height >= 22, rect.maxY > screen.minY + 20 else { continue }
            } else {
                guard rect.width >= 120, rect.height >= 60, rect.maxY > screen.minY + 44 else { continue }
            }
            let label = winTitle.isEmpty ? (app.localizedName ?? bundleId) : winTitle
            out.append((app, pid, rect, layer, label))
            if out.count >= 4 { break }
        }
        return out
    }

    static func write(_ image: CGImage, to path: String) -> Bool {
        guard let out = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(out, image, nil)
        return CGImageDestinationFinalize(out) && chmod(path, 0o600) == 0
    }

    /// Crops (or uses the full) existing screenshot PNG and writes lossless PNG + TIFF atomically to
    /// `NSPasteboard.general`, optionally saving a copy to `savePath` (e.g. Desktop). Runs in <25ms
    /// with zero `screencaptureui` overlay and zero DAEX pill chrome in the captured image.
    static func copyScreenshot(path: String, crop: CGRect?, savePath: String?) -> Result<[String: Any], ScreenControlEyesError> {
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
              let full = CGImageSourceCreateImageAtIndex(src, 0, nil)
        else { return .failure(.code("capture_failed")) }
        let imgW = full.width
        let imgH = full.height
        let targetImage: CGImage
        if let crop {
            let rx = max(0, min(imgW - 1, Int(crop.minX.rounded(.down))))
            let ry = max(0, min(imgH - 1, Int(crop.minY.rounded(.down))))
            let rw = max(1, min(imgW - rx, Int(crop.width.rounded(.up))))
            let rh = max(1, min(imgH - ry, Int(crop.height.rounded(.up))))
            guard let cropped = full.cropping(to: CGRect(x: rx, y: ry, width: rw, height: rh)) else {
                return .failure(.code("capture_failed"))
            }
            targetImage = cropped
        } else {
            targetImage = full
        }
        let pngData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(pngData as CFMutableData, UTType.png.identifier as CFString, 1, nil) else {
            return .failure(.code("capture_failed"))
        }
        CGImageDestinationAddImage(dest, targetImage, nil)
        guard CGImageDestinationFinalize(dest) else { return .failure(.code("capture_failed")) }
        let data = pngData as Data
        if let savePath, !savePath.isEmpty {
            do {
                try data.write(to: URL(fileURLWithPath: savePath), options: .atomic)
            } catch {
                return .failure(.code("capture_failed"))
            }
        }
        let tiffData = NSBitmapImageRep(cgImage: targetImage).tiffRepresentation
        let writePasteboard: () -> Bool = {
            let pb = NSPasteboard.general
            pb.clearContents()
            let item = NSPasteboardItem()
            item.setData(data, forType: .png)
            if let tiffData {
                item.setData(tiffData, forType: .tiff)
            }
            return pb.writeObjects([item])
        }
        let copied = Thread.isMainThread ? writePasteboard() : DispatchQueue.main.sync(execute: writePasteboard)
        guard copied else { return .failure(.code("capture_failed")) }
        var out: [String: Any] = [
            "width": targetImage.width,
            "height": targetImage.height,
            "bytes": data.count,
            "clipboard": true,
        ]
        if let savePath, !savePath.isEmpty { out["savedPath"] = savePath }
        return .success(out)
    }

    /// The control under `point`, or the one with the keyboard. `trusted` is
    /// false when macOS does not let DAEX read controls.
    static func inspect(_ point: CGPoint?) -> [String: Any] {
        var fields: [String: Any] = ["trusted": AXIsProcessTrusted(), "secureInput": IsSecureEventInputEnabled()]
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.3)
        var candidate: AXUIElement?
        var hitWindow: ScreenControlWindowHit?
        var activePanelHost: NSRunningApplication?
        if let point {
            AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &candidate)
            hitWindow = windowInfo(at: point)
            if let hitWindow {
                fields["owner"] = hitWindow.owner
                fields["pid"] = hitWindow.pid
                fields["windowId"] = hitWindow.windowId
                let isActivePanelHelper = hitWindow.layer > 0
                    && ScreenControlFocusGuard.activePanelHelperBundleIds.contains(hitWindow.owner.lowercased())
                if isActivePanelHelper,
                   let frontmost = NSWorkspace.shared.frontmostApplication,
                   !protected(frontmost) {
                    activePanelHost = frontmost
                }
                // Re-query `hitWindow.pid` directly when:
                // 1) System-wide AX hit-testing returned nil (common for open NSMenu / NSPopover / NSSavePanel), OR
                // 2) System-wide AX hit a background window behind a confirmed layer>0 popup/menu/sheet, OR
                // 3) System-wide AX hit a behind-the-scenes layer<0 desktop widget / invisible overlay.
                var needsAppQuery = (candidate == nil)
                if let hit = candidate {
                    var axPid: pid_t = 0
                    AXUIElementGetPid(hit, &axPid)
                    let matchesPanelHost = activePanelHost != nil && axPid == activePanelHost?.processIdentifier
                    if axPid > 0 && axPid != hitWindow.pid && !matchesPanelHost
                        && (hitWindow.layer > 0 || !hasVisibleForegroundWindow(pid: axPid, at: point)) {
                        needsAppQuery = true
                    }
                }
                if needsAppQuery {
                    let appRoot = AXUIElementCreateApplication(hitWindow.pid)
                    AXUIElementSetMessagingTimeout(appRoot, 0.2)
                    var appHit: AXUIElement?
                    if AXUIElementCopyElementAtPosition(appRoot, Float(point.x), Float(point.y), &appHit) == .success, let appHit {
                        candidate = appHit
                    } else if candidate != nil {
                        // Never overwrite a confirmed layer>0 menu/sheet owner/pid with a background window's AX node.
                        candidate = nil
                    }
                }
                if candidate == nil, let host = activePanelHost {
                    let hostRoot = AXUIElementCreateApplication(host.processIdentifier)
                    AXUIElementSetMessagingTimeout(hostRoot, 0.2)
                    var hostHit: AXUIElement?
                    if AXUIElementCopyElementAtPosition(hostRoot, Float(point.x), Float(point.y), &hostHit) == .success, let hostHit {
                        candidate = hostHit
                    }
                }
                if let host = activePanelHost {
                    fields["owner"] = host.bundleIdentifier ?? host.localizedName ?? ""
                    fields["pid"] = host.processIdentifier
                }
            }
        } else if let app = NSWorkspace.shared.frontmostApplication {
            fields["owner"] = app.bundleIdentifier ?? app.localizedName ?? ""
            fields["pid"] = app.processIdentifier
            if let windowId = focusedWindowId(for: app) {
                fields["windowId"] = windowId
            }
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.3)
            candidate = child(root, kAXFocusedUIElementAttribute)
            if let window = child(root, kAXFocusedWindowAttribute) {
                if let button = child(window, kAXDefaultButtonAttribute) {
                    fields["defaultButton"] = name(button)
                } else if let sheet = attachedSheetsAndPopovers(of: window).first,
                          let button = child(sheet, kAXDefaultButtonAttribute) {
                    fields["defaultButton"] = name(button)
                }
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
        if let host = activePanelHost {
            fields["owner"] = host.bundleIdentifier ?? host.localizedName ?? ""
            fields["pid"] = host.processIdentifier
        } else if point != nil, let app = NSRunningApplication(processIdentifier: pid), pid != getpid() {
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
            if [kAXButtonRole, "AXLink", kAXMenuItemRole, kAXMenuButtonRole, kAXMenuBarItemRole,
                kAXTextFieldRole, kAXTextAreaRole, kAXCheckBoxRole, kAXRadioButtonRole,
                kAXPopUpButtonRole, kAXComboBoxRole, kAXSliderRole].contains(role) { return node }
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

    /// Returns the PID of the topmost visible window at `point` ONLY when it is a `layer == 0`
    /// window owned by an inactive regular non-protected app. Returns `nil` for `layer > 0`
    /// floating popovers/context menus so activating a background app never dismisses a menu!
    static func inactiveRegularWindowPid(at point: CGPoint) -> pid_t? {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let screenBounds = ScreenControlDisplays.all().first { CGDisplayBounds($0).contains(point) }.map(CGDisplayBounds)
        for entry in list {
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  let layer = entry[kCGWindowLayer as String] as? Int, layer >= 0, layer <= 105,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary),
                  bounds.contains(point) else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.05 else { continue }
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOverlayWindowTitle(title) { continue }
            let app = NSRunningApplication(processIdentifier: pid)
            if layer > 0 {
                // Skip invisible/tiny chrome, persistent macOS system chrome, and ambient top-edge notch overlays.
                guard bounds.width >= 24, bounds.height >= 16 else { continue }
                let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
                if ScreenControlFocusGuard.isSystemChrome(bundleId: app?.bundleIdentifier, owner: app?.localizedName ?? ownerName) { continue }
                if let app, !protected(app), let screenBounds,
                   ScreenControlFocusGuard.isAmbientFloatingOverlay(
                       layer: layer,
                       bounds: bounds,
                       screen: screenBounds,
                       isRegularApp: app.activationPolicy == .regular,
                       isAppActive: app.isActive,
                       isActiveOwner: frontPid != nil && pid == frontPid,
                       bundleId: app.bundleIdentifier
                   ) {
                    continue
                }
                // Topmost hit is a real floating popover, menu-bar dialog, or context menu — do NOT steal focus!
                return nil
            }
            guard let app,
                  app.activationPolicy == .regular,
                  !protected(app) else { return nil }
            return pid == frontPid ? nil : pid
        }
        return nil
    }

    /// The app, PID, window ID, and Quartz layer that own the topmost visible interactive window at `point`.
    /// Checks visible popup/menu/sheet windows (`layer > 0` of the frontmost app, open AppKit `NSMenu` at
    /// `layer == 101`, or protected security/password panels) BEFORE falling through to `layer == 0` windows.
    static func windowInfo(at point: CGPoint) -> ScreenControlWindowHit? {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let ownPid = getpid()
        let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let screenBounds = ScreenControlDisplays.all().first { CGDisplayBounds($0).contains(point) }.map(CGDisplayBounds)
        var apps: [pid_t: NSRunningApplication?] = [:]
        var candidates: [ScreenControlWindowCandidate] = []
        candidates.reserveCapacity(16)
        for entry in list {
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t,
                  let layer = entry[kCGWindowLayer as String] as? Int,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary),
                  bounds.contains(point)
            else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let windowId = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0
            if apps[pid] == nil { apps[pid] = NSRunningApplication(processIdentifier: pid) }
            let app = apps[pid] ?? nil
            let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
            let owner = app?.bundleIdentifier ?? app?.localizedName ?? ownerName
            let isProtected = app.map(protected) ?? forbidden(owner)
            candidates.append(ScreenControlWindowCandidate(
                windowId: windowId,
                pid: pid,
                layer: layer,
                bounds: bounds,
                alpha: alpha,
                title: title,
                owner: owner,
                bundleId: app?.bundleIdentifier,
                isProtected: isProtected
            ))
        }
        return ScreenControlFocusGuard.hitTestWindow(
            at: point,
            windows: candidates,
            frontmostPid: frontPid,
            ownPid: ownPid,
            screenBounds: screenBounds
        )
    }

    /// True when `pid` owns an actual visible window at `layer >= 0` (`alpha > 0.05`) covering `point`.
    /// Distinguishes genuine floating banners/dialogs (`layer > 0`) from background desktop widgets (`layer < 0`).
    static func hasVisibleForegroundWindow(pid: pid_t, at point: CGPoint) -> Bool {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for entry in list {
            guard let ownerPid = entry[kCGWindowOwnerPID as String] as? pid_t, ownerPid == pid,
                  let layer = entry[kCGWindowLayer as String] as? Int, layer >= 0,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary), bounds.contains(point)
            else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if alpha <= 0.05 { continue }
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOverlayWindowTitle(title) { continue }
            return true
        }
        return false
    }

    // Pre-compiled NSAppleScript cache per browser (accessed exclusively on ScreenControlStage.browserTabsQueue).
    private nonisolated(unsafe) static var compiledBrowserTabScripts: [String: NSAppleScript] = [:]

    private static func browserTabsSource(for appName: String) -> String {
        if appName == "Safari" {
            return """
            set rs to character id 30
            set sep to character id 31
            set out to ""
            tell application "Safari"
              set wIds to id of windows
              set wCount to count of wIds
              if wCount > 12 then set wCount to 12
              repeat with wi from 1 to wCount
                try
                  set w to window wi
                  set wid to item wi of wIds
                  set curIdx to 1
                  try
                    set curIdx to index of current tab of w
                  end try
                  set tNames to name of every tab of w
                  set tCount to count of tNames
                  set hasBatchUrls to false
                  set tUrls to {}
                  try
                    set tUrls to URL of every tab of w
                    if (count of tUrls) = tCount then set hasBatchUrls to true
                  end try
                  set maxT to tCount
                  if maxT > 40 then set maxT to 40
                  repeat with i from 1 to maxT
                    set tName to item i of tNames
                    if tName is missing value then set tName to ""
                    set tUrl to ""
                    if hasBatchUrls then
                      set uVal to item i of tUrls
                      if uVal is not missing value then set tUrl to uVal
                    else
                      try
                        set uVal to URL of tab i of w
                        if uVal is not missing value then set tUrl to uVal
                      end try
                    end if
                    set act to "0"
                    if i = curIdx then set act to "1"
                    set out to out & wid & sep & i & sep & act & sep & tName & sep & tUrl & rs
                  end repeat
                  if curIdx > maxT and curIdx <= tCount then
                    set tName to item curIdx of tNames
                    if tName is missing value then set tName to ""
                    set tUrl to ""
                    try
                      set uVal to URL of tab curIdx of w
                      if uVal is not missing value then set tUrl to uVal
                    end try
                    set out to out & wid & sep & curIdx & sep & "1" & sep & tName & sep & tUrl & rs
                  end if
                end try
              end repeat
            end tell
            return out
            """
        }
        let escaped = appName.replacingOccurrences(of: "\"", with: "\\\"")
        return """
        set rs to character id 30
        set sep to character id 31
        set out to ""
        tell application "\(escaped)"
          set wIds to id of windows
          set wCount to count of wIds
          if wCount > 12 then set wCount to 12
          repeat with wi from 1 to wCount
            try
              set w to window wi
              set wid to item wi of wIds
              set curIdx to active tab index of w
              set tNames to title of every tab of w
              set tCount to count of tNames
              set hasBatchUrls to false
              set tUrls to {}
              try
                set tUrls to URL of every tab of w
                if (count of tUrls) = tCount then set hasBatchUrls to true
              end try
              set maxT to tCount
              if maxT > 40 then set maxT to 40
              repeat with i from 1 to maxT
                set tName to item i of tNames
                if tName is missing value then set tName to ""
                set tUrl to ""
                if hasBatchUrls then
                  set uVal to item i of tUrls
                  if uVal is not missing value then set tUrl to uVal
                else
                  try
                    set uVal to URL of tab i of w
                    if uVal is not missing value then set tUrl to uVal
                  end try
                end if
                set act to "0"
                if i = curIdx then set act to "1"
                set out to out & wid & sep & i & sep & act & sep & tName & sep & tUrl & rs
              end repeat
              if curIdx > maxT and curIdx <= tCount then
                set tName to item curIdx of tNames
                if tName is missing value then set tName to ""
                set tUrl to ""
                try
                  set uVal to URL of tab curIdx of w
                  if uVal is not missing value then set tUrl to uVal
                end try
                set out to out & wid & sep & curIdx & sep & "1" & sep & tName & sep & tUrl & rs
              end if
            end try
          end repeat
        end tell
        return out
        """
    }

    /// Reads open tabs for currently-running browsers via warm pre-compiled in-process NSAppleScript (~20ms vs ~400ms osascript spawn).
    /// Must be called exclusively on a single serial queue because NSAppleScript is not re-entrant.
    static func browserTabs(apps: [String]) -> [String: Any] {
        let runningNames = Set(NSWorkspace.shared.runningApplications.compactMap { $0.localizedName?.lowercased() })
        let runningBundles = Set(NSWorkspace.shared.runningApplications.compactMap { $0.bundleIdentifier?.lowercased() })
        var rawByApp: [String: String] = [:]
        for appName in apps {
            let low = appName.lowercased()
            let isRunning = runningNames.contains(low)
                || (appName == "Safari" && runningBundles.contains("com.apple.safari"))
                || (appName == "Google Chrome" && runningBundles.contains("com.google.chrome"))
                || (appName == "Brave Browser" && runningBundles.contains("com.brave.browser"))
                || (appName == "Microsoft Edge" && runningBundles.contains("com.microsoft.edgemac"))
            guard isRunning else { continue }
            let script: NSAppleScript
            if let cached = compiledBrowserTabScripts[appName] {
                script = cached
            } else if let created = NSAppleScript(source: browserTabsSource(for: appName)) {
                var compileErr: NSDictionary?
                _ = created.compileAndReturnError(&compileErr)
                compiledBrowserTabScripts[appName] = created
                script = created
            } else {
                continue
            }
            var execErr: NSDictionary?
            let res = script.executeAndReturnError(&execErr)
            if execErr == nil, let str = res.stringValue, !str.isEmpty {
                rawByApp[appName] = str
            }
        }
        return ["raw": rawByApp]
    }

    /// Unified focused-window resolution for `app`: maps its AX `kAXFocusedWindowAttribute` (or
    /// `kAXMainWindowAttribute` fallback when focus sits in a floating popover/sheet/AutoFill bubble)
    /// frame to its matching visible layer-0 Quartz `windowId` (`frameDistance <= 16` + title tie-break).
    /// Falls back to `frontmostWindowId(pid:)` ONLY if AX returns no frame at all.
    static func focusedWindowId(for app: NSRunningApplication) -> UInt32? {
        let pid = app.processIdentifier
        var axCandidates: [(frame: CGRect, title: String)] = []
        if AXIsProcessTrusted() {
            let root = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(root, 0.12)
            for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
                if let win = child(root, attr), let frame = axFrame(win) {
                    let title = string(win, kAXTitleAttribute) ?? ""
                    if !axCandidates.contains(where: { frameDistance($0.frame, frame) <= 2 && $0.title == title }) {
                        axCandidates.append((frame, title))
                    }
                }
            }
        }
        guard !axCandidates.isEmpty else {
            return frontmostWindowId(pid: pid)
        }
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var layer0Windows: [(id: UInt32, rect: CGRect, title: String)] = []
        for entry in list {
            guard let entryPid = entry[kCGWindowOwnerPID as String] as? pid_t, entryPid == pid,
                  (entry[kCGWindowLayer as String] as? Int) == 0,
                  let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary),
                  rect.width > 1, rect.height > 1 else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.05 else { continue }
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOverlayWindowTitle(title) { continue }
            layer0Windows.append((wid, rect, title))
        }
        for candidate in axCandidates {
            var near: [(id: UInt32, dist: CGFloat, title: String)] = []
            for win in layer0Windows {
                let dist = frameDistance(win.rect, candidate.frame)
                if dist <= 16 {
                    near.append((win.id, dist, win.title))
                }
            }
            guard !near.isEmpty else { continue }
            if !candidate.title.isEmpty {
                let titled = near.filter { $0.title == candidate.title }
                if let best = titled.min(by: { $0.dist < $1.dist }) { return best.id }
            }
            return near.min(by: { $0.dist < $1.dist })?.id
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
        if !secure, let text = string(element, kAXPlaceholderValueAttribute) { return text }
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

enum ScreenControlEyesError: Error {
    case code(String)
}

extension ScreenControlEyes {
    /// Frontmost ordinary app (or preferred target app/window) on this display. Exclude covered centers,
    /// including controls underneath DAEX and dialogs from the same app.
    static func tree(
        _ display: UInt32?,
        deadline: Double,
        preferredPid: Int32? = nil,
        preferredWindowId: UInt32? = nil
    ) -> [String: Any] {
        guard CACurrentMediaTime() < deadline, AXIsProcessTrusted() else { return [:] }
        let ids = ScreenControlDisplays.all()
        let selected: UInt32? = display ?? ids.first { CGDisplayIsMain($0) != 0 } ?? ids.first
        guard let screenID = selected, ids.contains(screenID) else { return [:] }
        let screen = CGDisplayBounds(screenID)
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var covers: [CGRect] = []
        var otherCovers: [CGRect] = []
        typealias TreeCandidate = (app: NSRunningApplication, rect: CGRect, windowId: UInt32, title: String, area: CGFloat, covers: [CGRect], otherCovers: [CGRect])
        var regularCandidates: [TreeCandidate] = []
        var complete = true
        for entry in list {
            guard CACurrentMediaTime() < deadline else { return [:] }
            guard let pid = entry[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  let layer = entry[kCGWindowLayer as String] as? Int, layer >= 0, layer <= 25,
                  let raw = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary), rect.intersects(screen),
                  rect.width > 1, rect.height > 1 else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.05 else { continue }
            let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0
            let app = NSRunningApplication(processIdentifier: pid)
            if layer > 0 {
                continue
            }
            guard let app, app.activationPolicy == .regular, !protected(app) else {
                covers.append(rect)
                otherCovers.append(rect)
                continue
            }
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if isOverlayWindowTitle(title) {
                covers.append(rect)
                continue
            }
            // Skip Finder's full-screen desktop backdrop window in AX tree selection as well.
            if app.bundleIdentifier == "com.apple.finder",
               rect.width >= screen.width - 4,
               rect.height >= screen.height - 4,
               title.isEmpty {
                continue
            }
            if rect.width >= 160 && rect.height >= 120 {
                regularCandidates.append((app, rect, wid, title, rect.width * rect.height, covers, otherCovers))
            }
            covers.append(rect)
            otherCovers.append(rect)
        }
        guard !regularCandidates.isEmpty else { return [:] }

        func pickBestTree(for targetPid: pid_t) -> TreeCandidate? {
            let ownWins = regularCandidates.filter { $0.app.processIdentifier == targetPid }
            guard !ownWins.isEmpty else { return nil }
            if let preferredWindowId, let exact = ownWins.first(where: { $0.windowId == preferredWindowId }) {
                return exact
            }
            let maxArea = ownWins.map(\.area).max() ?? 0
            if let substantial = ownWins.first(where: { $0.area >= maxArea * 0.25 && !($0.rect.width <= 300 && $0.rect.height <= 300 && $0.title.isEmpty && maxArea > $0.area * 1.5) }) {
                return substantial
            }
            return ownWins.max(by: { $0.area < $1.area })
        }

        let picked: TreeCandidate
        if let preferredWindowId {
            // An exact window wins over any app-level guess and fails closed if gone.
            guard let exact = regularCandidates.first(where: { $0.windowId == preferredWindowId }) else { return [:] }
            picked = exact
        } else if let preferredPid, let matched = pickBestTree(for: preferredPid) {
            picked = matched
        } else if let frontSubstantial = regularCandidates.first(where: { !($0.rect.width <= 300 && $0.rect.height <= 300 && $0.title.isEmpty) }),
                  let matched = pickBestTree(for: frontSubstantial.app.processIdentifier) {
            picked = matched
        } else {
            picked = pickBestTree(for: regularCandidates[0].app.processIdentifier) ?? regularCandidates[0]
        }
        let chosen = (app: picked.app, rect: picked.rect, windowId: picked.windowId)
        covers = picked.covers
        otherCovers = picked.otherCovers
        // Exclude tiny same-app stub windows from blocking controls on the main window.
        let nonSelfOtherCovers = otherCovers.filter { $0.width > 300 || $0.height > 300 }
        covers = covers.filter { cover in !(cover.width <= 300 && cover.height <= 300 && picked.rect.contains(cover)) }
        otherCovers = nonSelfOtherCovers
        let root = AXUIElementCreateApplication(chosen.app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.08)
        enableManualAccessibilityIfNeeded(pid: chosen.app.processIdentifier, root: root)
        guard let window = matchingWindow(root, rect: chosen.rect, deadline: deadline) else { return [:] }

        // Walk visible floating popovers, sheets, and open NSMenus (layer 1..105) first so open AXMenu / AXMenuItem /
        // AXSheet / AXPopover controls are first-class AX targets and never starved by large background windows.
        var popoverElements: [[String: Any]] = []
        var popoverCovers = covers
        var walkedPopRoots: [AXUIElement] = []
        let popovers = visibleFloatingPopovers(screen: screen, activePid: chosen.app.processIdentifier)
        for pop in popovers.prefix(2) where CACurrentMediaTime() + 0.035 < deadline {
            let popRoot = AXUIElementCreateApplication(pop.pid)
            AXUIElementSetMessagingTimeout(popRoot, 0.05)
            enableManualAccessibilityIfNeeded(pid: pop.pid, root: popRoot)
            let popDeadline = min(deadline, CACurrentMediaTime() + 0.065)
            var popComplete = true
            if let axContainer = resolvePopupAXRoot(
                pid: pop.pid,
                root: popRoot,
                rect: pop.rect,
                layer: pop.layer,
                deadline: popDeadline,
                activePid: chosen.app.processIdentifier
            ),
               !walkedPopRoots.contains(where: { CFEqual($0, axContainer) }) {
                walkedPopRoots.append(axContainer)
                let found = walk(axContainer, visible: screen.intersection(pop.rect), covers: popoverCovers, deadline: popDeadline, complete: &popComplete)
                if !found.isEmpty {
                    popoverElements.append(contentsOf: found)
                    popoverCovers.append(pop.rect)
                }
            }
        }

        // Also walk any AXSheet / AXPopover attached directly to `window` (e.g. NSSavePanel sheet) with full-screen
        // visibility so controls extending past `chosen.rect` or sitting over a deep DOM are always discoverable.
        for sheet in attachedSheetsAndPopovers(of: window).prefix(2) where CACurrentMediaTime() + 0.03 < deadline {
            if walkedPopRoots.contains(where: { CFEqual($0, sheet) }) { continue }
            walkedPopRoots.append(sheet)
            let sheetDeadline = min(deadline, CACurrentMediaTime() + 0.065)
            var sheetComplete = true
            let sheetFrame = axFrame(sheet)
            let sheetVisible = sheetFrame.map { screen.intersection($0) } ?? screen
            let found = walk(sheet, visible: sheetVisible, covers: popoverCovers, deadline: sheetDeadline, complete: &sheetComplete)
            if !found.isEmpty {
                popoverElements.append(contentsOf: found)
                if let sheetFrame { popoverCovers.append(sheetFrame) }
            }
        }

        // Expose top-level macOS menu bar items (and any currently-open AXMenu dropdown) for the frontmost app
        // within a tight ~25ms budget so menu-bar actions are directly discoverable without starving the window walk.
        var menuBarElements: [[String: Any]] = []
        if chosen.app.processIdentifier == NSWorkspace.shared.frontmostApplication?.processIdentifier,
           CACurrentMediaTime() + 0.01 < deadline {
            let menuBarDeadline = min(deadline, CACurrentMediaTime() + 0.025)
            if let menuBar = child(root, kAXMenuBarAttribute) {
                AXUIElementSetMessagingTimeout(menuBar, 0.015)
                var barChildrenRaw: CFTypeRef?
                if AXUIElementCopyAttributeValue(menuBar, kAXChildrenAttribute as CFString, &barChildrenRaw) == .success,
                   let barItems = barChildrenRaw as? [AXUIElement] {
                    let itemKeys = [kAXRoleAttribute, kAXTitleAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXChildrenAttribute] as CFArray
                    let subKeys = [kAXRoleAttribute, kAXPositionAttribute, kAXSizeAttribute] as CFArray
                    var foundOpenMenu = false
                    for item in barItems.prefix(20) where menuBarElements.count < 16 && CACurrentMediaTime() < menuBarDeadline {
                        AXUIElementSetMessagingTimeout(item, 0.01)
                        var itemValsRaw: CFArray?
                        guard AXUIElementCopyMultipleAttributeValues(item, itemKeys, [], &itemValsRaw) == .success,
                              let itemVals = itemValsRaw as? [AnyObject], itemVals.count == 6,
                              let role = itemVals[0] as? String, role == kAXMenuBarItemRole else { continue }
                        let title = ((itemVals[1] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !title.isEmpty, title != "Apple", title != "" else { continue }
                        var origin = CGPoint.zero
                        var size = CGSize.zero
                        guard CFGetTypeID(itemVals[2]) == AXValueGetTypeID(),
                              CFGetTypeID(itemVals[3]) == AXValueGetTypeID(),
                              AXValueGetValue(itemVals[2] as! AXValue, .cgPoint, &origin),
                              AXValueGetValue(itemVals[3] as! AXValue, .cgSize, &size),
                              size.width > 0, size.height > 0 else { continue }
                        let center = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
                        guard screen.contains(center) else { continue }
                        menuBarElements.append([
                            "label": String(title.prefix(200)),
                            "role": role,
                            "x": center.x,
                            "y": center.y,
                            "width": size.width,
                            "height": size.height,
                            "enabled": itemVals[4] as? Bool ?? true,
                        ])
                        if !foundOpenMenu, let subItems = itemVals[5] as? [AXUIElement] {
                            for sub in subItems.prefix(4) where CACurrentMediaTime() < menuBarDeadline {
                                AXUIElementSetMessagingTimeout(sub, 0.01)
                                var subValsRaw: CFArray?
                                guard AXUIElementCopyMultipleAttributeValues(sub, subKeys, [], &subValsRaw) == .success,
                                      let subVals = subValsRaw as? [AnyObject], subVals.count == 3,
                                      subVals[0] as? String == kAXMenuRole else { continue }
                                var subOrigin = CGPoint.zero
                                var subSize = CGSize.zero
                                guard CFGetTypeID(subVals[1]) == AXValueGetTypeID(),
                                      CFGetTypeID(subVals[2]) == AXValueGetTypeID(),
                                      AXValueGetValue(subVals[1] as! AXValue, .cgPoint, &subOrigin),
                                      AXValueGetValue(subVals[2] as! AXValue, .cgSize, &subSize),
                                      subSize.width > 1, subSize.height > 1 else { continue }
                                let subFrame = CGRect(origin: subOrigin, size: subSize)
                                guard screen.intersects(subFrame) else { continue }
                                foundOpenMenu = true
                                if !walkedPopRoots.contains(where: { CFEqual($0, sub) }) {
                                    walkedPopRoots.append(sub)
                                    var menuComplete = true
                                    let found = walk(sub, visible: screen.intersection(subFrame), covers: popoverCovers, deadline: menuBarDeadline, complete: &menuComplete)
                                    if !found.isEmpty {
                                        popoverElements.append(contentsOf: found)
                                        popoverCovers.append(subFrame)
                                    }
                                }
                                break
                            }
                        }
                    }
                }
            }
        }

        let mainElements = walk(window, visible: screen.intersection(chosen.rect), covers: popoverCovers, deadline: deadline, complete: &complete)
        let elements = popoverElements + mainElements + menuBarElements
        return [
            "owner": chosen.app.bundleIdentifier ?? chosen.app.localizedName ?? "",
            "pid": chosen.app.processIdentifier,
            "windowId": chosen.windowId,
            "elements": elements,
            "complete": complete && otherCovers.isEmpty && popoverElements.isEmpty,
        ]
    }

    /// Returns any `AXSheet` or `AXPopover` elements attached directly to `window`.
    private static func attachedSheetsAndPopovers(of window: AXUIElement) -> [AXUIElement] {
        var found: [AXUIElement] = []
        var rawSheets: CFTypeRef?
        if AXUIElementCopyAttributeValue(window, "AXSheets" as CFString, &rawSheets) == .success,
           let sheets = rawSheets as? [AXUIElement] {
            found.append(contentsOf: sheets)
        }
        var rawChildren: CFTypeRef?
        if AXUIElementCopyAttributeValue(window, kAXChildrenAttribute as CFString, &rawChildren) == .success,
           let children = rawChildren as? [AXUIElement] {
            for item in children.prefix(24) {
                let role = string(item, kAXRoleAttribute)
                if role == kAXSheetRole || role == kAXPopoverRole {
                    if !found.contains(where: { CFEqual($0, item) }) {
                        found.append(item)
                    }
                }
            }
        }
        return found
    }

    /// Resolves the AX container (`AXMenu`, `AXPopover`, `AXSheet`, or matching `AXWindow`) for a visible
    /// `layer > 0` Quartz popup/menu/sheet window without ever falling back to a background main window.
    private static func resolvePopupAXRoot(
        pid: pid_t,
        root: AXUIElement,
        rect: CGRect,
        layer: Int,
        deadline: Double,
        activePid: pid_t? = nil
    ) -> AXUIElement? {
        // 1. For non-menu floating panels/sheets/popovers, check AXWindows by exact frame match (no fallbackFirst).
        if layer != 101, let win = matchingWindow(root, rect: rect, deadline: deadline, fallbackFirst: false) {
            return win
        }
        // 2. Check direct app AX children for open AXMenu / AXPopover / AXSheet containers intersecting `rect`.
        var rawChildren: CFTypeRef?
        if CACurrentMediaTime() < deadline,
           AXUIElementCopyAttributeValue(root, kAXChildrenAttribute as CFString, &rawChildren) == .success,
           let children = rawChildren as? [AXUIElement] {
            for item in children.prefix(16) {
                let role = string(item, kAXRoleAttribute)
                guard role == kAXMenuRole || role == kAXPopoverRole || role == kAXSheetRole else { continue }
                if let frame = axFrame(item), frame.intersects(rect) {
                    return item
                }
            }
        }
        // 3. Probe AX hit-testing inside `rect` and climb to the enclosing AXMenu / AXPopover / AXSheet.
        let probes = [
            CGPoint(x: rect.midX, y: rect.midY),
            CGPoint(x: rect.minX + min(24, rect.width * 0.25), y: rect.minY + min(20, rect.height * 0.25)),
        ]
        for probe in probes where CACurrentMediaTime() < deadline {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(root, Float(probe.x), Float(probe.y), &hit) != .success || hit == nil {
                let system = AXUIElementCreateSystemWide()
                AXUIElementSetMessagingTimeout(system, 0.03)
                _ = AXUIElementCopyElementAtPosition(system, Float(probe.x), Float(probe.y), &hit)
            }
            if hit == nil, let activePid, activePid != pid {
                let activeRoot = AXUIElementCreateApplication(activePid)
                AXUIElementSetMessagingTimeout(activeRoot, 0.03)
                _ = AXUIElementCopyElementAtPosition(activeRoot, Float(probe.x), Float(probe.y), &hit)
            }
            guard let start = hit else { continue }
            var hitPid: pid_t = 0
            AXUIElementGetPid(start, &hitPid)
            guard hitPid == pid || (activePid != nil && hitPid == activePid) else { continue }
            var current: AXUIElement? = start
            var bestContainer: AXUIElement?
            for _ in 0..<6 {
                guard let node = current, let role = string(node, kAXRoleAttribute) else { break }
                if role == kAXMenuRole || role == kAXPopoverRole || role == kAXSheetRole {
                    bestContainer = node
                } else if role == kAXWindowRole {
                    if bestContainer == nil, let frame = axFrame(node), frameDistance(frame, rect) <= 24 {
                        bestContainer = node
                    }
                    break
                } else if role == kAXApplicationRole {
                    break
                }
                current = child(node, kAXParentAttribute)
            }
            if let bestContainer { return bestContainer }
        }
        // 4. For open top menu-bar dropdowns (layer == 101), inspect the app's AXMenuBar for an open AXMenu child.
        if layer == 101, CACurrentMediaTime() < deadline, let menuBar = child(root, kAXMenuBarAttribute) {
            var barChildrenRaw: CFTypeRef?
            if AXUIElementCopyAttributeValue(menuBar, kAXChildrenAttribute as CFString, &barChildrenRaw) == .success,
               let barItems = barChildrenRaw as? [AXUIElement] {
                for item in barItems.prefix(20) where CACurrentMediaTime() < deadline {
                    var itemChildrenRaw: CFTypeRef?
                    guard AXUIElementCopyAttributeValue(item, kAXChildrenAttribute as CFString, &itemChildrenRaw) == .success,
                          let subItems = itemChildrenRaw as? [AXUIElement] else { continue }
                    for sub in subItems.prefix(4) where string(sub, kAXRoleAttribute) == kAXMenuRole {
                        if let frame = axFrame(sub), frame.intersects(rect) {
                            return sub
                        }
                    }
                }
            }
        }
        return nil
    }

    private static func matchingWindow(
        _ root: AXUIElement,
        rect: CGRect,
        deadline: Double,
        fallbackFirst: Bool = true
    ) -> AXUIElement? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &raw) == .success,
              let windows = raw as? [AXUIElement] else { return nil }
        let keys = [kAXPositionAttribute, kAXSizeAttribute] as CFArray
        let tolerance: CGFloat = fallbackFirst ? 4 : 8
        for window in windows.prefix(32) {
            if CACurrentMediaTime() >= deadline { break }
            AXUIElementSetMessagingTimeout(window, 0.02)
            var attrs: CFArray?
            var origin = CGPoint.zero
            var size = CGSize.zero
            guard AXUIElementCopyMultipleAttributeValues(window, keys, [], &attrs) == .success,
                  let values = attrs as? [AnyObject], values.count == 2,
                  CFGetTypeID(values[0]) == AXValueGetTypeID(), CFGetTypeID(values[1]) == AXValueGetTypeID(),
                  AXValueGetValue(values[0] as! AXValue, .cgPoint, &origin),
                  AXValueGetValue(values[1] as! AXValue, .cgSize, &size) else { continue }
            if abs(rect.minX - origin.x) <= tolerance, abs(rect.minY - origin.y) <= tolerance,
               abs(rect.width - size.width) <= tolerance, abs(rect.height - size.height) <= tolerance { return window }
        }
        return fallbackFirst ? windows.first : nil
    }

    private static func walk(_ window: AXUIElement, visible: CGRect, covers: [CGRect], deadline: Double, complete: inout Bool) -> [[String: Any]] {
        let keys = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                    kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXChildrenAttribute,
                    kAXHelpAttribute, "AXPlaceholderValue"] as CFArray
        var out: [[String: Any]] = []
        var queue = [(window, 0)]
        var index = 0
        while index < queue.count && out.count < 280 && CACurrentMediaTime() < deadline {
            let (node, depth) = queue[index]
            index += 1
            // 80ms per-node timeout prevents cross-process Safari AXWebArea IPC from dropping the whole webpage at 20ms, while overall `deadline` still caps total walk time.
            AXUIElementSetMessagingTimeout(node, 0.08)
            var raw: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(node, keys, [], &raw) == .success,
                  let values = raw as? [AnyObject], values.count == 10,
                  let role = values[0] as? String else { complete = false; continue }
            if values[1] as? String == kAXSecureTextFieldSubrole { continue }

            var origin = CGPoint.zero
            var size = CGSize.zero
            let hasRect = CFGetTypeID(values[4]) == AXValueGetTypeID()
                && CFGetTypeID(values[5]) == AXValueGetTypeID()
                && AXValueGetValue(values[4] as! AXValue, .cgPoint, &origin)
                && AXValueGetValue(values[5] as! AXValue, .cgSize, &size)
                && size.width > 0 && size.height > 0
            let nodeRect = hasRect ? CGRect(origin: origin, size: size) : .null

            // Prune completely off-screen containers so below-the-fold DOM nodes never starve visible controls in the BFS budget.
            let offscreenContainer = depth > 0
                && hasRect
                && !visible.intersects(nodeRect)
                && (role == kAXGroupRole || role == kAXScrollAreaRole || role == "AXList" || role == "AXTable" || role == "AXOutline" || role == "AXRow")
            if !offscreenContainer, let children = values[7] as? [AXUIElement], !children.isEmpty {
                let remaining = depth < 24 ? 1_800 - queue.count : 0
                if children.count > remaining { complete = false }
                queue.append(contentsOf: children.prefix(remaining).map { ($0, depth + 1) })
            }
            guard depth > 0, role != kAXGroupRole, role != "AXWebArea", role != kAXScrollAreaRole,
                  role != kAXMenuRole, role != kAXSheetRole, role != kAXPopoverRole, hasRect else { continue }
            let center = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
            guard visible.contains(center), !covers.contains(where: { $0.contains(center) }) else { continue }
            var label = [values[2], values[3], values[8], values[9]]
                .compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty } ?? ""
            // Never fetch values from editable fields.
            if label.isEmpty && role == kAXStaticTextRole { label = string(node, kAXValueAttribute) ?? "" }
            if label.isEmpty && (role == kAXButtonRole || role == "AXLink" || role == kAXMenuItemRole),
               let children = values[7] as? [AXUIElement] {
                for child in children.prefix(4) where CACurrentMediaTime() < deadline {
                    AXUIElementSetMessagingTimeout(child, 0.008)
                    let childRole = string(child, kAXRoleAttribute)
                    if childRole == kAXStaticTextRole || childRole == kAXGroupRole,
                       let title = string(child, kAXValueAttribute) ?? string(child, kAXTitleAttribute) ?? string(child, kAXDescriptionAttribute) {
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
