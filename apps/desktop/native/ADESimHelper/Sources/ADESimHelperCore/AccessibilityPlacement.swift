import Foundation
import AppKit
import ObjectiveC.runtime

/// ADE's additions to the vendored `AccessibilityBridge`
/// (`Vendor/serve-sim/AccessibilityBridge.swift`), kept out of `Vendor/`:
///
/// - which caps cut a describe short (`Description`, `limits`);
/// - placing an iPadOS window's elements on the screen (`placeTree`,
///   `alignToGrabber`, `placeLater`, with `WindowPlacement`);
/// - the one-element reads behind `ax-hit` and `ax-focused`
///   (`describeElement`, `focusedElement`);
/// - which elements also get their value description (`adjustableRoles`).
///
/// The vendored file keeps only the small hooks that call into these, listed
/// in `Vendor/serve-sim/VENDORED.md`.
extension AccessibilityBridge {
    static let maxProbePoints = 600
    static let maxSearchScanElements = 3000

    /// The tree, and which caps cut the walk short (ADE patch): `elements`
    /// (500 serialized, or 3000 scanned during `ax-find`), `depth` (80 levels)
    /// or `probe-points` (600 grid hit-tests). Empty when the walk saw
    /// everything it was looking for.
    struct Description {
        let json: Data
        let populated: Bool
        let truncatedBy: [String]
        /// A window could not be placed on the screen (ADE patch, see
        /// `WindowPlacement`), so some frames stayed relative to it.
        let unplaced: Bool
    }

    static let limits: [String: Int] = [
        "elements": maxSerializedElements,
        "search-scan": maxSearchScanElements,
        "depth": maxSerializationDepth,
        "probe-points": maxProbePoints,
    ]

    /// Whether any element is still marked `ADEUnplaced`.
    static func anyUnplaced(_ node: [String: Any]) -> Bool {
        if node["ADEUnplaced"] as? Bool == true { return true }
        return ((node["children"] as? [[String: Any]]) ?? []).contains(where: anyUnplaced)
    }

    private static func frameOf(_ node: [String: Any]) -> CGRect? {
        guard let frame = node["frame"] as? [String: Any],
              let x = frame["x"] as? CGFloat, let y = frame["y"] as? CGFloat,
              let width = frame["width"] as? CGFloat, let height = frame["height"] as? CGFloat else { return nil }
        return CGRect(x: x, y: y, width: width, height: height)
    }

    /// Places each window the walk saw (its elements carry `ADEContext`) and
    /// moves their frames onto the screen; what cannot be placed is marked
    /// `ADEUnplaced` and keeps its window-relative frame.
    static func placeTree(_ root: [String: Any], placement: WindowPlacement) -> [String: Any] {
        var leaves: [UInt32: [CGRect]] = [:]
        var first: [UInt32: CGRect] = [:]
        var order: [UInt32] = []
        func collect(_ node: [String: Any]) {
            let children = (node["children"] as? [[String: Any]]) ?? []
            if let context = (node["ADEContext"] as? Int).map(UInt32.init), let frame = frameOf(node) {
                if first[context] == nil {
                    first[context] = frame
                    order.append(context)
                }
                if children.isEmpty { leaves[context, default: []].append(frame) }
            }
            children.forEach(collect)
        }
        collect(root)
        // A scroll view's rows past the window's edge are in the tree too, but
        // nothing answers there: only leaves inside the window can vote.
        let rootContext = (root["ADEContext"] as? Int).map(UInt32.init)
        let window = frameOf(root)
        for context in order {
            var candidates = leaves[context] ?? []
            if context == rootContext, let window {
                candidates = candidates.filter { window.insetBy(dx: -0.5, dy: -0.5).contains($0) }
            }
            _ = placement.place(context: context, leaves: candidates, any: first[context] ?? .zero, isWindow: context == rootContext)
        }
        func move(_ node: [String: Any]) -> [String: Any] {
            var node = node
            if let context = (node["ADEContext"] as? Int).map(UInt32.init) {
                if let offset = placement.knownOffset(context: context), var frame = node["frame"] as? [String: Any],
                   let x = frame["x"] as? CGFloat, let y = frame["y"] as? CGFloat {
                    frame["x"] = x + offset.x
                    frame["y"] = y + offset.y
                    node["frame"] = frame
                } else {
                    node["ADEUnplaced"] = true
                }
            }
            if let children = node["children"] as? [[String: Any]] {
                node["children"] = children.map(move)
            }
            return node
        }
        return move(root)
    }

