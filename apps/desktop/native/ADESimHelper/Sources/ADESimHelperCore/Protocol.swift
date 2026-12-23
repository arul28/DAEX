import Foundation

/// The NDJSON control protocol spoken over stdin/stdout, modelled on
/// `native/ADECaptureHelper`'s `Protocol.swift`.
///
/// Two rules carried over from that helper, both load-bearing:
///
/// 1. **An unknown `type` parses to `nil`, not to a failure.** A newer ADE must
///    be able to send a command an older helper has never heard of without
///    wedging it.
/// 2. **Every reply carries the request's `id`.** ADE drives two simulators from
///    one process, so replies interleave; correlating by arrival order is the
///    obvious way to get this wrong.
public enum SimHelperProtocol {
    /// Bumped when a field changes meaning. ADE reads it off `ready` and can
    /// refuse a helper it does not understand rather than mis-parse one.
    public static let version = 1
}

/// Where a touch is in its gesture.
public enum TouchPhase: String, Equatable, Sendable {
    case begin
    case move
    case end

    /// The vendored `HIDInjector` spells these "begin"/"move"/"end" too, so the
    /// mapping is identity — but going through this property means a rename
    /// upstream is a compile error here rather than a silently dropped touch.
    public var hidType: String { rawValue }
}

public enum KeyPhase: String, Equatable, Sendable {
    case down
    case up
}

/// A point in **device points** (what UIKit calls a point), not framebuffer
/// pixels and not a 0..1 fraction. ADE's renderer already works in points, and
/// the pixel size of a simulator framebuffer changes with the device; making the
/// wire unit the stable one keeps the conversion in exactly one place
/// (`DeviceMetrics`).
public struct DevicePoint: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var space: PointSpace

    public init(x: Double, y: Double, space: PointSpace = .frame) {
        self.x = x
        self.y = y
        self.space = space
    }
}

/// Which picture a point is measured on.
///
/// The two differ when the picture is turned on the framebuffer, as the iPhone
/// Duo's inner panel always is (it is mounted a quarter turn).
public enum PointSpace: String, Equatable, Sendable {
    /// The captured framebuffer. ADE's viewers draw it turned upright and map
    /// a click back onto it, so their points are already here.
    case frame
    /// The picture as iOS shows it: a screenshot's and the accessibility
    /// tree's, which is what an agent measures a point on.
    case screen
}

/// A recording that finished writing.
public struct FinishedRecording: Equatable, Sendable {
    public let path: String
    /// Length of the video, after idle cutting.
    public let durationMs: Int
    /// Real time from the first frame to the stop.
    public let wallDurationMs: Int
    /// The file as it landed on disk, so ADE can size the storage warning
    /// without stat-ing it again.
    public let bytes: Int

    public init(path: String, durationMs: Int, wallDurationMs: Int, bytes: Int) {
        self.path = path
        self.durationMs = durationMs
        self.wallDurationMs = wallDurationMs
        self.bytes = bytes
    }

    /// Real time the video leaves out as dead time.
    public var idleCutMs: Int { max(wallDurationMs - durationMs, 0) }

    /// The wire keys, shared by the `record-stop` reply and the event.
    public var payload: [String: Any] {
        [
            "path": path,
            "durationMs": durationMs,
            "wallDurationMs": wallDurationMs,
            "idleCutMs": idleCutMs,
            "bytes": bytes,
        ]
    }
}

/// Isolated encoder/server slot on one device's shared zero-copy capture engine.
/// `local` serves desktop viewers at full fidelity; `remote` serves phones/web
/// with independent HEVC/downscale/bitrate pacing so WAN stalls never disturb Mac views.
public enum StreamProfile: String, Equatable, Hashable, Sendable {
    case local
    case remote
}

