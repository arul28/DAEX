import CoreGraphics
import Foundation

/// The wire protocol of the co-pilot's stage (`--copilot-stage-v1`): what DAEX
/// draws on the person's own screen, and the input it posts there. The Windows
/// helper (`ADECaptureHelperWin/src/copilot_core.h`) speaks the same lines.
///
/// Points are global screen points with the origin at the top left of the main
/// display, as `CGEvent` counts them.
public enum CopilotTone: String, Sendable, CaseIterable {
    case cyan, emerald, amber, crimson
}

public enum CopilotBorderState: String, Sendable {
    case off, watching, acting, review, takeover
}

public enum CopilotModifier: String, Sendable, CaseIterable {
    case cmd, shift, option, control
}

public enum CopilotAct: Equatable, Sendable {
    case window(action: String, app: String, placement: String?)
    case background(at: CGPoint?, pid: Int32, label: String, text: String?)
    case click(at: CGPoint, right: Bool, count: Int, modifiers: Set<CopilotModifier>)
    case type(String, expectedPid: Int32? = nil, expectedWindowId: UInt32? = nil, requireEditable: Bool = false)
    case press(key: String, modifiers: Set<CopilotModifier>, expectedPid: Int32? = nil, expectedWindowId: UInt32? = nil)
    /// Lines; positive `dy` moves the content down.
    case scroll(at: CGPoint, dx: Int, dy: Int)
    /// Polyline drag path in screen points.
    case drag(points: [CGPoint], modifiers: Set<CopilotModifier>)
}

public enum CopilotCommand: Equatable, Sendable {
    /// `brakePid`: no input is posted once that process is gone.
    case start(tag: Int64, latchPath: String, brakePid: Int32)
    case tree(id: String, displayId: UInt32?)
    case say(String, displayId: UInt32?)
    case ring(id: String, rect: CGRect, label: String?, tone: CopilotTone)
    case arrow(id: String, target: CGPoint, from: CGPoint?, label: String?, tone: CopilotTone)
    case strokes(id: String, strokes: [[CGPoint]], width: Double, label: String?, tone: CopilotTone)
    case ripple(at: CGPoint, tone: CopilotTone)
    /// `to` nil puts the ghost cursor away.
    case cursor(to: CGPoint?, seconds: Double)
    case border(CopilotBorderState, displayId: UInt32?)
    case countdown(id: String, rect: CGRect, hideTarget: Bool, label: String, detail: String?, seconds: Double, requireAllow: Bool)
    /// Nil clears every annotation.
    case clear(id: String?)
    case gate(epoch: UInt64)
    case gateClose
    case act(id: String, epoch: UInt64, CopilotAct)
    /// What is under a point, or (nil) what has the keyboard.
    case inspect(id: String, at: CGPoint?)
    case look(id: String, displayId: UInt32?, maxSide: Int, path: String, ocrPath: String? = nil)
    case displays(id: String)
    case quit

    public static let maxTextLength = 4_000