    /// The grid's coverage, from frames already on the screen: the same rule
    /// as the walk (a leaf blocks probes, a container does not, a bar shields
    /// its own area).
    static func cover(_ node: [String: Any], into coverage: inout AccessibilityCoverage) {
        let children = (node["children"] as? [[String: Any]]) ?? []
        if let frame = frameOf(node) {
            coverage.insert(frame, hasWalkedChildren: !children.isEmpty, role: node["type"] as? String)
        }
        for child in children { cover(child, into: &coverage) }
    }

    /// The window's resize grabber is SpringBoard's, drawn in screen points,
    /// and its centre is the window's corner (its value names which). Where
    /// the app's own grabber is on the screen, the window origin it gives
    /// wins over the hit-test measurement: for a window hanging off the
    /// screen's edge, hit-tests answer in a space shifted from what is drawn
    /// (measured on iPadOS 27), and taps go where things are drawn.
    static func alignToGrabber(_ root: [String: Any], placement: WindowPlacement) -> (root: [String: Any], shift: CGPoint?) {
        guard let rootContext = (root["ADEContext"] as? Int).map(UInt32.init),
              let measured = placement.knownOffset(context: rootContext),
              let window = frameOf(root) else { return (root, nil) }
        let label = (root["AXLabel"] as? String).map { "Resize \($0)" }
        func findGrabber(_ node: [String: Any]) -> [String: Any]? {
            if node["AXUniqueId"] as? String == "resize-grabber",
               label == nil || node["AXLabel"] as? String == nil || node["AXLabel"] as? String == label {
                return node
            }
            for child in (node["children"] as? [[String: Any]]) ?? [] {
                if let found = findGrabber(child) { return found }
            }
            return nil
        }
        guard let grabber = findGrabber(root), let corner = frameOf(grabber) else { return (root, nil) }
        let names = ((grabber["AXValue"] as? String) ?? "").lowercased()
        let originX = names.contains("left") ? corner.midX : corner.midX - window.width
        let originY = names.contains("top") ? corner.midY : corner.midY - window.height
        let dx = ((originX - window.minX) * 2).rounded() / 2
        let dy = ((originY - window.minY) * 2).rounded() / 2
        guard abs(dx) > 2 || abs(dy) > 2 else { return (root, nil) }
        // Every window context placed with the app window's offset moves
        // with it (the keyboard's toolbar is the app window's).
        let corrected = CGPoint(x: measured.x + dx, y: measured.y + dy)
        var moved = Set(placement.contexts(withOffset: measured))
        if let grabberContext = (grabber["ADEContext"] as? Int).map(UInt32.init) { moved.remove(grabberContext) }
        for context in moved { placement.correct(context: context, to: corrected) }
        func shift(_ node: [String: Any]) -> [String: Any] {
            var node = node
            if let context = (node["ADEContext"] as? Int).map(UInt32.init), moved.contains(context),
               node["ADEUnplaced"] as? Bool != true,
               var frame = node["frame"] as? [String: Any],
               let x = frame["x"] as? CGFloat, let y = frame["y"] as? CGFloat {
                frame["x"] = x + dx
                frame["y"] = y + dy
                node["frame"] = frame
            }
            if let children = node["children"] as? [[String: Any]] {
                node["children"] = children.map(shift)
            }
            return node
        }
        return (shift(root), CGPoint(x: dx, y: dy))
    }

