import CoreGraphics
import Foundation

/// The wire protocol of the screen control's stage (`--screen-control-stage-v1`): what DAEX
/// draws on the person's own screen, and the input it posts there. The Windows
/// helper (`ADECaptureHelperWin/src/screen_control_core.h`) speaks the same lines.
///
/// Points are global screen points with the origin at the top left of the main
/// display, as `CGEvent` counts them.
public enum ScreenControlTone: String, Sendable, CaseIterable {
    case cyan, emerald, amber, crimson
}

public enum ScreenControlBorderState: String, Sendable {
    case off, watching, acting, review, takeover
}

public enum ScreenControlModifier: String, Sendable, CaseIterable {
    case cmd, shift, option, control

    /// Accepts common cross-model aliases (`command`, `meta`, `alt`, `ctrl`) while still refusing unknown modifiers.
    public init?(alias raw: String) {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "cmd", "command", "meta", "super", "⌘": self = .cmd
        case "shift", "⇧": self = .shift
        case "option", "opt", "alt", "⌥": self = .option
        case "control", "ctrl", "ctl", "⌃": self = .control
        default: return nil
        }
    }
}

public enum ScreenControlAct: Equatable, Sendable {
    /// `app` may be nil only when `windowId` names the exact window; the helper then resolves (and re-checks) its owner.
    case window(action: String, app: String?, placement: String?, windowId: UInt32? = nil)
    case background(at: CGPoint?, pid: Int32, label: String, text: String?)
    case click(at: CGPoint, right: Bool, count: Int, modifiers: Set<ScreenControlModifier>, expectedPid: Int32? = nil, expectedWindowId: UInt32? = nil)
    case hover(at: CGPoint)
    case type(String, expectedPid: Int32? = nil, expectedWindowId: UInt32? = nil, requireEditable: Bool = false)
    case press(key: String, modifiers: Set<ScreenControlModifier>, expectedPid: Int32? = nil, expectedWindowId: UInt32? = nil)
    /// Lines; positive `dy` moves the content down.
    case scroll(at: CGPoint, dx: Int, dy: Int, expectedPid: Int32? = nil, expectedWindowId: UInt32? = nil)
    /// Polyline drag path in screen points.
    case drag(points: [CGPoint], modifiers: Set<ScreenControlModifier>, expectedPid: Int32? = nil, expectedWindowId: UInt32? = nil)
}

public enum ScreenControlCommand: Equatable, Sendable {
    /// `brakePid`: no input is posted once that process is gone.
    case start(tag: Int64, latchPath: String, brakePid: Int32, id: String? = nil)
    case theme(accentHex: String?, scoutName: String?)
    case status(id: String)
    case tree(id: String, displayId: UInt32?, deadlineMs: Int = 220, pid: Int32? = nil, windowId: UInt32? = nil)
    case say(String, displayId: UInt32?)
    case ring(id: String, rect: CGRect, label: String?, tone: ScreenControlTone)
    case arrow(id: String, target: CGPoint, from: CGPoint?, label: String?, tone: ScreenControlTone)
    case strokes(id: String, strokes: [[CGPoint]], width: Double, label: String?, tone: ScreenControlTone)
    case ripple(at: CGPoint, tone: ScreenControlTone)
    /// `to` nil puts the ghost cursor away.
    case cursor(to: CGPoint?, seconds: Double)
    case border(ScreenControlBorderState, displayId: UInt32?)
    case countdown(id: String, rect: CGRect, hideTarget: Bool, label: String, detail: String?, seconds: Double, requireAllow: Bool)
    /// Nil clears every annotation.
    case clear(id: String?)
    case gate(epoch: UInt64)
    case gateClose
    case act(id: String, epoch: UInt64, ScreenControlAct)
    /// What is under a point, or (nil) what has the keyboard.
    case inspect(id: String, at: CGPoint?)
    case look(id: String, displayId: UInt32?, maxSide: Int, path: String, ocrPath: String? = nil, scope: String = "display", pid: Int32? = nil, windowId: UInt32? = nil)
    case copyScreenshot(id: String, path: String, crop: CGRect?, savePath: String?)
    case browserTabs(id: String, apps: [String])
    case displays(id: String)
    case quit

    public static let maxTextLength = 4_000
    /// Window lifecycle actions the helper performs (each verified before it reports success).
    public static let windowActions: Set<String> = ["open", "focus", "tile", "minimize", "unfullscreen", "new_window", "close", "quit"]