/// One NDJSON line from ADE on stdin.
public enum SimHelperCommand: Equatable, Sendable {
    case listDevices(id: String)
    case captureStart(
        id: String,
        udid: String,
        fps: Int,
        scale: Double,
        bitrateKbps: Int?,
        profile: StreamProfile = .local,
        codec: String? = nil,
        maxLongEdge: Int? = nil
    )
    case captureStop(id: String, udid: String, profile: StreamProfile? = nil)
    /// Ask an active stream encoder to emit an IDR immediately without tearing down VTCompressionSession.
    case forceKeyframe(id: String, udid: String, profile: StreamProfile? = nil)
    case touch(id: String, udid: String, phase: TouchPhase, point: DevicePoint)
    case multiTouch(id: String, udid: String, phase: TouchPhase, first: DevicePoint, second: DevicePoint)
    case swipe(id: String, udid: String, start: DevicePoint, end: DevicePoint, durationMs: Int, checkEffect: Bool = false)
    case touchPath(id: String, udid: String, points: [TouchPathPoint], space: PointSpace, durationMs: Int?, checkEffect: Bool = false)
    case button(id: String, udid: String, name: String)
    case key(id: String, udid: String, phase: KeyPhase, usage: Int)
    /// `paceMs`: the pause between keys a running recording asked for, so a
    /// video shows typing; 0 keeps the shortest gap the keyboard takes.
    case type(id: String, udid: String, text: String, paceMs: Int = 0, clear: Bool = false)
    /// `space` is the anchor's and the delta's.
    case scroll(id: String, udid: String, deltaX: Double, deltaY: Double, anchor: DevicePoint?, space: PointSpace, checkEffect: Bool = false)
    case orientation(id: String, udid: String, value: Int)
    /// A foldable's pose: one of `DevicePosture.poses`, or a raw hinge angle in degrees (0–180),
    /// with an optional physical orientation applied atomically in the same turn.
    case posture(id: String, udid: String, pose: String?, angle: Double?, orientationValue: Int? = nil)
    /// Where a person's hinge is right now. The newest one wins; `id` is empty
    /// when the sender wants no reply. `pose` names the preset it came to rest on.
    /// Without an angle it only turns the phone, and the hinge stays where it is
    /// or goes on to where it was sent.
    case hingeLive(id: String, udid: String, angle: Double?, orientationValue: Int?, pose: String?)
    /// A person's finger, as timed samples. `id` as in `hingeLive`.
    case touchLive(id: String, udid: String, batch: LiveTouchBatch)
    /// The hinge angle, physical orientation and which display is active.
    case postureGet(id: String, udid: String)
    case axDescribe(id: String, udid: String)
    case axFind(id: String, udid: String, query: [String: String])
    case inputFrame(id: String, udid: String, before: String?, timeoutMs: Int? = nil, settleMs: Int? = nil)
    case tap(id: String, udid: String, point: DevicePoint, checkEffect: Bool = true, count: Int = 1)
    case checkedTap(id: String, udid: String, point: DevicePoint)
    case settle(id: String, udid: String, quietMs: Int, timeoutMs: Int, waitForChange: Bool)
    case watchFrame(id: String, udid: String, sinceHash: Int?, sinceSeq: UInt64?, timeoutMs: Int, settleMs: Int)
    /// The one element at a point (screen space, the tree's own points) and
    /// its children: a cheap re-read of a field after typing, no tree walk and
    /// no grid probe.
    case axHit(id: String, udid: String, x: Double, y: Double)
    /// The element with keyboard focus in the frontmost app, or none.
    case axFocused(id: String, udid: String)
    case axFrontmost(id: String, udid: String)
    case screenshot(id: String, udid: String, path: String, ifUnchangedHash: Int? = nil, ifUnchangedSeq: UInt64? = nil)
    case recordStart(
        id: String,
        udid: String,
        path: String,
        overlays: Bool,
        fps: Int,
        accentColor: String?,
        idleCompression: Bool
    )
    case recordStop(id: String, udid: String)
    case overlayTap(id: String, udid: String, point: DevicePoint)
    case overlayText(id: String, udid: String, text: String, secure: Bool)
    /// Forget everything the helper holds for one device: finish its
    /// recording, stop its capture, drop its HID client. ADE sends it around a
    /// power cycle, because a session built against one boot keeps talking to
    /// that boot — see `SimHelperRuntime.resetDevice`.
    case deviceReset(id: String, udid: String)
    case quit(id: String)

    /// The `id` every reply to this command must echo.
    public var id: String {
        switch self {
        case let .listDevices(id): return id
        case let .captureStart(id, _, _, _, _, _, _, _): return id
        case let .captureStop(id, _, _): return id
        case let .forceKeyframe(id, _, _): return id
        case let .touch(id, _, _, _): return id
        case let .multiTouch(id, _, _, _, _): return id
        case let .swipe(id, _, _, _, _, _): return id
        case let .touchPath(id, _, _, _, _, _): return id
        case let .button(id, _, _): return id
        case let .key(id, _, _, _): return id
        case let .type(id, _, _, _, _): return id
        case let .scroll(id, _, _, _, _, _, _): return id
        case let .orientation(id, _, _): return id
        case let .posture(id, _, _, _, _): return id
        case let .hingeLive(id, _, _, _, _): return id
        case let .touchLive(id, _, _): return id
        case let .postureGet(id, _): return id
        case let .inputFrame(id, _, _, _, _): return id
        case let .tap(id, _, _, _, _): return id
        case let .settle(id, _, _, _, _): return id
        case let .watchFrame(id, _, _, _, _, _): return id
        case let .axDescribe(id, _), let .axFind(id, _, _), let .checkedTap(id, _, _): return id
        case let .axHit(id, _, _, _): return id
        case let .axFocused(id, _): return id
        case let .axFrontmost(id, _): return id
        case let .screenshot(id, _, _, _, _): return id
        case let .recordStart(id, _, _, _, _, _, _): return id
        case let .recordStop(id, _): return id
        case let .overlayTap(id, _, _): return id
        case let .overlayText(id, _, _, _): return id
        case let .deviceReset(id, _): return id
        case let .quit(id): return id
        }
    }