    /// Frames written before their window was placed (a container whose
    /// window was measured from a later child): moved now, and the marks
    /// dropped. What stays marked could not be placed at all.
    static func placeLater(_ node: [String: Any], placement: WindowPlacement) -> [String: Any] {
        var node = node
        if node["ADEUnplaced"] as? Bool == true,
           let context = (node["ADEContext"] as? Int).map(UInt32.init),
           let offset = placement.knownOffset(context: context),
           var frame = node["frame"] as? [String: Any],
           let x = frame["x"] as? CGFloat, let y = frame["y"] as? CGFloat {
            frame["x"] = x + offset.x
            frame["y"] = y + offset.y
            node["frame"] = frame
            node.removeValue(forKey: "ADEUnplaced")
        }
        node.removeValue(forKey: "ADEContext")
        if let children = node["children"] as? [[String: Any]] {
            node["children"] = children.map { placeLater($0, placement: placement) }
        }
        return node
    }

    /// The window context an element belongs to (ADE patch): each iPadOS
    /// window is its own, and so is SpringBoard's status bar.
    static func contextId(of element: NSObject) -> UInt32? {
        let selector = NSSelectorFromString("_windowContextId")
        guard element.responds(to: selector), let imp = element.method(for: selector) else { return nil }
        typealias ContextFunc = @convention(c) (AnyObject, Selector) -> UInt32
        return unsafeBitCast(imp, to: ContextFunc.self)(element, selector)
    }

    /// SpringBoard's element (the status bar, window controls, resize
    /// grabbers): its frame is in screen (framebuffer) points, never relative
    /// to a window.
    func isSystemElement(_ element: NSObject) -> Bool {
        guard let translation = element.value(forKey: "translation") as? NSObject,
              let pid = (translation.value(forKey: "pid") as? NSNumber)?.int32Value, pid > 0 else { return false }
        lock.lock()
        let known = systemPids[pid]
        lock.unlock()
        if let known { return known }
        let system = Self.bundleIdForPid(pid) == "com.apple.springboard"
        lock.lock()
        systemPids[pid] = system
        lock.unlock()
        return system
    }

    /// One hit-test at a screen point, as `WindowPlacement` reads it: the
    /// element's own (window-relative) frame and its window context.
    private func placementHitTest(token: String, displayId: UInt32, toProbe: @escaping (CGPoint) -> CGPoint,
                                  systemFrame: @escaping (CGRect) -> CGRect) -> (CGPoint) -> WindowPlacement.Hit? {
        guard let translator,
              let pointIMP = translator.method(for: NSSelectorFromString("objectAtPoint:displayId:bridgeDelegateToken:")),
              let macIMP = translator.method(for: NSSelectorFromString("macPlatformElementFromTranslation:")) else {
            return { _ in nil }
        }
        let pointSel = NSSelectorFromString("objectAtPoint:displayId:bridgeDelegateToken:")
        let macSel = NSSelectorFromString("macPlatformElementFromTranslation:")
        typealias PointFunc = @convention(c) (AnyObject, Selector, CGPoint, UInt32, NSString) -> AnyObject?
        typealias MacFunc = @convention(c) (AnyObject, Selector, AnyObject) -> AnyObject?
        let objectAtPoint = unsafeBitCast(pointIMP, to: PointFunc.self)
        let toMacElement = unsafeBitCast(macIMP, to: MacFunc.self)
        let turn = currentTurn
        return { [weak self] point in
            let probe = turn?.toFrame(point) ?? toProbe(point)
            guard let self,
                  let translation = objectAtPoint(translator, pointSel, probe, displayId, token as NSString) as? NSObject else {
                return nil
            }
            translation.setValue(token, forKey: "bridgeDelegateToken")
            guard let element = toMacElement(translator, macSel, translation) as? NSObject else { return nil }
            if let inner = element.value(forKey: "translation") as? NSObject {
                inner.setValue(token, forKey: "bridgeDelegateToken")
            }
            let frame = (element as? NSAccessibilityElement)?.accessibilityFrame() ?? .zero
            guard self.isSystemElement(element) else {
                return WindowPlacement.Hit(frame: frame, context: Self.contextId(of: element))
            }
            // SpringBoard's chrome is told by its identifier, label and value.
            return WindowPlacement.Hit(
                frame: systemFrame(frame),
                context: Self.contextId(of: element),
                system: true,
                identifier: self.stringValue(element, key: "accessibilityIdentifier"),
                label: self.stringValue(element, key: "accessibilityLabel"),
                value: self.stringValue(element, key: "accessibilityValue")
            )
        }
    }

