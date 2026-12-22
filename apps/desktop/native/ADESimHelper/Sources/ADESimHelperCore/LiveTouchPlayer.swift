import Foundation

/// The panel edge a gesture starts on, numbered as the HID layer numbers it.
///
/// A touch that starts at an edge carries it from begin to lift; without it
/// SpringBoard sees an ordinary drag and Home, the app switcher, Control Center
/// and Back never start.
enum ScreenEdge: UInt32, Equatable, Sendable {
    case none = 0
    case left = 1
    case top = 2
    case bottom = 3
    case right = 4

    /// How close to the edge, in points, a gesture must start.
    static let reach = 24.0

    /// `point` is a fraction of the panel, `width` and `height` its size in
    /// points. The edge is the panel's own, not the one the person sees: the
    /// digitizer reports in the panel's frame and the guest turns it, so Home on
    /// the Duo's inner panel, which is mounted a quarter turn, starts at `right`.
    static func at(_ point: CGPoint, width: Double, height: Double) -> ScreenEdge {
        guard width > 0, height > 0 else { return .none }
        let x = Double(point.x) * width
        let y = Double(point.y) * height
        // Nearest wins; in a corner the first of equals.
        let distances: [(edge: ScreenEdge, distance: Double)] = [
            (.bottom, height - y), (.top, y), (.left, x), (.right, width - x),
        ]
        guard let nearest = distances.min(by: { $0.distance < $1.distance }), nearest.distance <= reach else { return .none }
        return nearest.edge
    }
}

public enum LiveTouchPhase: String, Equatable, Sendable {
    case begin
    case move
    case end
    case cancel
}

/// One finger position (or two) of a live gesture.
public struct LiveTouchSample: Equatable, Sendable {
    /// Milliseconds since the gesture's begin, on the sender's clock.
    public let atMs: Double
    /// One or two points, as fractions of the raw framebuffer.
    public let points: [CGPoint]

    public init(atMs: Double, points: [CGPoint]) {
        self.atMs = atMs
        self.points = points
    }
}

/// One `touch-live` line.
public struct LiveTouchBatch: Equatable, Sendable {
    public let gesture: Int
    public let phase: LiveTouchPhase
    /// The panel the sender was looking at; nil is the live one.
    public let screenID: UInt32?
    public let samples: [LiveTouchSample]

    public init(gesture: Int, phase: LiveTouchPhase, screenID: UInt32?, samples: [LiveTouchSample]) {
        self.gesture = gesture
        self.phase = phase
        self.screenID = screenID
        self.samples = samples
    }
}

/// Where a live gesture lands, settled at its begin and kept until its lift so a
/// fold mid-drag cannot split it.
struct LiveTouchTarget: Sendable {
    let pointWidth: Double
    let pointHeight: Double
    /// Phase, points on the glass, points leaving it, edge, Mach time.
    let send: @Sendable (TouchPhase, [CGPoint], [CGPoint], ScreenEdge, UInt64) async -> Void
}

/// Host time in the clock HID timestamps use.
enum MachTime {
    private static let timebase: mach_timebase_info_data_t = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        return info
    }()

    static func nowNs() -> UInt64 { DispatchTime.now().uptimeNanoseconds }

    static func ticks(fromNs ns: UInt64) -> UInt64 {
        let (high, low) = ns.multipliedFullWidth(by: UInt64(timebase.denom))
        return UInt64(timebase.numer).dividingFullWidth((high, low)).quotient
    }
}

