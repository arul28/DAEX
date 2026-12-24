import Foundation
import CoreVideo
import CoreMedia
import os

// The capture + encode engine, reused verbatim from SimStreamHelper. Replicates
// main.swift's frameHandler: MJPEG always encodes while clients exist; H.264 runs
// only while AVCC is active. Encoded bytes (JPEG, or natively-framed AVCC
// envelopes) are handed back through a Swift closure on a native encode thread;
// the node-swift binding (sim-module.swift) marshals them onto the JS thread via
// a NodeAsyncQueue (threadsafe function).

struct Frame: Identifiable {
    let id = UUID()
    let pixelBuffer: CVPixelBuffer
    let screenID: UInt32?
}

protocol FrameEncoder {
    associatedtype Encoded
    func encode(_ frame: Frame) async throws -> Encoded
}

protocol CaptureConsuming: Sendable {
    // this is intentionally synchronous. CaptureEngine sends all frames to all consumers,
    // and lets them handle internal backpressure as they see fit. if instead this were async
    // (and CaptureEngine waited for all consumers to finish), a single bad consumer could
    // jam up the entire pipeline.
    // ADE patch: returns true when the consumer was still busy and a frame was dropped.
    func handleFrame(_ frame: Frame) -> Bool
    // ADE patch: explicitly terminate the consumer stream/task on removal or engine stop.
    func finish()
}

actor CaptureConsumer<E: FrameEncoder>: CaptureConsuming {
    nonisolated let continuation: AsyncStream<Frame>.Continuation
    private let task: Task<Void, Never>

    init(
        encoder: E,
        onFrame: @escaping @isolated(any) (E.Encoded) async -> Void
    ) {
        let (stream, continuation) = AsyncStream.makeStream(
            of: Frame.self,
            // drop old frames if there's backpressure
            bufferingPolicy: .bufferingNewest(1)
        )
        self.continuation = continuation
        // Detached so the worker task never implicitly retains `self` (an actor)
        // across `for await`, which would otherwise prevent `deinit` from running.
        self.task = Task.detached {
            _ = onFrame.isolation
            for await frame in stream {
                if Task.isCancelled { break }
                do {
                    let encoded = try await encoder.encode(frame)
                    if Task.isCancelled { break }
                    await onFrame(encoded)
                } catch {
                    print("error encoding frame: \(error)")
                    continue
                }
            }
        }
    }

    nonisolated func handleFrame(_ frame: Frame) -> Bool {
        if case .dropped = continuation.yield(frame) { return true }
        return false
    }

    nonisolated func finish() {
        continuation.finish()
        task.cancel()
    }

    deinit {
        continuation.finish()
        task.cancel()
    }
}

