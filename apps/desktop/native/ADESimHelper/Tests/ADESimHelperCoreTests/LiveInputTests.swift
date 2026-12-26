import CoreVideo
import XCTest
@testable import ADESimHelperCore

/// A hinge that writes down what it was told and answers its read-back only when
/// the test lets it.
private actor RecordingHinge: HingeDriver {
    private(set) var log: [String] = []
    private(set) var angles: [Double] = []
    private(set) var reads = 0
    private let start: Double
    private var readGate: CheckedContinuation<Void, Never>?
    private var readStarted: CheckedContinuation<Void, Never>?
    private var awaited: (angle: Double, resume: CheckedContinuation<Void, Never>)?
    private var awaitedTurn: (value: Int, resume: CheckedContinuation<Void, Never>)?
    private let gated: Bool

    init(start: Double, gated: Bool = false) {
        self.start = start
        self.gated = gated
    }

    func waitForRead() async {
        if readGate != nil { return }
        await withCheckedContinuation { readStarted = $0 }
    }

    func answerRead() {
        readGate?.resume()
        readGate = nil
    }

    func reached(_ angle: Double) async {
        if angles.last == angle { return }
        await withCheckedContinuation { awaited = (angle, $0) }
    }

    func turned(_ value: Int) async {
        if log.last == "turn \(value)" { return }
        await withCheckedContinuation { awaitedTurn = (value, $0) }
    }

    func supportsHinge() async -> Bool { true }

    func readAngle() async -> Double? {
        reads += 1
        if gated {
            await withCheckedContinuation { gate in
                readGate = gate
                readStarted?.resume()
                readStarted = nil
            }
        }
        return start
    }

    func setAngle(_ angle: Double, barrier _: Bool) async -> Bool {
        angles.append(angle)
        log.append("angle")
        if let awaited, awaited.angle == angle {
            self.awaited = nil
            awaited.resume.resume()
        }
        return true
    }

    func setPose(_ pose: String) async -> Bool { log.append("pose \(pose)"); return true }
    func setOrientation(_ value: Int) async -> Bool {
        log.append("turn \(value)")
        if let awaitedTurn, awaitedTurn.value == value {
            self.awaitedTurn = nil
            awaitedTurn.resume.resume()
        }
        return true
    }

    func releaseTableMode() async -> Bool { log.append("table off"); return true }
    func held() async -> (orientation: String?, tableMode: Bool?) { (nil, nil) }
    func standUp() async { log.append("stand up") }
    func displays() async -> [DevicePosture.Display] { [] }
}

final class HingeServoTests: XCTestCase {
    /// A jump leaves SpringBoard on the old panel, a second read-back stalls the
    /// fold for up to a second, and a queued old target replays a hinge the hand
    /// already left.
    func testWalksToTheNewestTargetInSmallStepsAndReadsTheHingeOnce() async {
        let hinge = RecordingHinge(start: 0, gated: true)
        let servo = HingeServo(driver: hinge, tick: .milliseconds(1))
        await servo.setTarget(angle: 180, orientationValue: nil, pose: nil)
        await hinge.waitForRead()
        await servo.setTarget(angle: 120, orientationValue: nil, pose: nil)
        await servo.setTarget(angle: 34, orientationValue: nil, pose: nil)
        await hinge.answerRead()
        await hinge.reached(34)
        await servo.setTarget(angle: 5, orientationValue: nil, pose: nil)
        await hinge.reached(5)

        let angles = await hinge.angles
        XCTAssertEqual(angles, [10, 20, 30, 34, 24, 14, 5])
        let reads = await hinge.reads
        XCTAssertEqual(reads, 1)
        let releases = await hinge.log.filter { $0 == "table off" }.count
        XCTAssertEqual(releases, 1)
    }