    /// Which device this command drives, or nil for process-wide commands.
    public var udid: String? {
        switch self {
        case .listDevices, .quit: return nil
        case let .captureStart(_, udid, _, _, _, _, _, _): return udid
        case let .captureStop(_, udid, _): return udid
        case let .forceKeyframe(_, udid, _): return udid
        case let .touch(_, udid, _, _): return udid
        case let .multiTouch(_, udid, _, _, _): return udid
        case let .swipe(_, udid, _, _, _, _): return udid
        case let .touchPath(_, udid, _, _, _, _): return udid
        case let .button(_, udid, _): return udid
        case let .key(_, udid, _, _): return udid
        case let .type(_, udid, _, _, _): return udid
        case let .scroll(_, udid, _, _, _, _, _): return udid
        case let .orientation(_, udid, _): return udid
        case let .posture(_, udid, _, _, _): return udid
        case let .hingeLive(_, udid, _, _, _): return udid
        case let .touchLive(_, udid, _): return udid
        case let .postureGet(_, udid): return udid
        case let .inputFrame(_, udid, _, _, _): return udid
        case let .tap(_, udid, _, _, _): return udid
        case let .settle(_, udid, _, _, _): return udid
        case let .watchFrame(_, udid, _, _, _, _): return udid
        case let .axDescribe(_, udid), let .axFind(_, udid, _), let .checkedTap(_, udid, _): return udid
        case let .axHit(_, udid, _, _): return udid
        case let .axFocused(_, udid): return udid
        case let .axFrontmost(_, udid): return udid
        case let .screenshot(_, udid, _, _, _): return udid
        case let .recordStart(_, udid, _, _, _, _, _): return udid
        case let .recordStop(_, udid): return udid
        case let .overlayTap(_, udid, _): return udid
        case let .overlayText(_, udid, _, _): return udid
        case let .deviceReset(_, udid): return udid
        }
    }

    /// True for read-only frame observation commands (`settle`, `watch-frame`)
    /// that wait for UI quiescence or changes and must not block subsequent
    /// mutating input or device-reset commands on the same device.
    public var isNonBlockingObserver: Bool {
        switch self {
        case .settle, .watchFrame: return true
        default: return false
        }
    }

    /// True for live input, which is handed over as it is read instead of
    /// waiting its turn in the device's command chain.
    public var isLiveInput: Bool {
        switch self {
        case .hingeLive, .touchLive: return true
        default: return false
        }
    }
}

/// Why a line could not be turned into a command.
///
/// This is distinct from "unknown command": a malformed line is ADE's bug and
/// should be reported back, whereas an unknown `type` is a version skew the
/// helper tolerates.
public enum SimHelperParseFailure: Error, Equatable, Sendable {
    /// Not JSON, or not a JSON object — nothing to reply to, so drop it.
    case unusable
    /// Well-formed JSON missing something the command needs.
    case invalid(id: String, message: String)
    /// A `type` this build does not implement.
    case unknownCommand(id: String, type: String)
}

public enum SimHelperCommandParser {
    /// Far more than a sender collects between two sends.
    static let maxLiveSamples = 512
    /// A day. Keeps a nonsense time from overflowing the player's clock.
    static let maxLiveGestureMs = 86_400_000.0