actor CaptureEngine {
    private enum Phase {
        case unstarted
        case starting
        case running
        case stopped
    }

    private let deviceUDID: String
    let frameCapture = FrameCapture()
    private var phase = Phase.unstarted

    // mjpeg is stateless so we can share a single encoder instance
    private let mjpegEncoder = MJPEGEncoder()

    private(set) var screenSize = Dimensions(width: 0, height: 0)
    private var consumers = [UUID: CaptureConsuming]()

    /// ADE patch: how long after the last dropped frame the screen is sent again.
    /// Without it, motion that ends on a dropped frame stays one frame short of
    /// its rest position until the 200 ms idle timer.
    private static let catchUpDelay: Duration = .milliseconds(20)
    private var framesSeen: UInt64 = 0
    private var catchUp: Task<Void, Never>?
    private var catchUpDue: ContinuousClock.Instant?
    private var catchUpFramesSeen: UInt64 = 0
    private var frameContinuation: AsyncStream<Frame>.Continuation?
    private var frameTask: Task<Void, Never>?

    init(deviceUDID: String) {
        self.deviceUDID = deviceUDID
    }

    /// ADE patch (foldables): capture the panel CoreDevice reports active.
    func setPreferredScreen(_ screenID: UInt32?) async {
        await frameCapture.setPreferredScreen(screenID)
    }

    /// ADE patch: push the current IOSurface through immediately so a keyframe
    /// request on a static simulator does not wait for the 200ms idle timer.
    func emitCurrentFrameNow() async {
        await frameCapture.emitCurrentFrameNow()
    }

    func start() async throws {
        guard phase == .unstarted else { return }
        phase = .starting
        // Latch `running` only after capture actually begins: if start() throws
        // (e.g. device not booted), a later retry should still be allowed.
        let (frames, frameContinuation) = AsyncStream.makeStream(
            of: Frame.self,
            // drop old frames if there's backpressure
            bufferingPolicy: .bufferingNewest(1)
        )
        self.frameContinuation = frameContinuation
        do {
            try await frameCapture.start(deviceUDID: deviceUDID) { pixelBuffer, _, screenID in
                frameContinuation.yield(Frame(pixelBuffer: pixelBuffer, screenID: screenID))
            }
        } catch {
            frameContinuation.finish()
            self.frameContinuation = nil
            if phase == .starting {
                phase = .unstarted
            }
            await frameCapture.stop()
            throw error
        }
        guard phase == .starting else {
            frameContinuation.finish()
            self.frameContinuation = nil
            await frameCapture.stop()
            return
        }
        frameTask = Task { [weak self] in
            for await frame in frames {
                if Task.isCancelled { break }
                guard let self else { break }
                await self.handleFrame(frame)
            }
        }
        phase = .running
    }

    private func addConsumer<E: FrameEncoder>(
        encoder: E,
        onFrame: sending @escaping @isolated(any) (E.Encoded) async -> Void
    ) -> (@Sendable () async -> Void) {
        let consumer = CaptureConsumer(encoder: encoder) { [weak self] encoded in
            guard let self, await self.phase == .running else { return }
            await onFrame(encoded)
        }
        let id = UUID()
        consumers[id] = consumer
        return { [weak self] in await self?.removeConsumer(id) }
    }

    private func removeConsumer(
        _ id: UUID
    ) {
        consumers.removeValue(forKey: id)?.finish()
    }

    private func handleFrame(_ frame: Frame) {
        guard phase == .running else { return }
        screenSize = frame.pixelBuffer.dimensions
        framesSeen &+= 1
        var dropped = false
        for consumer in consumers.values where consumer.handleFrame(frame) {
            dropped = true
        }
        if dropped { scheduleCatchUp() }
    }

    /// Send the current screen once more, shortly after the last drop. Each drop
    /// restarts the wait, and a frame that arrives meanwhile makes it moot, so
    /// this adds nothing while the screen keeps moving.
    private func scheduleCatchUp(after delay: Duration = CaptureEngine.catchUpDelay) {
        guard phase == .running else { return }
        let due = ContinuousClock.now + delay
        if let existing = catchUpDue, catchUpFramesSeen == framesSeen, existing <= due {
            return
        }
        catchUp?.cancel()
        catchUpDue = due
        catchUpFramesSeen = framesSeen
        let seen = framesSeen
        catchUp = Task { [weak self] in
            guard (try? await Task.sleep(for: delay)) != nil else { return }
            await self?.emitCatchUp(ifStillAt: seen)
        }
    }

    private func emitCatchUp(ifStillAt seen: UInt64) async {
        catchUpDue = nil
        catchUp = nil
        guard phase == .running, framesSeen == seen else { return }
        await frameCapture.emitCurrentFrameNow()
    }

    func addMJPEGConsumer(
        onFrame: sending @escaping (Dimensions, Data) async -> Void
    ) -> (@Sendable () async -> Void) {
        return addConsumer(encoder: mjpegEncoder, onFrame: { [weak self] data in
            guard let self else { return }
            await onFrame(screenSize, data)
        })
    }

    struct VideoConsumerHandle: Sendable {
        let stop: @Sendable () async -> Void
        let requestKeyframe: @Sendable () async -> Void
        /// Make the next frame a keyframe without sending one for it.
        let armKeyframe: @Sendable () async -> Void
        let setBitrateKbps: @Sendable (Int?) async -> Void
    }

    func addVideoConsumer(
        codec: H264Encoder.VideoCodec = .h264,
        fps: Int = 60,
        scale: Double = 1.0,
        maxLongEdge: Int? = nil,
        bitrateKbps: Int? = nil,
        periodicKeyframes: Bool = true,
        onFrame: sending @escaping (Dimensions, H264Encoder.Encoded, UInt32?) async -> Void
    ) -> VideoConsumerHandle {
        let encoder = AVCCEncoder(
            codec: codec,
            fps: fps,
            scale: scale,
            maxLongEdge: maxLongEdge,
            bitrateKbps: bitrateKbps,
            periodicKeyframes: periodicKeyframes
        )
        let fpsCapDelay = max(
            Self.catchUpDelay,
            Duration.nanoseconds(Int64(1_000_000_000.0 / Double(max(1, fps))))
        )
        let stop = addConsumer(encoder: encoder) { [weak self] packet in
            guard let packet else {
                // Over the consumer's FPS cap: wait one frame interval for this
                // consumer instead of spinning at `catchUpDelay`.
                await self?.scheduleCatchUp(after: fpsCapDelay)
                return
            }
            await onFrame(packet.dimensions, packet.encoded, packet.screenID)
        }
        return VideoConsumerHandle(
            stop: stop,
            requestKeyframe: { [weak self] in
                await encoder.requestKeyframe()
                await self?.emitCurrentFrameNow()
            },
            armKeyframe: { await encoder.requestKeyframe() },
            setBitrateKbps: { kbps in await encoder.setBitrateKbps(kbps) }
        )
    }

    func addAVCCConsumer(
        onFrame: sending @escaping (Dimensions, Data, Int32) async -> Void,
        bitrateKbps: Int? = nil
    ) -> (@Sendable () async -> Void) {
        addConsumer(encoder: AVCCEncoder(bitrateKbps: bitrateKbps)) { [weak self] packet in
            let flagDescription: Int32 = 1 << 0
            let flagKeyframe: Int32 = 1 << 1

            guard let self, let packet else { return }
            let encoded = packet.encoded
            if let description = encoded.description {
                await onFrame(
                    screenSize,
                    AVCCEnvelope.description(avcc: description),
                    flagDescription,
                )
            }
            switch encoded.kind {
            case .keyframe:
                await onFrame(
                    screenSize,
                    AVCCEnvelope.keyframe(avcc: encoded.avcc),
                    flagKeyframe,
                )
            case .delta:
                await onFrame(
                    screenSize,
                    AVCCEnvelope.delta(avcc: encoded.avcc),
                    0,
                )
            }
        }
    }

    func stop() {
        if phase == .stopped { return }
        phase = .stopped
        catchUp?.cancel()
        catchUp = nil
        catchUpDue = nil
        frameContinuation?.finish()
        frameContinuation = nil
        frameTask?.cancel()
        frameTask = nil
        let activeConsumers = consumers.values
        consumers.removeAll()
        for consumer in activeConsumers {
            consumer.finish()
        }
        Task { [frameCapture] in await frameCapture.stop() }
    }

    deinit {
        catchUp?.cancel()
        frameContinuation?.finish()
        frameTask?.cancel()
        for consumer in consumers.values {
            consumer.finish()
        }
    }
}