    /// The preset sets its own orientation, so the caller's turn comes last or
    /// is lost. Tent holds the phone face down and takes no turn.
    func testAPoseIsAppliedOnceReachedAndTheTurnAfterIt() async {
        let hinge = RecordingHinge(start: 115)
        let servo = HingeServo(driver: hinge, tick: .milliseconds(1))
        let book = await servo.apply(pose: "book", angle: nil, orientationValue: 3)
        XCTAssertTrue(book.applied)
        XCTAssertTrue(book.orientationApplied)
        let bookLog = await hinge.log
        XCTAssertEqual(bookLog, ["table off", "angle", "angle", "angle", "pose book", "turn 3"])

        let tent = await servo.apply(pose: "tent", angle: nil, orientationValue: 3)
        XCTAssertTrue(tent.applied)
        XCTAssertFalse(tent.orientationApplied)
        let tentLog = await hinge.log.dropFirst(bookLog.count)
        XCTAssertEqual(Array(tentLog), ["angle", "pose tent"])
    }

    /// A turn carries no angle. Read as one, it would fold the phone or be lost.
    func testATurnAloneKeepsTheHingeAndItsTarget() async {
        let hinge = RecordingHinge(start: 0, gated: true)
        let servo = HingeServo(driver: hinge, tick: .milliseconds(1))
        await servo.setTarget(angle: nil, orientationValue: 3, pose: nil)
        await hinge.turned(3)
        let still = await hinge.log
        XCTAssertEqual(still, ["table off", "turn 3"])
        let reads = await hinge.reads
        XCTAssertEqual(reads, 0)

        async let fold = servo.apply(pose: nil, angle: 20, orientationValue: nil)
        await hinge.waitForRead()
        await servo.setTarget(angle: nil, orientationValue: 1, pose: nil)
        await hinge.answerRead()
        let outcome = await fold
        XCTAssertTrue(outcome.applied)
        XCTAssertTrue(outcome.orientationApplied)
        let angles = await hinge.angles
        XCTAssertEqual(angles, [10, 20])
        let turns = await hinge.log.filter { $0.hasPrefix("turn") }
        XCTAssertEqual(turns, ["turn 3", "turn 1"])
    }
}

final class LiveTouchPlayerTests: XCTestCase {
    private struct Report: Equatable {
        let phase: TouchPhase
        let points: [CGPoint]
        let lifted: [CGPoint]
        let edge: ScreenEdge
        let timestamp: UInt64
    }

    /// A clock that only a sleeping player moves.
    private final class FakeTime: @unchecked Sendable {
        private let lock = NSLock()
        private var ns: UInt64 = 1_000_000_000
        var now: UInt64 { lock.withLock { ns } }
        func advance(_ by: UInt64) { lock.withLock { ns += by } }
        var clock: LiveTouchPlayer.Clock {
            LiveTouchPlayer.Clock(nowNs: { self.now }, sleepNs: { self.advance($0) })
        }
    }

    private func makePlayer(_ time: FakeTime) -> (LiveTouchPlayer, AsyncStream<Report>.Iterator) {
        let (reports, sink) = AsyncStream.makeStream(of: Report.self)
        let player = LiveTouchPlayer(clock: time.clock) { _ in
            LiveTouchTarget(pointWidth: 400, pointHeight: 800) { phase, points, lifted, edge, timestamp in
                sink.yield(Report(phase: phase, points: points, lifted: lifted, edge: edge, timestamp: timestamp))
            }
        }
        return (player, reports.makeAsyncIterator())
    }

    private func batch(_ gesture: Int, _ phase: LiveTouchPhase, _ samples: [(ms: Double, y: Double)]) -> LiveTouchBatch {
        LiveTouchBatch(gesture: gesture, phase: phase, screenID: nil, samples: samples.map {
            LiveTouchSample(atMs: $0.ms, points: [CGPoint(x: 0.5, y: $0.y)])
        })
    }

