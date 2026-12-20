import ADECaptureHelperCore
import CoreGraphics
import Foundation

/// `--screen-control-brake-v1`: the hand brake of the Screen Control.
///
/// A listen-only event tap on a thread of its own. It never changes or delays
/// an event; it only watches for one that DAEX did not post. The first such
/// event writes the shared latch (`ScreenControlLatch`), which the posting process
/// checks before every event, and then tells DAEX.
///
/// DAEX starts this process only while a screen control session runs.
final class ScreenControlBrake {
    private let simulated: Bool
    private let lock = NSLock()
    private let commands = DispatchQueue(label: "com.ade.screen-control.brake.commands", qos: .userInteractive)

    // Guarded by `lock`.
    private var detector: ScreenControlBrakeDetector
    private var latch: ScreenControlLatchWriter?
    private var tag: Int64 = 0
    private var lastMotion = -Double.infinity

    private var tap: CFMachPort?
    /// Bumped by every arm and disarm, so an older wait gives up.
    private var armRequest = 0

    init(simulated: Bool) {
        self.simulated = simulated
        let anyInput = CGEventType(rawValue: ~0)!
        let idle = simulated ? 3_600 : CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
        detector = ScreenControlBrakeDetector(lastPhysicalAt: Self.now() - idle)
    }

    func run() {
        // The read loop ends with DAEX: stdin closes when its process goes.
        while let line = readLine(strippingNewline: true) {
            guard let command = ScreenControlBrakeCommand.parse(line: line) else { continue }
            switch command {
            case let .start(tag, latchPath): commands.async { self.start(tag: tag, latchPath: latchPath) }
            case let .arm(epoch, policy, quietMs, timeoutMs):
                commands.async {
                    self.armRequest += 1
                    self.arm(epoch, policy, quiet: quietMs / 1_000, until: Self.now() + timeoutMs / 1_000, request: self.armRequest)
                }
            case .disarm:
                // At once, and again behind any arm that is still queued.
                lock.withLock { detector.disarm() }
                commands.async {
                    self.armRequest += 1
                    self.lock.withLock { self.detector.disarm() }
                }
            case let .simulate(input, synthetic):
                if simulated { consume(input, synthetic: synthetic, eventTime: clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) }
            case .quit: return
            }
        }
    }

    private func start(tag: Int64, latchPath: String) {
        guard self.tap == nil, let latch = ScreenControlLatchWriter(path: latchPath) else {
            emit(.ready(armable: false, reason: "latch_unavailable"))
            return
        }
        lock.withLock {
            self.tag = tag
            self.latch = latch
        }
        if simulated {
            emit(.ready(armable: true, reason: nil))
            return
        }
        guard CGPreflightListenEventAccess() else {
            // Without the grant a tap sees no keys, so the brake would be half a brake.
            CGRequestListenEventAccess()
            emit(.ready(armable: false, reason: "input_monitoring_required"))
            return
        }
        guard installTap() else {
            emit(.ready(armable: false, reason: "event_tap_unavailable"))
            return
        }
        emit(.ready(armable: true, reason: nil))
    }