    /// Nil for junk, and for commands this build does not know.
    public static func parse(line: String) -> CopilotCommand? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)),
              let d = object as? [String: Any], let type = d["type"] as? String
        else { return nil }
        let id = text(d["id"], max: 64)
        let tone = (d["tone"] as? String).flatMap(CopilotTone.init(rawValue:)) ?? .cyan
        let label = text(d["label"], max: 120)
        switch type {
        case "start":
            guard let tag = integer(d["tag"]), tag != 0, let path = d["latchPath"] as? String, path.hasPrefix("/"),
                  let pid = integer(d["brakePid"]), pid > 1, pid <= Int64(Int32.max)
            else { return nil }
            return .start(tag: tag, latchPath: path, brakePid: Int32(pid))
        case "tree": return id.map { .tree(id: $0, displayId: display(d)) }
        case "say": return label.map { .say($0, displayId: display(d)) }
        case "ring":
            guard let id, let rect = rect(d) else { return nil }
            return .ring(id: id, rect: rect, label: label, tone: tone)
        case "arrow":
            guard let id, let target = point(d) else { return nil }
            return .arrow(id: id, target: target, from: point(d, "fromX", "fromY"), label: label, tone: tone)
        case "strokes":
            guard let id, let parsed = parseStrokes(d) else { return nil }
            let width = min(max(number(d["width"]) ?? number(d["strokeWidth"]) ?? 3.5, 1), 24)
            return .strokes(id: id, strokes: parsed, width: width, label: label, tone: tone)
        case "ripple": return point(d).map { .ripple(at: $0, tone: tone) }
        case "cursor":
            return .cursor(to: point(d), seconds: min(max((number(d["ms"]) ?? 180) / 1_000, 0), 3))
        case "border":
            guard let state = (d["state"] as? String).flatMap(CopilotBorderState.init(rawValue:)) else { return nil }
            return .border(state, displayId: display(d))
        case "countdown":
            guard let id, let rect = rect(d), let label else { return nil }
            return .countdown(
                id: id, rect: rect, hideTarget: d["hideTarget"] as? Bool ?? false, label: label, detail: text(d["detail"], max: 120),
                seconds: min(max(number(d["seconds"]) ?? 3, 0.1), 120), requireAllow: d["requireAllow"] as? Bool ?? false
            )
        case "clear": return .clear(id: id)
        case "gate":
            guard let epoch = integer(d["epoch"]), epoch > 0 else { return nil }
            return .gate(epoch: UInt64(epoch))
        case "gate_close": return .gateClose
        case "act":
            guard let id, let epoch = integer(d["epoch"]), epoch > 0, let act = act(d) else { return nil }
            return .act(id: id, epoch: UInt64(epoch), act)
        case "inspect": return id.map { .inspect(id: $0, at: point(d)) }
        case "look":
            guard let id, let path = d["path"] as? String, path.hasPrefix("/") else { return nil }
            let rawOcrPath = d["ocrPath"] as? String
            let ocrPath = (rawOcrPath != nil && rawOcrPath!.hasPrefix("/")) ? rawOcrPath : nil
            return .look(id: id, displayId: display(d), maxSide: Int(min(max(number(d["maxSide"]) ?? 1_568, 320), 8_192)), path: path, ocrPath: ocrPath)
        case "displays": return id.map { .displays(id: $0) }
        case "quit": return .quit
        default: return nil
        }
    }

    private static func act(_ d: [String: Any]) -> CopilotAct? {
        // A modifier this build does not know changes what a key does: refuse it.
        let names = d["modifiers"] as? [String] ?? []
        let modifiers = Set(names.compactMap(CopilotModifier.init(rawValue:)))
        guard modifiers.count == Set(names).count else { return nil }
        let expectedPid = integer(d["pid"]).flatMap { $0 > 1 && $0 <= Int64(Int32.max) ? Int32($0) : nil }
        let expectedWindowId = integer(d["windowId"]).flatMap { $0 > 0 ? UInt32(exactly: $0) : nil }
        switch d["op"] as? String {
        case "window":
            guard let app = d["app"] as? String, !app.isEmpty, app.count <= 80,
                  app.range(of: #"^[\p{L}\p{N}][\p{L}\p{N} ._+&'()-]*$"#, options: .regularExpression) != nil,
                  !app.contains(".."), let action = d["action"] as? String, ["open", "focus", "tile"].contains(action) else { return nil }
            let placement = d["placement"] as? String
            if action == "tile", !["left", "right", "full", "top-left", "top-right", "bottom-left", "bottom-right"].contains(placement ?? "") { return nil }
            return .window(action: action, app: app, placement: placement)
        case "background":
            guard let pid = integer(d["pid"]), pid > 1, pid <= Int64(Int32.max), modifiers.isEmpty,
                  let action = d["action"] as? String, let label = d["label"] as? String else { return nil }
            if action == "click", let at = point(d) { return .background(at: at, pid: Int32(pid), label: label, text: nil) }
            guard action == "type", let content = d["text"] as? String, !content.isEmpty, content.count <= maxTextLength else { return nil }
            return .background(at: point(d), pid: Int32(pid), label: label, text: content)
        case "click":
            guard let at = point(d) else { return nil }
            return .click(at: at, right: d["button"] as? String == "right", count: Int(min(max(number(d["count"]) ?? 1, 1), 3)), modifiers: modifiers)
        case "type":
            guard let text = d["text"] as? String, !text.isEmpty, text.count <= maxTextLength else { return nil }
            return .type(text, expectedPid: expectedPid, expectedWindowId: expectedWindowId, requireEditable: d["requireEditable"] as? Bool ?? false)
        case "press":
            guard let key = (d["key"] as? String)?.lowercased(), CopilotKeys.code(key) != nil else { return nil }
            return .press(key: key, modifiers: modifiers, expectedPid: expectedPid, expectedWindowId: expectedWindowId)
        case "scroll":
            guard let at = point(d), let dx = number(d["dx"]), let dy = number(d["dy"]) else { return nil }
            return .scroll(at: at, dx: Int(min(max(dx, -100), 100)), dy: Int(min(max(dy, -100), 100)))
        case "drag":
            if let pts = parsePointList(d["points"]), pts.count >= 2, pts.count <= 256 {
                return .drag(points: pts, modifiers: modifiers)
            }
            if let from = point(d, "fromX", "fromY"), let to = point(d) {
                return .drag(points: [from, to], modifiers: modifiers)
            }
            return nil
        default: return nil
        }
    }

    private static func parsePoint(_ raw: Any) -> CGPoint? {
        if let dict = raw as? [String: Any] { return point(dict) }
        if let pair = raw as? [Any], pair.count == 2,
           let px = coordinate(pair[0]), let py = coordinate(pair[1]) {
            return CGPoint(x: px, y: py)
        }
        return nil
    }

    private static func parsePointList(_ raw: Any?) -> [CGPoint]? {
        guard let list = raw as? [Any], !list.isEmpty else { return nil }
        var out: [CGPoint] = []
        out.reserveCapacity(list.count)
        for item in list {
            guard let pt = parsePoint(item) else { return nil }
            out.append(pt)
        }
        return out
    }

    private static func parseStrokes(_ d: [String: Any]) -> [[CGPoint]]? {
        if let rawStrokes = d["strokes"] as? [Any], !rawStrokes.isEmpty, rawStrokes.count <= 64 {
            var total = 0
            var out: [[CGPoint]] = []
            for raw in rawStrokes {
                guard let pts = parsePointList(raw), pts.count >= 2 else { return nil }
                total += pts.count
                guard total <= 4_096 else { return nil }
                out.append(pts)
            }
            return out
        }
        if let pts = parsePointList(d["points"]), pts.count >= 2, pts.count <= 4_096 {
            return [pts]
        }
        return nil
    }

    private static func number(_ value: Any?) -> Double? {
        guard let n = (value as? NSNumber)?.doubleValue, n.isFinite else { return nil }
        return n
    }

    private static func integer(_ value: Any?) -> Int64? {
        guard let n = number(value), n == n.rounded(), abs(n) <= 9_007_199_254_740_991 else { return nil }
        return Int64(n)
    }

    private static func display(_ d: [String: Any]) -> UInt32? {
        integer(d["displayId"]).flatMap { UInt32(exactly: $0) }
    }

    private static func coordinate(_ value: Any?) -> Double? {
        guard let n = number(value), abs(n) <= 100_000 else { return nil }
        return n
    }

    private static func point(_ d: [String: Any], _ x: String = "x", _ y: String = "y") -> CGPoint? {
        guard let px = coordinate(d[x]), let py = coordinate(d[y]) else { return nil }
        return CGPoint(x: px, y: py)
    }

    private static func rect(_ d: [String: Any]) -> CGRect? {
        guard let origin = point(d), let w = coordinate(d["width"]), let h = coordinate(d["height"]), w > 0, h > 0 else { return nil }
        return CGRect(origin: origin, size: CGSize(width: w, height: h))
    }

    /// One line, without control characters or text-direction overrides.
    private static func text(_ value: Any?, max: Int) -> String? {
        guard let s = value as? String else { return nil }
        let clean = String(String.UnicodeScalarView(s.unicodeScalars.map {
            CharacterSet.newlines.contains($0) || $0 == "\t" ? " " : $0
        }.filter { $0.properties.generalCategory != .control && $0.properties.generalCategory != .format || $0 == "\u{200D}" }))
            .trimmingCharacters(in: .whitespaces)
        guard !clean.isEmpty else { return nil }
        return clean.count > max ? String(clean.prefix(max - 1)) + "…" : clean
    }
}

