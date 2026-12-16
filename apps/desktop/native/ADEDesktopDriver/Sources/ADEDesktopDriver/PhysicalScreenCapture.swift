/// The picture of one real display or one window, as framed H.264 records on an
/// inherited pipe.
///
/// A pipe, not the lane stream's loopback port: any process on this Mac can
/// connect to a loopback port, and that would hand the screen to a process
/// macOS never granted Screen Recording. Only the brain holds the other end.

import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import ADEDesktopDriverCore

/// Writes records to the pipe in order, off the capture threads.
final class PhysicalRecordPipe {
    /// Past this, deltas are dropped until the next keyframe.
    private static let maxPendingBytes = 4 * 1024 * 1024
    private let handle: FileHandle
    private let queue = DispatchQueue(label: "com.ade.desktop-driver.physical-pipe")
    private let lock = NSLock()
    private var pendingBytes = 0
    private var awaitingKeyframe = false
    private let onBroken: () -> Void

    init(fileDescriptor: Int32, onBroken: @escaping () -> Void) {
        handle = FileHandle(fileDescriptor: fileDescriptor, closeOnDealloc: false)
        self.onBroken = onBroken
    }

    func send(_ record: Data, keyframe: Bool = false, config: Bool = false) {
        lock.lock()
        if !config {
            if awaitingKeyframe && !keyframe { lock.unlock(); return }
            if pendingBytes + record.count > Self.maxPendingBytes {
                awaitingKeyframe = true
                lock.unlock()
                return
            }
            awaitingKeyframe = false
        }
        pendingBytes += record.count
        lock.unlock()
        queue.async { [self] in
            do {
                try handle.write(contentsOf: record)
            } catch {
                onBroken()
            }
            lock.lock()
            pendingBytes -= record.count
            lock.unlock()
        }
    }
}

final class PhysicalScreenCapture {
    private static let maxSide: Double = 2560
    /// A still screen delivers no frames; the last one goes again this often.
    private static let keepAliveInterval: TimeInterval = 1

    private let pipe: PhysicalRecordPipe
    private let log: (String) -> Void
    /// The capture ended on its own (ScreenCaptureKit stopped it).
    private let onStopped: (String) -> Void

    /// The state below. Never held across an encoder call: the encoder may wait
    /// for its output callback, and the callback takes this lock.
    private let lock = NSLock()
    /// One encoder call at a time, so a stop never races a frame.
    private let encodeLock = NSLock()
    private var stream: SCStream?
    private var sink: CaptureFrameSink?
    private var encoder: H264Encoder?
    private var keepAlive: DispatchSourceTimer?
    private var lastBuffer: CVPixelBuffer?
    private var lastEncodedAt = Date.distantPast
    private var generation = 0
    private var configSent = false
    private(set) var size: (width: Int, height: Int)?
    private var fps = 30
    private var bitrateKbps: Int?

    init(pipe: PhysicalRecordPipe, log: @escaping (String) -> Void, onStopped: @escaping (String) -> Void) {
        self.pipe = pipe
        self.log = log
        self.onStopped = onStopped
    }

