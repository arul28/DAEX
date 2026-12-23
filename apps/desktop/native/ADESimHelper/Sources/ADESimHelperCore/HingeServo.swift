import Foundation

/// What `HingeServo` needs from a device. The production one is CoreDevice.
protocol HingeDriver: Sendable {
    func supportsHinge() async -> Bool
    /// Where the hinge is now. Slow (up to a second), so the servo asks once.
    func readAngle() async -> Double?
    func setAngle(_ angle: Double, barrier: Bool) async -> Bool
    func setPose(_ pose: String) async -> Bool
    func setOrientation(_ value: Int) async -> Bool
    func releaseTableMode() async -> Bool
    /// How the phone is held as far as this process knows, without a read-back.
    func held() async -> (orientation: String?, tableMode: Bool?)
    func standUp() async
    func displays() async -> [DevicePosture.Display]
}

struct CoreDeviceHingeDriver: HingeDriver {
    let udid: String
    private var bridge: CoreDeviceBridge { .shared }

    func supportsHinge() async -> Bool { await bridge.supportsHingeAngle(udid: udid) }

    func readAngle() async -> Double? {
        // The device-state stream already knows while the device streams.
        if let observed = await bridge.observedDeviceState(udid: udid).state.angle { return observed }
        if let angle = await bridge.hingeState(udid: udid).angle { return angle }
        // The active panel says which end the hinge is nearer: the cover shows
        // only when closed.
        guard let active = await displays().first(where: \.active)?.screenID else { return nil }
        return active == DuoScreen.cover ? 0 : 180
    }

    func setAngle(_ angle: Double, barrier: Bool) async -> Bool { await bridge.setHingeAngle(udid: udid, angle: angle, barrier: barrier) }
    func setPose(_ pose: String) async -> Bool { await bridge.setHingePose(udid: udid, pose: pose) }

    func setOrientation(_ value: Int) async -> Bool {
        await bridge.setOrientation(udid: udid, deviceOrientation: UInt32(value))
    }

    func releaseTableMode() async -> Bool { await bridge.setTableMode(udid: udid, enabled: false) }

    func held() async -> (orientation: String?, tableMode: Bool?) {
        let sent = await bridge.hingeControlEligibility(udid: udid)
        return (sent.orientation, sent.tableMode)
    }

    func standUp() async { _ = await bridge.setPhysicalOrientation(udid: udid, value: "portrait") }
    func displays() async -> [DevicePosture.Display] { await DevicePosture.displays(udid: udid) }
}