    func makePlacement(
        udid: String,
        token: String,
        displayId: UInt32,
        rootElement: NSObject,
        displayOrientation: String?,
        displaySize: CGSize?,
        allowSearch: Bool
    ) -> WindowPlacement {
        let rootFrame = (rootElement as? NSAccessibilityElement)?.accessibilityFrame() ?? .zero
        let foldable = displayId != 0 || displayOrientation != nil
        let screen = currentTurn?.screen ?? displaySize
        let toProbe = Self.panelProbe(orientation: displayOrientation, screen: screen, fallback: rootFrame)
        let turn = currentTurn
        let panelFrame = Self.panelSystemFrame(orientation: displayOrientation, screen: screen, fallback: rootFrame)
        let systemFrame: (CGRect) -> CGRect = { turn?.toScreen($0) ?? panelFrame($0) }
        return WindowPlacement(
            udid: udid,
            enabled: WindowPlacement.needed(rootFrame: rootFrame, screen: screen),
            rootFrame: rootFrame,
            screen: screen,
            appLabel: stringValue(rootElement, key: "accessibilityLabel"),
            allowSearch: allowSearch,
            foldable: foldable,
            systemFrame: systemFrame,
            hitTest: placementHitTest(token: token, displayId: displayId, toProbe: toProbe, systemFrame: systemFrame)
        )
    }

    /// The frontmost application's root element on a display (ADE patch,
    /// shared by the point and focus reads below).
    private func frontmostRoot(device: NSObject, token: String, displayId: UInt32) throws -> NSObject {
        guard let translator = translator else { throw AccessibilityError.translatorUnavailable }
        let frontmostSel = NSSelectorFromString("frontmostApplicationWithDisplayId:bridgeDelegateToken:")
        typealias FrontmostFunc = @convention(c) (AnyObject, Selector, UInt32, NSString) -> AnyObject?
        guard let frontmostIMP = translator.method(for: frontmostSel) else {
            throw AccessibilityError.translatorUnavailable
        }
        let frontmost = unsafeBitCast(frontmostIMP, to: FrontmostFunc.self)
        guard let translation = frontmost(translator, frontmostSel, displayId, token as NSString) as? NSObject else {
            throw AccessibilityError.noFrontmostApplication
        }
        translation.setValue(token, forKey: "bridgeDelegateToken")
        let macElementSel = NSSelectorFromString("macPlatformElementFromTranslation:")
        typealias MacElementFunc = @convention(c) (AnyObject, Selector, AnyObject) -> AnyObject?
        guard let macIMP = translator.method(for: macElementSel) else {
            throw AccessibilityError.translatorUnavailable
        }
        let toMacElement = unsafeBitCast(macIMP, to: MacElementFunc.self)
        guard let rootElement = toMacElement(translator, macElementSel, translation) as? NSObject else {
            throw AccessibilityError.noFrontmostApplication
        }
        if let rootTranslation = rootElement.value(forKey: "translation") as? NSObject {
            rootTranslation.setValue(token, forKey: "bridgeDelegateToken")
        }
        return rootElement
    }

