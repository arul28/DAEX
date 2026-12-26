import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// VideoToolbox H.264, emitting Annex-B access units.
///
/// SPS/PPS are re-emitted in front of every keyframe rather than only once. A
/// viewer can attach at any moment, and a decoder that joined after the single
/// copy of the parameter sets went past would sit on a black frame forever.
final class H264Encoder {
    private static let keyframeIntervalSeconds: Double = 2.0
    /// Fallback interval if a low-latency encoder ignores MaxKeyFrameIntervalDuration
    /// and runs an infinite GOP. Slightly above 2.0s so it never doubles up when
    /// VideoToolbox already honors the 2.0s cadence.
    private static let keyframeFallbackIntervalSeconds: Double = 2.5
    private static let keyframeForceCooldownSeconds: Double = 0.5

    /// Guarantees an encode completion callback fires exactly once across
    /// synchronous errors, dropped frames, and asynchronous VideoToolbox callbacks.
    private final class OnceComplete {
        private let lock = NSLock()
        private var handler: ((Bool) -> Void)?

        init(_ handler: @escaping (Bool) -> Void) {
            self.handler = handler
        }

        func fire(_ emitted: Bool) {
            lock.lock()
            let callback = handler
            handler = nil
            lock.unlock()
            callback?(emitted)
        }
    }

    private var session: VTCompressionSession?
    private let width: Int
    private let height: Int
    let isLowLatency: Bool
    private let stateLock = NSLock()
    private var bitrateCapped = false
    private var dataRateLimitsApplied = false
    private var codecString: String?
    private var lastKeyframePTS: CMTime = .invalid
    private var lastForcedKeyframePTS: CMTime = .invalid
    private let onAccessUnit: (Data, Bool, String?) -> Void

    init(
        width: Int,
        height: Int,
        fps: Int,
        preferLowLatency: Bool = true,
        onAccessUnit: @escaping (Data, Bool, String?) -> Void
    ) throws {
        self.width = width
        self.height = height
        self.onAccessUnit = onAccessUnit
        let initialBitrateBps = Self.computeDefaultBitrateBps(width: width, height: height, fps: max(30, fps))

        if preferLowLatency,
           let lowLatencySession = Self.makeSession(
               width: width,
               height: height,
               fps: fps,
               bitrateBps: initialBitrateBps,
               lowLatency: true
           ).session
        {
            self.session = lowLatencySession
            self.isLowLatency = true
        } else {
            let fallback = Self.makeSession(
                width: width,
                height: height,
                fps: fps,
                bitrateBps: initialBitrateBps,
                lowLatency: false
            )
            guard let fallbackSession = fallback.session else {
                throw CaptureError.failed("VideoToolbox refused an H.264 session (status \(fallback.status)).")
            }
            self.session = fallbackSession
            self.isLowLatency = false
        }
    }