/// One NDJSON line from the stage to DAEX.
public enum CopilotStageEvent {
    /// Every window the stage owns, so a capture can leave them all out.
    case windows([UInt32])
    case result(id: String, fields: [String: Any])
    case failed(id: String, code: String, fields: [String: Any] = [:])
    case decision(id: String, choice: String)
    /// The person closed one annotation.
    case closed(id: String)
    /// The stage read the stopped latch itself, before DAEX told it.
    case humanTakeover(epoch: UInt64)

    public var line: String {
        var payload: [String: Any]
        switch self {
        case let .windows(ids): payload = ["type": "windows", "windowIds": ids]
        case let .result(id, fields): payload = fields.merging(["type": "result", "id": id, "ok": true]) { _, own in own }
        case let .failed(id, code, fields): payload = fields.merging(["type": "result", "id": id, "ok": false, "code": code]) { _, own in own }
        case let .decision(id, choice): payload = ["type": "decision", "id": id, "choice": choice]
        case let .closed(id): payload = ["type": "closed", "id": id]
        case let .humanTakeover(epoch): payload = ["type": "human_takeover", "epoch": epoch, "cause": "latch"]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return "{}\n" }
        return String(decoding: data, as: UTF8.self) + "\n"
    }
}

/// Key names to virtual key codes (the ANSI layout, as shortcuts are named).
public enum CopilotKeys {
    private static let codes: [String: UInt16] = {
        var map: [String: UInt16] = [
            "return": 36, "enter": 36, "tab": 48, "space": 49, "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
            "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
            "left": 123, "right": 124, "down": 125, "up": 126,
            "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
            "-": 27, "=": 24, "[": 33, "]": 30, "\\": 42, ";": 41, "'": 39, ",": 43, ".": 47, "/": 44, "`": 50,
        ]
        for (name, code) in zip("asdfhgzxcv", 0...9) { map[String(name)] = UInt16(code) }
        for (name, code) in zip("bqweryt", 11...17) { map[String(name)] = UInt16(code) }
        for (name, code) in zip("123465", 18...23) { map[String(name)] = UInt16(code) }
        for (name, code) in [("9", 25), ("7", 26), ("8", 28), ("0", 29), ("o", 31), ("u", 32), ("i", 34), ("p", 35), ("l", 37), ("j", 38), ("k", 40), ("n", 45), ("m", 46)] {
            map[name] = UInt16(code)
        }
        return map
    }()