    private func simDevice(udid: String) throws -> NSObject {
        guard let device = FrameCapture.findSimDevice(udid: udid) else {
            throw NSError(domain: "Accessibility", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "Device \(udid) not found"])
        }
        return device
    }

    /// The one element under a point, with its children (ADE patch). The
    /// point is in the tree's own space (element frames, the picture), so on a
    /// panel whose picture is turned it is turned back into the probe space
    /// first. One hit-test and one small walk: what `fill-element` needs to
    /// read a field back after typing, at a fraction of a full describe.
    /// Returns nil when nothing answers there.
    func describeElement(
        udid: String,
        x: Double,
        y: Double,
        displayId: UInt32 = 0,
        displayOrientation: String? = nil,
        displaySize: CGSize? = nil,
        screenTurn: ScreenTurn? = nil
    ) throws -> Data? {
        try ensureLoaded()
        currentTurn = screenTurn
        defer { currentTurn = nil }
        let device = try simDevice(udid: udid)
        guard let translator = translator else { throw AccessibilityError.translatorUnavailable }
        let token = UUID().uuidString
        registerToken(token, device: device)
        defer { unregisterToken(token) }

        let rootElement = try frontmostRoot(device: device, token: token, displayId: displayId)
        let bounds = (rootElement as? NSAccessibilityElement)?.accessibilityFrame() ?? .zero
        let point = CGPoint(x: x, y: y)
        let probe = screenTurn?.toFrame(point) ?? Self.panelProbe(orientation: displayOrientation, screen: displaySize, fallback: bounds)(point)

        let pointSel = NSSelectorFromString("objectAtPoint:displayId:bridgeDelegateToken:")
        typealias PointFunc = @convention(c) (AnyObject, Selector, CGPoint, UInt32, NSString) -> AnyObject?
        guard let pointIMP = translator.method(for: pointSel) else { throw AccessibilityError.translatorUnavailable }
        let objectAtPoint = unsafeBitCast(pointIMP, to: PointFunc.self)
        let macSel = NSSelectorFromString("macPlatformElementFromTranslation:")
        typealias MacFunc = @convention(c) (AnyObject, Selector, AnyObject) -> AnyObject?
        guard let macIMP = translator.method(for: macSel) else { throw AccessibilityError.translatorUnavailable }
        let toMacElement = unsafeBitCast(macIMP, to: MacFunc.self)

        guard let translation = objectAtPoint(translator, pointSel, probe, displayId, token as NSString) as? NSObject else {
            return nil
        }
        translation.setValue(token, forKey: "bridgeDelegateToken")
        guard let element = toMacElement(translator, macSel, translation) as? NSObject else { return nil }
        if let t = element.value(forKey: "translation") as? NSObject {
            t.setValue(token, forKey: "bridgeDelegateToken")
        }
        var coverage = AccessibilityCoverage()
        var visited = Set<ObjectIdentifier>()
        var remaining = 40
        var truncatedBy = Set<String>()
        let placement = makePlacement(
            udid: udid,
            token: token,
            displayId: displayId,
            rootElement: rootElement,
            displayOrientation: displayOrientation,
            displaySize: displaySize,
            allowSearch: false
        )
        guard let serialized = serialize(
            element: element,
            token: token,
            coverage: &coverage,
            visited: &visited,
            remainingElements: &remaining,
            truncatedBy: &truncatedBy,
            depth: 0,
            placement: placement,
            seed: screenTurn == nil && !placement.enabled ? probe : point
        ) else { return nil }
        return try JSONSerialization.data(withJSONObject: [Self.placeLater(serialized, placement: placement)])
    }

    /// The element with keyboard focus in the frontmost app (ADE patch), or
    /// nil when none has it. `supported` is false when this runtime's
    /// translation does not answer the focus question at all, so "nil" there
    /// means "unknown", not "nothing focused".
    func focusedElement(
        udid: String,
        displayId: UInt32 = 0,
        displayOrientation: String? = nil,
        displaySize: CGSize? = nil,
        screenTurn: ScreenTurn? = nil
    ) throws -> (supported: Bool, element: [String: Any]?) {
        try ensureLoaded()
        currentTurn = screenTurn
        defer { currentTurn = nil }
        let device = try simDevice(udid: udid)
        let token = UUID().uuidString
        registerToken(token, device: device)
        defer { unregisterToken(token) }
        let rootElement = try frontmostRoot(device: device, token: token, displayId: displayId)
        let focusSel = NSSelectorFromString("accessibilityFocusedUIElement")
        let attributeSel = NSSelectorFromString("accessibilityAttributeValue:")
        let focusedValue: Any?
        if rootElement.responds(to: focusSel) {
            focusedValue = rootElement.value(forKey: "accessibilityFocusedUIElement")
        } else if rootElement.responds(to: attributeSel) {
            focusedValue = rootElement.perform(attributeSel, with: "AXFocusedUIElement")?.takeUnretainedValue()
        } else {
            return (false, nil)
        }
        guard let focused = focusedValue as? NSObject, focused !== rootElement else { return (true, nil) }
        if let t = focused.value(forKey: "translation") as? NSObject {
            t.setValue(token, forKey: "bridgeDelegateToken")
        }
        var coverage = AccessibilityCoverage()
        var visited = Set<ObjectIdentifier>()
        var remaining = 1
        var truncatedBy = Set<String>()
        let placement = makePlacement(
            udid: udid,
            token: token,
            displayId: displayId,
            rootElement: rootElement,
            displayOrientation: displayOrientation,
            displaySize: displaySize,
            allowSearch: false
        )
        let serialized = serialize(
            element: focused,
            token: token,
            coverage: &coverage,
            visited: &visited,
            remainingElements: &remaining,
            truncatedBy: &truncatedBy,
            depth: 0,
            placement: placement
        )
        return (true, serialized)
    }

    /// frameToProbe takes unturned bounds. A letterboxed app's own
    /// dimensions cannot supply the origin for a turn of the entire panel.
    private static func panelBounds(orientation: String?, screen: CGSize?, fallback: CGRect) -> CGRect {
        guard let screen else { return fallback }
        let size = orientation?.hasPrefix("landscape") == true
            ? CGSize(width: screen.height, height: screen.width) : screen
        return CGRect(origin: .zero, size: size)
    }

    static func panelProbe(orientation: String?, screen: CGSize?, fallback: CGRect) -> (CGPoint) -> CGPoint {
        frameToProbe(orientation: orientation, bounds: panelBounds(orientation: orientation, screen: screen, fallback: fallback))
    }

    /// SpringBoard returns unturned panel coordinates. Only its frames need
    /// this transform, since app elements report window-relative frames.
    static func panelSystemFrame(orientation: String?, screen: CGSize?, fallback: CGRect) -> (CGRect) -> CGRect {
        let bounds = panelBounds(orientation: orientation, screen: screen, fallback: fallback)
        return ScreenTurn(orientation: orientation, frame: bounds.size).toScreen
    }

    /// The inverse of `probeToFrame` (ADE patch): a point in the tree's own
    /// space turned back into the probe space a hit-test is asked in.
    static func frameToProbe(orientation: String?, bounds: CGRect) -> (CGPoint) -> CGPoint {
        let width = bounds.width, height = bounds.height
        switch orientation?.replacingOccurrences(of: "_", with: "-") {
        case "landscape-left": return { CGPoint(x: $0.y, y: height - $0.x) }
        case "portrait-upside-down": return { CGPoint(x: width - $0.x, y: height - $0.y) }
        case "landscape-right": return { CGPoint(x: width - $0.y, y: $0.x) }
        default: return { $0 }
        }
    }

    /// Roles whose value is a position on a scale (ADE patch, see the value
    /// description above), with the AX prefix stripped as `type` has it.
    static let adjustableRoles: Set<String> = [
        "Slider", "Incrementor", "ValueIndicator", "ProgressIndicator", "LevelIndicator", "ScrollBar",
    ]

    static let toggleRoles: Set<String> = ["CheckBox", "RadioButton", "Switch", "Toggle", "MenuItemCheckbox"]
}