actor MJPEGEncoder: FrameEncoder {
    private let videoEncoder = VideoEncoder(quality: 0.7)
    private var lastImage: (UUID, Data)?

    init() {}

    func encode(_ frame: Frame) async throws -> Data {
        if let (id, data) = lastImage, id == frame.id { return data }
        let data = try await videoEncoder.encode(pixelBuffer: frame.pixelBuffer)
        lastImage = (frame.id, data)
        return data
    }
}

/// ADE patch: what `AVCCEncoder` needs from the hardware encoder.
protocol VideoFrameEncoding: Sendable {
    func encode(_ source: CVPixelBuffer, forceKeyframe: Bool) async throws -> H264Encoder.Encoded?
    func setBitrate(_ bitrate: Int) async
    func stop() async
}

extension H264Encoder: VideoFrameEncoding {}

actor AVCCEncoder: FrameEncoder {
    struct Packet: Sendable {
        let dimensions: Dimensions
        let encoded: H264Encoder.Encoded
        let screenID: UInt32?
    }

    private static let timeout: Duration = .milliseconds(500)

    let h264Encoder: any VideoFrameEncoding
    private(set) var forceKeyframe = true

    // ADE delta (see VENDORED.md): upstream fixes the encoder at 6 Mbps H.264.
    // ADE accepts caller bitrate, codec, fps, scale, and maxLongEdge so each
    // stream profile (local vs remote) runs its own isolated hardware encoder.
    init(
        codec: H264Encoder.VideoCodec = .h264,
        fps: Int = 60,
        scale: Double = 1.0,
        maxLongEdge: Int? = nil,
        bitrateKbps: Int? = nil,
        periodicKeyframes: Bool = true
    ) {
        let kbps = min(max(bitrateKbps ?? 6_000, 100), 20_000)
        h264Encoder = H264Encoder(
            fps: fps,
            bitrate: kbps * 1_000,
            codec: codec,
            scale: scale,
            maxLongEdge: maxLongEdge,
            periodicKeyframes: periodicKeyframes
        )
    }

    init(encoder: any VideoFrameEncoding) {
        h264Encoder = encoder
    }

    func requestKeyframe() {
        forceKeyframe = true
    }

    /// No keyframe comes with this: a cap is lowered because the link is full,
    /// and a keyframe is the largest thing that could be put on it. A viewer
    /// that skipped frames asks for its own.
    func setBitrateKbps(_ bitrateKbps: Int?) async {
        let kbps = min(max(bitrateKbps ?? 6_000, 100), 20_000)
        await h264Encoder.setBitrate(kbps * 1_000)
    }

    func encode(_ frame: Frame) async throws -> Packet? {
        let dimensions = frame.pixelBuffer.dimensions
        // Taken before the await: a request that arrives while this frame is in
        // the encoder is for the next one, and clearing afterwards would lose it.
        let forced = forceKeyframe
        forceKeyframe = false
        var delivered = false
        defer { if forced, !delivered { forceKeyframe = true } }
        guard let result = try await h264Encoder.encode(frame.pixelBuffer, forceKeyframe: forced) else {
            return nil
        }
        delivered = true
        return Packet(dimensions: dimensions, encoded: result, screenID: frame.screenID)
    }

    deinit {
        Task { [h264Encoder] in await h264Encoder.stop() }
    }
}