    private func installTap() -> Bool {
        let types: [CGEventType] = [
            .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
            .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown, .flagsChanged,
        ]
        let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask,
            callback: { _, type, event, context in
                Unmanaged<ScreenControlBrake>.fromOpaque(context!).takeUnretainedValue().handle(type, event)
                return Unmanaged.passUnretained(event)
            },
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ), let source = CFMachPortCreateRunLoopSource(nil, tap, 0) else { return false }
        self.tap = tap
        let thread = Thread {
            CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            CFRunLoopRun()
        }
        thread.name = "screen-control-brake"
        thread.qualityOfService = .userInteractive
        thread.start()
        return true
    }

    private func handle(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap {
                CGEvent.tapEnable(tap: tap, enable: true)
                if CGEvent.tapIsEnabled(tap: tap) { return }
            }
            lost()
            return
        }
        let synthetic = event.getIntegerValueField(.eventSourceUserData) == tag
        let input: ScreenControlPhysicalInput
        switch type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            input = .move(
                dx: event.getDoubleValueField(.mouseEventDeltaX),
                dy: event.getDoubleValueField(.mouseEventDeltaY)
            )
        case .leftMouseDown, .rightMouseDown, .otherMouseDown: input = .click
        case .scrollWheel:
            // Glide after the fingers left the trackpad is not a hand.
            if event.getIntegerValueField(.scrollWheelEventMomentumPhase) != 0 { return }
            input = .scroll
        case .keyDown:
            input = .key(
                code: event.getIntegerValueField(.keyboardEventKeycode),
                repeated: event.getIntegerValueField(.keyboardEventAutorepeat) != 0
            )
        case .flagsChanged:
            // Letting go of the last modifier is the end of an old press, not a new hand.
            let held = event.flags.intersection([.maskCommand, .maskShift, .maskAlternate, .maskControl, .maskSecondaryFn])
            if held.isEmpty { return }
            input = .modifierDown
        default: return
        }
        consume(input, synthetic: synthetic, eventTime: event.timestamp)
    }

    private func consume(_ input: ScreenControlPhysicalInput, synthetic: Bool, eventTime: UInt64) {
        lock.lock()
        let now = Self.now()
        let motion = !synthetic && detector.policy == .teach && (input == .click || input == .scroll) && now - lastMotion >= 0.08
        if motion { lastMotion = now }
        let cause = detector.consume(input, synthetic: synthetic, at: now)
        let epoch = detector.epoch
        if cause != nil { latch?.trip(epoch: epoch) }
        lock.unlock()
        if motion { emit(.lessonMotion(epoch: epoch)) }
        guard let cause else { return }
        let seen = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
        let elapsed = seen >= eventTime ? (seen - eventTime) / 1_000 : nil
        // An event another app posted may carry no real time.
        emit(.humanTakeover(epoch: epoch, cause: cause, atUs: seen / 1_000, latencyUs: elapsed.flatMap { $0 < 1_000_000 ? Int($0) : nil }))
    }

    private func lost() {
        lock.lock()
        let armed = detector.policy != nil
        let epoch = detector.epoch
        if armed {
            detector.disarm()
            latch?.trip(epoch: epoch)
        }
        lock.unlock()
        if armed { emit(.humanTakeover(epoch: epoch, cause: .brakeLost, atUs: clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1_000, latencyUs: nil)) }
    }

    /// Waits for hands off, then arms. A person who just pressed Send still
    /// has a hand on the mouse, and that is not a take-over.
    private func arm(_ epoch: UInt64, _ policy: ScreenControlBrakePolicy, quiet: Double, until deadline: Double, request: Int) {
        guard request == armRequest else { return }
        let now = Self.now()
        lock.lock()
        let idle = now - detector.lastPhysicalAt
        let alive = latch != nil && (simulated || tap.map { CGEvent.tapIsEnabled(tap: $0) } == true)
        if alive, idle >= quiet { detector.arm(epoch: epoch, policy: policy) }
        lock.unlock()
        if !alive {
            emit(.armFailed(epoch: epoch, reason: "brake_unavailable"))
        } else if idle >= quiet {
            emit(.armed(epoch: epoch, idleMs: idle * 1_000))
        } else if now >= deadline {
            emit(.armFailed(epoch: epoch, reason: "person_active"))
        } else {
            commands.asyncAfter(deadline: .now() + min(max(quiet - idle, 0.005), 0.05)) {
                self.arm(epoch, policy, quiet: quiet, until: deadline, request: request)
            }
        }
    }

    private static func now() -> Double { Double(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e9 }

    /// One `write` per line: short enough to be atomic on a pipe.
    private func emit(_ event: ScreenControlBrakeEvent) {
        var line = event.line
        line.withUTF8 { _ = write(STDOUT_FILENO, $0.baseAddress, $0.count) }
    }
}