    /// UIKit takes a fling's speed from the reports' times. Samples that arrive
    /// together must still carry the finger's own spacing, and the edge a swipe
    /// began on must last to its lift or Home never starts.
    func testAClumpOfSamplesKeepsTheFingersSpacingAndEdge() async {
        let time = FakeTime()
        var (player, reports) = makePlayer(time)
        let start = time.now
        await player.accept(batch(7, .begin, [(0, 0.99)]), arrivedNs: start)
        let begin = await reports.next()
        await player.accept(batch(7, .move, [(8, 0.9), (16, 0.7)]), arrivedNs: start + 40_000_000)
        await player.accept(batch(7, .end, [(24, 0.4), (30, 0.2)]), arrivedNs: start + 40_000_000)
        var rest: [Report] = []
        while rest.last?.phase != .end, let next = await reports.next() { rest.append(next) }

        let all = [begin].compactMap { $0 } + rest
        XCTAssertEqual(all.map(\.phase), [.begin, .move, .move, .move, .end])
        XCTAssertEqual(Set(all.map(\.edge)), [.bottom])
        XCTAssertEqual(all.map(\.timestamp), [0, 8, 16, 24, 30].map {
            MachTime.ticks(fromNs: start + $0 * 1_000_000)
        })
    }

    /// Two fingers from two sources on one digitizer read as one wild gesture.
    func testAScriptedGestureLiftsTheLiveFingerAndHoldsTheNextOne() async {
        let time = FakeTime()
        var (player, reports) = makePlayer(time)
        await player.accept(batch(1, .begin, [(0, 0.5)]), arrivedNs: time.now)
        let down = await reports.next()
        XCTAssertEqual(down?.phase, .begin)

        await player.beginScript()
        let lift = await reports.next()
        XCTAssertEqual(lift?.phase, .end)
        XCTAssertEqual(lift?.points, down?.points)
        // The rest of the cut gesture is nobody's; the next one waits.
        await player.accept(batch(1, .end, [(50, 0.1)]), arrivedNs: time.now)
        await player.accept(batch(2, .begin, [(0, 0.3)]), arrivedNs: time.now)
        await player.accept(batch(2, .end, [(20, 0.3)]), arrivedNs: time.now)
        time.advance(300_000_000)
        let released = time.now
        await player.endScript()
        let held = await reports.next()
        let heldLift = await reports.next()
        XCTAssertEqual(held?.phase, .begin)
        XCTAssertEqual(held?.points.first?.y, 0.3)
        XCTAssertEqual(held?.timestamp, MachTime.ticks(fromNs: released))
        XCTAssertEqual(heldLift?.phase, .end)
    }

    func testEdgesAreThePanelsOwn() {
        func edge(_ x: Double, _ y: Double) -> ScreenEdge {
            ScreenEdge.at(CGPoint(x: x, y: y), width: 400, height: 800)
        }
        XCTAssertEqual(edge(0.5, 0.99), .bottom)
        XCTAssertEqual(edge(0.5, 0.01), .top)
        XCTAssertEqual(edge(0.02, 0.5), .left)
        XCTAssertEqual(edge(0.98, 0.5), .right)
        XCTAssertEqual(edge(0.5, 0.5), .none)
        XCTAssertEqual(edge(0.5, 0.96), .none, "32 pt is past the edge")
    }