/// Plays a person's finger into the device as it moved, not as the network
/// delivered it.
///
/// Samples arrive in clumps. Sent on arrival they would give the guest a finger
/// that stops and jumps, and a fling whose speed is the network's. Each sample
/// is instead due at the sender's own spacing plus a small cushion, and carries
/// that time into the report, so a scroll follows smoothly and a flick lifts at
/// the speed it was made.
actor LiveTouchPlayer {
    private let serialQueue = DispatchSerialQueue(label: "com.ade.sim-helper.live-touch", qos: .userInteractive)
    nonisolated var unownedExecutor: UnownedSerialExecutor { serialQueue.asUnownedSerialExecutor() }

    /// How long an early-arriving sample may be held to absorb uneven arrival.
    /// `begin` never waits for this cushion; steady-state samples already past
    /// their relative sender time fire immediately with exact Mach timestamps.
    static let cushionNs: UInt64 = 2_000_000
    /// A gesture whose begin was slow to arrive would lag for its whole length.
    /// Once a later batch shows more slack than this, the gesture moves up.
    static let slackNs: UInt64 = 2_000_000
    /// Hard ceiling on how far ahead of arrival any single live sample may be
    /// scheduled, preventing out-of-range or uptime-exceeding `atMs` values from
    /// stalling `beginScript()` / `stop()` / `shutdown()`.
    static let maxAheadNs: UInt64 = 30_000_000
    /// A gesture that waited longer than this for a scripted one is dropped
    /// whole: replaying it later would touch something else.
    private static let maxHoldNs: UInt64 = 1_000_000_000
    /// The sender repeats a still finger, so this long without a word means it
    /// is gone, and the finger is lifted for it.
    private static let silenceLimit: Duration = .seconds(10)
    private static let maxQueued = 1_024

    struct Clock: Sendable {
        var nowNs: @Sendable () -> UInt64 = { MachTime.nowNs() }
        var sleepNs: @Sendable (UInt64) async -> Void = { ns in
            try? await Task.sleep(for: .nanoseconds(Int64(ns)), tolerance: .zero)
        }
    }

    private struct Event {
        let gesture: UInt64
        let phase: TouchPhase
        /// Empty for a lift where the finger is.
        let points: [CGPoint]
        let screenID: UInt32?
        var dueNs: UInt64
    }

    /// The gesture still being received.
    private struct Incoming {
        let gesture: UInt64
        let senderID: Int
        /// Host time of the sender's zero, cushion included.
        var originNs: UInt64
        var lastDueNs: UInt64
    }

    /// The gesture on the glass.
    private struct Down {
        let gesture: UInt64
        var target: LiveTouchTarget?
        var edge: ScreenEdge = .none
        var points: [CGPoint] = []
        var lastStampNs: UInt64 = 0
    }

    private let resolve: @Sendable (UInt32?) async -> LiveTouchTarget?
    private let clock: Clock
    private nonisolated let inbox: AsyncStream<(LiveTouchBatch, UInt64)>.Continuation

    private var queue: [Event] = []
    private var incoming: Incoming?
    private var down: Down?
    /// Senders reuse and restart their ids; the player numbers its own.
    private var gestures: UInt64 = 0
    private var pump: Task<Void, Never>?
    private var pumpSleep: Task<Void, Never>?
    private var scripts = 0
    private var silence: Task<Void, Never>?
    private var stopped = false

    init(clock: Clock = Clock(), resolve: @escaping @Sendable (UInt32?) async -> LiveTouchTarget?) {
        self.clock = clock
        self.resolve = resolve
        let (batches, inbox) = AsyncStream.makeStream(of: (LiveTouchBatch, UInt64).self)
        self.inbox = inbox
        Task(priority: .userInitiated) { [weak self] in
            for await (batch, arrivedNs) in batches {
                await self?.accept(batch, arrivedNs: arrivedNs)
            }
        }
    }

    deinit { inbox.finish() }

    /// Take a batch from the control channel, in the order it was read, without
    /// waiting for anything.
    nonisolated func submit(_ batch: LiveTouchBatch) {
        inbox.yield((batch, clock.nowNs()))
    }

    // MARK: - Scripted gestures

    /// A scripted gesture needs the glass: lift a live finger and hold new ones
    /// until `endScript`. Returns once the finger is up.
    func beginScript() async {
        scripts += 1
        if let down { cut(down.gesture) }
        wakePump()
        await pump?.value
    }

    func endScript() {
        scripts = max(0, scripts - 1)
        guard scripts == 0, !queue.isEmpty else { return }
        // What waited starts now, with its own spacing.
        let now = clock.nowNs()
        var delays: [UInt64: UInt64] = [:]
        for event in queue where event.phase == .begin && event.dueNs < now { delays[event.gesture] = now - event.dueNs }
        let stale = Set(delays.filter { $0.value > Self.maxHoldNs }.keys)
        if !stale.isEmpty {
            queue.removeAll { stale.contains($0.gesture) }
            if let gesture = incoming?.gesture, stale.contains(gesture) { endIncoming() }
        }
        for index in queue.indices { queue[index].dueNs += delays[queue[index].gesture] ?? 0 }
        if let gesture = incoming?.gesture, let delay = delays[gesture] {
            incoming?.originNs += delay
            incoming?.lastDueNs += delay
        }
        play()
    }

    /// Lift whatever is down and take no more. `finished` waits for the lift.
    func stop() {
        stopped = true
        inbox.finish()
        endIncoming()
        queue.removeAll()
        if let down { cut(down.gesture) }
        wakePump()
    }

    func finished() async { await pump?.value }

    // MARK: - Receiving

    func accept(_ batch: LiveTouchBatch, arrivedNs: UInt64) {
        guard !stopped else { return }
        switch batch.phase {
        case .begin:
            guard !batch.samples.isEmpty else { return }
            // The last gesture's lift never came.
            if let incoming { append(.end, [], incoming.gesture, nil, dueNs: arrivedNs) }
            gestures += 1
            // Begin lands immediately — there is no prior sample to space against,
            // and holding touch-down adds pure latency to every tap and scroll start.
            let maxAtNs = batch.samples.map { Self.ns($0.atMs) }.max() ?? 0
            let origin = arrivedNs - min(arrivedNs, maxAtNs)
            incoming = Incoming(gesture: gestures, senderID: batch.gesture, originNs: origin, lastDueNs: 0)
            for (index, sample) in batch.samples.enumerated() {
                append(index == 0 ? .begin : .move, sample, screenID: batch.screenID, arrivedNs: arrivedNs)
            }
        case .move:
            guard take(batch, arrivedNs: arrivedNs) else { return }
            for sample in batch.samples { append(.move, sample, screenID: nil, arrivedNs: arrivedNs) }
        case .end:
            guard take(batch, arrivedNs: arrivedNs), let gesture = incoming?.gesture else { return }
            for sample in batch.samples.dropLast() { append(.move, sample, screenID: nil, arrivedNs: arrivedNs) }
            if let lift = batch.samples.last {
                append(.end, lift, screenID: nil, arrivedNs: arrivedNs)
            } else {
                append(.end, [], gesture, nil, dueNs: max(arrivedNs, incoming?.lastDueNs ?? 0))
            }
            endIncoming()
        case .cancel:
            guard let incoming, incoming.senderID == batch.gesture else { return }
            cut(incoming.gesture)
        }
        watchSilence()
        play()
    }

    /// Whether a batch belongs to the gesture being received; moves the gesture
    /// up when this batch arrived well ahead of its time.
    private func take(_ batch: LiveTouchBatch, arrivedNs: UInt64) -> Bool {
        guard let current = incoming, current.senderID == batch.gesture else { return false }
        if let maxAtMs = batch.samples.map(\.atMs).max() {
            let due = current.originNs &+ Self.ns(maxAtMs)
            let wanted = arrivedNs + Self.cushionNs
            if due > wanted + Self.slackNs {
                incoming?.originNs -= min(current.originNs, due - wanted)
                wakePump()
            }
        }
        return true
    }

    private func append(_ phase: TouchPhase, _ sample: LiveTouchSample, screenID: UInt32?, arrivedNs: UInt64) {
        guard let current = incoming else { return }
        let rawDue = current.originNs &+ Self.ns(sample.atMs)
        let cappedDue = min(rawDue, arrivedNs + Self.maxAheadNs)
        let due = max(cappedDue, current.lastDueNs)
        incoming?.lastDueNs = due
        append(phase, sample.points, current.gesture, screenID, dueNs: due)
    }

    private func append(_ phase: TouchPhase, _ points: [CGPoint], _ gesture: UInt64, _ screenID: UInt32?, dueNs: UInt64) {
        // Only a held queue grows; it gives up moves, never a begin or a lift.
        if queue.count >= Self.maxQueued, let oldest = queue.firstIndex(where: { $0.phase == .move }) {
            queue.remove(at: oldest)
        }
        queue.append(Event(gesture: gesture, phase: phase, points: points, screenID: screenID, dueNs: dueNs))
    }

    /// End a gesture now, wherever it is: one still waiting never starts, one on
    /// the glass lifts where it stands.
    private func cut(_ gesture: UInt64) {
        queue.removeAll { $0.gesture == gesture }
        if incoming?.gesture == gesture { endIncoming() }
        if down?.gesture == gesture {
            queue.insert(Event(gesture: gesture, phase: .end, points: [], screenID: nil, dueNs: 0), at: 0)
            wakePump()
            play()
        } else {
            wakePump()
        }
    }

    private func wakePump() {
        pumpSleep?.cancel()
        pumpSleep = nil
    }

    private func endIncoming() {
        incoming = nil
        silence?.cancel()
        silence = nil
    }

    private func watchSilence() {
        silence?.cancel()
        guard let gesture = incoming?.gesture else { return }
        silence = Task { [weak self] in
            guard (try? await Task.sleep(for: Self.silenceLimit)) != nil else { return }
            await self?.cut(gesture)
        }
    }

    // Bounded by the parser, so the conversion cannot overflow.
    private static func ns(_ ms: Double) -> UInt64 { UInt64(max(0, ms) * 1_000_000) }

    // MARK: - Playing

    private func play() {
        guard pump == nil, !queue.isEmpty else { return }
        pump = Task(priority: .userInitiated) {
            while let next = queue.first {
                // A scripted gesture has the glass; `endScript` starts this again.
                if next.phase == .begin, scripts > 0 { break }
                let now = clock.nowNs()
                if next.dueNs > now {
                    let waitNs = next.dueNs - now
                    let sleep = Task { [clock] in await clock.sleepNs(waitNs) }
                    pumpSleep = sleep
                    await sleep.value
                    if pumpSleep == sleep { pumpSleep = nil }
                    // The queue may have changed: a cancel, or a gesture moved up.
                    continue
                }
                queue.removeFirst()
                await deliver(next)
            }
            pump = nil
        }
    }

    private func deliver(_ event: Event) async {
        if event.phase == .begin {
            // Marked down before the wait, so a script that starts during it
            // knows there is a finger to lift.
            down = Down(gesture: event.gesture)
            let target = await resolve(event.screenID)
            down?.target = target
            if let target, event.points.count == 1 {
                down?.edge = ScreenEdge.at(event.points[0], width: target.pointWidth, height: target.pointHeight)
            }
        }
        guard var finger = down, finger.gesture == event.gesture else { return }
        let points = event.points.isEmpty ? finger.points : event.points
        let lifted: [CGPoint]
        if event.points.isEmpty || finger.points.count <= points.count {
            lifted = []
        } else {
            // Match each remaining contact to its nearest prior contact so a
            // 2 -> 1 transition lifts the finger that actually left the glass.
            var remaining = finger.points
            for point in points {
                if let nearestIdx = remaining.indices.min(by: { lhs, rhs in
                    let dlx = remaining[lhs].x - point.x
                    let dly = remaining[lhs].y - point.y
                    let drx = remaining[rhs].x - point.x
                    let dry = remaining[rhs].y - point.y
                    return (dlx * dlx + dly * dly) < (drx * drx + dry * dry)
                }) {
                    remaining.remove(at: nearestIdx)
                }
            }
            lifted = remaining
        }
        // Never ahead of now or behind the last report.
        let stamp = max(min(event.dueNs, clock.nowNs()), finger.lastStampNs + 1)
        finger.points = points
        finger.lastStampNs = stamp
        down = event.phase == .end ? nil : finger
        guard let target = finger.target, !points.isEmpty else { return }
        await target.send(event.phase, points, lifted, finger.edge, MachTime.ticks(fromNs: stamp))
    }
}