    /// Parse one NDJSON line.
    ///
    /// Returns `.success` for a command this build implements, `.failure` with
    /// enough context to answer otherwise.
    public static func parse(line: String) -> Result<SimHelperCommand, SimHelperParseFailure> {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let data = trimmed.data(using: .utf8) else {
            return .failure(.unusable)
        }
        guard
            let object = try? JSONSerialization.jsonObject(with: data),
            let dictionary = object as? [String: Any],
            let type = dictionary["type"] as? String
        else {
            return .failure(.unusable)
        }

        // A missing id is tolerated rather than rejected: a hand-typed command
        // during debugging should still work, and "" is a correlation key like
        // any other.
        let id = (dictionary["id"] as? String) ?? ""

        func requireUdid() throws -> String {
            guard let udid = dictionary["udid"] as? String, !udid.isEmpty else {
                throw Invalid.message("`udid` is required for \(type).")
            }
            return udid
        }
        func number(_ key: String) -> Double? {
            (dictionary[key] as? NSNumber)?.doubleValue
        }
        func requireNumber(_ key: String) throws -> Double {
            guard let value = number(key), value.isFinite else {
                throw Invalid.message("`\(key)` is required for \(type) and must be a finite number.")
            }
            return value
        }
        func orientationValue() throws -> Int? {
            guard let raw = number("orientationValue") else { return nil }
            guard raw.isFinite, (1...4).contains(raw.rounded()) else {
                throw Invalid.message("`orientationValue` must be a UIDeviceOrientation between 1 and 4.")
            }
            return Int(raw.rounded())
        }
        func pointSpace() throws -> PointSpace {
            guard let raw = dictionary["space"] else { return .frame }
            guard let name = raw as? String, let space = PointSpace(rawValue: name) else {
                throw Invalid.message("`space` must be frame or screen.")
            }
            return space
        }
        func requirePoint(_ xKey: String, _ yKey: String) throws -> DevicePoint {
            DevicePoint(x: try requireNumber(xKey), y: try requireNumber(yKey), space: try pointSpace())
        }

        do {
            func clampedInt(_ key: String, default fallback: Int, min lower: Int, max upper: Int) -> Int {
                guard let raw = number(key), raw.isFinite else { return fallback }
                let bounded = Swift.max(Double(lower), Swift.min(Double(upper), raw))
                return Int(bounded.rounded())
            }
            func safeUInt64(_ key: String, min lower: UInt64 = 0) throws -> UInt64? {
                guard let value = dictionary[key], !(value is NSNull) else { return nil }
                guard let raw = number(key), raw.isFinite, raw >= Double(lower), raw <= 9_007_199_254_740_991 else {
                    throw Invalid.message("`\(key)` must be a safe non-negative integer.")
                }
                return UInt64(raw.rounded())
            }

            switch type {
            case "list-devices":
                return .success(.listDevices(id: id))

            case "capture-start":
                let udid = try requireUdid()
                // fps and scale are hints, not requirements: the framebuffer
                // decides the real rate, and a caller that omits them wants
                // whatever the device gives.
                let fps = Int(number("fps") ?? 60)
                let scale = number("scale") ?? 1
                guard fps > 0, fps <= 240 else {
                    throw Invalid.message("`fps` must be between 1 and 240.")
                }
                guard scale > 0, scale <= 1 else {
                    throw Invalid.message("`scale` must be greater than 0 and at most 1.")
                }
                // Optional. A remote viewer's cap arrives here; the encoder
                // applies it. 0 removes a running cap. Values outside the sane
                // range are refused rather than silently clamped, so a caller
                // learns it sent nonsense.
                var bitrateKbps: Int?
                if let raw = number("bitrateKbps") {
                    guard raw == 0 || (raw >= 100 && raw <= 20_000) else {
                        throw Invalid.message("`bitrateKbps` must be 0 (no cap) or between 100 and 20000.")
                    }
                    bitrateKbps = Int(raw)
                }
                let profile: StreamProfile
                if let rawProfile = dictionary["profile"] as? String {
                    guard let parsed = StreamProfile(rawValue: rawProfile) else {
                        throw Invalid.message("`profile` must be local or remote.")
                    }
                    profile = parsed
                } else {
                    profile = .local
                }
                var codec: String?
                if let rawCodec = (dictionary["codec"] as? String)?.lowercased(), !rawCodec.isEmpty {
                    guard rawCodec == "h264" || rawCodec == "hevc" else {
                        throw Invalid.message("`codec` must be h264 or hevc.")
                    }
                    codec = rawCodec
                }
                var maxLongEdge: Int?
                if let rawEdge = number("maxLongEdge") {
                    guard rawEdge.isFinite, rawEdge >= 320, rawEdge <= 4096 else {
                        throw Invalid.message("`maxLongEdge` must be between 320 and 4096.")
                    }
                    maxLongEdge = Int(rawEdge.rounded())
                }
                return .success(.captureStart(
                    id: id,
                    udid: udid,
                    fps: fps,
                    scale: scale,
                    bitrateKbps: bitrateKbps,
                    profile: profile,
                    codec: codec,
                    maxLongEdge: maxLongEdge
                ))

            case "capture-stop":
                let udid = try requireUdid()
                var profile: StreamProfile?
                if let rawProfile = dictionary["profile"] as? String {
                    guard let parsed = StreamProfile(rawValue: rawProfile) else {
                        throw Invalid.message("`profile` must be local or remote.")
                    }
                    profile = parsed
                }
                return .success(.captureStop(id: id, udid: udid, profile: profile))

            case "force-keyframe":
                let udid = try requireUdid()
                var profile: StreamProfile?
                if let rawProfile = dictionary["profile"] as? String {
                    guard let parsed = StreamProfile(rawValue: rawProfile) else {
                        throw Invalid.message("`profile` must be local or remote.")
                    }
                    profile = parsed
                }
                return .success(.forceKeyframe(id: id, udid: udid, profile: profile))

            case "touch":
                let udid = try requireUdid()
                guard let phase = TouchPhase(rawValue: (dictionary["phase"] as? String) ?? "") else {
                    throw Invalid.message("`phase` must be begin, move or end.")
                }
                return .success(.touch(id: id, udid: udid, phase: phase, point: try requirePoint("x", "y")))

            case "multi-touch":
                let udid = try requireUdid()
                guard let phase = TouchPhase(rawValue: (dictionary["phase"] as? String) ?? "") else {
                    throw Invalid.message("`phase` must be begin, move or end.")
                }
                return .success(.multiTouch(
                    id: id,
                    udid: udid,
                    phase: phase,
                    first: try requirePoint("x1", "y1"),
                    second: try requirePoint("x2", "y2")
                ))

            case "swipe":
                let udid = try requireUdid()
                let space = try pointSpace()
                let start = DevicePoint(x: try requireNumber("startX"), y: try requireNumber("startY"), space: space)
                let end = DevicePoint(x: try requireNumber("endX"), y: try requireNumber("endY"), space: space)
                let rawDuration = number("durationMs") ?? 180
                guard rawDuration.isFinite, rawDuration > 0 else {
                    throw Invalid.message("`durationMs` must be a positive finite number.")
                }
                let durationMs = max(SwipePacer.minSwipeDurationMs, min(SwipePacer.maxDurationMs, Int(rawDuration.rounded())))
                let checkEffect = (dictionary["checkEffect"] as? NSNumber)?.boolValue ?? false
                return .success(.swipe(
                    id: id,
                    udid: udid,
                    start: start,
                    end: end,
                    durationMs: durationMs,
                    checkEffect: checkEffect
                ))

            case "touch-path":
                let udid = try requireUdid()
                let space = try pointSpace()
                guard let rawPoints = dictionary["points"] as? [[String: Any]], rawPoints.count >= 2 else {
                    throw Invalid.message("`points` must be an array of at least 2 points.")
                }
                guard rawPoints.count <= SwipePacer.maxPathPoints else {
                    throw Invalid.message("`points` cannot exceed \(SwipePacer.maxPathPoints) points.")
                }
                var parsedPoints: [TouchPathPoint] = []
                parsedPoints.reserveCapacity(rawPoints.count)
                for (index, rawPoint) in rawPoints.enumerated() {
                    guard let x = (rawPoint["x"] as? NSNumber)?.doubleValue, x.isFinite,
                          let y = (rawPoint["y"] as? NSNumber)?.doubleValue, y.isFinite else {
                        throw Invalid.message("`points[\(index)]` requires finite numeric `x` and `y`.")
                    }
                    var atMs: Int?
                    if let rawAt = (rawPoint["atMs"] as? NSNumber)?.doubleValue ?? (rawPoint["tMs"] as? NSNumber)?.doubleValue {
                        guard rawAt.isFinite, rawAt >= 0, rawAt <= Double(SwipePacer.maxDurationMs) else {
                            throw Invalid.message("`points[\(index)].atMs` must be between 0 and \(SwipePacer.maxDurationMs).")
                        }
                        atMs = Int(rawAt.rounded())
                    }
                    parsedPoints.append(TouchPathPoint(x: x, y: y, atMs: atMs))
                }
                var durationMs: Int?
                if let rawDuration = number("durationMs") {
                    guard rawDuration.isFinite, rawDuration > 0, rawDuration <= Double(SwipePacer.maxDurationMs) else {
                        throw Invalid.message("`durationMs` must be between 1 and \(SwipePacer.maxDurationMs).")
                    }
                    durationMs = Int(rawDuration.rounded())
                }
                let checkEffect = (dictionary["checkEffect"] as? NSNumber)?.boolValue ?? false
                return .success(.touchPath(
                    id: id,
                    udid: udid,
                    points: parsedPoints,
                    space: space,
                    durationMs: durationMs,
                    checkEffect: checkEffect
                ))

            case "button":
                let udid = try requireUdid()
                guard let name = dictionary["name"] as? String, !name.isEmpty else {
                    throw Invalid.message("`name` is required for button.")
                }
                return .success(.button(id: id, udid: udid, name: name))

            case "key":
                let udid = try requireUdid()
                guard let phase = KeyPhase(rawValue: (dictionary["phase"] as? String) ?? "") else {
                    throw Invalid.message("`phase` must be down or up.")
                }
                let usage = Int(try requireNumber("usage"))
                guard usage > 0, usage <= 0xFFFF else {
                    throw Invalid.message("`usage` must be a HID usage between 1 and 65535.")
                }
                return .success(.key(id: id, udid: udid, phase: phase, usage: usage))

            case "type":
                let udid = try requireUdid()
                guard let text = dictionary["text"] as? String else {
                    throw Invalid.message("`text` is required for type.")
                }
                let paceMs = max(0, min(200, Int(number("paceMs") ?? 0)))
                let clear = (dictionary["clear"] as? NSNumber)?.boolValue ?? false
                return .success(.type(id: id, udid: udid, text: text, paceMs: paceMs, clear: clear))

            case "scroll":
                let udid = try requireUdid()
                let anchorX = number("anchorX")
                let anchorY = number("anchorY")
                // Half an anchor is a caller bug, not a centre request.
                if (anchorX == nil) != (anchorY == nil) {
                    throw Invalid.message("`anchorX` and `anchorY` must be given together.")
                }
                let space = try pointSpace()
                let anchor = anchorX.flatMap { x in anchorY.map { DevicePoint(x: x, y: $0, space: space) } }
                let checkEffect = (dictionary["checkEffect"] as? NSNumber)?.boolValue ?? false
                return .success(.scroll(
                    id: id,
                    udid: udid,
                    deltaX: try requireNumber("deltaX"),
                    deltaY: try requireNumber("deltaY"),
                    anchor: anchor,
                    space: space,
                    checkEffect: checkEffect
                ))

            case "orientation":
                let udid = try requireUdid()
                let value = Int(try requireNumber("value"))
                guard (1...4).contains(value) else {
                    throw Invalid.message("`value` must be a UIDeviceOrientation between 1 and 4.")
                }
                return .success(.orientation(id: id, udid: udid, value: value))

            case "posture":
                let udid = try requireUdid()
                let pose = (dictionary["pose"] as? String)?.lowercased()
                let angle = (dictionary["angle"] as? NSNumber)?.doubleValue
                if let pose {
                    guard DevicePosture.poses.contains(pose) else {
                        throw Invalid.message("`pose` must be one of closed, open, laptop, book, tent.")
                    }
                } else {
                    guard let angle, angle.isFinite, (0...180).contains(angle) else {
                        throw Invalid.message("posture needs `pose`, or an `angle` between 0 and 180.")
                    }
                }
                return .success(.posture(
                    id: id,
                    udid: udid,
                    pose: pose,
                    angle: pose == nil ? angle : nil,
                    orientationValue: try orientationValue()
                ))

            case "hinge-live":
                let udid = try requireUdid()
                let pose = (dictionary["pose"] as? String)?.lowercased()
                if let pose, !DevicePosture.poses.contains(pose) {
                    throw Invalid.message("`pose` must be one of closed, open, laptop, book, tent.")
                }
                let turn = try orientationValue()
                // A pose is its own angle; a sensor may read a little past an end.
                var angle = pose.flatMap(DevicePosture.angle(ofPose:))
                let namesAngle = dictionary["angle"].map { !($0 is NSNull) } ?? false
                if angle == nil, namesAngle || turn == nil { angle = try requireNumber("angle") }
                return .success(.hingeLive(
                    id: id,
                    udid: udid,
                    angle: angle.map { min(180, max(0, $0)) },
                    orientationValue: turn,
                    pose: pose
                ))

            case "touch-live":
                return .success(.touchLive(id: id, udid: try requireUdid(), batch: try liveTouchBatch(dictionary)))

            case "posture-get":
                return .success(.postureGet(id: id, udid: try requireUdid()))

            case "input-frame":
                let timeoutMs = number("timeoutMs").flatMap { $0.isFinite && $0 >= 0 ? Int(min($0, 5_000).rounded()) : nil }
                let settleMs = number("settleMs").flatMap { $0.isFinite && $0 >= 0 ? Int(min($0, 1_000).rounded()) : nil }
                return .success(.inputFrame(
                    id: id,
                    udid: try requireUdid(),
                    before: dictionary["before"] as? String,
                    timeoutMs: timeoutMs,
                    settleMs: settleMs
                ))
            case "tap":
                let checkEffect = (dictionary["checkEffect"] as? NSNumber)?.boolValue ?? true
                let count = clampedInt("count", default: 1, min: 1, max: 3)
                return .success(.tap(id: id, udid: try requireUdid(), point: try requirePoint("x", "y"), checkEffect: checkEffect, count: count))

            case "checked-tap":
                return .success(.checkedTap(id: id, udid: try requireUdid(), point: try requirePoint("x", "y")))

            case "settle":
                let udid = try requireUdid()
                let quietMs = clampedInt("quietMs", default: FrameSettler.defaultQuietMs, min: FrameSettler.minQuietMs, max: FrameSettler.maxQuietMs)
                let timeoutMs = clampedInt("timeoutMs", default: FrameSettler.defaultTimeoutMs, min: FrameSettler.minTimeoutMs, max: FrameSettler.maxTimeoutMs)
                let waitForChange = (dictionary["waitForChange"] as? NSNumber)?.boolValue ?? false
                return .success(.settle(
                    id: id,
                    udid: udid,
                    quietMs: quietMs,
                    timeoutMs: timeoutMs,
                    waitForChange: waitForChange
                ))

            case "watch-frame":
                let udid = try requireUdid()
                let sinceHash = (dictionary["sinceHash"] as? String).flatMap { Int($0) }
                let sinceSeq = try safeUInt64("sinceSeq", min: 0)
                let timeoutMs = clampedInt("timeoutMs", default: FrameSettler.defaultTimeoutMs, min: FrameSettler.minTimeoutMs, max: FrameSettler.maxTimeoutMs)
                let settleMs = clampedInt("settleMs", default: 0, min: 0, max: FrameSettler.maxQuietMs)
                return .success(.watchFrame(
                    id: id,
                    udid: udid,
                    sinceHash: sinceHash,
                    sinceSeq: sinceSeq,
                    timeoutMs: timeoutMs,
                    settleMs: settleMs
                ))

            case "ax-find":
                guard let query = dictionary["query"] as? [String: String], !query.isEmpty,
                      query.keys.allSatisfy({ ["label", "identifier", "text", "type"].contains($0) }),
                      query.values.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
                    throw Invalid.message("Supply a label, identifier, text or type.")
                }
                return .success(.axFind(id: id, udid: try requireUdid(), query: query))

            case "ax-describe":
                return .success(.axDescribe(id: id, udid: try requireUdid()))

            case "ax-hit":
                let udid = try requireUdid()
                return .success(.axHit(id: id, udid: udid, x: try requireNumber("x"), y: try requireNumber("y")))

            case "ax-focused":
                return .success(.axFocused(id: id, udid: try requireUdid()))

            case "ax-frontmost":
                return .success(.axFrontmost(id: id, udid: try requireUdid()))

            case "screenshot":
                let udid = try requireUdid()
                guard let path = dictionary["path"] as? String, !path.isEmpty else {
                    throw Invalid.message("`path` is required for screenshot.")
                }
                let ifUnchangedHash = (dictionary["ifUnchangedHash"] as? String).flatMap { Int($0) }
                let ifUnchangedSeq = try safeUInt64("ifUnchangedSeq", min: 1)
                return .success(.screenshot(
                    id: id,
                    udid: udid,
                    path: path,
                    ifUnchangedHash: ifUnchangedHash,
                    ifUnchangedSeq: ifUnchangedSeq
                ))

            case "record-start":
                let udid = try requireUdid()
                guard let path = dictionary["path"] as? String, !path.isEmpty else {
                    throw Invalid.message("`path` is required for record-start.")
                }
                // Overlays default ON to match the Settings default. A caller
                // that means "no decorations" has to say so, because the
                // failure mode of the other default — an agent silently
                // producing undecorated proof — is invisible.
                let overlays = (dictionary["overlays"] as? NSNumber)?.boolValue ?? true
                let fps = Int(number("fps") ?? 30)
                guard fps > 0, fps <= 60 else {
                    throw Invalid.message("`fps` must be between 1 and 60.")
                }
                let accent = (dictionary["accentColor"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                // Idle cutting defaults ON: a recording of an agent thinking is
                // mostly a frozen screen. `false` keeps wall-clock time.
                let idleCompression = (dictionary["idleCompression"] as? NSNumber)?.boolValue ?? true
                return .success(.recordStart(
                    id: id,
                    udid: udid,
                    path: path,
                    overlays: overlays,
                    fps: fps,
                    accentColor: accent,
                    idleCompression: idleCompression
                ))

            case "record-stop":
                return .success(.recordStop(id: id, udid: try requireUdid()))

            case "overlay-tap":
                let udid = try requireUdid()
                return .success(.overlayTap(id: id, udid: udid, point: try requirePoint("x", "y")))

            case "overlay-text":
                let udid = try requireUdid()
                guard let text = dictionary["text"] as? String else {
                    throw Invalid.message("`text` is required for overlay-text.")
                }
                // Belt and braces. ADE is the one that knows a field is secure
                // and is expected not to send the characters at all, but a
                // helper that would happily burn a password into an MP4 if ADE
                // slipped is a helper with the wrong default.
                let secure = (dictionary["secure"] as? NSNumber)?.boolValue ?? false
                return .success(.overlayText(id: id, udid: udid, text: text, secure: secure))

            case "device-reset":
                return .success(.deviceReset(id: id, udid: try requireUdid()))

            case "quit":
                return .success(.quit(id: id))

            default:
                return .failure(.unknownCommand(id: id, type: type))
            }
        } catch let Invalid.message(message) {
            // Live input asks for a reply by sending an id.
            if id.isEmpty, type == "hinge-live" || type == "touch-live" { return .failure(.unusable) }
            return .failure(.invalid(id: id, message: message))
        } catch {
            return .failure(.invalid(id: id, message: String(describing: error)))
        }
    }

    private static func liveTouchBatch(_ dictionary: [String: Any]) throws -> LiveTouchBatch {
        func integer(_ key: String, in range: ClosedRange<Double>) -> Int? {
            guard let raw = (dictionary[key] as? NSNumber)?.doubleValue, range.contains(raw) else { return nil }
            return Int(raw)
        }
        guard let gesture = integer("g", in: 0...9_007_199_254_740_991) else {
            throw Invalid.message("`g` must be a non-negative integer.")
        }
        guard let phase = (dictionary["p"] as? String).flatMap(LiveTouchPhase.init(rawValue:)) else {
            throw Invalid.message("`p` must be begin, move, end or cancel.")
        }
        let rows = dictionary["s"] as? [[Any]] ?? []
        guard rows.count <= maxLiveSamples else {
            throw Invalid.message("`s` cannot exceed \(maxLiveSamples) samples.")
        }
        // A lift may come without a last position; nothing else means anything without one.
        guard !rows.isEmpty || phase == .end || phase == .cancel else {
            throw Invalid.message("`s` needs at least one sample.")
        }
        var prevMs = 0.0
        let samples = try rows.map { row -> LiveTouchSample in
            let values = row.compactMap { ($0 as? NSNumber)?.doubleValue }
            guard values.count == row.count, values.count == 3 || values.count == 5,
                  values.allSatisfy(\.isFinite), (prevMs...maxLiveGestureMs).contains(values[0]) else {
                throw Invalid.message("Each sample must be monotonic [dtMs, x, y] or [dtMs, x, y, x2, y2].")
            }
            prevMs = values[0]
            // Clamped, not refused: a drag that runs off the edge is a real one.
            let fractions = values.dropFirst().map { min(1, max(0, $0)) }
            return LiveTouchSample(
                atMs: values[0],
                points: stride(from: 0, to: fractions.count, by: 2).map { CGPoint(x: fractions[$0], y: fractions[$0 + 1]) }
            )
        }
        return LiveTouchBatch(
            gesture: gesture,
            phase: phase,
            screenID: integer("scr", in: 1...255).map(UInt32.init),
            samples: samples
        )
    }

    private enum Invalid: Error {
        case message(String)
    }
}

/// One NDJSON line from the helper to ADE.
///
/// `@unchecked Sendable` because `ok`'s payload is `[String: Any]` — the natural
/// shape for "whatever this command answers with", and what `JSONSerialization`
/// consumes. It is safe in practice: a payload is built at the emit site, handed
/// straight to the writer, and never mutated or read again.
public enum SimHelperEvent: @unchecked Sendable {
    /// Sent once, unprompted, when the helper is ready for commands.
    case ready(pid: Int32)
    /// A command succeeded. `payload` is merged into the line.
    case ok(id: String, payload: [String: Any])
    /// A command failed. `code` is stable and machine-readable; `message` is not.
    case error(id: String, code: String, message: String)
    /// Capture is live and the frame endpoint is accepting readers.
    case captureStarted(
        id: String,
        udid: String,
        url: String,
        token: String,
        pointWidth: Double,
        pointHeight: Double,
        pixelWidth: Int,
        pixelHeight: Int,
        scale: Double
    )
    /// Capture ended, whether because ADE asked or because it broke.
    case captureStopped(udid: String, reason: String)
    /// A recording is running and the file at `path` is being written.
    case recordStarted(id: String, udid: String, path: String)
    /// A recording finished.
    case recordStopped(udid: String, finished: FinishedRecording)
    /// A watched foldable's pose or active display changed. `state` is `DevicePosture.State.payload`.
    case postureChanged(udid: String, state: [String: Any])

