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
    case type(String)
    case press(key: String, modifiers: Set<CopilotModifier>)
    /// Lines; positive `dy` moves the content down.
    case scroll(at: CGPoint, dx: Int, dy: Int)
}

public enum CopilotCommand: Equatable, Sendable {
    /// `brakePid`: no input is posted once that process is gone.
    case start(tag: Int64, latchPath: String, brakePid: Int32)
    case tree(id: String, displayId: UInt32?)
    case say(String, displayId: UInt32?)
    case ring(id: String, rect: CGRect, label: String?, tone: CopilotTone)
    case arrow(id: String, target: CGPoint, from: CGPoint?, label: String?, tone: CopilotTone)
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
    case look(id: String, displayId: UInt32?, maxSide: Int, path: String)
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
            return .look(id: id, displayId: display(d), maxSide: Int(min(max(number(d["maxSide"]) ?? 1_568, 320), 8_192)), path: path)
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
            return .type(text)
        case "press":
            guard let key = (d["key"] as? String)?.lowercased(), CopilotKeys.code(key) != nil else { return nil }
            return .press(key: key, modifiers: modifiers)
        case "scroll":
            guard let at = point(d), let dx = number(d["dx"]), let dy = number(d["dy"]) else { return nil }
            return .scroll(at: at, dx: Int(min(max(dx, -100), 100)), dy: Int(min(max(dy, -100), 100)))
        default: return nil
        }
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