    /// When finger 1 lifts out of a two-finger hold, the lift mask must name
    /// finger 1 (not the remaining finger 2). Out-of-range sample times must be
    /// capped to `maxAheadNs`, wake immediately for `beginScript()`, and
    /// non-monotonic batches must be refused at parse time.
    func testTwoToOneLiftIdentifiesLeftFingerAndBoundedLookaheadWakesForScripts() async {
        // 1. Parser rejects non-monotonic sample timestamps.
        if case .success = SimHelperCommandParser.parse(
            line: #"{"type":"touch-live","udid":"U1","g":1,"p":"move","s":[[20,0.5,0.5],[10,0.5,0.4]]}"#
        ) {
            XCTFail("Expected non-monotonic touch-live timestamps to fail parsing")
        }

        // 2. 2 -> 1 finger transition lifts the finger that actually left (first contact).
        let time = FakeTime()
        var (player, reports) = makePlayer(time)
        let first = CGPoint(x: 0.2, y: 0.5)
        let second = CGPoint(x: 0.8, y: 0.5)
        let secondMoved = CGPoint(x: 0.81, y: 0.5)
        let start = time.now
        await player.accept(LiveTouchBatch(
            gesture: 10,
            phase: .begin,
            screenID: nil,
            samples: [LiveTouchSample(atMs: 0, points: [first, second])]
        ), arrivedNs: start)
        _ = await reports.next()

        await player.accept(LiveTouchBatch(
            gesture: 10,
            phase: .move,
            screenID: nil,
            samples: [LiveTouchSample(atMs: 10, points: [secondMoved])]
        ), arrivedNs: start + 10_000_000)
        let transition = await reports.next()
        XCTAssertEqual(transition?.points, [secondMoved])
        XCTAssertEqual(transition?.lifted, [first])

        // 3. Huge future atMs is capped to maxAheadNs (30 ms) and wakes immediately for beginScript().
        final class CancelGate: @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<Void, Never>?
            private var cancelled = false
            func wait(onEnter: @escaping () -> Void) async {
                await withTaskCancellationHandler {
                    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                        let resumeNow: Bool = lock.withLock {
                            if cancelled { return true }
                            continuation = cont
                            return false
                        }
                        onEnter()
                        if resumeNow { cont.resume() }
                    }
                } onCancel: {
                    let cont = lock.withLock { () -> CheckedContinuation<Void, Never>? in
                        cancelled = true
                        let pending = continuation
                        continuation = nil
                        return pending
                    }
                    cont?.resume()
                }
            }
            var wasCancelled: Bool { lock.withLock { cancelled } }
        }
        let sleepEntered = XCTestExpectation(description: "pump entered sleep")
        let gate = CancelGate()
        let (scriptReports, scriptSink) = AsyncStream.makeStream(of: Report.self)
        var scriptIter = scriptReports.makeAsyncIterator()
        let realSleepClock = LiveTouchPlayer.Clock(
            nowNs: { 100_000_000 },
            sleepNs: { ns in
                XCTAssertLessThanOrEqual(ns, LiveTouchPlayer.maxAheadNs)
                await gate.wait { sleepEntered.fulfill() }
            }
        )
        let scriptPlayer = LiveTouchPlayer(clock: realSleepClock) { _ in
            LiveTouchTarget(pointWidth: 400, pointHeight: 800) { phase, points, lifted, edge, timestamp in
                scriptSink.yield(Report(phase: phase, points: points, lifted: lifted, edge: edge, timestamp: timestamp))
            }
        }
        await scriptPlayer.accept(batch(11, .begin, [(0, 0.5)]), arrivedNs: 100_000_000)
        _ = await scriptIter.next()
        await scriptPlayer.accept(batch(11, .move, [(500_000, 0.4)]), arrivedNs: 100_000_000)
        await fulfillment(of: [sleepEntered], timeout: 1.0)
        await scriptPlayer.beginScript()
        XCTAssertTrue(gate.wasCancelled)
        let liftedByScript = await scriptIter.next()
        XCTAssertEqual(liftedByScript?.phase, .end)
    }
}

/// An encoder that finishes a frame only when the test says so.
private actor HeldEncoder: VideoFrameEncoding {
    private(set) var forced: [Bool] = []
    private var pending: CheckedContinuation<H264Encoder.Encoded?, Never>?
    private var started: CheckedContinuation<Void, Never>?

    func encode(_ source: CVPixelBuffer, forceKeyframe: Bool) async throws -> H264Encoder.Encoded? {
        forced.append(forceKeyframe)
        return await withCheckedContinuation { continuation in
            pending = continuation
            started?.resume()
            started = nil
        }
    }

    func waitForFrame() async {
        if pending != nil { return }
        await withCheckedContinuation { started = $0 }
    }

    func finish(dropped: Bool = false) {
        pending?.resume(returning: dropped ? nil : H264Encoder.Encoded(
            codec: .h264, description: nil, parameterSetsAnnexB: nil, codecString: nil, kind: .delta, avcc: Data()
        ))
        pending = nil
    }

    func setBitrate(_ bitrate: Int) async {}
    func stop() async {}
}