    public static func code(_ name: String) -> UInt16? { codes[name] }
}

/// Result of clamping an annotation rect into canvas bounds.
public struct CopilotDrawBounds: Equatable, Sendable {
    public let rect: CGRect
    public let visible: Bool
    public let clipped: Bool
    public let state: String

    public init(rect: CGRect, visible: Bool, clipped: Bool, state: String) {
        self.rect = rect
        self.visible = visible
        self.clipped = clipped
        self.state = state
    }
}

/// Pure geometry helpers for clamping overlays strictly inside display bounds.
public enum CopilotGeometry {
    /// Expands `rect` by `inset` and clamps it (plus halo `margin`) strictly inside `(0, 0, canvasSize)`.
    public static func clampRingRect(_ rect: CGRect, inset: CGFloat = 7, margin: CGFloat = 10, canvasSize: CGSize) -> CopilotDrawBounds {
        let expanded = rect.insetBy(dx: -inset, dy: -inset)
        let canvas = CGRect(origin: .zero, size: canvasSize)
        guard canvasSize.width > margin * 2, canvasSize.height > margin * 2 else {
            return CopilotDrawBounds(rect: expanded, visible: false, clipped: true, state: "off_screen")
        }
        let visible = expanded.intersects(canvas)
        let safe = canvas.insetBy(dx: margin, dy: margin)
        let minSide: CGFloat = min(12, min(safe.width, safe.height))
        var minX = max(safe.minX, min(expanded.minX, safe.maxX - minSide))
        var minY = max(safe.minY, min(expanded.minY, safe.maxY - minSide))
        var maxX = min(safe.maxX, max(expanded.maxX, minX + minSide))
        var maxY = min(safe.maxY, max(expanded.maxY, minY + minSide))
        if maxX - minX < minSide {
            minX = max(safe.minX, safe.maxX - minSide)
            maxX = min(safe.maxX, minX + minSide)
        }
        if maxY - minY < minSide {
            minY = max(safe.minY, safe.maxY - minSide)
            maxY = min(safe.maxY, minY + minSide)
        }
        let clamped = CGRect(x: minX, y: minY, width: max(0, maxX - minX), height: max(0, maxY - minY))
        let clipped = abs(clamped.minX - expanded.minX) > 0.5
            || abs(clamped.minY - expanded.minY) > 0.5
            || abs(clamped.maxX - expanded.maxX) > 0.5
            || abs(clamped.maxY - expanded.maxY) > 0.5
        let state = !visible ? "off_screen" : (clipped ? "clipped" : "visible")
        return CopilotDrawBounds(rect: clamped, visible: visible, clipped: clipped, state: state)
    }
}