extension AccessibilityCoverage {
    /// An element at least this long on a side, with no walked children, is
    /// a bar or a container whose items iOS hides from the walk (a tab bar, a
    /// nav bar, a scroll view).
    static let barMinSide: CGFloat = 250

    /// Roles that are one thing on the screen however large they are: a
    /// paragraph or a full-width button is a leaf, never a bar, so the grid
    /// skips the points over it and does not take it for a gap between a
    /// bar's items.
    static let leafRoles: Set<String> = [
        "StaticText", "Heading", "Button", "Link", "TextField", "SecureTextField", "TextArea",
    ]

    /// Records one element the walk or the grid found: an element with walked
    /// children is a container (frame dedup only), a large childless one a
    /// bar unless its role is a leaf's, anything else a leaf that blocks
    /// probes over it. A large image stays a bar (an item drawn over it is
    /// still found) but is not hollow: nothing sits between its points.
    mutating func insert(_ frame: NSRect, hasWalkedChildren: Bool, role: String?) {
        if hasWalkedChildren {
            // A collection or custom group may expose only some of its
            // children to the walk. Its uncovered area still needs hit tests.
            insertContainer(frame, discover: role != "Application" && role != "Window")
        } else if max(frame.width, frame.height) >= Self.barMinSide, !Self.leafRoles.contains(role ?? "") {
            insertBar(frame, hollow: role != "Image")
        } else {
            insertLeaf(frame)
        }
    }
}