final class KeyframeRequestTests: XCTestCase {
    /// A viewer that asks while a frame is in the encoder has no other way to
    /// start on a stream without periodic keyframes, and a lower bitrate must
    /// not put a keyframe on the link it was lowered for.
    func testARequestDuringAnEncodeReachesTheNextFrame() async throws {
        let held = HeldEncoder()
        let encoder = AVCCEncoder(encoder: held)
        var created: CVPixelBuffer?
        CVPixelBufferCreate(kCFAllocatorDefault, 16, 16, kCVPixelFormatType_32BGRA, nil, &created)
        let buffer = try XCTUnwrap(created)
        func encode(dropped: Bool = false, during: () async -> Void = {}) async throws {
            let frame = Task { _ = try await encoder.encode(Frame(pixelBuffer: buffer, screenID: nil)) }
            await held.waitForFrame()
            await during()
            await held.finish(dropped: dropped)
            try await frame.value
        }

        try await encode(during: { await encoder.requestKeyframe() })
        try await encode(dropped: true)
        try await encode()
        await encoder.setBitrateKbps(500)
        try await encode()

        let forced = await held.forced
        XCTAssertEqual(forced, [true, true, true, false])
    }

    /// Teardown contract: removing/stopping a consumer must break all task and
    /// continuation references so `CaptureConsumer`, `AVCCEncoder`, and
    /// `CaptureEngine` deallocate and invoke `stop()` on the hardware encoder,
    /// and `Photocopier` must survive dimension changes and `reset()`.
    func testCaptureTeardownReleasesConsumerEngineAndEncoder() async throws {
        final class StopSignal: VideoFrameEncoding {
            private let onStop: @Sendable () -> Void
            init(onStop: @escaping @Sendable () -> Void) { self.onStop = onStop }
            func encode(_ source: CVPixelBuffer, forceKeyframe: Bool) async throws -> H264Encoder.Encoded? { nil }
            func setBitrate(_ bitrate: Int) async {}
            func stop() async { onStop() }
        }

        let encoderStopped = expectation(description: "AVCCEncoder.deinit invokes VideoFrameEncoding.stop()")
        weak var weakConsumer: CaptureConsumer<AVCCEncoder>?
        weak var weakEncoder: AVCCEncoder?
        do {
            let avcc = AVCCEncoder(encoder: StopSignal { encoderStopped.fulfill() })
            let consumer = CaptureConsumer(encoder: avcc) { _ in }
            weakEncoder = avcc
            weakConsumer = consumer
            consumer.finish()
        }
        await fulfillment(of: [encoderStopped], timeout: 2.0)
        XCTAssertNil(weakConsumer, "CaptureConsumer must not retain itself through its stream task")
        XCTAssertNil(weakEncoder, "AVCCEncoder must deallocate once its consumer finishes")

        weak var weakEngine: CaptureEngine?
        do {
            let engine = CaptureEngine(deviceUDID: "00000000-0000-0000-0000-000000000000")
            weakEngine = engine
            let video = await engine.addVideoConsumer { _, _, _ in }
            let stopMJPEG = await engine.addMJPEGConsumer { _, _ in }
            await video.stop()
            await stopMJPEG()
            await engine.stop()
        }
        XCTAssertNil(weakEngine, "CaptureEngine must deallocate cleanly after stop()")

        var photocopier = Photocopier()
        func makeBuffer(width: Int, height: Int) throws -> CVPixelBuffer {
            var pb: CVPixelBuffer?
            XCTAssertEqual(
                CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, nil, &pb),
                kCVReturnSuccess
            )
            return try XCTUnwrap(pb)
        }
        let first = try XCTUnwrap(photocopier.copy(try makeBuffer(width: 16, height: 16)))
        XCTAssertEqual(first.dimensions, Dimensions(width: 16, height: 16))
        let resized = try XCTUnwrap(photocopier.copy(try makeBuffer(width: 32, height: 24)))
        XCTAssertEqual(resized.dimensions, Dimensions(width: 32, height: 24))
        photocopier.reset()
        let recreated = try XCTUnwrap(photocopier.copy(try makeBuffer(width: 16, height: 16)))
        XCTAssertEqual(recreated.dimensions, Dimensions(width: 16, height: 16))
    }
}