/// The one writer of a device's hinge.
///
/// Callers name where the hinge should be; the servo walks it there, a step
/// every 16 ms, and a newer target replaces the old one between two steps. The
/// steps matter: SpringBoard's fold state machine has hysteresis, and a jump
/// between 0° and 180° can leave it on the old panel (the inner screen stays on
/// with the phone closed, or the cover with it open). Steps of at most 10°
/// cross every threshold the way a real hinge does.
///
/// It remembers the angle it sent. Reading the hinge back takes 200 ms to a
/// second, so that happens once, before the first move of a hinge nothing is
/// known about.
actor HingeServo {
    static let maxStep = 10.0
    /// An angle this close is the angle.
    private static let epsilon = 0.01
    private static let displayPollInterval: Duration = .milliseconds(30)
    /// How long the panels are still read after the hinge stops, and the longest
    /// that lasts while they contradict the angle.
    private static let displayTail: Duration = .milliseconds(150)
    private static let displayTailMax: Duration = .milliseconds(600)
    /// An angle observed sooner than this after a send may predate it.
    private static let observationQuiet: Duration = .milliseconds(500)

    typealias Outcome = (applied: Bool, orientationApplied: Bool)

    private struct Goal {
        /// Nil for a turn alone, which leaves the hinge where it is.
        var angle: Double?
        var orientation: Int?
        var pose: String?
        /// Send the pose even when it is already set.
        var force: Bool
        var revision: UInt64
    }

    private struct LiveTarget: Sendable {
        let angle: Double?
        let orientationValue: Int?
        let pose: String?
    }

    private let driver: any HingeDriver
    private let tick: Duration
    private let onChange: @Sendable (DevicePosture.State) async -> Void
    private let clock = ContinuousClock()
    private nonisolated let inbox: AsyncStream<LiveTarget>.Continuation

    private(set) var currentAngle: Double?
    private var goal: Goal?
    private var revision: UInt64 = 0
    private var running = false
    private var stopped = false
    private var waiters: [(revision: UInt64, resume: CheckedContinuation<Outcome, Never>)] = []

    private var lastSentAt: ContinuousClock.Instant?
    /// When the next step is due, counted from when the last one was due: a
    /// sleep wakes about 2 ms late, and that must not add up.
    private var stepDue: ContinuousClock.Instant?
    private var settledAt: ContinuousClock.Instant?
    /// Tent leaves the table sensor on, and so may someone else; a hinge that
    /// moves with it on never leaves the cover.
    private var tableModeReleased = false
    private var appliedPose: String?
    private var appliedOrientation: Int?
    private var orientationSend: Task<Bool, Never>?
    private var poseSend: Task<Bool, Never>?
    private var displayPoll: Task<Void, Never>?
    private var lastDisplays: [DevicePosture.Display] = []

    init(
        driver: any HingeDriver,
        tick: Duration = .milliseconds(12),
        onChange: @escaping @Sendable (DevicePosture.State) async -> Void = { _ in }
    ) {
        self.driver = driver
        self.tick = tick
        self.onChange = onChange
        let (targets, inbox) = AsyncStream.makeStream(of: LiveTarget.self)
        self.inbox = inbox
        Task(priority: .userInitiated) { [weak self] in
            for await target in targets {
                await self?.setTarget(angle: target.angle, orientationValue: target.orientationValue, pose: target.pose)
            }
        }
    }

    deinit { inbox.finish() }

    /// The next step from `current` toward `target`.
    static func step(from current: Double, toward target: Double) -> Double {
        current + min(maxStep, max(-maxStep, target - current))
    }

    // MARK: - Targets

    /// Take a live target from the control channel, in the order it was read,
    /// without waiting for anything.
    nonisolated func submit(angle: Double?, orientationValue: Int?, pose: String?) {
        inbox.yield(LiveTarget(angle: angle, orientationValue: orientationValue, pose: pose))
    }

    func setTarget(angle: Double?, orientationValue: Int?, pose: String?) {
        if let angle {
            _ = replaceGoal(angle: angle, orientationValue: orientationValue, pose: pose, force: false)
        } else if let orientationValue {
            addTurn(orientationValue)
        }
    }

    /// Turn the phone and leave the hinge alone. A hinge that is moving goes on
    /// to its target, and whoever waits for it waits for the turn as well.
    private func addTurn(_ value: Int) {
        guard !stopped else { return }
        revision += 1
        // Someone else may have turned it since, so the same turn is sent again.
        appliedOrientation = nil
        if goal != nil {
            goal?.orientation = value
            goal?.revision = revision
            // Tent takes no turn; the newer request wins and the angle stays.
            if goal?.pose == "tent" { goal?.pose = nil }
        } else {
            tableModeReleased = false
            goal = Goal(angle: nil, orientation: value, pose: nil, force: false, revision: revision)
        }
        startRunning()
    }

    /// Move there and wait for it. `applied` is false when the device has no
    /// hinge or refused; a newer target taking over is not a refusal.
    func apply(pose: String?, angle: Double?, orientationValue: Int?) async -> Outcome {
        guard await driver.supportsHinge() else { return (false, false) }
        guard !stopped, let angle = pose.flatMap(DevicePosture.angle(ofPose:)) ?? angle else { return (false, false) }
        return await withCheckedContinuation { continuation in
            let revision = replaceGoal(angle: angle, orientationValue: orientationValue, pose: pose, force: true)
            waiters.append((revision, continuation))
        }
    }

    /// Turn the phone without moving the hinge. Table Mode is released first:
    /// a helper that did not set it cannot tell it is on.
    func turn(orientationValue: Int) async -> Bool {
        guard !stopped else { return false }
        if await driver.releaseTableMode() {
            tableModeReleased = true
        }
        guard !stopped else { return false }
        appliedPose = nil
        goal?.orientation = nil
        return await sendOrientation(orientationValue).value
    }

    /// What the device-state stream saw, which is how a fold made elsewhere
    /// (Device Hub) is learned. Ignored around the servo's own moves.
    func note(_ state: DevicePosture.State) {
        if !state.displays.isEmpty { lastDisplays = state.displays }
        guard goal == nil, lastSentAt.map({ clock.now - $0 > Self.observationQuiet }) ?? true else { return }
        if let angle = state.angle, currentAngle.map({ abs($0 - angle) > 1 }) ?? true {
            currentAngle = angle
            appliedPose = nil
            appliedOrientation = nil
        }
        if state.tableMode == true { tableModeReleased = false }
    }

    /// The device is gone or rebooted: forget it and answer whoever waits.
    func stop() {
        stopped = true
        inbox.finish()
        goal = nil
        orientationSend?.cancel()
        poseSend?.cancel()
        displayPoll?.cancel()
        resumeWaiters(upTo: .max, with: (false, false))
    }

    private var isStopped: Bool { stopped }

    private func replaceGoal(angle: Double, orientationValue: Int?, pose: String?, force: Bool) -> UInt64 {
        revision += 1
        guard !stopped else { return revision }
        let target = pose.flatMap(DevicePosture.angle(ofPose:)) ?? min(180, max(0, angle))
        let next = Goal(
            angle: target,
            // A turn asked for by a target that was replaced before it was sent
            // still stands.
            orientation: orientationValue ?? goal?.orientation,
            pose: pose,
            force: force,
            revision: revision
        )
        // A finger resting on the hinge repeats its angle.
        if goal == nil, !force, !needsWork(next) { return revision }
        if force {
            // A one-shot is sent whole: someone else may have changed either.
            tableModeReleased = false
            appliedOrientation = nil
        }
        goal = next
        poseSend?.cancel()
        resumeWaiters(upTo: revision - 1, with: (true, false))
        startRunning()
        return revision
    }

    private func startRunning() {
        guard !running else { return }
        running = true
        Task(priority: .userInitiated) { await self.run() }
    }

    private func needsWork(_ goal: Goal) -> Bool {
        guard isAt(goal.angle) else { return true }
        if let pose = goal.pose { return pose != appliedPose }
        return !tableModeReleased || (goal.orientation != nil && goal.orientation != appliedOrientation)
    }

    private func isAt(_ angle: Double?) -> Bool {
        guard let angle else { return true }
        return currentAngle.map { abs($0 - angle) <= Self.epsilon } ?? false
    }

    private func resumeWaiters(upTo revision: UInt64, with outcome: Outcome) {
        let done = waiters.filter { $0.revision <= revision }
        waiters.removeAll { $0.revision <= revision }
        for waiter in done { waiter.resume.resume(returning: outcome) }
    }

    // MARK: - Moving

    private func run() async {
        defer { running = false }
        guard await driver.supportsHinge() else { return fail() }
        guard !stopped else { return }
        startDisplayPoll()
        var askedAngle = false
        while let goal {
            if goal.angle != nil, currentAngle == nil, !askedAngle {
                askedAngle = true
                let read = await driver.readAngle()
                if currentAngle == nil { currentAngle = read }
                continue
            }
            if goal.pose != "tent", !tableModeReleased {
                let released = await driver.releaseTableMode()
                guard !stopped else { return }
                guard released else { return fail() }
                tableModeReleased = true
                appliedPose = nil
                // Tent leaves the phone face down, where the cover stays the
                // live panel at any angle.
                if goal.pose == nil, goal.orientation == nil, await driver.held().orientation == "facedown" {
                    guard !stopped else { return }
                    await driver.standUp()
                }
                continue
            }
            // Beside the angle, never between two steps of it. A pose sets its
            // own orientation when it is reached, so its turn waits for that.
            if goal.pose == nil, let orientation = goal.orientation, orientation != appliedOrientation {
                _ = sendOrientation(orientation)
            }
            guard let target = goal.angle, !isAt(target) else {
                await arrive(goal)
                continue
            }
            if let stepDue, clock.now < stepDue {
                try? await clock.sleep(until: stepDue, tolerance: .zero)
                // Whatever arrived meanwhile is the target now.
                continue
            }
            let next = currentAngle.map { Self.step(from: $0, toward: target) } ?? target
            let isOneShotFinish = goal.force && abs(next - target) <= Self.epsilon
            let now = clock.now
            lastSentAt = now
            stepDue = max((stepDue ?? now) + tick, now + tick * 3 / 4)
            // Live hand motion uses barrier-free HID sends (<1 ms each) so a
            // 180° sweep tracks in real time instead of stalling ~150 ms per
            // packet on CoreDevice's synchronous HID barrier. Only one-shot
            // `apply()` flushes a barrier on its final target step.
            var sent = await driver.setAngle(next, barrier: isOneShotFinish)
            guard !stopped else { return }
            // A refused send drops the stale handle, so the second looks it up anew.
            if !sent { sent = await driver.setAngle(next, barrier: isOneShotFinish) }
            guard !stopped else { return }
            guard sent else { return fail() }
            currentAngle = next
            appliedPose = nil
        }
    }

    /// The hinge is at the goal's angle: apply what else it asked for.
    private func arrive(_ goal: Goal) async {
        var outcome: Outcome = (true, false)
        if let pose = goal.pose {
            if goal.force || appliedPose != pose {
                let send = Task { [driver] in await driver.setPose(pose) }
                poseSend = send
                // Set before the await: a Tent cut short may have switched the
                // sensor on already.
                tableModeReleased = pose != "tent"
                appliedOrientation = nil
                let applied = await send.value
                poseSend = nil
                guard self.goal?.revision == goal.revision else { return }
                guard applied else { return fail() }
                lastSentAt = clock.now
                appliedPose = pose
            }
            if let orientation = goal.orientation, pose != "tent", orientation != appliedOrientation {
                // The guest settles the pose's own orientation first.
                try? await clock.sleep(for: .milliseconds(60))
                guard self.goal?.revision == goal.revision else { return }
                outcome.orientationApplied = await sendOrientation(orientation).value
            }
        } else if let orientation = goal.orientation {
            // Sent beside the steps; a refused one is no longer the applied one.
            outcome.orientationApplied = await orientationSend?.value ?? (appliedOrientation == orientation)
        }
        guard self.goal?.revision == goal.revision else { return }
        self.goal = nil
        settledAt = clock.now
        resumeWaiters(upTo: goal.revision, with: outcome)
    }

    private func fail() {
        // Whether the refused step moved it is unknown; read it again next time.
        currentAngle = nil
        goal = nil
        settledAt = clock.now
        resumeWaiters(upTo: .max, with: (false, false))
    }

    /// Orientation sends go out in order, one at a time.
    private func sendOrientation(_ value: Int) -> Task<Bool, Never> {
        guard !stopped else { return Task { false } }
        appliedOrientation = value
        let previous = orientationSend
        let send = Task { [weak self, driver] in
            _ = await previous?.value
            guard !Task.isCancelled, let self, await !self.isStopped else { return false }
            return await driver.setOrientation(value)
        }
        orientationSend = send
        Task {
            if await !send.value, appliedOrientation == value { appliedOrientation = nil }
            if orientationSend == send { orientationSend = nil }
        }
        return send
    }

    // MARK: - Panels

    /// Read the panels while the hinge moves and shortly after, so a fold is
    /// reported when it happens instead of when the state stream mentions it.
    private func startDisplayPoll() {
        guard displayPoll == nil else { return }
        displayPoll = Task {
            while !Task.isCancelled, wantsDisplays() {
                let readAt = clock.now
                let displays = await driver.displays()
                if !Task.isCancelled, !displays.isEmpty, displays != lastDisplays {
                    lastDisplays = displays
                    let held = await driver.held()
                    await onChange(DevicePosture.State(
                        supported: true,
                        angle: currentAngle,
                        orientation: held.orientation,
                        tableMode: held.tableMode,
                        displays: displays,
                        readAt: readAt
                    ))
                }
                try? await clock.sleep(until: readAt + Self.displayPollInterval)
            }
            displayPoll = nil
        }
    }

    private func wantsDisplays() -> Bool {
        guard !stopped else { return false }
        if goal != nil { return true }
        guard let settledAt else { return false }
        let since = clock.now - settledAt
        return since < (panelsContradictAngle ? Self.displayTailMax : Self.displayTail)
    }

    /// The guest elects a panel a moment after the hinge crosses its threshold.
    private var panelsContradictAngle: Bool {
        guard let angle = currentAngle, let active = lastDisplays.first(where: \.active)?.screenID else { return false }
        if angle <= Self.epsilon { return active != DuoScreen.cover }
        return angle >= 120 && active == DuoScreen.cover
    }
}
