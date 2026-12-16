/// The rules for sharing this Mac's own screen, with no AppKit so they are
/// testable without a window server.
///
/// The physical-screen mode (`PhysicalScreenMode.swift`) is the only user. The
/// lane driver never reads this file: a lane has no path to the real screen.

import CoreGraphics
import Foundation

/// What a person at this Mac allowed. The Node side writes the record
/// (`machineDesktopPhysicalConsent.ts`); this is a second, independent read of
/// it, so a revoke stops the helper even when the brain is stuck.
public struct PhysicalScreenConsent: Equatable, Sendable {
    public let control: Bool
    /// Milliseconds since the epoch. Nil: until a person turns it off.
    public let expiresAtMs: Double?

    public init(control: Bool, expiresAtMs: Double?) {
        self.control = control
        self.expiresAtMs = expiresAtMs
    }

    /// Nil for anything that is not a complete, unexpired record.
    public static func parse(_ data: Data, now: Date) -> PhysicalScreenConsent? {
        guard let record = try? JSONDecoder().decode(JSONValue.self, from: data).objectValue,
              record["version"]?.intValue == 1,
              record["allow"]?.boolValue == true,
              let control = record["control"]?.boolValue,
              // Present, and null or a number. A missing or odd value is not "forever".
              let expiry = record["expiresAtMs"]
        else { return nil }
        if expiry.isNull { return PhysicalScreenConsent(control: control, expiresAtMs: nil) }
        guard let expiresAtMs = expiry.doubleValue,
              expiresAtMs > now.timeIntervalSince1970 * 1000
        else { return nil }
        return PhysicalScreenConsent(control: control, expiresAtMs: expiresAtMs)
    }

    public static func read(path: String, now: Date = Date()) -> PhysicalScreenConsent? {
        guard let data = FileManager.default.contents(atPath: path) else { return nil }
        return parse(data, now: now)
    }
}

public enum PhysicalScreenTarget: Equatable, Sendable {
    case display(UInt32)
    case window(UInt32)

    public static func parse(_ object: [String: JSONValue]?) -> PhysicalScreenTarget? {
        guard let object, let raw = object["id"]?.intValue, raw > 0, let id = UInt32(exactly: raw) else { return nil }
        switch object["type"]?.stringValue {
        case "display": return .display(id)
        case "window": return .window(id)
        default: return nil
        }
    }
}

public enum PhysicalScreenErrorCode {
    public static let notAllowed = "physical_not_allowed"
    public static let permission = "physical_permission_required"
    public static let targetGone = "physical_target_gone"
    public static let covered = "physical_target_covered"
    public static let outside = "physical_point_outside"
    public static let locked = "physical_locked"
    public static let busy = "physical_busy"
    public static let noNotice = "physical_notice_unavailable"
}

/// Keeps input on the one selected target.
public enum PhysicalInputGate {
    /// A target-local point as a global one, or nil when it is off the target.
    /// The far edge belongs to the neighbouring display, so it is pulled in.
    public static func globalPoint(x: Double, y: Double, in frame: CGRect) -> CGPoint? {
        guard x.isFinite, y.isFinite, x >= 0, y >= 0, x <= frame.width, y <= frame.height,
              frame.width >= 1, frame.height >= 1
        else { return nil }
        return CGPoint(
            x: frame.minX + min(x, frame.width - 1),
            y: frame.minY + min(y, frame.height - 1)
        )
    }

    /// The window a click would hit at a point, as the window server says.
    public struct Hit: Equatable, Sendable {
        public let windowId: UInt32
        public let pid: Int32
        public let layer: Int

        public init(windowId: UInt32, pid: Int32, layer: Int) {
            self.windowId = windowId
            self.pid = pid
            self.layer = layer
        }
    }

    /// Whether a pointer event may be posted.
    ///
    /// A display takes anything except this helper's own notice: its Stop
    /// button belongs to the person at the Mac. A window takes only itself,
    /// its sheets (`attached`) and its app's menus (a layer above 0); another
    /// window of the same app, or anything unknown, is not the target.
    public static func allowsPointer(
        target: PhysicalScreenTarget,
        hit: Hit?,
        targetPid: Int32?,
        attached: Set<UInt32>,
        ownPid: Int32
    ) -> Bool {
        if let hit, hit.pid == ownPid { return false }
        switch target {
        case .display:
            return true
        case .window(let id):
            guard let hit else { return false }
            if hit.windowId == id || attached.contains(hit.windowId) { return true }
            return hit.layer > 0 && targetPid != nil && hit.pid == targetPid
        }
    }

    /// Whether a key may be posted: the keyboard focus must be in the target.
    ///
    /// `focusedFrame` is the focused window's frame. With one display there is
    /// nowhere else for a key to go, so an unknown focus is the target too;
    /// with more, an unknown focus refuses.
    public static func allowsKeys(
        target: PhysicalScreenTarget,
        frontmostPid: Int32?,
        focusedWindowId: UInt32?,
        focusedFrame: CGRect?,
        targetPid: Int32?,
        attached: Set<UInt32>,
        targetFrame: CGRect,
        displayCount: Int
    ) -> Bool {
        switch target {
        case .display:
            if displayCount == 1 { return true }
            guard let focusedFrame else { return false }
            return targetFrame.contains(CGPoint(x: focusedFrame.midX, y: focusedFrame.midY))
        case .window(let id):
            guard let targetPid, frontmostPid == targetPid, let focusedWindowId else { return false }
            return focusedWindowId == id || attached.contains(focusedWindowId)
        }
    }

    /// The encoded size: the longest side at most `maxSide` pixels, both even.
    public static func captureSize(width: Double, height: Double, scale: Double, maxSide: Double) -> (width: Int, height: Int) {
        let pixelWidth = max(2, width * scale)
        let pixelHeight = max(2, height * scale)
        let factor = min(1, maxSide / max(pixelWidth, pixelHeight))
        let even = { (value: Double) -> Int in max(2, Int((value * factor).rounded()) / 2 * 2) }
        return (even(pixelWidth), even(pixelHeight))
    }
}