/// A hint for an unindexed tap (`ax-find`).
/// - `matches`: actionable match hint that lets a full-screen walk skip the grid.
/// - `matchesAnyRole`: used when scanning past the 500-element serialization cap
///   (up to 3,000 nodes) so matching controls deeper in large trees are still
///   found and serialized without bloating the tree response.
final class AccessibilitySearch {
    static let maxExtraMatches = 200

    let query: [String: String]
    var found = false
    var foundExactIdentifier = false
    var remainingScan: Int
    var extraMatches: [[String: Any]] = []

    init(_ query: [String: String], maxScan: Int = AccessibilityBridge.maxSearchScanElements) {
        self.query = query
        self.remainingScan = maxScan
    }

    /// True when the query explicitly requested an `identifier` and this node
    /// is an enabled, actionable control matching the identifier (and every
    /// other criterion in the query).
    func matchesExactIdentifier(_ node: [String: Any]) -> Bool {
        guard let wantedId = query["identifier"], !wantedId.isEmpty else { return false }
        guard node["enabled"] as? Bool != false else { return false }
        guard read(node, "AXUniqueId") == wantedId else { return false }
        return matches(node)
    }

    private func read(_ node: [String: Any], _ key: String) -> String {
        (node[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func normalized(_ value: String) -> String {
        value.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    /// Match any role against the query criteria, used for deep match-only scans
    /// past `maxSerializedElements` (500) up to `maxSearchScanElements` (3,000).
    func matchesAnyRole(_ node: [String: Any]) -> Bool {
        let role = read(node, "type").lowercased()
        if let type = query["type"], role != type.lowercased() { return false }
        if let id = query["identifier"], read(node, "AXUniqueId") != id { return false }
        if let label = query["label"] {
            let wanted = normalized(label)
            let actual = normalized(read(node, "AXLabel"))
            let uniqueId = read(node, "AXUniqueId")
            let exactOrPrefix: Bool
            if actual == wanted {
                exactOrPrefix = true
            } else if actual.hasPrefix(wanted) {
                let nextIndex = actual.index(actual.startIndex, offsetBy: wanted.count)
                if nextIndex == actual.endIndex {
                    exactOrPrefix = true
                } else {
                    let nextChar = actual[nextIndex]
                    exactOrPrefix = !(nextChar.isLetter || nextChar.isNumber)
                }
            } else {
                exactOrPrefix = uniqueId == label
            }
            if !exactOrPrefix { return false }
        }
        if let text = query["text"] {
            let needle = normalized(text)
            let valueDesc = read(node, "AXValueDescription")
            let value = valueDesc.isEmpty ? read(node, "AXValue") : valueDesc
            if !normalized(read(node, "AXLabel")).contains(needle)
                && !normalized(value).contains(needle) {
                return false
            }
        }
        return true
    }

    func matches(_ node: [String: Any]) -> Bool {
        let role = read(node, "type").lowercased()
        // A text child can be enclosed by a higher-priority button.
        guard ["button", "link", "switch", "textfield", "securetextfield", "checkbox", "slider"].contains(role) else { return false }
        if let type = query["type"], role != type.lowercased() { return false }
        if let id = query["identifier"], read(node, "AXUniqueId") != id { return false }
        if let label = query["label"], read(node, "AXLabel").lowercased() != label.lowercased() { return false }
        if let text = query["text"] {
            let needle = normalized(text)
            let value = read(node, "AXValueDescription")
            return normalized(read(node, "AXLabel")).contains(needle)
                || normalized(value.isEmpty ? read(node, "AXValue") : value).contains(needle)
        }
        return true
    }
}