/// Candidate identity for app resolution and ambiguity reporting.
public struct CopilotAppCandidate: Equatable, Sendable {
    public let name: String
    public let bundleId: String?
    public let pid: Int32?
    public let aliases: [String]

    public init(name: String, bundleId: String? = nil, pid: Int32? = nil, aliases: [String] = []) {
        self.name = name
        self.bundleId = bundleId
        self.pid = pid
        self.aliases = aliases
    }

    public var payload: [String: Any] {
        var dict: [String: Any] = ["name": name]
        if let bundleId { dict["bundleId"] = bundleId }
        if let pid { dict["pid"] = pid }
        return dict
    }
}

public enum CopilotAppMatchResult: Equatable, Sendable {
    case unique(CopilotAppCandidate)
    case ambiguous([CopilotAppCandidate])
    case missing
}

public enum CopilotWindowMatcher {
    /// DAEX's own apps (production and dev builds), never targetable by screen control.
    public static func isDaex(_ name: String?) -> Bool {
        guard let name else { return false }
        let value = name.precomposedStringWithCompatibilityMapping.lowercased()
        return value.range(of: #"^((com|dev)\.(ade|daex)\.|(ade|daex)([ ._-]|$))"#, options: .regularExpression) != nil
    }

    /// DAEX, password managers, and macOS security prompts.
    public static func isForbidden(_ name: String?) -> Bool {
        guard let name else { return false }
        if isDaex(name) { return true }
        let value = name.precomposedStringWithCompatibilityMapping.lowercased()
        return value.range(of: #"password|agilebits|bitwarden|keepass|dashlane|lastpass|proton[ .-]?pass|roboform|enpass|keeper|nordpass|keychain|credential|strongbox|safeincloud|securityagent|loginwindow|authkit|localauthentication|coreservicesuiagent|usernotificationcenter|screencaptureui"#, options: .regularExpression) != nil
    }

    public static func normalize(_ name: String) -> String {
        let trimmed = name.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        let bare = trimmed.lowercased().hasSuffix(".app") ? String(trimmed.dropLast(4)) : trimmed
        return bare.lowercased()
    }

    /// Matches `wanted` against candidates by exact name, alias, or bundle ID, reporting structured ambiguity when > 1 match.
    public static func match(wanted: String, candidates: [CopilotAppCandidate]) -> CopilotAppMatchResult {
        let key = normalize(wanted)
        guard !key.isEmpty else { return .missing }
        let exact = candidates.filter { candidate in
            normalize(candidate.name) == key
                || candidate.bundleId.map({ $0.lowercased() == key }) == true
                || candidate.aliases.contains(where: { normalize($0) == key })
        }
        if exact.count == 1 { return .unique(exact[0]) }
        if exact.count > 1 { return .ambiguous(exact) }
        return .missing
    }
}
