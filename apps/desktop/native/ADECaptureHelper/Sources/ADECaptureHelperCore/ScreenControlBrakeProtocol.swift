import Foundation

/// One NDJSON line from DAEX to the brake (`--screen-control-brake-v1`).
public enum ScreenControlBrakeCommand: Equatable {
    /// `tag` marks the events DAEX posts; everything else is a person.
    case start(tag: Int64, latchPath: String)
    /// Arms once nobody has touched the computer for `quietMs`. Gives up after `timeoutMs`.
    case arm(epoch: UInt64, policy: ScreenControlBrakePolicy, quietMs: Double, timeoutMs: Double)
    case disarm
    /// Test input, honoured only with `--simulate`.
    case simulate(ScreenControlPhysicalInput, synthetic: Bool)
    case quit

    public static func parse(line: String) -> ScreenControlBrakeCommand? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)),
              let d = object as? [String: Any], let type = d["type"] as? String
        else { return nil }
        switch type {
        case "start":
            guard let tag = integer(d["tag"]), tag != 0, let path = d["latchPath"] as? String, path.hasPrefix("/") else { return nil }
            return .start(tag: tag, latchPath: path)
        case "arm":
            guard let epoch = integer(d["epoch"]), epoch > 0,
                  let policy = (d["policy"] as? String).flatMap(ScreenControlBrakePolicy.init(rawValue:))
            else { return nil }
            return .arm(
                epoch: UInt64(epoch), policy: policy,
                quietMs: min(max(number(d["quietMs"]) ?? 0, 0), 5_000),
                timeoutMs: min(max(number(d["timeoutMs"]) ?? 0, 0), 60_000)
            )
        case "disarm": return .disarm
        case "simulate":
            let synthetic = d["synthetic"] as? Bool ?? false
            switch d["input"] as? String {
            case "move": return .simulate(.move(dx: number(d["dx"]) ?? 0, dy: number(d["dy"]) ?? 0), synthetic: synthetic)
            case "click": return .simulate(.click, synthetic: synthetic)
            case "scroll": return .simulate(.scroll, synthetic: synthetic)
            case "key": return .simulate(.key(code: integer(d["code"]) ?? 0, repeated: false), synthetic: synthetic)
            default: return nil
            }
        case "quit": return .quit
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
}

/// One NDJSON line from the brake to DAEX.
public enum ScreenControlBrakeEvent {
    /// `armable` is false when macOS will not show this process the keyboard.
    case ready(armable: Bool, reason: String?)
    case lessonMotion(epoch: UInt64)
    case armed(epoch: UInt64, idleMs: Double)
    case armFailed(epoch: UInt64, reason: String)
    /// `atUs` is when the latch was already written, on the clock the stage
    /// times its posts with. `latencyUs` is from the event's own hardware timestamp to it.
    case humanTakeover(epoch: UInt64, cause: ScreenControlBrakeCause, atUs: UInt64, latencyUs: Int?)

    public var line: String {
        var payload: [String: Any]
        switch self {
        case let .lessonMotion(epoch): payload = ["type": "lesson_motion", "epoch": epoch]
        case let .ready(armable, reason):
            payload = ["type": "brake_ready", "armable": armable]
            if let reason { payload["reason"] = reason }
        case let .armed(epoch, idleMs):
            payload = ["type": "armed", "epoch": epoch, "idleMs": idleMs.rounded()]
        case let .armFailed(epoch, reason):
            payload = ["type": "arm_failed", "epoch": epoch, "reason": reason]
        case let .humanTakeover(epoch, cause, atUs, latencyUs):
            payload = ["type": "human_takeover", "epoch": epoch, "cause": cause.rawValue, "atUs": atUs]
            if let latencyUs { payload["latencyUs"] = latencyUs }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return "{}\n" }
        return String(decoding: data, as: UTF8.self) + "\n"
    }
}