    private static func makeSession(
        width: Int,
        height: Int,
        fps: Int,
        bitrateBps: Int,
        lowLatency: Bool
    ) -> (session: VTCompressionSession?, status: OSStatus) {
        // Low-latency rate control is an encoderSpecification key selected at
        // session creation time; VTSessionSetProperty rejects it with -12900.
        let encoderSpecification: CFDictionary? = lowLatency
            ? [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true as CFBoolean] as CFDictionary
            : nil
        var session: VTCompressionSession?
        let createStatus = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(width),
            height: Int32(height),
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: encoderSpecification,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &session
        )
        guard createStatus == noErr, let session else {
            return (nil, createStatus)
        }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        // Main, not High: the browser's WebCodecs decoder holds up to four
        // frames before it outputs the first one on a High-profile stream
        // (w3c/webcodecs#732), which is over a hundred milliseconds of built-in
        // lag at thirty frames a second. Main decodes one-in, one-out.
        VTSessionSetProperty(
            session,
            key: kVTCompressionPropertyKey_ProfileLevel,
            value: kVTProfileLevel_H264_Main_AutoLevel
        )
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        // A keyframe every two seconds: the cost of a viewer's cold start.
        VTSessionSetProperty(
            session,
            key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
            value: NSNumber(value: keyframeIntervalSeconds)
        )
        VTSessionSetProperty(
            session,
            key: kVTCompressionPropertyKey_ExpectedFrameRate,
            value: NSNumber(value: max(1, fps))
        )
        // Low-latency rate control defaults to a tight bitrate budget and drops
        // frames unless AverageBitRate is seeded for the active resolution/fps.
        VTSessionSetProperty(
            session,
            key: kVTCompressionPropertyKey_AverageBitRate,
            value: NSNumber(value: bitrateBps)
        )
        if lowLatency {
            // Keep decoder DPB at 1 reference frame instead of 12.
            VTSessionSetProperty(
                session,
                key: kVTCompressionPropertyKey_ReferenceBufferCount,
                value: NSNumber(value: 1)
            )
        } else {
            VTSessionSetProperty(
                session,
                key: kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,
                value: kCFBooleanTrue
            )
            VTSessionSetProperty(
                session,
                key: kVTCompressionPropertyKey_AllowOpenGOP,
                value: kCFBooleanFalse
            )
            if VTSessionSetProperty(
                session,
                key: kVTCompressionPropertyKey_MaxFrameDelayCount,
                value: NSNumber(value: 0)
            ) != noErr {
                VTSessionSetProperty(
                    session,
                    key: kVTCompressionPropertyKey_MaxFrameDelayCount,
                    value: NSNumber(value: 1)
                )
            }
        }
        let prepareStatus = VTCompressionSessionPrepareToEncodeFrames(session)
        if lowLatency && prepareStatus != noErr {
            VTCompressionSessionInvalidate(session)
            return (nil, prepareStatus)
        }
        return (session, noErr)
    }

    private static func computeDefaultBitrateBps(width: Int, height: Int, fps: Int) -> Int {
        let kbps = max(2_000, min(24_000, width * height * max(1, fps) / 12_500))
        return kbps * 1_000
    }

    @discardableResult
    func setRate(fps: Int, bitrateKbps: Int? = nil) -> Bool {
        guard let session else { return false }
        let clampedFps = max(1, fps)
        VTSessionSetProperty(
            session,
            key: kVTCompressionPropertyKey_ExpectedFrameRate,
            value: NSNumber(value: clampedFps)
        )
        // Preserve at least the 30fps budget during idle, and scale up when
        // stepping to higher refresh rates (e.g. 60fps).
        let defaultBps = Self.computeDefaultBitrateBps(
            width: width,
            height: height,
            fps: max(30, clampedFps)
        )
        guard let bitrateKbps else {
            stateLock.lock()
            let uncapped = !bitrateCapped
            stateLock.unlock()
            if uncapped {
                VTSessionSetProperty(
                    session,
                    key: kVTCompressionPropertyKey_AverageBitRate,
                    value: NSNumber(value: defaultBps)
                )
            }
            return false
        }
        // A reset during idle must restore the original active-frame-rate budget.
        let reset = bitrateKbps <= 0
        let bps = reset ? defaultBps : max(100, min(24_000, bitrateKbps)) * 1_000
        guard VTSessionSetProperty(
            session,
            key: kVTCompressionPropertyKey_AverageBitRate,
            value: NSNumber(value: bps)
        ) == noErr else { return false }
        stateLock.lock()
        bitrateCapped = !reset
        stateLock.unlock()

        // Zero limits is an empty array of byte/time pairs. VideoToolbox
        // rejects nil here and leaves the previous burst cap in force.
        let burstBytes = max(16_384, Int(Double(bps) / 8.0 * 1.5))
        let limits: [NSNumber] = reset ? [] : [NSNumber(value: burstBytes), NSNumber(value: 1.0)]
        let status = VTSessionSetProperty(
            session,
            key: kVTCompressionPropertyKey_DataRateLimits,
            value: limits as CFArray
        )
        if status == noErr {
            stateLock.lock()
            dataRateLimitsApplied = !reset
            stateLock.unlock()
            return true
        }
        // Some encoders support only the average. Never assume a previous
        // hard cap disappeared when a later write failed.
        stateLock.lock()
        let applied = dataRateLimitsApplied
        stateLock.unlock()
        return !applied && status == kVTPropertyNotSupportedErr
    }

    /// Encodes one frame.
    ///
    /// `forceKeyframe` exists for the viewer that attaches to a still screen.
    /// A lane's desktop with nothing happening on it produces no new capture
    /// frames at all, so "the next keyframe is at most two seconds away" is
    /// only true while something is moving; a reader that arrives during the
    /// quiet would otherwise wait for the next thing to happen before it had a
    /// picture. The caller re-submits the last captured buffer with this set.
    func encode(
        pixelBuffer: CVPixelBuffer,
        presentationTime: CMTime,
        forceKeyframe: Bool = false,
        onEncoded: (() -> Void)? = nil,
        onComplete: ((Bool) -> Void)? = nil
    ) {
        guard let session else {
            onComplete?(false)
            return
        }
        var effectiveForceKeyframe = forceKeyframe
        if isLowLatency && !effectiveForceKeyframe && CMTIME_IS_NUMERIC(presentationTime) {
            stateLock.lock()
            if CMTIME_IS_NUMERIC(lastKeyframePTS) {
                let sinceKey = CMTimeGetSeconds(CMTimeSubtract(presentationTime, lastKeyframePTS))
                let sinceForced = CMTIME_IS_NUMERIC(lastForcedKeyframePTS)
                    ? CMTimeGetSeconds(CMTimeSubtract(presentationTime, lastForcedKeyframePTS))
                    : .infinity
                if sinceKey >= Self.keyframeFallbackIntervalSeconds
                    && sinceForced >= Self.keyframeForceCooldownSeconds
                {
                    effectiveForceKeyframe = true
                    lastForcedKeyframePTS = presentationTime
                }
            }
            stateLock.unlock()
        }
        let frameProperties: CFDictionary? = effectiveForceKeyframe
            ? [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
            : nil
        let completion = onComplete.map(OnceComplete.init)
        let status = VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: presentationTime,
            duration: .invalid,
            frameProperties: frameProperties,
            infoFlagsOut: nil
        ) { [weak self] status, infoFlags, sampleBuffer in
            var emitted = false
            if status == noErr, !infoFlags.contains(.frameDropped), let sampleBuffer, let self {
                emitted = self.handle(sampleBuffer)
                if emitted { onEncoded?() }
            }
            completion?.fire(emitted)
        }
        if status != noErr {
            completion?.fire(false)
        }
    }

    @discardableResult
    private func handle(_ sampleBuffer: CMSampleBuffer) -> Bool {
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return false }
        let isKeyframe = Self.isKeyframe(sampleBuffer)
        guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return false }
        var lengthAtOffset = 0
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(
            blockBuffer,
            atOffset: 0,
            lengthAtOffsetOut: &lengthAtOffset,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        ) == noErr, totalLength > 0 else { return false }

        var payload = Data()
        payload.reserveCapacity(totalLength + (isKeyframe ? 128 : 32))

        if isKeyframe {
            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            if CMTIME_IS_NUMERIC(pts) {
                stateLock.lock()
                lastKeyframePTS = pts
                stateLock.unlock()
            }
        }

        if isKeyframe, let formatDescription = CMSampleBufferGetFormatDescription(sampleBuffer) {
            for index in 0..<2 {
                var parameterSet: UnsafePointer<UInt8>?
                var parameterSetSize = 0
                var parameterSetCount = 0
                var nalUnitHeaderLength: Int32 = 0
                let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    formatDescription,
                    parameterSetIndex: index,
                    parameterSetPointerOut: &parameterSet,
                    parameterSetSizeOut: &parameterSetSize,
                    parameterSetCountOut: &parameterSetCount,
                    nalUnitHeaderLengthOut: &nalUnitHeaderLength
                )
                guard status == noErr, let parameterSet else { continue }
                payload.append(contentsOf: [0x00, 0x00, 0x00, 0x01])
                payload.append(parameterSet, count: parameterSetSize)
                if index == 0, parameterSetSize >= 4 {
                    stateLock.lock()
                    if codecString == nil {
                        codecString = String(
                            format: "avc1.%02X%02X%02X",
                            parameterSet[1],
                            parameterSet[2],
                            parameterSet[3]
                        ).lowercased()
                    }
                    stateLock.unlock()
                }
            }
        }

        // AVCC (4-byte big-endian length prefixes) to Annex-B start codes.
        if lengthAtOffset >= totalLength, let dataPointer {
            Self.appendAnnexBNALs(from: UnsafeRawPointer(dataPointer), length: totalLength, to: &payload)
        } else {
            var contiguous = Data(count: totalLength)
            let copyStatus = contiguous.withUnsafeMutableBytes { raw in
                guard let base = raw.baseAddress else { return kCMBlockBufferBadPointerParameterErr }
                return CMBlockBufferCopyDataBytes(blockBuffer, atOffset: 0, dataLength: totalLength, destination: base)
            }
            guard copyStatus == kCMBlockBufferNoErr else { return false }
            contiguous.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return }
                Self.appendAnnexBNALs(from: base, length: totalLength, to: &payload)
            }
        }
        guard !payload.isEmpty else { return false }
        stateLock.lock()
        let codec = codecString
        stateLock.unlock()
        onAccessUnit(payload, isKeyframe, codec)
        return true
    }

    private static func appendAnnexBNALs(from base: UnsafeRawPointer, length totalLength: Int, to payload: inout Data) {
        var offset = 0
        while offset + 4 <= totalLength {
            var nalLength: UInt32 = 0
            memcpy(&nalLength, base + offset, 4)
            nalLength = CFSwapInt32BigToHost(nalLength)
            guard nalLength > 0, offset + 4 + Int(nalLength) <= totalLength else { break }
            payload.append(contentsOf: [0x00, 0x00, 0x00, 0x01])
            payload.append(
                UnsafeBufferPointer(
                    start: (base + offset + 4).assumingMemoryBound(to: UInt8.self),
                    count: Int(nalLength)
                )
            )
            offset += 4 + Int(nalLength)
        }
    }

    private static func isKeyframe(_ sampleBuffer: CMSampleBuffer) -> Bool {
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false),
              CFArrayGetCount(attachments) > 0
        else { return true }
        let first = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFDictionary.self)
        guard let dictionary = first as? [CFString: Any] else { return true }
        // "not a sync sample" absent, or false, means this *is* a keyframe.
        return !((dictionary[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false)
    }

    func stop() {
        guard let session else { return }
        VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(session)
        self.session = nil
    }
}