    public var payload: [String: Any] {
        switch self {
        case let .ready(pid):
            return [
                "type": "ready",
                "protocol": SimHelperProtocol.version,
                "pid": Int(pid),
                "capabilities": ["multiTap", "clearType", "streamProfiles", "forceKeyframe", "hevc", "liveHinge", "liveTouch"],
            ]
        case let .ok(id, payload):
            var line: [String: Any] = ["type": "ok", "id": id]
            for (key, value) in payload { line[key] = value }
            return line
        case let .error(id, code, message):
            return ["type": "error", "id": id, "code": code, "message": message]
        case let .captureStarted(id, udid, url, token, pointWidth, pointHeight, pixelWidth, pixelHeight, scale):
            return [
                "type": "capture-started",
                "id": id,
                "udid": udid,
                "url": url,
                "token": token,
                "pointWidth": pointWidth,
                "pointHeight": pointHeight,
                "pixelWidth": pixelWidth,
                "pixelHeight": pixelHeight,
                "scale": scale,
            ]
        case let .captureStopped(udid, reason):
            return ["type": "capture-stopped", "udid": udid, "reason": reason]
        case let .recordStarted(id, udid, path):
            return ["type": "record-started", "id": id, "udid": udid, "path": path]
        case let .recordStopped(udid, finished):
            var line = finished.payload
            line["type"] = "record-stopped"
            line["udid"] = udid
            return line
        case let .postureChanged(udid, state):
            var line = state
            line["type"] = "posture-changed"
            line["udid"] = udid
            return line
        }
    }

    /// The exact bytes written to stdout, newline included.
    ///
    /// Serialisation failure is handled rather than force-unwrapped for the same
    /// reason the capture helper handles it: a crash here would take every other
    /// device down with it.
    public func encoded() -> String? {
        guard
            let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
            let text = String(data: data, encoding: .utf8)
        else { return nil }
        return text + "\n"
    }
}