    /// Nil for junk, and for commands this build does not know.
    public static func parse(line: String) -> ScreenControlCommand? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)),
              let d = object as? [String: Any], let type = d["type"] as? String
        else { return nil }
        let id = text(d["id"], max: 64)
        let tone = (d["tone"] as? String).flatMap(ScreenControlTone.init(rawValue:)) ?? .cyan
        let label = text(d["label"], max: 120)
        switch type {
        case "start":
            guard let tag = integer(d["tag"]), tag != 0, let path = d["latchPath"] as? String, path.hasPrefix("/"),
                  let pid = integer(d["brakePid"]), pid > 1, pid <= Int64(Int32.max)
            else { return nil }
            return .start(tag: tag, latchPath: path, brakePid: Int32(pid), id: id)
        case "theme":
            let rawHex = (d["accentHex"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let validHex = rawHex.flatMap { $0.range(of: #"^#[0-9a-fA-F]{6}$"#, options: .regularExpression) != nil ? $0 : nil }
            return .theme(accentHex: validHex, scoutName: text(d["scoutName"], max: 32))
        case "status":
            return id.map { .status(id: $0) }
        case "tree":
            let deadlineMs = Int(min(max(number(d["deadlineMs"]) ?? 220, 30), 600))
            let pid = integer(d["pid"]).flatMap { $0 > 1 && $0 <= Int64(Int32.max) ? Int32($0) : nil }
            let winId = integer(d["windowId"]).flatMap { $0 > 0 ? UInt32(exactly: $0) : nil }
            return id.map { .tree(id: $0, displayId: display(d), deadlineMs: deadlineMs, pid: pid, windowId: winId) }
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
            guard let state = (d["state"] as? String).flatMap(ScreenControlBorderState.init(rawValue:)) else { return nil }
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
            let rawScope = (d["scope"] as? String)?.lowercased() ?? "display"
            let scope = ["display", "window", "auto"].contains(rawScope) ? rawScope : "display"
            let pid = integer(d["pid"]).flatMap { $0 > 1 && $0 <= Int64(Int32.max) ? Int32($0) : nil }
            let winId = integer(d["windowId"]).flatMap { $0 > 0 ? UInt32(exactly: $0) : nil }
            return .look(
                id: id,
                displayId: display(d),
                maxSide: Int(min(max(number(d["maxSide"]) ?? 1_568, 320), 8_192)),
                path: path,
                ocrPath: ocrPath,
                scope: scope,
                pid: pid,
                windowId: winId
            )
        case "copy_screenshot":
            guard let id, let path = d["path"] as? String, path.hasPrefix("/"), !path.contains("..") else { return nil }
            let crop: CGRect? = (d["x"] != nil || d["y"] != nil || d["width"] != nil || d["height"] != nil) ? rect(d) : nil
            if (d["x"] != nil || d["y"] != nil || d["width"] != nil || d["height"] != nil), crop == nil { return nil }
            var savePath: String?
            if let rawSave = d["savePath"] {
                guard let sp = rawSave as? String, sp.hasPrefix("/"), !sp.contains("..") else { return nil }
                savePath = sp
            }
            return .copyScreenshot(id: id, path: path, crop: crop, savePath: savePath)
        case "browser_tabs":
            guard let id else { return nil }
            let allowed: Set<String> = ["Safari", "Google Chrome", "Brave Browser", "Microsoft Edge"]
            let rawApps = d["apps"] as? [String] ?? []
            let apps = rawApps.filter { allowed.contains($0) }
            guard !apps.isEmpty else { return nil }
            return .browserTabs(id: id, apps: Array(apps.prefix(4)))
        case "displays": return id.map { .displays(id: $0) }
        case "quit": return .quit
        default: return nil
        }
    }

    private static func act(_ d: [String: Any]) -> ScreenControlAct? {
        // A modifier this build does not know changes what a key does: refuse it.
        let names = d["modifiers"] as? [String] ?? []
        var modifiers = Set<ScreenControlModifier>()
        for rawName in names {
            guard let parsed = ScreenControlModifier(alias: rawName) else { return nil }
            modifiers.insert(parsed)
        }
        let expectedPid = integer(d["expectedPid"]).flatMap { $0 > 1 && $0 <= Int64(Int32.max) ? Int32($0) : nil }
            ?? integer(d["pid"]).flatMap { $0 > 1 && $0 <= Int64(Int32.max) ? Int32($0) : nil }
        let expectedWindowId = integer(d["expectedWindowId"]).flatMap { $0 > 0 ? UInt32(exactly: $0) : nil }
            ?? integer(d["windowId"]).flatMap { $0 > 0 ? UInt32(exactly: $0) : nil }
        switch d["op"] as? String {
        case "window":
            guard let action = d["action"] as? String, windowActions.contains(action) else { return nil }
            var app: String?
            if let raw = d["app"] {
                // Whenever an app is named it must be a plain app name: never a path, URL or command line.
                guard let name = raw as? String, !name.isEmpty, name.count <= 80,
                      name.range(of: #"^[\p{L}\p{N}][\p{L}\p{N} ._+&'()-]*$"#, options: .regularExpression) != nil,
                      !name.contains("..") else { return nil }
                app = name
            }
            guard app != nil || expectedWindowId != nil else { return nil }
            let placement = d["placement"] as? String
            let validPlacements: Set<String> = [
                "left", "right", "top", "bottom", "full", "center",
                "top-left", "top-right", "bottom-left", "bottom-right",
                "left-third", "center-third", "right-third", "left-two-thirds", "right-two-thirds",
            ]
            if action == "tile", !validPlacements.contains(placement ?? "") { return nil }
            let resolvedPlacement = (action == "tile" || action == "open" || action == "new_window") && validPlacements.contains(placement ?? "")
                ? placement
                : nil
            return .window(action: action, app: app, placement: resolvedPlacement, windowId: expectedWindowId)
        case "background":
            guard let pid = integer(d["pid"]), pid > 1, pid <= Int64(Int32.max), modifiers.isEmpty,
                  let action = d["action"] as? String, let label = d["label"] as? String else { return nil }
            if action == "click", let at = point(d) { return .background(at: at, pid: Int32(pid), label: label, text: nil) }
            guard action == "type", let content = d["text"] as? String, !content.isEmpty, content.count <= maxTextLength else { return nil }
            return .background(at: point(d), pid: Int32(pid), label: label, text: content)
        case "click":
            guard let at = point(d) else { return nil }
            return .click(
                at: at,
                right: d["button"] as? String == "right",
                count: Int(min(max(number(d["count"]) ?? 1, 1), 3)),
                modifiers: modifiers,
                expectedPid: expectedPid,
                expectedWindowId: expectedWindowId
            )
        case "hover":
            guard let at = point(d) else { return nil }
            return .hover(at: at)
        case "type":
            guard let text = d["text"] as? String, !text.isEmpty, text.count <= maxTextLength else { return nil }
            return .type(text, expectedPid: expectedPid, expectedWindowId: expectedWindowId, requireEditable: d["requireEditable"] as? Bool ?? false)
        case "press":
            guard let rawKey = d["key"] as? String else { return nil }
            let key = rawKey == " " ? " " : rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !key.isEmpty,
                  ScreenControlKeys.code(key) != nil || ScreenControlKeys.systemMediaCode(key) != nil else { return nil }
            return .press(key: key, modifiers: modifiers, expectedPid: expectedPid, expectedWindowId: expectedWindowId)
        case "scroll":
            guard let at = point(d), let dx = number(d["dx"]), let dy = number(d["dy"]) else { return nil }
            return .scroll(
                at: at,
                dx: Int(min(max(dx, -100), 100)),
                dy: Int(min(max(dy, -100), 100)),
                expectedPid: expectedPid,
                expectedWindowId: expectedWindowId
            )
        case "drag":
            if let pts = parsePointList(d["points"]), pts.count >= 2, pts.count <= 256 {
                return .drag(points: pts, modifiers: modifiers, expectedPid: expectedPid, expectedWindowId: expectedWindowId)
            }
            if let from = point(d, "fromX", "fromY"), let to = point(d) {
                return .drag(points: [from, to], modifiers: modifiers, expectedPid: expectedPid, expectedWindowId: expectedWindowId)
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
public enum ScreenControlStageEvent {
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
public enum ScreenControlKeys {
    private static let codes: [String: UInt16] = {
        var map: [String: UInt16] = [
            "return": 36, "enter": 36, "tab": 48, "space": 49, "spacebar": 49, " ": 49,
            "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
            "forwarddelete": 117, "forward_delete": 117, "forward-delete": 117, "del": 117,
            "home": 115, "end": 119,
            "pageup": 116, "page_up": 116, "page-up": 116, "pgup": 116,
            "pagedown": 121, "page_down": 121, "page-down": 121, "pgdn": 121,
            "left": 123, "arrowleft": 123, "arrow_left": 123, "arrow-left": 123,
            "right": 124, "arrowright": 124, "arrow_right": 124, "arrow-right": 124,
            "down": 125, "arrowdown": 125, "arrow_down": 125, "arrow-down": 125,
            "up": 126, "arrowup": 126, "arrow_up": 126, "arrow-up": 126,
            "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
            "f9": 101, "f10": 109, "f11": 103, "f12": 111,
            "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79, "f19": 80, "f20": 90,
            "-": 27, "minus": 27, "hyphen": 27,
            "=": 24, "equal": 24, "equals": 24,
            "[": 33, "leftbracket": 33, "bracketleft": 33,
            "]": 30, "rightbracket": 30, "bracketright": 30,
            "\\": 42, "backslash": 42,
            ";": 41, "semicolon": 41,
            "'": 39, "quote": 39, "apostrophe": 39,
            ",": 43, "comma": 43,
            ".": 47, "period": 47, "dot": 47,
            "/": 44, "slash": 44,
            "`": 50, "grave": 50, "backtick": 50, "backquote": 50,
        ]
        for (name, code) in zip("asdfhgzxcv", 0...9) { map[String(name)] = UInt16(code) }
        for (name, code) in zip("bqweryt", 11...17) { map[String(name)] = UInt16(code) }
        for (name, code) in zip("123465", 18...23) { map[String(name)] = UInt16(code) }
        for (name, code) in [("9", 25), ("7", 26), ("8", 28), ("0", 29), ("o", 31), ("u", 32), ("i", 34), ("p", 35), ("l", 37), ("j", 38), ("k", 40), ("n", 45), ("m", 46)] {
            map[name] = UInt16(code)
        }
        return map
    }()

    /// Keys whose canonical press implies Shift (e.g. `backtab` = Shift+Tab, `+` / `plus` = Shift+=).
    private static let shiftedCodes: [String: UInt16] = [
        "backtab": 48, "back_tab": 48, "back-tab": 48,
        "+": 24, "plus": 24,
        "_": 27, "underscore": 27,
        "{": 33, "}": 30, "|": 42, ":": 41, "\"": 39, "<": 43, ">": 47, "?": 44, "~": 50, "tilde": 50,
        "!": 18, "@": 19, "#": 20, "$": 21, "%": 23, "^": 22, "&": 26, "*": 28, "(": 25, ")": 29,
    ]

    /// Resolves a key name into its ANSI virtual keycode and any implied modifiers (such as `.shift` for `backtab`).
    public static func resolve(_ name: String) -> (code: UInt16, impliedModifiers: Set<ScreenControlModifier>)? {
        if let code = codes[name] { return (code, []) }
        if let code = shiftedCodes[name] { return (code, [.shift]) }
        return nil
    }

    public static func code(_ name: String) -> UInt16? { resolve(name)?.code }

    /// macOS NX_KEYTYPE_* media / hardware control keys posted as `.systemDefined` HID events.
    private static let mediaCodes: [String: Int] = [
        "volume_up": 0,          // NX_KEYTYPE_SOUND_UP
        "volume_down": 1,        // NX_KEYTYPE_SOUND_DOWN
        "brightness_up": 2,      // NX_KEYTYPE_BRIGHTNESS_UP
        "brightness_down": 3,    // NX_KEYTYPE_BRIGHTNESS_DOWN
        "mute": 7,               // NX_KEYTYPE_MUTE
        "media_play": 16,        // NX_KEYTYPE_PLAY
        "media_next": 17,        // NX_KEYTYPE_NEXT
        "media_prev": 18,        // NX_KEYTYPE_PREVIOUS
    ]

    public static func systemMediaCode(_ name: String) -> Int? { mediaCodes[name] }
}

/// Result of clamping an annotation rect into canvas bounds.
public struct ScreenControlDrawBounds: Equatable, Sendable {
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
public enum ScreenControlGeometry {
    /// Where a window sits on its display, so a caller can tell two side-by-side windows apart:
    /// `full` (>= 85% of the display width), `left` / `right` (center past 44% / 56% and at most 62% wide), else `center`.
    public static func windowRegion(_ frame: CGRect, display: CGRect) -> String {
        guard display.width > 0 else { return "center" }
        if frame.width >= display.width * 0.85 { return "full" }
        if frame.midX < display.minX + display.width * 0.44, frame.width <= display.width * 0.62 { return "left" }
        if frame.midX > display.minX + display.width * 0.56, frame.width <= display.width * 0.62 { return "right" }
        return "center"
    }

    /// Expands `rect` by `inset` and clamps it (plus halo `margin`) strictly inside `(0, 0, canvasSize)`.
    public static func clampRingRect(_ rect: CGRect, inset: CGFloat = 7, margin: CGFloat = 10, canvasSize: CGSize) -> ScreenControlDrawBounds {
        let expanded = rect.insetBy(dx: -inset, dy: -inset)
        let canvas = CGRect(origin: .zero, size: canvasSize)
        guard canvasSize.width > margin * 2, canvasSize.height > margin * 2 else {
            return ScreenControlDrawBounds(rect: expanded, visible: false, clipped: true, state: "off_screen")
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
        return ScreenControlDrawBounds(rect: clamped, visible: visible, clipped: clipped, state: state)
    }
}

/// Candidate identity for app resolution and ambiguity reporting.
public struct ScreenControlAppCandidate: Equatable, Sendable {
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

public enum ScreenControlAppMatchResult: Equatable, Sendable {
    case unique(ScreenControlAppCandidate)
    case ambiguous([ScreenControlAppCandidate])
    case missing
}

/// Lightweight snapshot of one Quartz window entry for pure, testable front-to-back hit-testing.
public struct ScreenControlWindowCandidate: Equatable, Sendable {
    public let windowId: UInt32
    public let pid: Int32
    public let layer: Int
    public let bounds: CGRect
    public let alpha: Double
    public let title: String
    public let owner: String
    public let bundleId: String?
    public let isProtected: Bool

    public init(
        windowId: UInt32,
        pid: Int32,
        layer: Int,
        bounds: CGRect,
        alpha: Double = 1.0,
        title: String = "",
        owner: String = "",
        bundleId: String? = nil,
        isProtected: Bool = false
    ) {
        self.windowId = windowId
        self.pid = pid
        self.layer = layer
        self.bounds = bounds
        self.alpha = alpha
        self.title = title
        self.owner = owner
        self.bundleId = bundleId
        self.isProtected = isProtected
    }
}

/// Topmost interactive window matched by front-to-back Quartz hit-testing.
public struct ScreenControlWindowHit: Equatable, Sendable {
    public let owner: String
    public let pid: Int32
    public let windowId: UInt32
    public let layer: Int

    public init(owner: String, pid: Int32, windowId: UInt32, layer: Int) {
        self.owner = owner
        self.pid = pid
        self.windowId = windowId
        self.layer = layer
    }
}

/// Pure fail-closed focus and pointer-hit guards shared by `ScreenControlInput` and unit tests.
public enum ScreenControlFocusGuard {
    /// macOS system chrome bundle identifiers that own persistent layer>0 surfaces (menu bar, Dock, Control Center)
    /// and must never masquerade as an interactive app popup/menu in `hitTestWindow`.
    public static let systemChromeBundleIds: Set<String> = [
        "com.apple.dock",
        "com.apple.windowserver",
        "com.apple.systemuiserver",
        "com.apple.controlcenter",
        "com.apple.wallpaper.agent",
        "com.apple.notificationcenterui",
        "com.apple.ssmenuagent",
        "com.apple.screensharing.agent",
    ]

    public static let systemChromeOwnerNames: Set<String> = [
        "windowserver",
        "dock",
        "systemuiserver",
        "control center",
        "notification center",
        "ssmenuagent",
    ]

    /// True for persistent macOS system chrome (Dock, WindowServer, Control Center, Screen Sharing menu agent).
    public static func isSystemChrome(bundleId: String?, owner: String?) -> Bool {
        let lowerBundle = bundleId?.lowercased() ?? ""
        let lowerOwner = owner?.lowercased() ?? ""
        return systemChromeBundleIds.contains(lowerBundle)
            || systemChromeOwnerNames.contains(lowerOwner)
            || lowerBundle.contains("ssmenuagent")
            || lowerBundle.contains("screensharing")
    }

    /// Sandboxed Apple XPC panel services (NSSavePanel / NSOpenPanel) that may present layer>0 sheets/menus
    /// on behalf of the frontmost app under their own helper PID.
    public static let activePanelHelperBundleIds: Set<String> = [
        "com.apple.appkit.xpc.openandsavepanelservice",
    ]

    /// True for persistent ambient notch / menu-bar companion overlays (e.g. NotchNook, Alcove, BoringNotch,
    /// Bartender, Ice) hosted by an inactive accessory daemon anchored to the top notch/menu-bar edge.
    /// Never matches open AppKit `NSMenu`s (`layer == 101`), active-app popups, XPC Save/Open panels,
    /// or active launchers (Spotlight/Raycast).
    public static func isAmbientFloatingOverlay(
        layer: Int,
        bounds: CGRect,
        screen: CGRect,
        isRegularApp: Bool,
        isAppActive: Bool,
        isActiveOwner: Bool,
        bundleId: String?
    ) -> Bool {
        guard layer > 0, layer != 101, !isActiveOwner, !isRegularApp, !isAppActive else { return false }
        let lowerBundle = bundleId?.lowercased() ?? ""
        if activePanelHelperBundleIds.contains(lowerBundle) { return false }
        let anchoredToTopEdge = bounds.minY <= screen.minY + 6
        let insideNotchStrip = anchoredToTopEdge && bounds.maxY <= screen.minY + 52
        let fullWidthTopHoverCanvas = anchoredToTopEdge && bounds.width >= screen.width - 10
        return insideNotchStrip || fullWidthTopHoverCanvas
    }

    /// Front-to-back Quartz hit-test at `point`.
    /// Checks visible popup/menu/sheet windows (`layer > 0`, e.g. 1..105 belonging to `frontmostPid`,
    /// an open AppKit `NSMenu` at `layer == 101`, or Apple's open/save panel service) BEFORE falling through
    /// to `layer == 0` windows, while keeping protected-app occlusion and cross-app `layer == 0` occlusion
    /// strictly fail-closed.
    public static func hitTestWindow(
        at point: CGPoint,
        windows: [ScreenControlWindowCandidate],
        frontmostPid: Int32?,
        ownPid: Int32,
        screenBounds: CGRect? = nil
    ) -> ScreenControlWindowHit? {
        for entry in windows {
            guard entry.pid != ownPid else { continue }
            guard entry.layer >= 0 else { continue }
            guard entry.bounds.contains(point) else { continue }
            guard entry.alpha > 0.05 else { continue }
            let trimmedTitle = entry.title.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedTitle == "Skydive Lab Pill" { continue }
            if ScreenControlWindowMatcher.isOwnOverlayHelper(entry.bundleId) || ScreenControlWindowMatcher.isOwnOverlayHelper(entry.owner) {
                continue
            }

            if entry.layer > 0 {
                // Skip invisible/tiny chrome (1x1 tracking rects, micro badges).
                guard entry.bounds.width >= 24, entry.bounds.height >= 16 else { continue }
                // Protected apps (1Password, SecurityAgent, LocalAuthentication, Keychain) at layer > 0 MUST fail closed:
                // never fall through a security prompt or password manager popover to a layer-0 window behind it.
                if entry.isProtected {
                    return ScreenControlWindowHit(owner: entry.owner, pid: entry.pid, windowId: entry.windowId, layer: entry.layer)
                }
                // Ignore tooltips (200) and screensaver/curtain overlays (1000+) for non-protected apps.
                guard entry.layer <= 105 else { continue }
                let lowerBundle = entry.bundleId?.lowercased() ?? ""
                let lowerOwner = entry.owner.lowercased()
                if isSystemChrome(bundleId: entry.bundleId, owner: entry.owner) { continue }
                if entry.bundleId == nil && lowerOwner.isEmpty { continue }
                // Skip full-screen non-menu dimming/border overlays.
                if entry.layer != 101, let screen = screenBounds,
                   entry.bounds.width >= screen.width - 4 && entry.bounds.height >= screen.height - 4 {
                    continue
                }
                let isFrontmostPopup = frontmostPid != nil && entry.pid == frontmostPid
                let isAppKitPopupMenu = entry.layer == 101 // kCGPopUpMenuWindowLevel (NSMenu / context menu / <select>)
                let isOpenSavePanel = activePanelHelperBundleIds.contains(lowerBundle)
                if isFrontmostPopup || isAppKitPopupMenu || isOpenSavePanel {
                    return ScreenControlWindowHit(owner: entry.owner, pid: entry.pid, windowId: entry.windowId, layer: entry.layer)
                }
                continue
            }

            // layer == 0: strict front-to-back hit-test (preserves cross-app and protected-app occlusion fail-closed).
            return ScreenControlWindowHit(owner: entry.owner, pid: entry.pid, windowId: entry.windowId, layer: 0)
        }
        return nil
    }

    /// Verifies frontmost PID, focused window identity (fail-closed when `expectedWindowId != nil`),
    /// and optional editable responder before posting keyboard CGEvents.
    public static func verifyKeyboard(
        frontPid: Int32?,
        frontProtected: Bool,
        activeWindowId: UInt32?,
        expectedPid: Int32?,
        expectedWindowId: UInt32?,
        requireEditable: Bool,
        isEditable: () -> Bool
    ) -> String? {
        guard let frontPid else { return "focus_mismatch" }
        guard !frontProtected else { return "app_refused" }
        if let expectedPid, frontPid != expectedPid {
            return "focus_mismatch"
        }
        if let expectedWindowId {
            guard let activeWindowId, activeWindowId == expectedWindowId else {
                return "focus_mismatch"
            }
        }
        if requireEditable && !isEditable() {
            return "focus_not_editable"
        }
        return nil
    }

    /// Verifies that the hit-tested window at a pointer point matches `expectedWindowId` / `expectedPid`
    /// (fail-closed when either is supplied), returning diagnostic fields on mismatch.
    ///
    /// Keeps strict fail-closed enforcement for cross-app `layer == 0` occlusion, same-PID `layer == 0`
    /// sibling windows, and protected apps at any layer, while allowing three legitimate macOS pointer
    /// targets when the frontmost app matches `expectedPid` and is not protected:
    ///   (a) Top menu bar (`isMenuBarPoint && hitWindowId == nil`),
    ///   (b) Apple sandboxed XPC open/save panel popup (`hitLayer > 0` and owner in `activePanelHelperBundleIds`),
    ///   (c) Same-PID `layer > 0` popup/menu/sheet (`hitLayer > 0 && expectedPid != nil && hitPid == expectedPid`).
    public static func verifyPointerHit(
        hitOwner: String?,
        hitPid: Int32?,
        hitWindowId: UInt32?,
        expectedPid: Int32?,
        expectedWindowId: UInt32?,
        hitLayer: Int? = nil,
        frontmostPid: Int32? = nil,
        frontProtected: Bool = false,
        isMenuBarPoint: Bool = false
    ) -> (code: String, fields: [String: Any])? {
        guard expectedPid != nil || expectedWindowId != nil else { return nil }
        let hitProtected = ScreenControlWindowMatcher.isForbidden(hitOwner)
        let windowMatches = expectedWindowId == nil || (hitWindowId != nil && hitWindowId == expectedWindowId)
        let pidMatches = expectedPid == nil || (hitPid != nil && hitPid == expectedPid)
        if !hitProtected && windowMatches && pidMatches { return nil }

        let frontAllowsTarget = (expectedPid == nil || frontmostPid == expectedPid) && !frontProtected && !hitProtected
        if frontAllowsTarget {
            // (a) macOS Top Menu Bar with no occluding window over it.
            if isMenuBarPoint && hitWindowId == nil { return nil }
            // (b) Apple sandboxed XPC panel service popup (e.g. NSSavePanel 'Where' dropdown).
            if (hitLayer ?? 0) > 0, let owner = hitOwner,
               activePanelHelperBundleIds.contains(owner.lowercased()) {
                return nil
            }
            // (c) Same-PID layer>0 popup/menu/sheet (NSMenu/NSPopover/AXSheet), never layer==0 sibling windows.
            if (hitLayer ?? 0) > 0, let expectedPid, hitPid == expectedPid {
                return nil
            }
        }

        var fields: [String: Any] = [:]
        if let hitOwner { fields["hitOwner"] = hitOwner }
        if let hitPid { fields["hitPid"] = hitPid }
        if let hitWindowId { fields["hitWindowId"] = hitWindowId }
        if let hitLayer { fields["hitLayer"] = hitLayer }
        if let expectedWindowId { fields["expectedWindowId"] = expectedWindowId }
        if let expectedPid { fields["expectedPid"] = expectedPid }
        return ("focus_mismatch", fields)
    }
}

public enum ScreenControlWindowMatcher {
    /// Canonical macOS system / Cryptex Apple app names mapped to bundle identifiers.
    public static let knownAppleBundleIds: [String: String] = [
        "safari": "com.apple.Safari",
        "notes": "com.apple.Notes",
        "mail": "com.apple.mail",
        "messages": "com.apple.MobileSMS",
        "calendar": "com.apple.iCal",
        "reminders": "com.apple.reminders",
        "contacts": "com.apple.AddressBook",
        "finder": "com.apple.finder",
        "terminal": "com.apple.Terminal",
        "textedit": "com.apple.TextEdit",
        "calculator": "com.apple.calculator",
        "preview": "com.apple.Preview",
        "systemsettings": "com.apple.systempreferences",
        "system settings": "com.apple.systempreferences",
        "system preferences": "com.apple.systempreferences",
    ]

    public static func knownAppleBundleId(for name: String) -> String? {
        let key = normalize(name)
        guard !key.isEmpty else { return nil }
        if let exact = knownAppleBundleIds[key] { return exact }
        let compact = key.replacingOccurrences(of: " ", with: "")
        return knownAppleBundleIds[compact]
    }

    /// Screen-control overlay and brake helper processes (never targetable as desktop apps).
    public static func isOwnOverlayHelper(_ name: String?) -> Bool {
        guard let name else { return false }
        let value = name.precomposedStringWithCompatibilityMapping.lowercased()
        return value.range(of: #"^((com|dev)\.(ade|daex)\.(notch|screen-control-brake|capture-helper)|ade-(notch-helper|screen-control-brake|capture-helper)(\.exe)?$)"#, options: .regularExpression) != nil
    }

    /// Overlay helpers, password managers, and macOS security prompts.
    public static func isForbidden(_ name: String?) -> Bool {
        guard let name else { return false }
        if isOwnOverlayHelper(name) { return true }
        let value = name.precomposedStringWithCompatibilityMapping.lowercased()
        return value.range(of: #"password|agilebits|bitwarden|keepass|dashlane|lastpass|proton[ .-]?pass|roboform|enpass|keeper|nordpass|keychain|credential|strongbox|safeincloud|securityagent|loginwindow|authkit|localauthentication|coreservicesuiagent|usernotificationcenter"#, options: .regularExpression) != nil
    }

    public static func normalize(_ name: String) -> String {
        let trimmed = name.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        let bare = trimmed.lowercased().hasSuffix(".app") ? String(trimmed.dropLast(4)) : trimmed
        return bare.lowercased()
    }

    /// Exact match on normalized name, alias, or bundle identifier only (no fuzzy/prefix matching).
    public static func matchExact(wanted: String, candidates: [ScreenControlAppCandidate]) -> ScreenControlAppMatchResult {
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

    /// Matches `wanted` against candidates by exact name/alias/bundle ID first, then falls back to an
    /// unambiguous word-boundary or prefix match (e.g. "iCode" -> "iCode Dive", "Chrome" -> "Google Chrome").
    public static func match(wanted: String, candidates: [ScreenControlAppCandidate]) -> ScreenControlAppMatchResult {
        let key = normalize(wanted)
        guard !key.isEmpty else { return .missing }
        let exact = matchExact(wanted: wanted, candidates: candidates)
        if exact != .missing { return exact }

        guard key.count >= 2 else { return .missing }
        let compactKey = key.replacingOccurrences(of: " ", with: "")
        let partial = candidates.filter { candidate in
            guard !isForbidden(candidate.name), !isForbidden(candidate.bundleId) else { return false }
            let labels = [candidate.name] + candidate.aliases
            return labels.contains { raw in
                let norm = normalize(raw)
                if norm.hasPrefix(key + " ") || norm.hasSuffix(" " + key) || norm.contains(" " + key + " ") {
                    return true
                }
                if key.count >= 3, norm.hasPrefix(key) {
                    return true
                }
                let compactNorm = norm.replacingOccurrences(of: " ", with: "")
                return compactKey.count >= 4 && compactNorm == compactKey
            }
        }
        if partial.count == 1 { return .unique(partial[0]) }
        if partial.count > 1 { return .ambiguous(partial) }

        // Tier-3 strict edit-distance match for voice/typing typos (e.g. "Grock Bot" -> "Grok Bot"),
        // ONLY when a single non-forbidden app is clearly closest and unambiguous.
        if key.count >= 5 {
            let maxDist = key.count >= 8 ? 2 : 1
            var bestDist = Int.max
            var best: [ScreenControlAppCandidate] = []
            for candidate in candidates {
                guard !isForbidden(candidate.name), !isForbidden(candidate.bundleId) else { continue }
                let labels = [candidate.name] + candidate.aliases
                let candDist = labels.map { editDistance(key, normalize($0), cap: maxDist + 1) }.min() ?? (maxDist + 1)
                if candDist <= maxDist {
                    if candDist < bestDist {
                        bestDist = candDist
                        best = [candidate]
                    } else if candDist == bestDist {
                        best.append(candidate)
                    }
                }
            }
            if best.count == 1 { return .unique(best[0]) }
        }
        return .missing
    }

    private static func editDistance(_ a: String, _ b: String, cap: Int) -> Int {
        let sa = Array(a), sb = Array(b)
        if abs(sa.count - sb.count) > cap { return cap + 1 }
        if sa.isEmpty { return sb.count }
        if sb.isEmpty { return sa.count }
        var prev = Array(0...sb.count)
        var curr = Array(repeating: 0, count: sb.count + 1)
        for i in 1...sa.count {
            curr[0] = i
            var rowMin = curr[0]
            for j in 1...sb.count {
                let cost = sa[i - 1] == sb[j - 1] ? 0 : 1
                curr[j] = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
                if curr[j] < rowMin { rowMin = curr[j] }
            }
            if rowMin > cap { return cap + 1 }
            swap(&prev, &curr)
        }
        return prev[sb.count]
    }

    /// Returns up to `limit` closest non-forbidden installed/running candidates so agents can recover cleanly from typos.
    public static func suggest(wanted: String, candidates: [ScreenControlAppCandidate], limit: Int = 6) -> [ScreenControlAppCandidate] {
        let key = normalize(wanted)
        guard !key.isEmpty, limit > 0 else { return [] }
        let keyTokens = Set(key.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init).filter { $0.count >= 2 })
        let keyChars = Array(key)
        var scored: [(score: Int, candidate: ScreenControlAppCandidate)] = []
        var seen = Set<String>()
        for candidate in candidates {
            guard !isForbidden(candidate.name), !isForbidden(candidate.bundleId) else { continue }
            let dedupeKey = (candidate.bundleId ?? normalize(candidate.name)).lowercased()
            guard seen.insert(dedupeKey).inserted else { continue }
            let norm = normalize(candidate.name)
            var score = 0
            if norm.hasPrefix(String(key.prefix(3))) && key.count >= 3 { score += 45 }
            if norm.contains(key) || key.contains(norm) { score += 40 }
            let candTokens = Set(norm.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init))
            for kt in keyTokens {
                for ct in candTokens {
                    if ct == kt { score += 35 }
                    else if ct.hasPrefix(kt) || kt.hasPrefix(ct) { score += 20 }
                }
            }
            // Prefix character similarity
            let candChars = Array(norm)
            var prefixMatch = 0
            for i in 0..<min(keyChars.count, candChars.count) {
                if keyChars[i] == candChars[i] { prefixMatch += 1 } else { break }
            }
            score += prefixMatch * 8
            if score >= 16 { scored.append((score, candidate)) }
        }
        scored.sort { a, b in
            if a.score != b.score { return a.score > b.score }
            return a.candidate.name.localizedCaseInsensitiveCompare(b.candidate.name) == .orderedAscending
        }
        return Array(scored.prefix(limit).map(\.candidate))
    }
}