    var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return stream != nil
    }

    /// Starts the one target's capture. Main thread; pumps the run loop.
    func start(target: PhysicalScreenTarget, frame: CGRect, scale: Double) throws {
        stop()
        let filter = try contentFilter(for: target)
        let size = PhysicalInputGate.captureSize(
            width: frame.width, height: frame.height, scale: scale, maxSide: Self.maxSide
        )
        lock.lock()
        generation += 1
        let mine = generation
        configSent = false
        self.size = size
        let rate = (fps: fps, bitrateKbps: bitrateKbps)
        lock.unlock()

        let encoder = try H264Encoder(width: size.width, height: size.height, fps: rate.fps) { [weak self] data, keyframe, codec in
            self?.emit(data, keyframe: keyframe, codec: codec, generation: mine)
        }
        if let bitrate = rate.bitrateKbps { encoder.setRate(fps: rate.fps, bitrateKbps: bitrate) }
        let sink = CaptureFrameSink(
            onFrame: { [weak self] sample in
                guard let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
                self?.encode(buffer, forceKeyframe: false, generation: mine)
            },
            onError: { [weak self] error in
                guard let self else { return }
                self.lock.lock()
                let current = self.generation == mine && self.stream != nil
                self.lock.unlock()
                if current { self.onStopped(error.localizedDescription) }
            }
        )
        let stream = SCStream(filter: filter, configuration: configuration(size: size, fps: rate.fps), delegate: sink)
        try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: .global(qos: .userInitiated))
        lock.lock()
        self.encoder = encoder
        self.sink = sink
        lock.unlock()

        let answer = ValueBox<Result<Void, Error>>()
        let pending = AbandonableStart()
        sink.watchStart(stream) { answer.set(.failure($0)) }
        stream.startCapture { error in
            let abandoned = pending.answer()
            answer.set(error.map { .failure($0) } ?? .success(()))
            if abandoned, error == nil { stream.stopCapture { _ in } }
        }
        RunLoopPump.wait(until: { answer.value != nil }, timeout: 8)
        sink.endStartWatch()
        lock.lock()
        let superseded = generation != mine
        lock.unlock()
        guard case .success = answer.value, !superseded else {
            if pending.abandon() { stream.stopCapture { _ in } }
            if !superseded { stop() }
            if case .failure(let error) = answer.value { throw error }
            throw CaptureError.failed(superseded ? "The capture was stopped." : "ScreenCaptureKit did not answer in time.")
        }
        lock.lock()
        self.stream = stream
        lock.unlock()
        startKeepAlive(generation: mine)
    }

    func stop() {
        lock.lock()
        generation += 1
        let stream = self.stream
        let encoder = self.encoder
        self.stream = nil
        self.sink = nil
        self.encoder = nil
        lastBuffer = nil
        size = nil
        keepAlive?.cancel()
        keepAlive = nil
        lock.unlock()
        stream?.stopCapture { _ in }
        encodeLock.lock()
        encoder?.stop()
        encodeLock.unlock()
    }

    /// A keyframe now, for a viewer that just joined or lost its picture. The
    /// brain keeps the config record and gives it to a new viewer itself.
    func requestKeyframe() {
        lock.lock()
        let buffer = lastBuffer
        let current = generation
        lock.unlock()
        if let buffer { encode(buffer, forceKeyframe: true, generation: current) }
    }

    func setRate(fps: Int, bitrateKbps: Int?) {
        lock.lock()
        self.fps = max(1, min(60, fps))
        self.bitrateKbps = bitrateKbps
        let rate = self.fps
        let stream = self.stream
        let encoder = self.encoder
        let size = self.size
        lock.unlock()
        encoder?.setRate(fps: rate, bitrateKbps: bitrateKbps ?? 0)
        if let stream, let size {
            stream.updateConfiguration(configuration(size: size, fps: rate)) { [weak self] error in
                if let error { self?.log("capture rate change failed: \(error.localizedDescription)") }
            }
        }
    }

    private func configuration(size: (width: Int, height: Int), fps: Int) -> SCStreamConfiguration {
        let configuration = SCStreamConfiguration()
        configuration.width = size.width
        configuration.height = size.height
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.showsCursor = true
        configuration.queueDepth = 5
        configuration.capturesAudio = false
        if #available(macOS 14.0, *) {
            // The picture is exactly the window's frame, so a point maps 1:1.
            configuration.ignoreShadowsSingleWindow = true
            configuration.ignoreGlobalClipSingleWindow = true
            configuration.scalesToFit = true
        }
        return configuration
    }

    private func contentFilter(for target: PhysicalScreenTarget) throws -> SCContentFilter {
        let box = ValueBox<Result<SCShareableContent, Error>>()
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
            box.set(content.map { .success($0) } ?? .failure(error ?? CaptureError.failed("No screen content.")))
        }
        RunLoopPump.wait(until: { box.value != nil }, timeout: 8)
        guard let result = box.value else { throw CaptureError.failed("ScreenCaptureKit did not answer in time.") }
        let content = try result.get()
        switch target {
        case .display(let id):
            guard !VirtualDisplayIdentity.isADEDisplay(id), let display = content.displays.first(where: { $0.displayID == id }) else {
                throw DriverError(code: PhysicalScreenErrorCode.targetGone, message: "That display is not connected.")
            }
            // The sharing notice stays in the picture, so a viewer sees what it covers.
            return SCContentFilter(display: display, excludingWindows: [])
        case .window(let id):
            guard let window = content.windows.first(where: { $0.windowID == id }) else {
                throw DriverError(code: PhysicalScreenErrorCode.targetGone, message: "That window is closed.")
            }
            return SCContentFilter(desktopIndependentWindow: window)
        }
    }

    private func encode(_ buffer: CVPixelBuffer, forceKeyframe: Bool, generation mine: Int) {
        encodeLock.lock()
        defer { encodeLock.unlock() }
        lock.lock()
        let encoder = generation == mine ? self.encoder : nil
        if encoder != nil {
            lastBuffer = buffer
            lastEncodedAt = Date()
        }
        lock.unlock()
        encoder?.encode(
            pixelBuffer: buffer,
            presentationTime: CMClockGetTime(CMClockGetHostTimeClock()),
            forceKeyframe: forceKeyframe
        )
    }

    /// On VideoToolbox's thread.
    private func emit(_ data: Data, keyframe: Bool, codec: String?, generation mine: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard generation == mine else { return }
        if keyframe, !configSent, let codec, let size {
            configSent = true
            let config: [String: JSONValue] = [
                "codec": .string(codec), "width": .int(size.width), "height": .int(size.height), "annexB": .bool(true),
            ]
            if let payload = try? JSONEncoder().encode(JSONValue.object(config)) {
                pipe.send(StreamRecord.encode(type: StreamRecord.typeConfig, flags: 0, payload: payload), config: true)
            }
        }
        pipe.send(StreamRecord.accessUnitRecord(payload: data, keyframe: keyframe), keyframe: keyframe)
    }

    private func startKeepAlive(generation mine: Int) {
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + Self.keepAliveInterval, repeating: Self.keepAliveInterval)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let buffer = self.generation == mine && Date().timeIntervalSince(self.lastEncodedAt) >= Self.keepAliveInterval
                ? self.lastBuffer
                : nil
            self.lock.unlock()
            if let buffer { self.encode(buffer, forceKeyframe: true, generation: mine) }
        }
        lock.lock()
        if generation == mine {
            keepAlive = timer
            timer.resume()
        } else {
            timer.resume()
            timer.cancel()
        }
        lock.unlock()
    }
}
