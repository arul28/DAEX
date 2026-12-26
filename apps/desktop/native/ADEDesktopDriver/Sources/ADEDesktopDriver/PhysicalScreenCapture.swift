/// The picture of one real display or one window, as framed H.264 records on an
/// inherited pipe.
///
/// A pipe, not the lane stream's loopback port: any process on this Mac can
/// connect to a loopback port, and that would hand the screen to a process
/// macOS never granted Screen Recording. Only the brain holds the other end.

import CoreGraphics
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
    private let queue = DispatchQueue(label: "com.ade.desktop-driver.physical-pipe", qos: .userInitiated)
    private let lock = NSLock()
    private var pendingBytes = 0
    private var awaitingKeyframe = false
    private let onBroken: () -> Void

    init(fileDescriptor: Int32, onBroken: @escaping () -> Void) {
        handle = FileHandle(fileDescriptor: fileDescriptor, closeOnDealloc: false)
        self.onBroken = onBroken
    }

    func send(_ record: Data, keyframe: Bool = false, config: Bool = false, audio: Bool = false) {
        lock.lock()
        if audio {
            // Audio must never put video into keyframe recovery.
            if pendingBytes > 64 * 1024 { lock.unlock(); return }
        } else if !config {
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

/// What the picture shows.
///
/// A window share is the window's display, holding only the target window,
/// its sheets and its app's menus (`PhysicalInputGate.pictureWindows`),
/// cropped to the window's frame. Not `desktopIndependentWindow`: that shows
/// the one window alone, so a Save sheet or a context menu a viewer can click
/// would be missing from the picture, and on macOS 13 it carries the window's
/// shadow, which offsets every tap.
struct PhysicalCaptureRegion: Equatable {
    let displayId: CGDirectDisplayID
    /// Window share: the target and the windows shown with it. Nil: the whole display.
    let window: (id: UInt32, shown: Set<UInt32>)?
    /// The target's global frame (the display's bounds for a display).
    let frame: CGRect
    var fit: PhysicalScreenFit.Route? = nil

    static func == (lhs: PhysicalCaptureRegion, rhs: PhysicalCaptureRegion) -> Bool {
        lhs.fit == rhs.fit && lhs.displayId == rhs.displayId && lhs.frame == rhs.frame
            && lhs.window?.id == rhs.window?.id && lhs.window?.shown == rhs.window?.shown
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
    private let samples = DispatchQueue(label: "com.ade.desktop-driver.physical-samples", qos: .userInitiated)
    private let encoding = DispatchQueue(label: "com.ade.desktop-driver.physical-encode", qos: .userInitiated)
    private var encodeScheduled = false
    private var encodeInFlight = false
    private var hasPendingEncode = false
    private var needsKeyframe = false
    private var stream: SCStream?
    private let audioQueue = DispatchQueue(label: "com.ade.desktop-driver.system-audio", qos: .userInitiated)
    private var audioSink: PhysicalScreenAudio?
    // Configuration changes run on the session's main thread.
    private(set) var audioEnabled = false
    private var acceptAudio = false
    private var sink: CaptureFrameSink?
    private var encoder: H264Encoder?
    private var keepAlive: DispatchSourceTimer?
    private var lastBuffer: CVPixelBuffer?
    private var lastEncodedAt = Date.distantPast
    private var generation = 0
    private var configSent = false
    private(set) var size: (width: Int, height: Int)?
    private var region: PhysicalCaptureRegion?
    /// The newest window set asked for, so an older filter answer never wins.
    private var filterRequest = 0
    private var fps = 30
    private var showsCursor = true
    private var sampleArrived: UInt64?
    private var captureCount = 0
    private var droppedCount = 0
    private var replayCount = 0
    private var encodeCount = 0
    private var encodeTotalMs = 0.0
    private var queueTotalMs = 0.0
    private var lastReport = DispatchTime.now().uptimeNanoseconds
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
    func start(region: PhysicalCaptureRegion, scale: Double, audio: Bool, consentPath: String) throws {
        stop()
        let filter = try contentFilter(for: region, content: try shareableContent(onScreenOnly: false))
        let frame = region.frame
        let size = PhysicalInputGate.captureSize(
            width: frame.width, height: frame.height, scale: scale, maxSide: Self.maxSide
        )
        lock.lock()
        generation += 1
        let mine = generation
        configSent = false
        self.size = size
        self.region = region
        let rate = (fps: fps, bitrateKbps: bitrateKbps)
        lock.unlock()

        let encoder = try H264Encoder(width: size.width, height: size.height, fps: rate.fps) { [weak self] data, keyframe, codec in
            self?.emit(data, keyframe: keyframe, codec: codec, generation: mine)
        }
        if let bitrate = rate.bitrateKbps { encoder.setRate(fps: rate.fps, bitrateKbps: bitrate) }
        let sink = CaptureFrameSink(
            onFrame: { [weak self] sample in
                guard let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
                self?.submit(buffer, generation: mine)
            },
            onError: { [weak self] error in
                guard let self else { return }
                self.lock.lock()
                let current = self.generation == mine && self.stream != nil
                self.lock.unlock()
                if current { self.onStopped(error.localizedDescription) }
            }
        )
        audioEnabled = audio && region.window == nil
        let stream = SCStream(filter: filter, configuration: configuration(size: size, fps: rate.fps, region: region), delegate: sink)
        try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: samples)
        lock.lock()
        self.encoder = encoder
        self.sink = sink
        if region.window == nil {
            audioSink = PhysicalScreenAudio { [weak self] bytes in
                guard let self, !PhysicalScreenMode.sessionLocked(),
                      PhysicalScreenConsent.read(path: consentPath) != nil else { return }
                self.lock.lock()
                defer { self.lock.unlock() }
                guard self.generation == mine, self.acceptAudio, self.region?.fit?.valid != false else { return }
                self.pipe.send(StreamRecord.encode(type: StreamRecord.typeSystemAudio, flags: 0, payload: bytes), audio: true)
            }
        }
        lock.unlock()

        if let audioSink {
            do {
                try stream.addStreamOutput(audioSink, type: .audio, sampleHandlerQueue: audioQueue)
            } catch {
                self.audioSink = nil
                if audioEnabled { stop(); throw error }
                log("System audio unavailable: \(error.localizedDescription)")
            }
        }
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
        acceptAudio = audioEnabled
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
        audioSink = nil
        audioEnabled = false
        acceptAudio = false
        self.encoder = nil
        lastBuffer = nil
        sampleArrived = nil
        captureCount = 0
        droppedCount = 0
        replayCount = 0
        encodeCount = 0
        queueTotalMs = 0
        encodeTotalMs = 0
        lastReport = DispatchTime.now().uptimeNanoseconds
        encodeScheduled = false
        encodeInFlight = false
        hasPendingEncode = false
        needsKeyframe = false
        size = nil
        region = nil
        filterRequest += 1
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
        scheduleLocked(forceKeyframe: true)
        lock.unlock()
    }

    var supportsAudio: Bool { audioSink != nil }

    /// Pause delivery before a disable. Start delivery only after ScreenCaptureKit
    /// has actually enabled system audio on this same stream.
    func setAudio(_ enabled: Bool) throws {
        guard let stream, let size, let region, region.window == nil, audioSink != nil else {
            throw CaptureError.failed("Mac audio is unavailable for this screen.")
        }
        if audioEnabled == enabled { return }
        let previous = audioEnabled
        audioEnabled = enabled
        lock.lock()
        acceptAudio = false
        lock.unlock()
        let answer = ValueBox<Result<Void, Error>>()
        stream.updateConfiguration(configuration(size: size, fps: fps, region: region)) { error in
            answer.set(error.map { .failure($0) } ?? .success(()))
        }
        RunLoopPump.wait(until: { answer.value != nil }, timeout: 5)
        guard self.stream === stream, case .success = answer.value else {
            if self.stream === stream {
                if answer.value == nil {
                    // A late configuration callback could still switch on capture.
                    stop()
                    onStopped("Mac audio timed out.")
                } else {
                    audioEnabled = previous
                }
            }
            throw CaptureError.failed("The Mac could not change system audio.")
        }
        lock.lock()
        acceptAudio = enabled
        lock.unlock()
    }

    /// Only changes the cursor in captured frames. The Mac pointer stays visible locally.
    func setCursorVisible(_ visible: Bool) {
        guard showsCursor != visible else { return }
        showsCursor = visible
        guard let stream, let size, let region else { return }
        stream.updateConfiguration(configuration(size: size, fps: fps, region: region)) { [weak self] error in
            if let error { self?.log("cursor update failed: \(error.localizedDescription)") }
        }
    }

    func setRate(fps: Int, bitrateKbps: Int?) {
        lock.lock()
        let previousRate = self.fps
        self.fps = max(1, min(60, fps))
        self.bitrateKbps = bitrateKbps
        let rate = self.fps
        let stream = self.stream
        let encoder = self.encoder
        let size = self.size
        let region = self.region
        lock.unlock()
        encoder?.setRate(fps: rate, bitrateKbps: bitrateKbps ?? 0)
        // A bitrate-only adjustment belongs to VideoToolbox. Reconfiguring
        // ScreenCaptureKit for it can interrupt both picture and sound.
        if previousRate != rate, let stream, let size, let region {
            stream.updateConfiguration(configuration(size: size, fps: rate, region: region)) { [weak self] error in
                if let error { self?.log("capture rate change failed: \(error.localizedDescription)") }
            }
        }
    }

    /// Follows a window share that moved on its display, or whose sheets or
    /// menus came and went. Same display and size only: anything else is a
    /// restart (`start`). Main thread; never pumps the run loop.
    func update(region next: PhysicalCaptureRegion) {
        lock.lock()
        guard let stream, let current = region, let size,
              current.displayId == next.displayId, current.window?.id == next.window?.id,
              current.frame.size == next.frame.size, current != next
        else { lock.unlock(); return }
        region = next
        let rate = fps
        let mine = generation
        let shownChanged = current.window?.shown != next.window?.shown
        if shownChanged { filterRequest += 1 }
        let request = filterRequest
        lock.unlock()
        if current.frame.origin != next.frame.origin {
            stream.updateConfiguration(configuration(size: size, fps: rate, region: next)) { [weak self] error in
                if let error { self?.log("capture move failed: \(error.localizedDescription)") }
            }
        }
        guard shownChanged else { return }
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, error in
            guard let self else { return }
            guard let content else {
                self.log("capture window list failed: \(error?.localizedDescription ?? "no content")")
                return
            }
            self.lock.lock()
            let current = self.generation == mine && self.filterRequest == request
            self.lock.unlock()
            guard current, let filter = try? self.contentFilter(for: next, content: content) else { return }
            stream.updateContentFilter(filter) { [weak self] error in
                if let error { self?.log("capture window set change failed: \(error.localizedDescription)") }
            }
        }
    }

    private func configuration(size: (width: Int, height: Int), fps: Int, region: PhysicalCaptureRegion) -> SCStreamConfiguration {
        let configuration = SCStreamConfiguration()
        configuration.width = size.width
        configuration.height = size.height
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        // Native 4:2:0 YCbCr avoids VideoToolbox's internal BGRA->NV12 transfer
        // stage, removing multi-frame async encoder buffering and CPU overhead.
        configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        configuration.colorMatrix = kCVImageBufferYCbCrMatrix_ITU_R_709_2
        configuration.showsCursor = showsCursor
        configuration.queueDepth = 3
        configuration.capturesAudio = audioEnabled && region.window == nil
        if configuration.capturesAudio {
            configuration.sampleRate = 24000
            configuration.channelCount = 1
            configuration.excludesCurrentProcessAudio = true
        }
        if region.window != nil {
            // Exactly the window's frame, so a target-local point maps 1:1.
            configuration.sourceRect = PhysicalInputGate.sourceRect(
                frame: region.frame, displayBounds: CGDisplayBounds(region.displayId)
            )
        }
        return configuration
    }

    /// Main thread; pumps the run loop.
    private func shareableContent(onScreenOnly: Bool) throws -> SCShareableContent {
        let box = ValueBox<Result<SCShareableContent, Error>>()
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: onScreenOnly) { content, error in
            box.set(content.map { .success($0) } ?? .failure(error ?? CaptureError.failed("No screen content.")))
        }
        RunLoopPump.wait(until: { box.value != nil }, timeout: 8)
        guard let result = box.value else { throw CaptureError.failed("ScreenCaptureKit did not answer in time.") }
        return try result.get()
    }

    private func contentFilter(for region: PhysicalCaptureRegion, content: SCShareableContent) throws -> SCContentFilter {
        let allowed = region.fit.map { $0.source == region.displayId && $0.valid }
            ?? !VirtualDisplayIdentity.isADEDisplay(region.displayId)
        guard allowed,
              let display = content.displays.first(where: { $0.displayID == region.displayId })
        else {
            throw DriverError(code: PhysicalScreenErrorCode.targetGone, message: "That display is not connected.")
        }
        guard let window = region.window else {
            // Show what actually receives clicks, including any open menu.
            // Input authorization still protects the helper's own controls.
            return SCContentFilter(display: display, excludingWindows: [])
        }
        let shown = content.windows.filter { window.shown.contains($0.windowID) || $0.windowID == window.id }
        guard shown.contains(where: { $0.windowID == window.id }) else {
            throw DriverError(code: PhysicalScreenErrorCode.targetGone, message: "That window is closed.")
        }
        return SCContentFilter(display: display, including: shown)
    }

    /// Coalesce raw samples before compression. Dropping encoded deltas here
    /// would break the decoder until its next keyframe.
    private func submit(_ buffer: CVPixelBuffer, generation mine: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard generation == mine, encoder != nil else { return }
        captureCount += 1
        lastBuffer = buffer
        sampleArrived = DispatchTime.now().uptimeNanoseconds
        scheduleLocked(forceKeyframe: false)
    }

    /// Called with lock held. Replay requests always use the newest sample,
    /// even when a fresh frame arrives while the encoder is busy.
    private func scheduleLocked(forceKeyframe: Bool) {
        guard lastBuffer != nil else { return }
        needsKeyframe = needsKeyframe || forceKeyframe
        hasPendingEncode = true
        guard !encodeScheduled, !encodeInFlight else { return }
        encodeScheduled = true
        let mine = generation
        encoding.async { [weak self] in self?.encodeLatest(generation: mine) }
    }

    private func encodeLatest(generation mine: Int) {
        encodeLock.lock()
        defer { encodeLock.unlock() }
        lock.lock()
        guard generation == mine else {
            lock.unlock()
            return
        }
        encodeScheduled = false
        guard let encoder, let buffer = lastBuffer, hasPendingEncode else {
            lock.unlock()
            return
        }
        let forceKeyframe = needsKeyframe
        needsKeyframe = false
        hasPendingEncode = false
        encodeInFlight = true
        lastEncodedAt = Date()
        // Exclude keepalive replays of an old buffer from latency statistics.
        let arrived = sampleArrived
        sampleArrived = nil
        let submitted = DispatchTime.now().uptimeNanoseconds
        lock.unlock()
        encoder.encode(
            pixelBuffer: buffer,
            presentationTime: CMClockGetTime(CMClockGetHostTimeClock()),
            forceKeyframe: forceKeyframe,
            onComplete: { [weak self] emitted in
                self?.finishEncode(generation: mine, forcedKeyframe: forceKeyframe, emitted: emitted,
                                   arrived: arrived, submitted: submitted)
            }
        )
    }

    private func finishEncode(generation mine: Int, forcedKeyframe: Bool, emitted: Bool,
                              arrived: UInt64?, submitted: UInt64) {
        let now = DispatchTime.now().uptimeNanoseconds
        lock.lock()
        defer { lock.unlock() }
        guard generation == mine else { return }
        encodeInFlight = false
        if !emitted {
            droppedCount += 1
        } else if let arrived {
            queueTotalMs += Double(submitted - arrived) / 1e6
            encodeTotalMs += Double(now - submitted) / 1e6
            encodeCount += 1
        } else {
            replayCount += 1
        }
        reportLocked(now: now)
        if forcedKeyframe && !emitted {
            // Preserve a pending keyframe request for the next real frame or
            // keepalive without spinning if VideoToolbox dropped/rejected it.
            needsKeyframe = true
        }
        guard hasPendingEncode, !encodeScheduled, lastBuffer != nil else { return }
        encodeScheduled = true
        encoding.async { [weak self] in self?.encodeLatest(generation: mine) }
    }

    /// Fresh video only. Count idle replays separately and report even
    /// when the encoder drops every submission in the interval.
    private func reportLocked(now: UInt64) {
        guard now > lastReport, now - lastReport >= 5_000_000_000 else { return }
        let count = Double(max(1, encodeCount))
        let seconds = Double(now - lastReport) / 1e9
        log(String(format: "physical.video frames=%d meanQueueMs=%.2f meanEncodeMs=%.2f lowLatency=%d captured=%d dropped=%d replays=%d encodedFps=%.1f targetFps=%d capKbps=%d width=%d height=%d",
                   encodeCount, queueTotalMs / count, encodeTotalMs / count, encoder?.isLowLatency == true ? 1 : 0,
                   captureCount, droppedCount, replayCount, Double(encodeCount) / seconds, fps, bitrateKbps ?? 0,
                   size?.width ?? 0, size?.height ?? 0))
        lastReport = now
        captureCount = 0
        droppedCount = 0
        replayCount = 0
        encodeCount = 0
        queueTotalMs = 0
        encodeTotalMs = 0
    }

    /// On VideoToolbox's thread.
    private func emit(_ data: Data, keyframe: Bool, codec: String?, generation mine: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard generation == mine, region?.fit?.valid != false else { return }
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
            if self.generation == mine, Date().timeIntervalSince(self.lastEncodedAt) >= Self.keepAliveInterval {
                self.scheduleLocked(forceKeyframe: true)
            }
            self.lock.unlock()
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
